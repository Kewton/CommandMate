/**
 * The headless tool policy, every row (Issue #4698, design-4698-v4 §4-1・§11-5・§12; I1, I3, I4, I5).
 *
 * The table is generated from `decideHeadlessToolPolicy` alone: tool (antigravity, and
 * claude as the unrestricted control) × operation 6 × origin 8 × declaration 3 = 288
 * rows. The expectation is the oracle (`headless-policy-table-4698.oracle.ts`), written
 * from the design and independent of the product. The tmux policy `decideToolPolicy` is
 * not a row here: its 144 rows stay under `policy.test.ts`, whose loop does not change
 * (I2) — the tmux rows are never built from this oracle.
 *
 * The declaration is handed to the function two ways a careless implementation could
 * read it — as a field of the input object and as `CM_ANTIGRAVITY_USAGE` in the
 * environment — and the answer must not move (§12: "申告の値を変えても判定が変わらない").
 * The input type itself has no `declaration` (the worker's choice, §12): the object is
 * built in a variable, so the extra field reaches the function at run time only.
 *
 * Next to the table: the constants the design fixes (the date the terms were checked,
 * the interval), the refusal's guidance to `ask --headless` for AI-started tmux sends and
 * asks only (§2-1), and negative controls that the tmux policy still refuses what it
 * refused (I2).
 *
 * @vitest-environment node
 */

import { afterEach, describe, expect, it } from 'vitest';
import { defineTableTest, type TableRow } from '@tests/helpers/table-test';
import {
  AGY_HEADLESS_MIN_INTERVAL_MS,
  ANTIGRAVITY_TERMS_CHECKED_AT,
  USAGE_DECLARATION_ENV,
  decideHeadlessToolPolicy,
  decideToolPolicy,
  formatToolPolicyDenial,
  type SendOrigin,
  type ToolOperation,
} from '@/lib/tool-policy/policy';
import type { CLIToolType } from '@/lib/cli-tools/types';
import {
  DECLARATIONS,
  OPERATIONS,
  ORIGINS,
  TOOLS,
  expectedHeadlessDecision,
  type HeadlessDecision,
} from './headless-policy-table-4698.oracle';

const savedDeclaration = process.env[USAGE_DECLARATION_ENV];

afterEach(() => {
  if (savedDeclaration === undefined) delete process.env[USAGE_DECLARATION_ENV];
  else process.env[USAGE_DECLARATION_ENV] = savedDeclaration;
});

const table = defineTableTest<HeadlessDecision>({
  name: 'decideHeadlessToolPolicy (#4698 §4-1): tool × operation × origin × declaration',
  axes: {
    tool: { values: TOOLS, neutral: 'antigravity' },
    operation: { values: OPERATIONS, neutral: 'ask' },
    origin: { values: ORIGINS, neutral: 'terminal' },
    declaration: {
      values: DECLARATIONS,
      neutral: 'personal',
      alike: [
        { value: 'api-key', reason: '§12 Q5: headless は申告を読まない（常に personal の行）' },
        { value: 'enterprise', reason: '§12 Q5: headless は申告を読まない（常に personal の行）' },
      ],
    },
  },
  oracle: expectedHeadlessDecision,
  run: (row: TableRow) => {
    process.env[USAGE_DECLARATION_ENV] = String(row.declaration);
    const input = {
      tool: row.tool as CLIToolType,
      operation: row.operation as ToolOperation,
      origin: row.origin as SendOrigin,
      declaration: row.declaration,
    };
    return decideHeadlessToolPolicy(input) as HeadlessDecision;
  },
});

describe('the headless table itself (#4698)', () => {
  it('has 288 rows and excludes none (2 tools × 6 operations × 8 origins × 3 declarations)', () => {
    expect(table.total).toBe(288);
    expect(table.excluded).toBe(0);
    expect(table.rows).toHaveLength(288);
  });

  it('allows exactly the three personal antigravity cells ask × terminal・session・agent (per declaration)', () => {
    const allowed = table.rows
      .filter((row) => row.tool === 'antigravity' && expectedHeadlessDecision(row).allowed)
      .map((row) => `${row.operation}/${row.origin}/${row.declaration}`);
    expect(allowed).toEqual([
      'ask/terminal/personal', 'ask/terminal/api-key', 'ask/terminal/enterprise',
      'ask/session/personal', 'ask/session/api-key', 'ask/session/enterprise',
      'ask/agent/personal', 'ask/agent/api-key', 'ask/agent/enterprise',
    ]);
  });
});

describe('constants of the headless path (#4698 §2-1)', () => {
  it('the terms and FAQ were checked on 2026-12-01', () => {
    expect(ANTIGRAVITY_TERMS_CHECKED_AT).toBe('2026-12-01');
  });

  it('the interval between two headless runs is 60 seconds, a constant', () => {
    expect(AGY_HEADLESS_MIN_INTERVAL_MS).toBe(60_000);
  });
});

describe('the tmux refusal points AI-started sends and asks to ask --headless (#4698 §2-1)', () => {
  const refusal = (operation: ToolOperation, origin: SendOrigin) =>
    decideToolPolicy({ tool: 'antigravity', operation, origin, declaration: 'personal' });

  for (const locale of ['ja', 'en'] as const) {
    for (const operation of ['send', 'ask'] as const) {
      for (const origin of ['session', 'agent'] as const) {
        it(`${locale}: ${operation} from ${origin} names \`ask --headless\``, () => {
          expect(formatToolPolicyDenial(refusal(operation, origin), locale)).toContain('ask --headless');
        });
      }
    }

    it(`${locale} (negative control): a send from unknown, a respond from session and a schedule do not`, () => {
      expect(formatToolPolicyDenial(refusal('send', 'unknown'), locale)).not.toContain('ask --headless');
      expect(formatToolPolicyDenial(refusal('respond', 'session'), locale)).not.toContain('ask --headless');
      expect(formatToolPolicyDenial(refusal('schedule', 'schedule'), locale)).not.toContain('ask --headless');
    });
  }
});

describe('negative controls: the tmux policy is not widened (I2)', () => {
  it('decideToolPolicy still refuses a personal antigravity ask and send from session and agent', () => {
    for (const operation of ['send', 'ask'] as const) {
      for (const origin of ['session', 'agent'] as const) {
        expect(decideToolPolicy({ tool: 'antigravity', operation, origin, declaration: 'personal' }).allowed).toBe(false);
      }
    }
  });

  it('decideToolPolicy still lets api-key lift the restriction (the headless policy does not)', () => {
    expect(decideToolPolicy({ tool: 'antigravity', operation: 'ask', origin: 'unknown', declaration: 'api-key' })).toEqual({ allowed: true });
  });
});
