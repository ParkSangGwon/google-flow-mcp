import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Locator, Page } from 'playwright-core';
import { takeScreenshot } from '../browser/screenshot.js';
import type { AppContext } from '../context.js';
import { FlowError } from '../lib/errors.js';
import type { Job } from './jobs.js';
import { type ModelId, label, modelLabel } from './labels.js';
import {
  type GridBaseline,
  type MediaKind,
  type MediaTile,
  downloadedPrefixes,
  isUpload,
  mediaTiles,
  newTiles,
  tileUrl,
  tryDownload,
} from './media.js';
import { assertLoggedIn, ensureOnProject } from './project.js';
import {
  bodyText,
  dismissCookieBanner,
  firstInRegion,
  iconButton,
  isVisible,
  labelButton,
  namedButton,
  pressEscape,
  sleep,
  waitStable,
} from './ui.js';

// Flow's agent chat composer (right-hand panel): settings panel, attach menu (add), send (arrow_forward),
// an optional approval card, and the media grid where outputs appear. This module owns that whole flow.

export interface GenerateArgs {
  kind: MediaKind;
  prompt: string;
  model: ModelId;
  ratio: string;
  duration: number | undefined;
  count: number;
  referenceImages: string[];
  projectUrl: string;
  outputDir: string;
  autoConfirm: boolean;
  resume: boolean;
  jobId: string | undefined;
  editMode: boolean;
}

// Type alias so the result can be stored as a job record (Record<string, unknown>)
export type GenerateResult = {
  status: 'ready_for_confirmation' | 'completed';
  job_id: string;
  files: string[];
  media_ids: string[];
  references_attached: number;
  approval_text: string;
  model: string;
  ratio: string;
  duration?: number;
  elapsed_ms: number;
  prompt: string;
  screenshot?: string;
};

const APPROVAL_TIMEOUT_MS = 120_000;
const RESUME_APPROVAL_TIMEOUT_MS = 30_000;
const SEND_ATTEMPTS = 30;
const NUDGE = 'Yes, proceed and generate it now.';
// Mentioning a reference the request lacks made the agent reply "there is no image attached" and stop (2026-12-06)
const NUDGE_WITH_REFERENCE =
  'Yes, proceed and generate it now, using the image I attached in my previous message as the reference.';

export async function generateMedia(ctx: AppContext, args: GenerateArgs): Promise<GenerateResult> {
  const started = Date.now();
  const page = await ctx.session.ensureConnected();
  const shots = path.join(ctx.config.stateDir, 'screenshots');
  const modelName = modelLabel(args.model);
  await ensureOnProject(page, args.projectUrl, ctx.log);

  if (args.resume) return resumeGeneration(ctx, page, args, started);

  await ensureComposer(ctx, page, args.editMode);
  await applyDefaults(ctx, page, args.projectUrl, args.kind, args.ratio, modelName, args.count);
  await ensureComposer(ctx, page, true);

  // Attachments are counted, not diffed: each one has to raise the composer's thumbnail count past what the
  // previous references already put there. Anything already in the composer is the origin, so a stale thumbnail
  // cannot make a reference look attached.
  const origin = (await composerMedia(page)).length;
  let attached = 0;
  for (const ref of args.referenceImages) {
    const want = origin + attached + 1;
    if ((await attachReference(ctx, page, ref, want)) || (await attachReference(ctx, page, ref, want))) attached++;
  }
  // Sending without the reference makes the agent pick an arbitrary project image as the first frame: stop before credits
  if (args.referenceImages.length > 0 && attached < args.referenceImages.length) {
    await clearComposer(ctx, page);
    throw new FlowError(
      'REFERENCE_NOT_ATTACHED',
      `${attached}/${args.referenceImages.length} reference images attached; nothing was sent`,
      { attached, requested: args.referenceImages.length },
      await takeScreenshot(page, shots, 'reference-not-attached'),
    );
  }

  const instruction = buildInstruction(args, modelName, attached);
  const input = composerInput(page);
  await input.click();
  await input.fill('');
  await input.fill(instruction);
  await sleep(400);

  const base = {
    references_attached: attached,
    model: modelName,
    ratio: args.ratio,
    prompt: instruction,
    ...(args.duration !== undefined ? { duration: args.duration } : {}),
  };

  if (!args.autoConfirm) {
    const screenshot = await takeScreenshot(page, shots, `${args.kind}-ready`);
    return {
      status: 'ready_for_confirmation',
      job_id: '',
      files: [],
      media_ids: [],
      approval_text: '',
      elapsed_ms: Date.now() - started,
      ...base,
      ...(screenshot ? { screenshot } : {}),
    };
  }

  // The baseline has to describe the grid as it was before sending, and the grid is still rendering right
  // after navigation — so wait for a stable count, then take it once. Re-reading it later would swallow a
  // fast generation into the baseline and leave the job waiting for an output it already had.
  await waitStable(async () => (await mediaTiles(page)).length);
  const baselineTiles = await outputTiles(page, args.kind);
  const job = ctx.jobs.create({
    kind: args.kind,
    phase: 'sending',
    project_url: args.projectUrl,
    output_dir: args.outputDir,
    prompt: instruction,
    model: modelName,
    baseline_tiles: baselineTiles.length,
    ...(args.kind === 'image' ? { baseline_ids: baselineTiles.flatMap((t) => (t.uuid ? [t.uuid] : [])) } : {}),
  });
  const bodyBefore = await bodyText(page);
  await send(ctx, page, input, shots);
  ctx.jobs.update(job.job_id, { phase: 'sent' });

  const approvalText = await awaitStart(ctx, page, {
    bodyBefore,
    kind: args.kind,
    baseline: job,
    timeoutMs: APPROVAL_TIMEOUT_MS,
    sent: instruction,
    nudge: attached > 0 ? NUDGE_WITH_REFERENCE : NUDGE,
  });
  const files = await awaitOutputs(ctx, page, args, job.job_id, job, bodyBefore, shots);
  ctx.jobs.update(job.job_id, { outputs: files.map((f) => ({ media_id: f.media_id, title: f.title })) });
  const result: GenerateResult = {
    status: 'completed',
    job_id: job.job_id,
    files: files.map((f) => f.path),
    media_ids: files.map((f) => f.media_id),
    approval_text: approvalText,
    elapsed_ms: Date.now() - started,
    ...base,
  };
  ctx.jobs.update(job.job_id, { phase: 'done', result });
  return result;
}

