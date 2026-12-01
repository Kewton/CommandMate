/**
 * The reference reading of the headless tool policy (Issue #4698, design-4698-v4 §4-1,
 * §11-5 and §12).
 *
 * Written from the design alone and never from the product (G4: it imports nothing
 * from `src/`):
 *
 *   1. a tool the policy does not restrict (here `claude`) is allowed for every
 *      operation and origin: `{ allowed: true }`;
 *   2. antigravity, headless: only `ask` from `terminal`, `session` or `agent` is
 *      allowed — the three cells of §12 (`legacy` is not one: the screen has no
 *      headless mouth). Every other operation (send, respond, relay, schedule,
 *      auto-yes) and every other origin (legacy, unknown, schedule, relay, timer)
 *      is refused;
 *   3. the headless policy does not read the usage declaration (§12 Q5): the same
 *      row under `personal`, `api-key` and `enterprise` answers the same. A refusal
 *      therefore always names `personal`, the row it was judged on;
 *   4. a refusal has the shape of the tmux policy's refusal (`ToolPolicyDecision`):
 *      the code, the reason, the inputs and both links, so the CLI can print it with
 *      the formatter it already has.
 */

/** Operations, in the order the policy module lists them. */
export const OPERATIONS = ['send', 'ask', 'respond', 'relay', 'schedule', 'auto-yes'] as const;

/** Origins, in the order the policy module lists them. */
export const ORIGINS = ['legacy', 'terminal', 'session', 'agent', 'schedule', 'unknown', 'relay', 'timer'] as const;

/** Declarations the shell or `.env` could carry. */
export const DECLARATIONS = ['personal', 'api-key', 'enterprise'] as const;

/** The tools of the table: the restricted one and one that is not. */
export const TOOLS = ['antigravity', 'claude'] as const;

/** The three cells headless `ask` is allowed from (§12). */
const HEADLESS_ASK_ORIGINS: readonly string[] = ['terminal', 'session', 'agent'];

/** What the headless policy answers, field by field. */
export type HeadlessDecision =
  | { allowed: true }
  | {
      allowed: false;
      code: 'TOOL_POLICY_DENIED';
      reason: 'ANTIGRAVITY_CONSUMER_TERMS';
      tool: string;
      operation: string;
      origin: string;
      declaration: 'personal';
      links: { terms: string; faq: string };
    };

/** The reference answer for one row `{ tool, operation, origin, declaration }`. */
export function expectedHeadlessDecision(row: Record<string, unknown>): HeadlessDecision {
  const tool = String(row.tool);
  const operation = String(row.operation);
  const origin = String(row.origin);
  if (tool !== 'antigravity') return { allowed: true };
  if (operation === 'ask' && HEADLESS_ASK_ORIGINS.includes(origin)) return { allowed: true };
  return {
    allowed: false,
    code: 'TOOL_POLICY_DENIED',
    reason: 'ANTIGRAVITY_CONSUMER_TERMS',
    tool,
    operation,
    origin,
    declaration: 'personal',
    links: { terms: 'https://antigravity.google/terms', faq: 'https://antigravity.google/docs/faq' },
  };
}
