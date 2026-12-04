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
  AGENT_COST_SECTION_HEADING,
  OPENCODE_EXPORT_TOTAL_BUDGET_MS,
  buildOpencodeExportSection,
  collectOpencodeExportEntries,
  generateDailySummary,
} from '@/lib/daily-summary-generator';

const DATE = '2026-08-26';
const SESSION = 'ses_fc36974d1ffeD1cvPY7zlYJnhs';
const V1_PATH = '/opt/opencode-1/bin/opencode';
const UNAVAILABLE_REASON = '`opencode` is OpenCode V2';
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

function noV1WarnCalls(): unknown[][] {
  return warnMock.mock.calls.filter(([action]) => action === 'opencode-export-no-v1');
}

function noV1Warns(): number {
  return noV1WarnCalls().length;
}

/** The single `opencode-export-no-v1` payload, so its fields can be compared. */
function noV1WarnArgs(): unknown {
  const calls = noV1WarnCalls();
  return calls.length === 1 ? calls[0][1] : undefined;
}

/**
 * The lines that open a Markdown section.
 *
 * Compared as the whole array so a section that should be absent cannot hide in
 * the tail of a long body, and a section that should be present cannot be
 * replaced by prose that merely mentions it.
 */
function headingLines(content: string): string[] {
  return content.split('\n').filter((line) => line.startsWith('## '));
}

let db: Database.Database;

beforeEach(() => {
  execFileMock.mockReset();
  resolverMock.mockReset();
  describeUnavailableMock.mockReset();
  warnMock.mockReset();
  executeMock.mockReset();
  executeMock.mockResolvedValue({ output: 'A'.repeat(120), exitCode: 0, status: 'completed' });
  describeUnavailableMock.mockReturnValue(UNAVAILABLE_REASON);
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
    observedAt: Date.now(),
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

    const { entries } = await collectOpencodeExportEntries(db, DATE);

    expect(entries).toHaveLength(v1Ids.length);
    // One resolution for the whole run, before the loop.
    expect(resolverMock).toHaveBeenCalledTimes(1);
    expect(execFileMock).toHaveBeenCalledTimes(v1Ids.length);
    // Compare every call as a whole `[executable, argv]` pair. Comparing only
    // the first few argv slots would let a trailing element through; the full
    // array catches it. Both sides are ordered by session id so the ledger's
    // own ordering cannot mask a difference.
    const bySessionId = (a: [string, string[]], b: [string, string[]]) =>
      String(a[1][2]).localeCompare(String(b[1][2]));
    const calls = (execFileMock.mock.calls as [string, string[]][])
      .map(([file, args]) => [file, args] as [string, string[]])
      .sort(bySessionId);
    const expected = v1Ids
      .map((id) => [V1_PATH, ['export', '--sanitize', id]] as [string, string[]])
      .sort(bySessionId);
    expect(calls).toEqual(expected);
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

    const { entries, skipped } = await collectOpencodeExportEntries(db, DATE);

    expect(resolverMock).toHaveBeenCalledTimes(1);
    expect(execFileMock).not.toHaveBeenCalled();
    expect(entries).toEqual([]);
    // All three are counted as skipped, not silently dropped.
    expect(skipped).toBe(3);
  });

  it('A8: skips the export (0 spawns) and warns once with the V1 row count and reason', async () => {
    for (const id of ['ses_v1_a', 'ses_v1_b', 'ses_v1_c']) ledgerRow(id, 'opencode');
    // A V2 row on the same day: `sessions` must count the V1 rows only, so a
    // change that counts every opencode-family row reports 4 here.
    ledgerRow('ses_v2_mixed', 'opencode-v2');
    resolverMock.mockResolvedValue(noV1Resolution());
    stubExport();

    const { entries, skipped } = await collectOpencodeExportEntries(db, DATE);

    expect(entries).toEqual([]);
    expect(execFileMock).not.toHaveBeenCalled();
    expect(buildOpencodeExportSection(entries, new Map(), skipped)).toBeNull();
    expect(noV1Warns()).toBe(1);
    expect(noV1WarnArgs()).toEqual({
      date: DATE,
      sessions: 3,
      reason: UNAVAILABLE_REASON,
    });
  });

  it('A9: a rejecting resolver is treated like "no 1.x", not as a failed report', async () => {
    for (const id of ['ses_v1_a', 'ses_v1_b', 'ses_v1_c']) ledgerRow(id, 'opencode');
    // Same-day V2 row, as in A8: `sessions` must stay at the V1 count.
    ledgerRow('ses_v2_mixed', 'opencode-v2');
    resolverMock.mockRejectedValue(new Error('probe exploded'));
    stubExport();

    const { entries, skipped } = await collectOpencodeExportEntries(db, DATE);

    expect(entries).toEqual([]);
    expect(execFileMock).not.toHaveBeenCalled();
    expect(buildOpencodeExportSection(entries, new Map(), skipped)).toBeNull();
    expect(noV1Warns()).toBe(1);
    expect(noV1WarnArgs()).toEqual({
      date: DATE,
      sessions: 3,
      reason: 'probe exploded',
    });
  });

  it('A10: never calls the resolver when the day has no V1 sessions', async () => {
    ledgerRow('ses_claude', 'claude');
    ledgerRow('ses_v2_only', 'opencode-v2');
    stubExport();

    const { entries, skipped } = await collectOpencodeExportEntries(db, DATE);

    expect(entries).toEqual([]);
    expect(skipped).toBe(0);
    expect(resolverMock).not.toHaveBeenCalled();
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it('A11: opencode-v2 rows are outside the export target', async () => {
    ledgerRow('ses_v2_a', 'opencode-v2');
    ledgerRow('ses_v2_b', 'opencode-v2');
    stubExport();

    const { entries } = await collectOpencodeExportEntries(db, DATE);

    expect(entries).toEqual([]);
    // Negative control for A8/A9: V2-only rows never reach the resolver and
    // never warn — the no-V1 warning is for days that did have V1 rows.
    expect(resolverMock).not.toHaveBeenCalled();
    expect(execFileMock).not.toHaveBeenCalled();
    expect(noV1Warns()).toBe(0);
  });
});