async function resumeGeneration(
  ctx: AppContext,
  page: Page,
  args: GenerateArgs,
  started: number,
): Promise<GenerateResult> {
  const shots = path.join(ctx.config.stateDir, 'screenshots');
  const job = args.jobId
    ? ctx.jobs.get(args.jobId)
    : ctx.jobs.findLatest(
        (j) =>
          j.kind === args.kind &&
          j.project_url === args.projectUrl &&
          j.output_dir === args.outputDir &&
          j.phase !== 'failed',
      );
  if (!job) {
    throw new FlowError('GENERATION_TIMEOUT', 'no in-flight generation to resume for this project/output_dir', {
      reason: 'no_job',
      project_url: args.projectUrl,
      output_dir: args.outputDir,
    });
  }
  if (job.phase === 'done' && job.result) {
    ctx.log.info('resume: job already completed', { job_id: job.job_id });
    return { ...(job.result as unknown as GenerateResult), elapsed_ms: Date.now() - started };
  }
  await pressEscape(page);
  const bodyBefore = await bodyText(page);
  const approvalText = await awaitStart(ctx, page, {
    bodyBefore,
    kind: args.kind,
    baseline: job,
    timeoutMs: RESUME_APPROVAL_TIMEOUT_MS,
    sent: undefined,
    nudge: undefined,
  });
  const files = await awaitOutputs(ctx, page, args, job.job_id, job, bodyBefore, shots);
  ctx.jobs.update(job.job_id, { outputs: files.map((f) => ({ media_id: f.media_id, title: f.title })) });
  const result: GenerateResult = {
    status: 'completed',
    job_id: job.job_id,
    files: files.map((f) => f.path),
    media_ids: files.map((f) => f.media_id),
    references_attached: 0,
    approval_text: approvalText,
    model: job.model,
    ratio: args.ratio,
    ...(args.duration !== undefined ? { duration: args.duration } : {}),
    elapsed_ms: Date.now() - started,
    prompt: job.prompt,
  };
  ctx.jobs.update(job.job_id, { phase: 'done', result });
  return result;
}

function composerInput(page: Page): Locator {
  return page.locator('[contenteditable="true"]:visible, textarea:visible').first();
}

