/**
 * Issue #4698 (c') lite, design §2 / §5 #12: the operation `'ask-headless'` (the CLI's
 * `ask --headless`, one official `agy -p` run) is allowed for antigravity from
 * terminal, session and agent under the personal declaration, and refused from
 * legacy, schedule, unknown, relay and timer. The six tmux operations keep every cell.
 *
 * `'ask-headless'` is not in `ToolOperation` before the change, so it is cast through
 * `string` here (typecheck stays green; the run goes red until policy.ts lists it).
 *
 * @vitest-environment node
 */
import { describe, expect, it } from 'vitest';
import {
  ANTIGRAVITY_CONSUMER_TERMS,
  ANTIGRAVITY_FAQ_URL,
  ANTIGRAVITY_TERMS_URL,
  TOOL_POLICY_DENIED,
  decideToolPolicy,
  type SendOrigin,
  type ToolOperation,
  type UsageDeclaration,
} from '@/lib/tool-policy/policy';

const ASK_HEADLESS = 'ask-headless' as string as ToolOperation;
const ORIGINS: readonly SendOrigin[] = ['legacy', 'terminal', 'session', 'agent', 'schedule', 'unknown', 'relay', 'timer'];
const PERSONAL: UsageDeclaration = 'personal';

/** Independent oracle of design §2's table for 'ask-headless' (personal). */
const HEADLESS_ALLOWED: readonly SendOrigin[] = ['terminal', 'session', 'agent'];

/** The six tmux operations as they are before #4698 (personal): legacy and terminal for four, none for two. */
const TMUX_ALLOWED: Readonly<Record<string, readonly SendOrigin[]>> = {
  send: ['legacy', 'terminal'],
  ask: ['legacy', 'terminal'],
  respond: ['legacy', 'terminal'],
  relay: ['legacy', 'terminal'],
  schedule: [],
  'auto-yes': [],
};

describe("decideToolPolicy: 'ask-headless' × 8 origins, personal (Issue #4698 #12)", () => {
  it.each(ORIGINS)('antigravity ask-headless from %s', (origin) => {
    const decision = decideToolPolicy({ tool: 'antigravity', operation: ASK_HEADLESS, origin, declaration: PERSONAL });
    if (HEADLESS_ALLOWED.includes(origin)) {
      expect(decision).toEqual({ allowed: true });
    } else {
      expect(decision).toEqual({
        allowed: false,
        code: TOOL_POLICY_DENIED,
        reason: ANTIGRAVITY_CONSUMER_TERMS,
        tool: 'antigravity',
        operation: 'ask-headless',
        origin,
        declaration: PERSONAL,
        links: { terms: ANTIGRAVITY_TERMS_URL, faq: ANTIGRAVITY_FAQ_URL },
      });
    }
  });

  it('allows exactly terminal, session and agent', () => {
    const allowed = ORIGINS.filter(
      (origin) => decideToolPolicy({ tool: 'antigravity', operation: ASK_HEADLESS, origin, declaration: PERSONAL }).allowed
    );
    expect(allowed).toEqual(['terminal', 'session', 'agent']);
  });

  it('other tools are not restricted for ask-headless (control)', () => {
    for (const tool of ['claude', 'codex', 'gemini'] as const) {
      for (const origin of ORIGINS) {
        expect(decideToolPolicy({ tool, operation: ASK_HEADLESS, origin, declaration: PERSONAL })).toEqual({ allowed: true });
      }
    }
  });
});

describe('decideToolPolicy: the tmux operations are unchanged (Issue #4698 #12 controls)', () => {
  it('send and ask from session and agent are still refused (positive control of the separation)', () => {
    for (const operation of ['send', 'ask'] as const) {
      for (const origin of ['session', 'agent'] as const) {
        const decision = decideToolPolicy({ tool: 'antigravity', operation, origin, declaration: PERSONAL });
        expect(decision).toMatchObject({ allowed: false, code: TOOL_POLICY_DENIED, operation, origin });
      }
    }
  });

  it.each(Object.keys(TMUX_ALLOWED))('%s keeps every origin cell (personal)', (operation) => {
    const allowed = ORIGINS.filter(
      (origin) =>
        decideToolPolicy({ tool: 'antigravity', operation: operation as ToolOperation, origin, declaration: PERSONAL }).allowed
    );
    expect(allowed).toEqual(TMUX_ALLOWED[operation]);
  });
});

/** Independent oracle of the whole 'ask-headless' row: api-key and enterprise lift it everywhere. */
const DECLARATIONS: readonly UsageDeclaration[] = ['personal', 'api-key', 'enterprise'];
function headlessAllowed(origin: SendOrigin, declaration: UsageDeclaration): boolean {
  return declaration !== 'personal' || HEADLESS_ALLOWED.includes(origin);
}

describe("decideToolPolicy: 'ask-headless' × 8 origins × 3 declarations (Issue #4698 review K10)", () => {
  const cells = ORIGINS.flatMap((origin) => DECLARATIONS.map((declaration) => [origin, declaration] as const));
  it.each(cells)('antigravity ask-headless from %s, %s', (origin, declaration) => {
    const decision = decideToolPolicy({ tool: 'antigravity', operation: ASK_HEADLESS, origin, declaration });
    expect(decision.allowed).toBe(headlessAllowed(origin, declaration));
  });

  it('the table refuses a Schedule run only under personal: the CLI must judge as personal (see ask-headless-4698 #10, K10)', () => {
    const schedule = DECLARATIONS.map(
      (declaration) => decideToolPolicy({ tool: 'antigravity', operation: ASK_HEADLESS, origin: 'schedule', declaration }).allowed
    );
    expect(schedule).toEqual([false, true, true]);
  });
});
