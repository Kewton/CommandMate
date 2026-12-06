/**
 * Issue #4775 (PR1), S13: `classifySendFailure` reads `opencode-v2-model-unconfirmed` by its code,
 * after the `agent-not-in-foreground` code's branch and before every branch that reads the wording.
 * So a message that also carries a wording branch's words does not change the reason (review r2 Y6).
 *
 * The phrases below are the wording branches' own (`src/lib/session/send-attempt-state.ts`), written
 * here as literals; the code string is the one the driver attaches.
 */

import { describe, expect, it } from 'vitest';
import { classifySendFailure } from '@/lib/session/send-attempt-state';

const CODE = 'OPENCODE_V2_MODEL_UNCONFIRMED';
const UNCONFIRMED = { state: 'not-sent', reason: 'opencode-v2-model-unconfirmed' };

const withCode = (message: string): Error => Object.assign(new Error(message), { code: CODE });

describe('Issue #4775: the unconfirmed code is read before the wording', () => {
  // [a wording branch's words, the reason that branch would give without the code]
  const WORDINGS: Array<[string, string]> = [
    ['Enter was not pressed, so nothing was submitted', 'body-not-landed'],
    ['the body was replaced by a TUI autocompletion', 'replaced-by-completion'],
    ['claude did not report the prompt within 3000ms (Issue #4035)', 'prompt-unreported'],
    ['the submit could not be confirmed', 'submit-unconfirmed'],
    ['OpenCode V2 prompt not ready under the input lock: nothing was typed', 'prompt-not-ready'],
    ['input lock lost, nothing was typed', 'input-lock-lost'],
    ['a dialog is open (re-checked under the input lock); nothing was typed', 'prompt-waiting'],
    ['the composer still holds unsent text after 2 clear passes', 'composer-not-empty'],
  ];

  for (const [words, without] of WORDINGS) {
    it(`"${words}" with the code → opencode-v2-model-unconfirmed (without the code: ${without})`, () => {
      expect(classifySendFailure(new Error(words)).reason).toBe(without);
      expect(classifySendFailure(withCode(`The model row did not settle; ${words}`))).toEqual(UNCONFIRMED);
    });
  }

  it('the code on a cause under a wrapper whose words read as another reason → still unconfirmed', () => {
    const wrapped = new Error('Failed to send message to OpenCode V2: prompt not ready', {
      cause: withCode('The model row of the new OpenCode V2 session did not settle within 15000ms'),
    });
    expect(classifySendFailure(wrapped)).toEqual(UNCONFIRMED);
  });

  it('the agent-not-in-foreground code is read first (its branch comes before this one)', () => {
    const both = Object.assign(withCode('The model row did not settle'), {
      cause: Object.assign(new Error('the pane is at its shell'), { code: 'AGENT_NOT_IN_FOREGROUND' }),
    });
    expect(classifySendFailure(both)).toEqual({ state: 'not-sent', reason: 'agent-not-in-foreground' });
  });
});