function buildInstruction(args: GenerateArgs, modelName: string, attached: number): string {
  if (args.editMode) {
    return `Edit the last generated video (keep the same ${args.duration ?? 8}-second length and ${args.ratio} ratio): ${args.prompt}`;
  }
  if (args.kind === 'image') {
    const n = args.count === 1 ? 'one image' : `${args.count} images`;
    return (
      `Generate ${n} in ${args.ratio} aspect ratio with ${modelName}` +
      (attached ? ', using the attached image as the visual reference' : '') +
      `. Do not add text or captions unless the description asks for it. Image: ${args.prompt}`
    );
  }
  return (
    `Generate one ${args.duration ?? 8}-second ${args.ratio} video with ${modelName}` +
    (attached ? ', using the attached image as the first frame and keeping its composition, palette and subject' : '') +
    `. Do not add text, captions, music or narration. Scene: ${args.prompt}`
  );
}

// The settings panel replaces the chat in place and has no close button: each page is left through its back button
async function closeSidePanels(page: Page): Promise<void> {
  for (let i = 0; i < 3; i++) {
    const back = namedButton(page, 'back', 'exact').first();
    if (!(await isVisible(back))) break;
    await back.click().catch(() => undefined);
    await sleep(600);
  }
  await pressEscape(page);
}

// Thumbnails attached to the composer sit in the bottom-right box; grid tiles and suggestion cards do not
async function composerMedia(page: Page): Promise<string[]> {
  return page
    .evaluate(() =>
      // Attached thumbnails sit at the bottom-right of the composer. Match them by position and exclude
      // Flow's own chrome, rather than whitelisting host names — the CDN for uploads changes (2026-09-05).
      Array.from(document.querySelectorAll('img'))
        .filter((i) => {
          const r = i.getBoundingClientRect();
          const src = i.currentSrc || i.src;
          return (
            r.width > 24 &&
            r.y > window.innerHeight * 0.7 &&
            r.x > window.innerWidth * 0.75 &&
            !/zero_states|\/website\/flow\/|\.svg(\?|$)/.test(src)
          );
        })
        .map((i) => i.currentSrc || i.src),
    )
    .catch(() => []);
}

async function clearComposer(ctx: AppContext, page: Page): Promise<void> {
  const clear = labelButton(page, 'clearPrompt').first();
  if (await isVisible(clear)) {
    await clear.click().catch(() => undefined);
    await sleep(500);
  }
  for (let i = 0; i < 4 && (await composerMedia(page)).length > 0; i++) {
    const cancel = page
      .locator('button')
      .filter({ hasText: /^\s*cancel\s*$/ })
      .last();
    if (!(await isVisible(cancel))) break;
    await cancel.click().catch(() => undefined);
    await sleep(400);
  }
  if ((await composerMedia(page)).length > 0) ctx.log.warn('composer still has attachments after clear');
}

// A fresh session keeps the agent from reusing an earlier attachment or answering an earlier turn (button moved 2026-12-06)
async function newSession(ctx: AppContext, page: Page): Promise<void> {
  try {
    await namedButton(page, 'sessionHistory').first().click({ timeout: 10_000 });
    await page.getByText(label('newSession')).first().click({ timeout: 10_000 });
  } catch {
    throw new FlowError(
      'UI_NOT_FOUND',
      'could not start a new agent session (session history → new session)',
      {},
      await takeScreenshot(page, path.join(ctx.config.stateDir, 'screenshots'), 'no-new-session'),
    );
  }
  await sleep(1500);
  ctx.log.info('started a new agent session');
}

async function ensureComposer(ctx: AppContext, page: Page, keepSession: boolean): Promise<void> {
  if (await dismissCookieBanner(page)) ctx.log.info('cookie banner declined');
  await closeSidePanels(page);
  if (!(await isVisible(iconButton(page, 'send').first()))) {
    ctx.log.info('composer not visible, reloading project page');
    await page.reload({ waitUntil: 'domcontentloaded' });
    await sleep(5000);
    assertLoggedIn(page);
    await dismissCookieBanner(page);
    await closeSidePanels(page);
    if (!(await isVisible(iconButton(page, 'send').first()))) {
      throw new FlowError(
        'UI_NOT_FOUND',
        'agent composer (arrow_forward button) not found on the project page',
        {},
        await takeScreenshot(page, path.join(ctx.config.stateDir, 'screenshots'), 'no-composer'),
      );
    }
  }
  await clearComposer(ctx, page);
  if (!keepSession) await newSession(ctx, page);
}

