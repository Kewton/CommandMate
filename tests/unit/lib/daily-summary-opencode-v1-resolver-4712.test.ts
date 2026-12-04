/**
 * The opencode export must run the resolved OpenCode 1.x binary — or not run at
 * all (Issue #4712).
 *
 * The pre-#4712 export called `execFile('opencode', ...)`, i.e. whatever
 * `opencode` PATH resolves to first. `@opencode/cli` registers both `opencode`
 * and `opencode2`, so on a machine that only has V2, the `export --sanitize`
 * used for V1 session writes was handed to V2. The fix resolves a 1.x
 * executable first and skips the section when there is none.
 *
 * The resolver is mocked here; no `opencode` process is started, and nothing
 * under `$HOME` is read.
 *
 * The success and warning cases use *several* V1 rows (with a V2 row mixed in)
 * so a change that re-resolves per row, moves the deadline after the resolver,
 * or miscounts `sessions` cannot stay green.
 *
 * Invariants for every assertion in this file (PM 12-04, test discrimination):
 * 1. A mutation that leans toward passing (an always-true comparison, one item
 *    dropped or added, one value shifted) must turn a test red through a failed
 *    *comparison* — not through an exception, a type error or a timeout.
 * 2. Observations are compared whole: `warn`, `execFile`, the resolver, the
 *    no-1.x describer and the executor are compared as their entire `mock.calls`; the collected
 *    `{ entries, skipped }`, the saved report and its `content` are compared
 *    with `toEqual` / `toBe` on the whole value. No index, slice, filter,
 *    `toContain`, `arrayContaining` or `objectContaining`. The parts left to a
 *    type matcher are named where they appear: the `execFile` callback (the
 *    double's own reply channel), the prompt passed to the executor (built from
 *    the chat messages, pinned by the prompt tests, not by this Issue) and the
 *    report's `createdAt` / `updatedAt` (wall-clock).
 * 3. Each difference has its positive and its look-alike negative on the same
 *    entry point and the same ledger: every ledger here carries a same-day
 *    `opencode-v2` row, success and failure alike.
 *
 * The expected report body is written out character by character below; it is
 * not produced by the generator's own builders.
 *
 * @vitest-environment node
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import Database from 'better-sqlite3';
import { runMigrations } from '@/lib/db/db-migrations';
import { recordAgentSessionCost } from '@/lib/db/agent-session-cost-db';

const resolverMock = vi.hoisted(() => vi.fn());
const describeUnavailableMock = vi.hoisted(() => vi.fn());
const warnMock = vi.hoisted(() => vi.fn());
const execFileMock = vi.hoisted(() => vi.fn());
const executeMock = vi.hoisted(() => vi.fn());

vi.mock('@/lib/cli-tools/opencode-executable', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/cli-tools/opencode-executable')>();
  // The describer runs the real, side-effect-free function: its answer is read
  // from the resolution it is handed, so a caller that hands it anything other
  // than the resolver's result gets a different sentence (or null). The spy is
  // kept so its call list can be compared whole.
  describeUnavailableMock.mockImplementation(actual.describeOpencodeV1Unavailable);
  return {
    ...actual,
    resolveOpencodeV1Executable: resolverMock,
    describeOpencodeV1Unavailable: describeUnavailableMock,
  };
});
vi.mock('@/lib/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/logger')>();
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: warnMock,
    error: vi.fn(),
    withContext: () => logger,
  };
  return { ...actual, createLogger: () => logger };
});
vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return { ...actual, execFile: execFileMock };
});
vi.mock('@/lib/session/claude-executor', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/session/claude-executor')>();
  return { ...actual, executeClaudeCommand: (...args: unknown[]) => executeMock(...args) };
});

import {
  OPENCODE_EXPORT_TOTAL_BUDGET_MS,
  buildOpencodeExportSection,
  collectOpencodeExportEntries,
  generateDailySummary,
} from '@/lib/daily-summary-generator';

const DATE = '2026-08-26';
const SESSION = 'ses_fc36974d1ffeD1cvPY7zlYJnhs';
const V1_PATH = '/opt/opencode-1/bin/opencode';
/**
 * What the real describer says for `noV1Resolution()` — written out, not
 * produced by the function: the V2 found on PATH, its path and its version.
 */
