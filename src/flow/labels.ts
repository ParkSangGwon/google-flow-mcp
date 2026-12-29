// The only module that knows Flow's on-screen strings. Flow renders Korean or English depending on the
// account, so every label carries both; matchers are built from this table, never inlined elsewhere.

export const LABELS = {
  // Composer settings button (aria-label). Flow replaced the tune popover with a side panel (2026-12-03)
  agentSettings: ['에이전트 설정', 'Agent settings'],
  // The settings panel now nests a page per media kind; each sub-page is left through this button
  imageDefaults: ['이미지 기본값', 'Image defaults'],
  videoDefaults: ['동영상 기본값', 'Video defaults'],
  back: ['뒤로', 'Back'],
  // The ratio became a dropdown of menuitemradio options in the image defaults page (2026-12-05)
  aspectRatio: ['가로세로 비율', 'Aspect ratio'],
  approve: ['승인', 'Approve', 'Accept'],
  never: ['안 함', 'Never'],
  clearPrompt: ['프롬프트 지우기', 'Clear prompt'],
  newSession: ['새로운 세션', 'New session'],
  // The new-session button moved into the session history panel (2026-12-06)
  sessionHistory: ['세션 기록', 'ession history'],
  uploadMedia: ['미디어 업로드', 'Upload media'],
  // Composer attach button. Identified by accessible name, not by icon ligature: Flow renamed the
  // ligature add_2 → add (2026-09-05), and the top bar has its own 'add' button that .first() would win.
  attachToPrompt: ['프롬프트 상자에 소재 추가', 'prompt box'],
  // Asset picker confirm button — Flow added this step, selecting the item alone no longer attaches it (2026-09-05)
  addToPrompt: ['프롬프트에 추가', 'Add to prompt'],
  // Picker row of a file still being uploaded: Korean UI shows a bare percentage (2026-12-29)
  uploading: ['업로드 중', 'Uploading', '\\d+%'],
  generating: ['생성 중', '만드는 중', 'Generating', 'generating', 'scheduled', 'queue'],
  // Unverified on screen: phrases a quota or limit notice is expected to use
  quotaExceeded: ['한도', '할당량', '크레딧이 부족', 'quota', 'limit', 'out of credits'],
  // Cookie consent strip; it covered the composer attach button
  cookieBanner: ['쿠키를 사용', 'uses cookies'],
  // Declining persists like agreeing does (2026-12-07), without consenting to ad personalisation
  cookieDecline: ['나중에', 'No thanks'],
  policyBlocked: ['정책을 위반', '유해 콘텐츠', "violates? (?:Google'?s )?polic", 'harmful content'],
  // Scene Builder (Korean strings observed live 2026-09-02, see docs/scene-builder.md)
  sceneAdd: ['장면에 추가', 'Add to [Ss]cene'],
  // Flow renamed 장면 만들기 → 새로운 장면 in the tile menu (2026-09-05)
  sceneNew: ['새로운 장면', '장면 만들기', '새 장면', 'Create scene', 'New scene'],
  sceneAddClip: ['클립 추가', 'Add clip'],
  sceneExtend: ['확장', 'Extend'],
} as const;

export type LabelKey = keyof typeof LABELS;

// Material icon ligatures that appear in button innerText (language independent)
export const ICON = {
  send: 'arrow_forward',
  add: 'add', // renamed from add_2 by Flow, 2026-09-05
  newSession: 'edit_square',
  more: 'more_vert',
  cancel: 'cancel',
  stop: 'stop', // replaces send while the agent is working on a turn
} as const;

export type IconName = keyof typeof ICON;

export const VIDEO_MODELS = {
  'veo-3.1-lite': 'Veo 3.1 - Lite',
  'veo-3.1-fast': 'Veo 3.1 - Fast',
  'veo-3.1-quality': 'Veo 3.1 - Quality',
  'omni-flash': 'Omni Flash',
} as const;

export const IMAGE_MODELS = {
  'nano-banana-pro': 'Nano Banana Pro',
  'nano-banana-2': 'Nano Banana 2.1', // Flow lists 2.1 where 2 used to be (2026-12-03)
  'nano-banana-2-lite': 'Nano Banana 2 Lite',
} as const;

export type VideoModelId = keyof typeof VIDEO_MODELS;
export type ImageModelId = keyof typeof IMAGE_MODELS;
export type ModelId = VideoModelId | ImageModelId;

export const VIDEO_MODEL_IDS = Object.keys(VIDEO_MODELS) as [VideoModelId, ...VideoModelId[]];
export const IMAGE_MODEL_IDS = Object.keys(IMAGE_MODELS) as [ImageModelId, ...ImageModelId[]];

export function modelLabel(id: ModelId): string {
  return id in VIDEO_MODELS ? VIDEO_MODELS[id as VideoModelId] : IMAGE_MODELS[id as ImageModelId];
}

export type LabelMode = 'exact' | 'contains' | 'suffix';

// exact: the whole text is the label; suffix: text ends with it (button innerText is prefixed by an icon ligature)
export function label(key: LabelKey, mode: LabelMode = 'contains'): RegExp {
  const alts = LABELS[key].join('|');
  if (mode === 'exact') return new RegExp(`^\\s*(?:${alts})\\s*$`);
  if (mode === 'suffix') return new RegExp(`(?:${alts})\\s*$`);
  return new RegExp(alts);
}