// Agent settings panel (2026-12-03): "confirm before generating" = Never on the main page, then a sub-page per
// media kind holding the model radio group and the ratio / count radios. Choices apply on click; there is no Save.
const appliedDefaults = new Map<string, string>();
async function applyDefaults(
  ctx: AppContext,
  page: Page,
  projectUrl: string,
  kind: MediaKind,
  ratio: string,
  modelName: string,
  count: number,
): Promise<void> {
  const key = `${projectUrl}|${kind}|${ratio}|${modelName}|${count}`;
  if (appliedDefaults.get(`${projectUrl}|${kind}`) === key) return;
  await namedButton(page, 'agentSettings').first().click({ timeout: 10_000 });
  const section = labelButton(page, kind === 'video' ? 'videoDefaults' : 'imageDefaults').first();
  await section.waitFor({ timeout: 10_000 });
  await sleep(500);
  const never = page
    .getByRole('radio')
    .filter({ hasText: label('never') })
    .first();
  if (await isVisible(never)) {
    await never.click().catch(() => undefined);
    await sleep(300);
  }
  await section.click();
  await page.getByRole('radiogroup').first().waitFor({ timeout: 10_000 });
  await sleep(500);
  const model = page.locator('label').filter({ hasText: modelName }).first();
  if (await isVisible(model)) await model.click();
  else ctx.log.warn('model option not visible', { model: modelName });
  await chooseRatio(ctx, page, ratio);
  const countBtn = page.getByRole('radio').filter({ hasText: new RegExp(`^\\s*x${count}\\s*$`) });
  await countBtn.click({ timeout: 5000 }).catch(() => ctx.log.warn('count button not found', { count }));
  await sleep(500);
  await takeScreenshot(page, path.join(ctx.config.stateDir, 'screenshots'), `${kind}-defaults`);
  await closeSidePanels(page);
  appliedDefaults.set(`${projectUrl}|${kind}`, key);
  ctx.log.info('agent defaults applied', { kind, ratio, model: modelName, count });
}

// Image ratio became a dropdown of "1:1 프로필"-style options (2026-12-05); video still uses radios (2026-12-07)
async function chooseRatio(ctx: AppContext, page: Page, ratio: string): Promise<void> {
  const dropdown = namedButton(page, 'aspectRatio').first();
  if (await isVisible(dropdown)) {
    if (new RegExp(`:\\s*${ratio}\\s*$`).test((await dropdown.getAttribute('aria-label')) ?? '')) return;
    await dropdown.click();
    // Anchored so that "1:1" does not pick "21:9"
    const option = page.getByRole('menuitemradio').filter({ hasText: new RegExp(`^\\s*${ratio}(?:\\s|$)`) });
    await option
      .first()
      .click({ timeout: 5000 })
      .catch(async () => {
        ctx.log.warn('ratio option not found', { ratio });
        await pressEscape(page);
      });
    await sleep(300);
    return;
  }
  const radio = page.getByRole('radio').filter({ hasText: new RegExp(`${ratio}\\s*$`) });
  await radio.click({ timeout: 5000 }).catch(() => ctx.log.warn('ratio button not found', { ratio }));
}

// Asset picker overlay (Angular CDK) and how long one reference upload may take
const OVERLAY = '.cdk-overlay-pane';
const UPLOAD_WAIT_MS = 90_000;