const UNAVAILABLE_REASON =
  '`opencode` at /opt/homebrew/bin/opencode is OpenCode V2 2.3.2, not OpenCode 1.x ' +
  '(npm `@opencode/cli` registers both `opencode` and `opencode2`). ' +
  'Use the OpenCode V2 agent, or put an OpenCode 1.x `opencode` on PATH.';
const FIXTURE = join(process.cwd(), 'tests/fixtures/opencode-share-2051/export-sanitized.json');

function sanitizedJson(): string {
  return readFileSync(FIXTURE, 'utf8');
}

function stubExport(stdout = sanitizedJson()) {
  execFileMock.mockImplementation(
    (
      _file: string,
      _args: string[],
      _options: unknown,
      callback: (error: Error | null, stdout: string, stderr: string) => void
    ) => callback(null, stdout, '')
  );
}

function v1Resolution() {
  return {
    executable: { path: V1_PATH, version: '1.18.33', generation: 'v1' as const },
    probed: [],
  };
}

function noV1Resolution() {
  return {
    executable: null,
    probed: [
      {
        path: '/opt/homebrew/bin/opencode',
        info: { generation: 'v2' as const, version: '2.3.2' },
      },
    ],
  };
}

/** The `execFile` options every export passes (literal, not the constants). */
const EXPORT_OPTIONS = {
  cwd: undefined,
  timeout: 30_000,
  maxBuffer: 4 * 1024 * 1024,
  encoding: 'utf8',
};

/** One whole `execFile` call for a V1 export of `sessionId`. */
function exportCall(sessionId: string): unknown[] {
  // The fourth argument is the callback the double answers through; it is the
  // only part matched by type.
  return [V1_PATH, ['export', '--sanitize', sessionId], EXPORT_OPTIONS, expect.any(Function)];
}

/** What the fixture export summarises to, written out from the fixture file. */
const FIXTURE_SUMMARY = {
  sessionId: 'ses_fc36974d1ffeD1cvPY7zlYJnhs',
  agent: 'build',
  model: 'github-copilot/claude-sonnet-4.6',
  version: '1.18.22',
  cost: 0.0378372,
  userMessages: 1,
  assistantMessages: 2,
  tools: ['read'],
  toolCalls: 1,
  createdAt: 1787722894126,
  updatedAt: 1787723233375,
};

const COST_TABLE_HEADER =
  '| Worktree | Sessions | Cost (USD) | Input | Output | Reasoning | Cache read | Cache write |\n' +
  '|---|---:|---:|---:|---:|---:|---:|---:|';
const COST_FOOTNOTE =
  "_Cross-check: `opencode stats --project <worktree path> --days 1`. Figures are the agent's own cumulative per-session totals; `-` means the agent reported no value._";

/**
 * The whole saved body for a ledger of 4 rows (3 V1 + 1 V2, each 0.01 USD and
 * 1/1 tokens): the model's answer, then the cost section, and nothing else.
 */
const REPORT_BODY_FOUR_ROWS =
  'A'.repeat(120) +
  '\n\n' +
  `## Agent session cost (${DATE})\n` +
  '\n' +
  `${COST_TABLE_HEADER}\n` +
  '| feature/4712 | 4 | 0.040000 | 4 | 4 | 0 | 0 | 0 |\n' +
  '| **Total** | 4 | 0.040000 | 4 | 4 | 0 | 0 | 0 |\n' +
  '\n' +
  COST_FOOTNOTE;

/** The same for a ledger of 2 rows (1 V1 + 1 V2). */
const REPORT_BODY_TWO_ROWS =
  'A'.repeat(120) +
  '\n\n' +
  `## Agent session cost (${DATE})\n` +
  '\n' +
  `${COST_TABLE_HEADER}\n` +
  '| feature/4712 | 2 | 0.020000 | 2 | 2 | 0 | 0 | 0 |\n' +
  '| **Total** | 2 | 0.020000 | 2 | 2 | 0 | 0 | 0 |\n' +
  '\n' +
  COST_FOOTNOTE;

