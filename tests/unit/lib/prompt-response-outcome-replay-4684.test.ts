/**
 * Issue #4684 PR2 (design `design-4684-pr2-s16.md` v2 §4, §6 T-H3・T-H5): the new answers of the two
 * routes, read by the one reader the four screen entries share (`readPromptResponseReply`).
 *
 * T-H3 (green before the fix, negative control): a replay is read as the first answer would be — the
 * reader does not look at `replayed`. A 409 `SEND_OPERATION_KEY_CONFLICT` is `failed`, not partial.
 *
 * T-H5 (red before the fix; the human's decision Q10, 12-02): a 409 `SEND_OPERATION_IN_PROGRESS` is
 * `failed` and `partial` — the first request may still be typing past the wait (`getSendTimeoutMs()`,
 * design §9-1), so the notice is "look at the screen before answering again", not "failed". The code
 * is restated in the client module (as `ANSWER_INPUT_LOST_REASON` is) and held equal here to the
 * type's constant.
 *
 * @vitest-environment node
 */

import { describe, expect, it } from 'vitest';
import * as outcomeModule from '@/lib/prompt-response-outcome';
import {
  PROMPT_RESPONSE_NOTICES,
  PROMPT_RESPONSE_PARTIAL_NOTICE,
  promptResponseNotice,
  readPromptResponseReply,
} from '@/lib/prompt-response-outcome';
import { SEND_OPERATION_IN_PROGRESS_CODE, SEND_OPERATION_KEY_CONFLICT_CODE } from '@/types/send-operation-key';

function reply(status: number, body: unknown): Response {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as unknown as Response;
}

const IN_PROGRESS = {
  error: 'The first request of this operationKey has not answered yet; whether it was sent is not known',
  code: SEND_OPERATION_IN_PROGRESS_CODE,
  sendOutcome: 'unknown',
};
const CONFLICT = {
  error: 'This operationKey was used for another message or another agent; nothing was sent',
  code: SEND_OPERATION_KEY_CONFLICT_CODE,
  sendOutcome: 'not_sent',
};

describe('[#4684 PR2] T-H3: a replay is read as the first answer (negative control)', () => {
  it.each([
    ['200 success:true, replayed', reply(200, { success: true, answer: '1', replayed: true }), 'answered', false],
    ['200 structured, replayed', reply(200, { success: true, answer: '1', resolved: { via: 'structured-decision' }, replayed: true }), 'answered', false],
    ['200 /respond message, replayed', reply(200, { success: true, message: { id: 'm1' }, replayed: true }), 'answered', false],
    ['200 success:false reason, replayed', reply(200, { success: false, reason: 'prompt_no_longer_active', answer: '1', replayed: true }), 'refused', false],
    ['404 decision_not_found, replayed', reply(404, { error: 'x', code: 'decision_not_found', reason: 'decision_not_found', replayed: true }), 'refused', false],
    ['500 answer_input_lost keysSent, replayed', reply(500, { error: 'x', reason: 'answer_input_lost', keysSent: true, replayed: true }), 'failed', true],
    ['409 foreign session, replayed', reply(409, { error: 'x', code: 'session_owned_by_other_server', replayed: true }), 'failed', false],
    ['409 SEND_OPERATION_KEY_CONFLICT', reply(409, CONFLICT), 'failed', false],
  ] as const)('%s → %s (partial %s)', async (_name, response, outcome, partial) => {
    const read = await readPromptResponseReply(response);
    expect({ outcome: read.outcome, partial: read.partial }).toEqual({ outcome, partial });
  });

  it('the same reply with and without replayed reads the same', async () => {
    const bodies = [
      [200, { success: true, answer: '1' }],
      [200, { success: false, reason: 'unresolvable_answer', answer: 'x' }],
      [404, { error: 'x', code: 'decision_not_found' }],
      [500, { error: 'Failed to send answer to tmux: x' }],
    ] as const;
    for (const [status, body] of bodies) {
      const plain = await readPromptResponseReply(reply(status, body));
      const replayed = await readPromptResponseReply(reply(status, { ...body, replayed: true }));
      expect({ outcome: replayed.outcome, partial: replayed.partial }).toEqual({ outcome: plain.outcome, partial: plain.partial });
    }
  });
});

describe('[#4684 PR2] T-H5: 409 SEND_OPERATION_IN_PROGRESS is "maybe part-way" (Q10)', () => {
  it('409 SEND_OPERATION_IN_PROGRESS → failed, partial', async () => {
    const read = await readPromptResponseReply(reply(409, IN_PROGRESS));
    expect({ outcome: read.outcome, partial: read.partial }).toEqual({ outcome: 'failed', partial: true });
  });

  it('its notice is the partial one (look at the screen before answering again), not "failed"', async () => {
    const read = await readPromptResponseReply(reply(409, IN_PROGRESS));
    expect(read.outcome).toBe('failed');
    expect(promptResponseNotice('failed', read.partial)).toEqual(PROMPT_RESPONSE_PARTIAL_NOTICE);
    expect(promptResponseNotice('failed', read.partial)).not.toEqual(PROMPT_RESPONSE_NOTICES.failed);
  });

  it('the code is restated in the client module and equals the type\'s constant', () => {
    const restated = Object.entries(outcomeModule as Record<string, unknown>).filter(([, value]) => value === SEND_OPERATION_IN_PROGRESS_CODE);
    expect(restated.map(([name]) => name)).toHaveLength(1);
  });

  it('(control) another 409 code is not partial (the conflict typed nothing; a foreign session neither)', async () => {
    const conflict = await readPromptResponseReply(reply(409, CONFLICT));
    const other409 = await readPromptResponseReply(reply(409, { error: 'x', code: 'session_owned_by_other_server' }));
    expect([conflict.partial, other409.partial]).toEqual([false, false]);
  });

  it.each([400, 404, 500, 503] as const)('the same code on a status that is not 409 (%s) is failed, not partial (review a P3-2)', async (status) => {
    const read = await readPromptResponseReply(reply(status, IN_PROGRESS));
    expect({ outcome: read.outcome, partial: read.partial }).toEqual({ outcome: 'failed', partial: false });
  });
});