// attach button → Upload media → file chooser → click the uploaded item in the picker → confirm a new composer thumbnail
async function attachReference(ctx: AppContext, page: Page, filePath: string, expected: number): Promise<boolean> {
  if (!fs.existsSync(filePath)) {
    throw new FlowError('REFERENCE_NOT_ATTACHED', `reference image not found: ${filePath}`, { path: filePath });
  }
  const shots = path.join(ctx.config.stateDir, 'screenshots');
  // The retry after a false negative: the file did land, so uploading it again would only duplicate it
  if ((await composerMedia(page)).length >= expected) return true;
  // A previous failed attempt can leave the attach menu open; its overlay then swallows the click
  // and the button reports aria-expanded="true" forever (observed 2026-09-05).
  const attach = namedButton(page, 'attachToPrompt').first();
  if ((await attach.getAttribute('aria-expanded').catch(() => null)) === 'true') {
    await pressEscape(page, 500);
  }
  await attach.click();
  const upload = labelButton(page, 'uploadMedia').last();
  await upload.waitFor({ timeout: 10_000 });
  const [chooser] = await Promise.all([page.waitForEvent('filechooser', { timeout: 15_000 }), upload.click()]);
  // Upload under a unique name: Flow dedups a re-sent file and would hand back the old asset, and the
  // name is how we find THIS upload's row in the picker below.
  const ext = path.extname(filePath).toLowerCase() || '.png';
  const stem = `ref-${path.basename(filePath, path.extname(filePath)).slice(0, 40)}-${crypto.randomBytes(3).toString('hex')}`;
  await chooser.setFiles({
    name: `${stem}${ext}`,
    mimeType: ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.webp' ? 'image/webp' : 'image/png',
    buffer: fs.readFileSync(filePath),
  });
  ctx.log.info('reference file chosen', { filePath, uploadedAs: `${stem}${ext}` });
  // The picker opens at once with the PREVIOUS newest item selected; confirming before this upload has
  // finished attached that older item instead (observed 2026-11-07: a video got the last generated image
  // as first frame). Wait for this upload's own row to finish, then select it explicitly.
  const row = page.locator(`${OVERLAY} [role="option"]`).filter({ hasText: stem }).first();
  const dialogsBefore = await page.locator('mat-dialog-container').count();
  const t0Upload = Date.now();
  let ready = false;
  while (Date.now() - t0Upload < UPLOAD_WAIT_MS) {
    await sleep(1500);
    // First upload of an account opens a usage-rights dialog; accepting it is the account owner's call
    if ((await page.locator('mat-dialog-container').count()) > dialogsBefore) {
      throw new FlowError(
        'REFERENCE_NOT_ATTACHED',
        'Flow opened a dialog during the upload (likely the one-time media usage-rights notice); accept it once by hand in Flow, then retry',
        {},
        await takeScreenshot(page, shots, 'upload-dialog'),
      );
    }
    if ((await composerMedia(page)).length >= expected) return true; // some projects attach on their own
    if ((await row.count()) === 0) continue;
    const text = await row.innerText().catch(() => '');
    if (!label('uploading').test(text)) {
      ready = true;
      break;
    }
  }
  if (!ready) {
    await takeScreenshot(page, shots, 'ref-upload-not-finished');
    await pressEscape(page);
    return false;
  }
  await row.click();
  await sleep(1000);
  if ((await composerMedia(page)).length >= expected) return true; // clicking the row can attach directly
  const confirm = labelButton(page, 'addToPrompt', 'exact').first();
  try {
    await confirm.waitFor({ timeout: 15_000 });
  } catch {
    await takeScreenshot(page, shots, 'ref-not-in-picker');
    await pressEscape(page);
    return false;
  }
  await confirm.click();
  await sleep(800);
  const t0 = Date.now();
  while (Date.now() - t0 < 15_000) {
    await sleep(1000);
    // Landing is judged by the thumbnail count, not by a new URL appearing: re-uploading the same file makes
    // Flow hand back the URL it already used, so the set difference stayed empty and a reference that was
    // plainly attached (byblos-book 2026-09-05: the screenshot shows the thumbnail) was thrown away.
    if ((await composerMedia(page)).length >= expected) {
      if ((await page.locator('[role="dialog"]').count()) > 0) await pressEscape(page, 500);
      if ((await composerMedia(page)).length >= expected) return true;
    }
  }
  await takeScreenshot(page, shots, 'ref-not-attached');
  await pressEscape(page);
  return false;
}

// While an upload is still processing the composer silently ignores send; retry until the input empties
async function send(ctx: AppContext, page: Page, input: Locator, shots: string): Promise<void> {
  for (let i = 0; i < SEND_ATTEMPTS; i++) {
    if (i % 2 === 0) {
      await input.click().catch(() => undefined);
      await page.keyboard.press('End').catch(() => undefined);
      await page.keyboard.press('Enter').catch(() => undefined);
    } else {
      const sendBtn = iconButton(page, 'send').last();
      if (await sendBtn.isEnabled().catch(() => false)) await sendBtn.click().catch(() => undefined);
    }
    await sleep(5000);
    const remaining = (await input.innerText().catch(() => '')).trim();
    if (remaining.length < 20) {
      ctx.log.info('generation request sent');
      return;
    }
    if (i % 6 === 5) ctx.log.info('send not accepted yet, retrying', { elapsed_s: (i + 1) * 5 });
  }
  throw new FlowError(
    'SEND_FAILED',
    `composer still holds the prompt after ${(SEND_ATTEMPTS * 5).toString()}s; send did not go through`,
    {},
    await takeScreenshot(page, shots, 'send-failed'),
  );
}