/** The whole executor call list for one `claude` generation. */
function claudeExecutorCalls(): unknown[][] {
  // The prompt (first argument) is built from the chat messages and pinned by
  // the prompt tests; this Issue does not change it, so it is matched by type.
  return [[expect.any(String), process.cwd(), 'claude', 'acceptEdits', { timeoutMs: 60_000, model: undefined }]];
}

/** The whole saved report: wall-clock timestamps are matched by type. */
function savedReport(content: string) {
  return {
    date: DATE,
    content,
    generatedByTool: 'claude',
    model: null,
    createdAt: expect.any(Date),
    updatedAt: expect.any(Date),
  };
}

let db: Database.Database;

beforeEach(() => {
  execFileMock.mockReset();
  resolverMock.mockReset();
  // mockClear, not mockReset: the real implementation set in the factory stays.
  describeUnavailableMock.mockClear();
  warnMock.mockReset();
  executeMock.mockReset();
  executeMock.mockResolvedValue({ output: 'A'.repeat(120), exitCode: 0, status: 'completed' });
  globalThis.__dailySummaryGenerating = undefined;

  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  db.prepare('INSERT INTO worktrees (id, name, path, updated_at) VALUES (?, ?, ?, ?)')
    .run('wt-a', 'feature/4712', '/repos/wt-a', Date.now());
});

afterEach(() => {
  globalThis.__dailySummaryGenerating = undefined;
  db.close();
  vi.restoreAllMocks();
});

function ledgerRow(sessionId: string, cliToolId: string): void {
  recordAgentSessionCost(db, {
    sessionId,
    worktreeId: 'wt-a',
    cliToolId,
    instanceId: null,
    date: DATE,
    title: null,
    agent: 'build',
    model: 'claude-sonnet-4.6',
    provider: 'github-copilot',
    cost: 0.01,
    tokensInput: 1,
    tokensOutput: 1,
    tokensReasoning: 0,
    tokensCacheRead: 0,
    tokensCacheWrite: 0,
    // Fixed, so the ledger's order (`observed_at DESC, session_id`) is
    // session-id order and the call list can be compared without sorting.
    observedAt: 1_787_000_000_000,
  });
}

function seedMessage(): void {
  db.prepare(
    `INSERT INTO chat_messages (id, worktree_id, role, content, timestamp)
     VALUES (?, 'wt-a', 'user', 'hello', ?)`
  ).run('m1', new Date(`${DATE}T12:00:00`).getTime());
}

