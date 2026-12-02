/**
 * Issue #4698 §2-1: the CLI's tmux refusal (exit 33) of a send / ask from a session or
 * an agent points to `ask --headless` on stderr, since an AI reads the CLI. The other
 * origins and operations keep their four lines.
 *
 * @vitest-environment node
 */

import { describe, it, expect } from 'vitest';
import {
  formatToolPolicyDenialLines,
  toolPolicyDenialFromResponse,
  toolPolicyRefusalJson,
} from '../../../../src/cli/utils/tool-policy-failure';
import {
  ANTIGRAVITY_FAQ_URL,
  ANTIGRAVITY_TERMS_URL,
  RELAY_TOOL_POLICY_DENIED,
  TOOL_POLICY_DENIED,
  TOOL_POLICY_DENIED_MESSAGE,
  ANTIGRAVITY_TERMS_CHECKED_AT,
} from '../../../../src/lib/tool-policy/policy';

function linesFor(operation: string, origin: string, code: string = TOOL_POLICY_DENIED): string[] {
  const policy = {
    tool: 'antigravity',
    operation,
    origin,
    reason: 'ANTIGRAVITY_CONSUMER_TERMS',
    declaration: 'personal',
    links: { terms: ANTIGRAVITY_TERMS_URL, faq: ANTIGRAVITY_FAQ_URL },
    unlock: 'unlock',
  };
  const error = toolPolicyDenialFromResponse(409, { error: TOOL_POLICY_DENIED_MESSAGE, code, policy })!;
  return formatToolPolicyDenialLines(error);
}

const POINTER = /ask --headless/;

/** The four lines of a refusal as they were before #4698 (the date of line 2 is the named exception). */
function beforeLines(refused: string, unlock = 'unlock', head = 'TOOL_POLICY_DENIED', done = 'Nothing was typed (sent: false).'): string[] {
  return [
    `Error [${head}]: CommandMate did not run this (nothing was typed): using Antigravity on a personal plan unattended or from an agent through CommandMate is restricted by the Google Antigravity Additional Terms §6 and the FAQ.`,
    `Terms: https://antigravity.google/terms  FAQ: https://antigravity.google/docs/faq  (as of ${ANTIGRAVITY_TERMS_CHECKED_AT}; not legal advice)`,
    `To lift it: ${unlock}`,
    `${done} ${refused} Sending it again is refused the same way. The sender kind is what this CLI read from its own environment: a guard against accidental use, not a guarantee of compliance with the terms.`,
  ];
}

describe('the headless pointer on the CLI refusal (#4698 §2-1)', () => {
  it.each([
    ['send', 'session'],
    ['send', 'agent'],
    ['ask', 'session'],
    ['ask', 'agent'],
  ])('positive — %s from %s: a fifth line points to ask --headless', (operation, origin) => {
    const lines = linesFor(operation, origin);
    expect(lines).toHaveLength(5);
    expect(lines[0]).toMatch(/^Error \[TOOL_POLICY_DENIED\]: /);
    expect(lines.slice(0, 4).join('\n')).not.toMatch(POINTER);
    expect(lines[4]).toMatch(POINTER);
    expect(lines[4]).toContain('--instance');
  });

  it.each([
    ['send', 'terminal'],
    ['send', 'schedule'],
    ['send', 'unknown'],
    ['ask', 'legacy'],
    ['ask', 'schedule'],
    ['respond', 'session'],
    ['respond', 'agent'],
    ['auto-yes', 'agent'],
  ])('negative control — %s from %s: the four lines, no pointer', (operation, origin) => {
    const lines = linesFor(operation, origin);
    expect(lines).toHaveLength(4);
    expect(lines.join('\n')).not.toMatch(POINTER);
    // #4698 t4 (disposition 採用): every line, letter for letter, as before #4698. The one named exception is the
    // date in line 2 (§11-8・§12: the terms' check date moves with the policy; it is the constant here).
    expect(lines).toEqual(beforeLines(`Refused: tool=antigravity operation=${operation} origin=${origin}.`));
  });

  it('negative control — a relay refusal and a body without policy have no pointer', () => {
    const relay = linesFor('relay', 'agent', RELAY_TOOL_POLICY_DENIED);
    expect(relay).toHaveLength(4);
    expect(relay.join('\n')).not.toMatch(POINTER);
    expect(relay).toEqual(
      beforeLines(
        'Refused: tool=antigravity operation=relay origin=agent.',
        'unlock',
        RELAY_TOOL_POLICY_DENIED,
        'The relay was not opened and nothing was sent (sent: false; antigravity is one of its ends).',
      ),
    );
    const bare = formatToolPolicyDenialLines(toolPolicyDenialFromResponse(409, { code: TOOL_POLICY_DENIED })!);
    expect(bare).toHaveLength(4);
    expect(bare.join('\n')).not.toMatch(POINTER);
    expect(bare).toEqual(
      beforeLines(
        'Refused: tool=antigravity operation=send origin=unknown.',
        'If you use an API key or an enterprise plan, set CM_ANTIGRAVITY_USAGE=api-key (or CM_ANTIGRAVITY_USAGE=enterprise) and restart the server.',
      ),
    );
  });

  it('the --json message stays the first sentence only', () => {
    const error = toolPolicyDenialFromResponse(409, {
      code: TOOL_POLICY_DENIED,
      policy: {
        tool: 'antigravity', operation: 'ask', origin: 'agent', reason: 'ANTIGRAVITY_CONSUMER_TERMS',
        declaration: 'personal', links: { terms: ANTIGRAVITY_TERMS_URL, faq: ANTIGRAVITY_FAQ_URL }, unlock: 'u',
      },
    })!;
    expect(toolPolicyRefusalJson(error, 'wt').refusal.message).not.toMatch(POINTER);
  });
});