function freshText(now: string, before: string): string {
  return now.length > before.length ? now.slice(Math.max(0, before.length - 200)) : '';
}

async function failIfPolicyBlocked(ctx: AppContext, page: Page, bodyBefore: string): Promise<void> {
  const fresh = freshText(await bodyText(page), bodyBefore);
  if (label('policyBlocked').test(fresh)) {
    throw new FlowError(
      'POLICY_BLOCKED',
      'generator refused the prompt as a possible policy violation; nothing generated',
      {},
      await takeScreenshot(page, path.join(ctx.config.stateDir, 'screenshots'), 'policy-blocked'),
    );
  }
}

// Card items are text nodes in the right-hand chat panel (below the top bar), not <button>s
async function findApproveButton(page: Page): Promise<Locator | null> {
  return firstInRegion(page, page.getByText(label('approve', 'exact')), 'right', 100);
}

interface StartWatch {
  bodyBefore: string;
  kind: MediaKind;
  baseline: GridBaseline;
  timeoutMs: number;
  // The message the agent is answering; without it (resume) the agent's reply is not judged
  sent: string | undefined;
  nudge: string | undefined;
}

// The agent's turn is over when the composer shows send again instead of stop
async function agentBusy(page: Page): Promise<boolean> {
  return isVisible(iconButton(page, 'stop').last());
}

// Fails with the agent's own reply when it ends its turns without generating, instead of hanging until the caller gives up
async function awaitStart(ctx: AppContext, page: Page, w: StartWatch): Promise<string> {
  const shots = path.join(ctx.config.stateDir, 'screenshots');
  const t0 = Date.now();
  let before = w.bodyBefore;
  let sent = w.sent;
  let nudged = false;
  while (Date.now() - t0 < w.timeoutMs) {
    await sleep(1500);
    const approve = await findApproveButton(page);
    if (approve) {
      const approvalText = (await bodyText(page)).slice(-1200);
      await takeScreenshot(page, shots, 'approval-card');
      await approve.click();
      ctx.log.info('approval clicked', { card: /크레딧[^\n]*|credits?[^\n]*/i.exec(approvalText)?.[0] });
      return approvalText;
    }
    await failIfPolicyBlocked(ctx, page, before);
    const body = await bodyText(page);
    const reply = sent !== undefined && !(await agentBusy(page)) ? agentReply(body, sent) : undefined;
    // A finished reply like "I'm not generating any image" must not count as the generating label (2026-12-07)
    if ((reply === undefined || w.kind === 'video') && label('generating').test(freshText(body, before))) {
      ctx.log.info('generation already running (no approval card)');
      return '';
    }
    if ((await freshTiles(page, w.kind, w.baseline)).length > 0) {
      ctx.log.info('new media tile appeared; generation started');
      return '';
    }
    if (reply === undefined) continue;

    // Only the grid decides: "No image will be generated" reads like success
    await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => undefined);
    for (let i = 0; i < 3; i++) {
      await sleep(3000);
      if ((await freshTiles(page, w.kind, w.baseline)).length > 0) {
        ctx.log.info('new media tile appeared after reload; generation started');
        return '';
      }
    }
    before = await bodyText(page);
    if (w.nudge !== undefined && !nudged) {
      ctx.log.info('agent ended its turn without generating; nudging', { reply: reply.slice(0, 300) });
      const input = composerInput(page);
      await input.click().catch(() => undefined);
      await input.fill(w.nudge).catch(() => undefined);
      await page.keyboard.press('Enter').catch(() => undefined);
      sent = w.nudge;
      nudged = true;
      continue;
    }
    // A video render can outlast the agent's turn without a tile yet, so a quiet reply is no verdict there
    if (w.kind === 'video') {
      sent = undefined;
      continue;
    }
    const quota = label('quotaExceeded').test(reply);
    ctx.log.warn('agent ended its turn without generating', { quota, nudged, reply: reply.slice(0, 300) });
    throw new FlowError(
      quota ? 'QUOTA_EXCEEDED' : 'AGENT_STALLED',
      `agent ended its turn without generating${nudged ? ' (also after a nudge)' : ''}: ${clip(reply, 200)}`,
      { agent_reply: clip(reply, 800), nudged, elapsed_ms: Date.now() - t0 },
      await takeScreenshot(page, shots, quota ? 'quota-exceeded' : 'agent-stalled'),
    );
  }
  // Still working at the deadline (a long video plan, a slow approval): media polling decides
  return '';
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