describe('collectOpencodeExportEntries resolves the OpenCode 1.x binary (Issue #4712)', () => {
  it('A7: exports every V1 row through the resolved 1.x path, from one resolution', async () => {
    const v1Ids = ['ses_v1_one', 'ses_v1_two', 'ses_v1_three'];
    for (const id of v1Ids) ledgerRow(id, 'opencode');
    // A V2 row on the same day, to prove the target stays V1-only.
    ledgerRow('ses_v2_mixed', 'opencode-v2');
    resolverMock.mockResolvedValue(v1Resolution());
    stubExport();

    const result = await collectOpencodeExportEntries(db, DATE);

    // The whole result: one entry per V1 row, nothing skipped.
    expect(result).toEqual({
      entries: [
        { worktreeId: 'wt-a', summary: FIXTURE_SUMMARY },
        { worktreeId: 'wt-a', summary: FIXTURE_SUMMARY },
        { worktreeId: 'wt-a', summary: FIXTURE_SUMMARY },
      ],
      skipped: 0,
    });
    // One resolution for the whole run, before the loop, with no arguments.
    expect(resolverMock.mock.calls).toEqual([[]]);
    // Every call as a whole: executable, argv, options and the callback. In
    // ledger order, which is session-id order (`observedAt` is fixed); the V2
    // row is absent.
    expect(execFileMock.mock.calls).toEqual([
      exportCall('ses_v1_one'),
      exportCall('ses_v1_three'),
      exportCall('ses_v1_two'),
    ]);
    // A successful export warns about nothing, and describes nothing.
    expect(warnMock.mock.calls).toEqual([]);
    expect(describeUnavailableMock.mock.calls).toEqual([]);
  });

  it('A7: sets the deadline before the resolver, so the probe time is charged to the budget', async () => {
    for (const id of ['ses_budget_a', 'ses_budget_b', 'ses_budget_c']) ledgerRow(id, 'opencode');
    // A same-day V2 row: the export target is V1-only, so it must not add a
    // spawn or change the skipped count.
    ledgerRow('ses_v2_mixed', 'opencode-v2');
    let clock = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);
    // The probe consumes the whole budget. If the deadline were set *after*
    // the resolver, the loop would still have a fresh budget and export rows.
    resolverMock.mockImplementation(async () => {
      clock += OPENCODE_EXPORT_TOTAL_BUDGET_MS;
      return v1Resolution();
    });
    stubExport();

    const result = await collectOpencodeExportEntries(db, DATE);

    expect(resolverMock.mock.calls).toEqual([[]]);
    expect(execFileMock.mock.calls).toEqual([]);
    // All three V1 rows are counted as skipped, not silently dropped.
    expect(result).toEqual({ entries: [], skipped: 3 });
    // The whole warning list: the budget warning, once, with the V1 count.
    expect(warnMock.mock.calls).toEqual([
      ['opencode-export-budget-exhausted', { date: DATE, abandoned: 3 }],
    ]);
    expect(describeUnavailableMock.mock.calls).toEqual([]);
  });

  it('A8: skips the export (0 spawns) and warns once with the V1 row count and reason', async () => {
    for (const id of ['ses_v1_a', 'ses_v1_b', 'ses_v1_c']) ledgerRow(id, 'opencode');
    // A V2 row on the same day: `sessions` must count the V1 rows only, so a
    // change that counts every opencode-family row reports 4 here.
    ledgerRow('ses_v2_mixed', 'opencode-v2');
    const resolution = noV1Resolution();
    resolverMock.mockResolvedValue(resolution);
    stubExport();

    const result = await collectOpencodeExportEntries(db, DATE);

    expect(result).toEqual({ entries: [], skipped: 0 });
    expect(resolverMock.mock.calls).toEqual([[]]);
    expect(execFileMock.mock.calls).toEqual([]);
    expect(buildOpencodeExportSection(result.entries, new Map(), result.skipped)).toBeNull();
    // The reason is built from the resolver's own result: the describer's whole
    // call list is that one resolution, and nothing else.
    expect(describeUnavailableMock.mock.calls).toEqual([[resolution]]);
    // The whole warning list: exactly this one, and no other warning name.
    expect(warnMock.mock.calls).toEqual([
      ['opencode-export-no-v1', { date: DATE, sessions: 3, reason: UNAVAILABLE_REASON }],
    ]);
  });

  it('A9: a rejecting resolver is treated like "no 1.x", not as a failed report', async () => {
    for (const id of ['ses_v1_a', 'ses_v1_b', 'ses_v1_c']) ledgerRow(id, 'opencode');
    // Same-day V2 row, as in A8: `sessions` must stay at the V1 count.
    ledgerRow('ses_v2_mixed', 'opencode-v2');
    resolverMock.mockRejectedValue(new Error('probe exploded'));
    stubExport();

    const result = await collectOpencodeExportEntries(db, DATE);

    expect(result).toEqual({ entries: [], skipped: 0 });
    expect(resolverMock.mock.calls).toEqual([[]]);
    expect(execFileMock.mock.calls).toEqual([]);
    expect(buildOpencodeExportSection(result.entries, new Map(), result.skipped)).toBeNull();
    // No resolution came back, so there is nothing to describe: the reason is
    // the rejection's message.
    expect(describeUnavailableMock.mock.calls).toEqual([]);
    expect(warnMock.mock.calls).toEqual([
      ['opencode-export-no-v1', { date: DATE, sessions: 3, reason: 'probe exploded' }],
    ]);
  });

  it('A10: never calls the resolver when the day has no V1 sessions', async () => {
    ledgerRow('ses_claude', 'claude');
    ledgerRow('ses_v2_only', 'opencode-v2');
    stubExport();

    const result = await collectOpencodeExportEntries(db, DATE);

    expect(result).toEqual({ entries: [], skipped: 0 });
    expect(resolverMock.mock.calls).toEqual([]);
    expect(execFileMock.mock.calls).toEqual([]);
    // Negative control for A8/A9 on the same entry point: no warning at all.
    expect(warnMock.mock.calls).toEqual([]);
    expect(describeUnavailableMock.mock.calls).toEqual([]);
  });

  it('A11: opencode-v2 rows are outside the export target', async () => {
    ledgerRow('ses_v2_a', 'opencode-v2');
    ledgerRow('ses_v2_b', 'opencode-v2');
    stubExport();

    const result = await collectOpencodeExportEntries(db, DATE);

    expect(result).toEqual({ entries: [], skipped: 0 });
    // Negative control for A8/A9: V2-only rows never reach the resolver and
    // never warn — the no-V1 warning is for days that did have V1 rows.
    expect(resolverMock.mock.calls).toEqual([]);
    expect(execFileMock.mock.calls).toEqual([]);
    expect(warnMock.mock.calls).toEqual([]);
    expect(describeUnavailableMock.mock.calls).toEqual([]);
  });
});

