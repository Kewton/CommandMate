/**
 * The opencode export must run the resolved OpenCode 1.x binary — or not run at
 * all (Issue #4712).
 *
 * The pre-#4712 export called `execFile('opencode', ...)`, i.e. whatever
 * `opencode` PATH resolves to first. `@opencode/cli` registers both `opencode`
 * and `opencode2`, so on a machine that only has V2, the V1-only
 * `export --sanitize` was handed to V2. The fix resolves a 1.x executable first
 * and skips the section when there is none.
 *
 * The resolver is mocked here; no `opencode` process is started, and nothing
 * under `$HOME` is read.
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
  OPENCODE_EXPORT_SECTION_HEADING,
  buildOpencodeExportSection,
  collectOpencodeExportEntries,
  generateDailySummary,
} from '@/lib/daily-summary-generator';

const DATE = '2026-08-26';
const SESSION = 'ses_fc36974d1ffeD1cvPY7zlYJnhs';
const V1_PATH = '/opt/opencode-1/bin/opencode';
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

function noV1Warns(): number {
  return warnMock.mock.calls.filter(([action]) => action === 'opencode-export-no-v1').length;
}

let db: Database.Database;

beforeEach(() => {
  execFileMock.mockReset();
  resolverMock.mockReset();
  describeUnavailableMock.mockReset();
  warnMock.mockReset();
  executeMock.mockReset();
  executeMock.mockResolvedValue({ output: 'A'.repeat(120), exitCode: 0, status: 'completed' });
  describeUnavailableMock.mockReturnValue('`opencode` is OpenCode V2');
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
  it('A7: exports through the resolved 1.x path, not the bare `opencode` name', async () => {
    ledgerRow(SESSION, 'opencode');
    resolverMock.mockResolvedValue(v1Resolution());
    stubExport();

    const { entries } = await collectOpencodeExportEntries(db, DATE);

    expect(entries).toHaveLength(1);
    // One resolution for the whole run, before the loop.
    expect(resolverMock).toHaveBeenCalledTimes(1);
    expect(execFileMock).toHaveBeenCalledTimes(1);
    const [file, args] = execFileMock.mock.calls[0] as [string, string[]];
    expect(file).toBe(V1_PATH);
    expect(file).not.toBe('opencode');
    expect(args).toEqual(['export', '--sanitize', SESSION]);
  });

  it('A8: skips the export (0 spawns) and warns once when no 1.x executable exists', async () => {
    ledgerRow('ses_v1_a', 'opencode');
    ledgerRow('ses_v1_b', 'opencode');
    ledgerRow('ses_v1_c', 'opencode');
    resolverMock.mockResolvedValue(noV1Resolution());
    stubExport();

    const { entries, skipped } = await collectOpencodeExportEntries(db, DATE);

    expect(entries).toEqual([]);
    expect(execFileMock).not.toHaveBeenCalled();
    expect(buildOpencodeExportSection(entries, new Map(), skipped)).toBeNull();
    expect(noV1Warns()).toBe(1);
  });

  it('A9: a rejecting resolver is treated like "no 1.x", not as a failed report', async () => {
    ledgerRow(SESSION, 'opencode');
    resolverMock.mockRejectedValue(new Error('probe exploded'));
    stubExport();

    const { entries, skipped } = await collectOpencodeExportEntries(db, DATE);

    expect(entries).toEqual([]);
    expect(execFileMock).not.toHaveBeenCalled();
    expect(buildOpencodeExportSection(entries, new Map(), skipped)).toBeNull();
    expect(noV1Warns()).toBe(1);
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
    expect(resolverMock).not.toHaveBeenCalled();
    expect(execFileMock).not.toHaveBeenCalled();
  });
});

describe('generation survives a missing or failing resolver (Issue #4712)', () => {
  it('A8: a V1 row with no 1.x executable still produces a report, without the section', async () => {
    ledgerRow(SESSION, 'opencode');
    resolverMock.mockResolvedValue(noV1Resolution());
    seedMessage();
    stubExport();

    const report = await generateDailySummary(db, { date: DATE, tool: 'claude' });

    expect(report.generatedByTool).toBe('claude');
    expect(report.content).not.toContain(OPENCODE_EXPORT_SECTION_HEADING);
    expect(executeMock).toHaveBeenCalledTimes(1);
    expect(noV1Warns()).toBe(1);
  });

  it('A9: a rejecting resolver still produces a report, without the section', async () => {
    ledgerRow(SESSION, 'opencode');
    resolverMock.mockRejectedValue(new Error('probe exploded'));
    seedMessage();
    stubExport();

    const report = await generateDailySummary(db, { date: DATE, tool: 'claude' });

    expect(report.generatedByTool).toBe('claude');
    expect(report.content).not.toContain(OPENCODE_EXPORT_SECTION_HEADING);
    expect(execFileMock).not.toHaveBeenCalled();
    expect(noV1Warns()).toBe(1);
  });
});