// Chat text between the last copy of `sent` and the feedback buttons Flow adds once a reply is complete
export function agentReply(body: string, sent: string): string | undefined {
  const at = body.lastIndexOf(sent.slice(0, 80));
  if (at < 0) return undefined;
  const tail = sent.trim().slice(-40);
  const sentEnd = body.indexOf(tail, at);
  if (sentEnd < 0) return undefined;
  const after = body.slice(sentEnd + tail.length);
  const end = after.lastIndexOf('thumb_up');
  if (end < 0) return undefined;
  const lines = after
    .slice(0, end)
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  // Drops icon ligatures and the "show thinking" toggle, the line right before its chevron
  return lines.filter((l, i) => !/^[a-z0-9_]+$/.test(l) && lines[i + 1] !== 'arrow_forward_ios').join('\n');
}

async function outputTiles(page: Page, kind: MediaKind): Promise<MediaTile[]> {
  return (await mediaTiles(page)).filter((t) => t.kind === kind && !isUpload(t));
}

async function freshTiles(page: Page, kind: MediaKind, baseline: GridBaseline): Promise<MediaTile[]> {
  return newTiles(await outputTiles(page, kind), baseline);
}

async function awaitOutputs(
  ctx: AppContext,
  page: Page,
  args: GenerateArgs,
  jobId: string,
  baseline: GridBaseline,
  bodyBefore: string,
  shots: string,
): Promise<{ path: string; media_id: string; title: string }[]> {
  fs.mkdirSync(args.outputDir, { recursive: true });
  const onDisk = downloadedPrefixes(args.outputDir);
  const tried = new Set<string>();
  const files: { path: string; media_id: string; title: string }[] = [];
  const t0 = Date.now();
  let lastShot = 0;
  let lastReload = Date.now();
  while (Date.now() - t0 < ctx.config.generationTimeoutMs && files.length < args.count) {
    await sleep(ctx.config.pollIntervalMs);
    await failIfPolicyBlocked(ctx, page, bodyBefore);
    // Flow's SPA does not push finished generations into the grid — polling the DOM alone shows the
    // baseline count forever, so every job timed out while the videos were in fact ready (byblos-book
    // 2026-09-05: 6 tiles reported for 30 min while the project grew from 5 to 8). Reload to pull them in.
    if (Date.now() - lastReload > 60_000) {
      await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => undefined);
      await sleep(4000);
      lastReload = Date.now();
    }
    const fresh = (await freshTiles(page, args.kind, baseline)).filter((t) => !tried.has(t.url));
    if (fresh.length > 0) {
      await sleep(3000); // the thumbnail appears before encoding finishes
      for (const tile of fresh) {
        const attempt = await tryDownload(ctx.session.getContext(), tileUrl(tile), args.kind, args.outputDir, jobId);
        if (attempt.outcome !== 'ok') {
          ctx.log.warn('download retry later', { title: tile.title, reason: attempt.reason });
          continue;
        }
        tried.add(tile.url);
        const { media_id, path: file, bytes } = attempt.file;
        // A re-signed address makes the same clip look like a new tile; the digest is what says otherwise
        if (files.some((f) => f.media_id === media_id)) continue;
        ctx.log.info(onDisk.has(media_id) ? 'output already downloaded' : 'output downloaded', {
          id: media_id,
          path: file,
          bytes,
        });
        onDisk.add(media_id);
        files.push({ path: file, media_id, title: tile.title });
      }
    }
    const minute = Math.floor((Date.now() - t0) / 60_000);
    if (minute > lastShot) {
      lastShot = minute;
      await takeScreenshot(page, shots, `wait-${minute}m`);
    }
  }
  if (files.length === 0) {
    throw new FlowError(
      'GENERATION_TIMEOUT',
      `no ${args.kind}/* media appeared within ${Math.round(ctx.config.generationTimeoutMs / 1000)}s`,
      { baseline_tiles: baseline.baseline_tiles, tiles_now: (await outputTiles(page, args.kind)).length },
      await takeScreenshot(page, shots, 'generation-timeout'),
    );
  }
  return files;
}

export function describeJob(job: Job): Record<string, unknown> {
  return { job_id: job.job_id, kind: job.kind, phase: job.phase, created_at: job.created_at, model: job.model };
}
