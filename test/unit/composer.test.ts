import { describe, expect, it } from 'vitest';
import { agentReply } from '../../src/flow/composer.js';

const SENT =
  'Generate one image in 9:16 aspect ratio with Nano Banana Pro. Do not add text or captions unless the description asks for it. Image: 어두운 방 탁자 위의 스마트폰';
const NUDGE = 'Yes, proceed and generate it now, using the image I attached in my previous message as the reference.';

// Chat text as document.body.innerText showed it on 2026-12-06 (session history of the stalled calls)
const chat = (...turns: string[]): string =>
  ['전체 미디어', ...turns, '무엇을 만들고 싶으신가요?', 'add', 'arrow_forward'].join('\n');

describe('agentReply', () => {
  it('is undefined until the reply is complete (no feedback buttons yet)', () => {
    expect(agentReply(chat(SENT, '생각하는 과정 표시', 'arrow_forward_ios', "I'll generate 1 image"), SENT)).toBe(
      undefined,
    );
    expect(agentReply(chat('older turn'), SENT)).toBe(undefined);
  });

  it('returns the finished reply without icon ligatures', () => {
    const body = chat(
      SENT,
      '생각하는 과정 표시',
      'arrow_forward_ios',
      "Using your default model Nano Banana Pro, I'll generate 1 image in 9:16 aspect ratio.",
      "I've generated the 9:16 editorial illustration with Nano Banana Pro.",
      'thumb_up',
      'thumb_down',
      'content_copy',
      'flag',
    );
    const reply = agentReply(body, SENT);
    expect(reply).toBe(
      "Using your default model Nano Banana Pro, I'll generate 1 image in 9:16 aspect ratio.\n" +
        "I've generated the 9:16 editorial illustration with Nano Banana Pro.",
    );
  });

  it('reads the reply to the latest copy of a repeated message (the stalled nudge loop)', () => {
    const body = chat(
      SENT,
      "I've generated it.",
      'thumb_up',
      NUDGE,
      'There is no image attached to your previous message or this one. Please attach the reference image.',
      'thumb_up',
      'flag',
    );
    const reply = agentReply(body, NUDGE);
    expect(reply).toBe(
      'There is no image attached to your previous message or this one. Please attach the reference image.',
    );
  });
});