describe('generation survives a missing or failing resolver (Issue #4712)', () => {
  it('A8: a V1 row with no 1.x executable keeps the model body and cost section, 0 spawns', async () => {
    for (const id of ['ses_v1_a', 'ses_v1_b', 'ses_v1_c']) ledgerRow(id, 'opencode');
    // Same-day V2 row: `sessions` must stay at the V1 count (3), not 4.
    ledgerRow('ses_v2_mixed', 'opencode-v2');
    const resolution = noV1Resolution();
    resolverMock.mockResolvedValue(resolution);
    seedMessage();
    stubExport();

    const report = await generateDailySummary(db, { date: DATE, tool: 'claude' });

    // The whole saved report, and in it the whole body: the model's answer and
    // the cost section for this ledger, written out above. An extra line (a
    // skip notice, an export heading in any indentation) or a missing cost row
    // is a string mismatch.
    expect(report).toEqual(savedReport(REPORT_BODY_FOUR_ROWS));
    expect(execFileMock.mock.calls).toEqual([]);
    expect(resolverMock.mock.calls).toEqual([[]]);
    expect(executeMock.mock.calls).toEqual(claudeExecutorCalls());
    // The reason comes from the resolver's result, as in the collection's A8.
    expect(describeUnavailableMock.mock.calls).toEqual([[resolution]]);
    // The whole warning list of the generation, not just the no-V1 entries.
    expect(warnMock.mock.calls).toEqual([
      ['opencode-export-no-v1', { date: DATE, sessions: 3, reason: UNAVAILABLE_REASON }],
    ]);
  });

  it('A9: a rejecting resolver still produces a report, without the section', async () => {
    ledgerRow(SESSION, 'opencode');
    // Same-day V2 row, as in A8: `sessions` must stay at the V1 count (1).
    ledgerRow('ses_v2_mixed', 'opencode-v2');
    resolverMock.mockRejectedValue(new Error('probe exploded'));
    seedMessage();
    stubExport();

    const report = await generateDailySummary(db, { date: DATE, tool: 'claude' });

    expect(report).toEqual(savedReport(REPORT_BODY_TWO_ROWS));
    expect(execFileMock.mock.calls).toEqual([]);
    expect(resolverMock.mock.calls).toEqual([[]]);
    expect(executeMock.mock.calls).toEqual(claudeExecutorCalls());
    expect(describeUnavailableMock.mock.calls).toEqual([]);
    expect(warnMock.mock.calls).toEqual([
      ['opencode-export-no-v1', { date: DATE, sessions: 1, reason: 'probe exploded' }],
    ]);
  });
});