describe('generation survives a missing or failing resolver (Issue #4712)', () => {
  it('A8: a V1 row with no 1.x executable keeps the model body and cost section, 0 spawns', async () => {
    for (const id of ['ses_v1_a', 'ses_v1_b', 'ses_v1_c']) ledgerRow(id, 'opencode');
    // Same-day V2 row: `sessions` must stay at the V1 count (3), not 4.
    ledgerRow('ses_v2_mixed', 'opencode-v2');
    resolverMock.mockResolvedValue(noV1Resolution());
    seedMessage();
    stubExport();

    const report = await generateDailySummary(db, { date: DATE, tool: 'claude' });

    expect(report.generatedByTool).toBe('claude');
    // The answer part is the first 120 characters, exactly what the model
    // stub returned. Everything after it (the appended sections) is excluded
    // here on purpose and judged by the heading array below.
    expect(report.content.slice(0, 120)).toBe('A'.repeat(120));
    // The whole array of section headings: the cost section is the only one, so
    // a change that always appends the export section shows up as an extra
    // element rather than passing on a `not.toContain` elsewhere.
    expect(headingLines(report.content)).toEqual([`${AGENT_COST_SECTION_HEADING} (${DATE})`]);
    expect(execFileMock).not.toHaveBeenCalled();
    expect(executeMock).toHaveBeenCalledTimes(1);
    expect(noV1Warns()).toBe(1);
    expect(noV1WarnArgs()).toEqual({
      date: DATE,
      sessions: 3,
      reason: UNAVAILABLE_REASON,
    });
  });

  it('A9: a rejecting resolver still produces a report, without the section', async () => {
    ledgerRow(SESSION, 'opencode');
    // Same-day V2 row, as in A8: `sessions` must stay at the V1 count (1).
    ledgerRow('ses_v2_mixed', 'opencode-v2');
    resolverMock.mockRejectedValue(new Error('probe exploded'));
    seedMessage();
    stubExport();

    const report = await generateDailySummary(db, { date: DATE, tool: 'claude' });

    expect(report.generatedByTool).toBe('claude');
    // See A8: the answer part is the first 120 characters, and the heading
    // array is the whole observable for the appended sections.
    expect(report.content.slice(0, 120)).toBe('A'.repeat(120));
    expect(headingLines(report.content)).toEqual([`${AGENT_COST_SECTION_HEADING} (${DATE})`]);
    expect(execFileMock).not.toHaveBeenCalled();
    expect(noV1Warns()).toBe(1);
    expect(noV1WarnArgs()).toEqual({
      date: DATE,
      sessions: 1,
      reason: 'probe exploded',
    });
  });
});
