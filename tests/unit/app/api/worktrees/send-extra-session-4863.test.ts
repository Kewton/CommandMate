/**
 * Issue #4863: POST /api/worktrees/:id/send refuses a stopped session that is
 * not one of the worktree's allowed task sessions when the worktree holds an
 * open task with an env-clean baseline.
 *
 * The expected values for every row are written in
 * send-extra-session-4863.oracle.ts. The route, tasks, env-clean baseline files,
 * relay/ask ledgers, role tables and the launch-flight registry are real; the
 * tool classes, sendUserMessage, session ownership, git reads and screen
 * broadcasts are fake. Everything runs in a :memory: database and a temp dir
 * under os.tmpdir().
 *
 * @vitest-environment node
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import type { NextRequest } from 'next/server';
import { buildTable, defineTableTest, VITEST_REGISTER, type TableRegister, type TableSpec } from '@tests/helpers/table-test';
import { diffWriteSnapshots, takeWriteSnapshot, type WriteSnapshot } from '@tests/helpers/write-diff-snapshot';
import {
  ASK_ID,
  BASELINE_AXIS,
  BASELINE_NEUTRAL,
  CLEANUP_ROWS,
  CONTRACT,
  DEST_AXIS,
  DEST_NEUTRAL,
  ISO_TOKEN_BY_MS,
  JUDGEMENT_ROWS,
  MARK_AXIS,
  MARK_NEUTRAL,
  MULTI_TASK_ROWS,
  NAME_DEST_AXIS,
  NAME_DEST_NEUTRAL,
  NAME_TASK_INSTANCE_AXIS,
  NAME_TASK_INSTANCE_NEUTRAL,
  NUM_TOKEN_BY_MS,
  OPENCODE_SESSION_ID,
  OTHER_WT,
  REQUEST_AT,
  REQUEST_TEXT,
  SENT_MESSAGE_ID,
  STATUS_ALIKE,
  STATUS_AXIS,
  STATUS_NEUTRAL,
  T0,
  T2,
  T3,
  T4,
  TOKEN,
  WT,
  expectedNameCrossObservation,
  expectedNamedObservation,
  expectedStatusCrossObservation,
  nameCrossMarker,
  nameCrossMaterial,
  statusCrossMarker,
  statusCrossMaterial,
  taskTokenForLabel,
  type CrossMaterial,
  type DiffItem,
  type NamedRow,
  type Observation,
  type TargetMaterial,
  type TaskMaterial,
} from './send-extra-session-4863.oracle';
import type { EnvSnapshot } from '@/lib/verification/env-snapshot';
import type { CLIToolType } from '@/lib/cli-tools/types';
import type { Worktree } from '@/types/models';

interface RunningHook {
  (session: string): boolean | undefined | Promise<boolean | undefined>;
}

interface StartHook {
  (target: { worktreeId: string; cliToolId: string; instanceId?: string }): void | Promise<void>;
}

interface SendParams {
  worktreeId: string;
  cliToolId: string;
  instanceId?: string;
  content: string;
  onInputStart?: (at: Date) => void;
  onAttempt?: (attempt: { state: 'sent'; reason: 'submitted' }) => void;
  inputBoundary?: { beforeInput?: (at: Date, kind: 'input_start') => void };
}

const world = vi.hoisted(() => ({
  running: new Set<string>(),
  starts: [] as string[],
  sends: [] as Array<{ to: string; content: string }>,
  isRunningHook: null as RunningHook | null,
  startSessionHook: null as StartHook | null,
}));

const envState = vi.hoisted(() => ({ dbPath: '' }));

const readCount = vi.hoisted(() => ({ active: false, tasks: 0, baselines: 0 }));

vi.mock('@/lib/cli-tools/manager', async () => {
  const { resolveSessionName } = await import('@/lib/cli-tools/session-name');
  const toolNames: Record<string, string> = {
    codex: 'Codex CLI',
    claude: 'Claude Code',
    opencode: 'OpenCode',
    'command-code': 'Command Code',
  };
  function fakeTool(id: string) {
    return {
      id,
      name: toolNames[id] ?? id,
      command: id,
      async isInstalled() {
        return true;
      },
      async isRunning(worktreeId: string, instanceId?: string) {
        const session = resolveSessionName(id as CLIToolType, worktreeId, instanceId);
        const hook = world.isRunningHook;
        if (hook) {
          const answer = await hook(session);
          if (answer !== undefined) return answer;
        }
        return world.running.has(session);
      },
      async startSession(worktreeId: string, _worktreePath: string, instanceId?: string, ..._rest: unknown[]) {
        const session = resolveSessionName(id as CLIToolType, worktreeId, instanceId);
        world.starts.push(session);
        if (world.startSessionHook) {
          await world.startSessionHook({
            worktreeId,
            cliToolId: id,
            ...(instanceId !== undefined ? { instanceId } : {}),
          });
        }
        world.running.add(session);
      },
      async sendMessage() {},
      async killSession() {},
      getSessionName(worktreeId: string, instanceId?: string) {
        return resolveSessionName(id as CLIToolType, worktreeId, instanceId);
      },
    };
  }
  return {
    CLIToolManager: { getInstance: () => ({ getTool: (id: string) => fakeTool(id) }) },
  };
});

vi.mock('@/lib/cli-tools/session-ownership', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/cli-tools/session-ownership')>()),
  checkSessionOwnership: vi.fn(async () => ({ verdict: 'absent' })),
}));
vi.mock('@/lib/cli-tools/base', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/cli-tools/base')>()),
  probeRunningSessionHookUrl: vi.fn(),
}));
vi.mock('@/app/api/worktrees/[id]/send/pane-shell', () => ({
  isPaneBackAtShell: vi.fn(async () => false),
}));
vi.mock('@/lib/session/send-user-message', async () => {
  const { resolveSessionName } = await import('@/lib/cli-tools/session-name');
  const { recordSendAttempt } = await import('@/lib/session/send-attempt-state');
  return {
    sendUserMessage: async (_db: unknown, params: SendParams) => {
      const at = new Date();
      params.inputBoundary?.beforeInput?.(at, 'input_start');
      params.onInputStart?.(at);
      world.sends.push({
        to: resolveSessionName(params.cliToolId as CLIToolType, params.worktreeId, params.instanceId),
        content: params.content,
      });
      params.onAttempt?.({ state: 'sent', reason: 'submitted' });
      recordSendAttempt(
        {
          worktreeId: params.worktreeId,
          cliToolId: params.cliToolId,
          instanceId: params.instanceId ?? params.cliToolId,
        },
        { state: 'sent', reason: 'submitted', content: params.content },
      );
      return {
        ok: true,
        message: {
          id: 'm-4863-sent',
          worktreeId: params.worktreeId,
          role: 'user',
          content: params.content,
          cliToolId: params.cliToolId,
          instanceId: params.instanceId ?? params.cliToolId,
        },
      };
    },
  };
});
vi.mock('@/lib/relay/relay-delivery', () => ({ evaluateRelayAfterSend: vi.fn() }));
vi.mock('@/lib/git/git-utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/git/git-utils')>()),
  getGitStatus: vi.fn(async () => {
    throw new Error('not a repository');
  }),
}));
vi.mock('@/lib/realtime/terminal-broadcast', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/realtime/terminal-broadcast')>()),
  broadcastSessionStatus: vi.fn(),
}));
vi.mock('@/lib/logger', () => {
  function makeLogger() {
    return {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
      withContext: () => makeLogger(),
    };
  }
  return { createLogger: () => makeLogger() };
});
vi.mock('@/lib/env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/env')>();
  return {
    ...actual,
    getEnv: () => ({
      CM_ROOT_DIR: process.cwd(),
      CM_PORT: 3000,
      CM_BIND: '127.0.0.1',
      CM_DB_PATH: envState.dbPath,
    }),
  };
});
vi.mock('@/lib/verification/env-snapshot', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/verification/env-snapshot')>();
  return {
    ...actual,
    loadEnvSnapshot: (...args: Parameters<typeof actual.loadEnvSnapshot>) => {
      if (readCount.active) readCount.baselines += 1;
      return actual.loadEnvSnapshot(...args);
    },
  };
});

declare module '@/lib/db/db-instance' {
  export function setMockDb(db: Database.Database | null): void;
}
vi.mock('@/lib/db/db-instance', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db/db-instance')>();
  let mockDb: Database.Database | null = null;
  return {
    ...actual,
    getDbInstance: () => {
      if (!mockDb) throw new Error('Mock database not initialized');
      return mockDb;
    },
    setMockDb: (db: Database.Database | null) => {
      mockDb = db;
    },
    closeDbInstance: () => {
      mockDb = null;
    },
  };
});

import { POST as sendRoute } from '@/app/api/worktrees/[id]/send/route';
import { runMigrations } from '@/lib/db/db-migrations';
import { upsertWorktree } from '@/lib/db';
import { createTask, getVerifiableTask, updateTaskStatus } from '@/lib/db/tasks-db';
import { loadEnvSnapshot, saveEnvSnapshot } from '@/lib/verification/env-snapshot';
import { clearSendAttempts, getLastSendAttempt } from '@/lib/session/send-attempt-state';
import { resetSessionLaunchFlightsForTest, runSessionLaunch } from '@/lib/session/session-launch-flight';
import {
  getLaunchRoleEvidence,
  resetLaunchRoleStateForTest,
  resolveLaunchRole,
  runWithLaunchRole,
  setLaunchRoleDatabaseForTest,
} from '@/lib/session/role-launch';
import { buildAgentLaunchCommandLine } from '@/lib/session/agent-session-lifecycle';
import { fixedEnvReader } from '@/lib/agent-roles/composition';
import {
  getRememberedOpencodeSession,
  rememberOpencodeSession,
  resetOpencodeSessionMemories,
} from '@/lib/session/opencode-session-store';
import { setAskVersionProbeForTest } from '@/lib/ask/ask-correlation';
import { relayServerBootId, resetRelayServerBootId } from '@/lib/relay/relay-boot';
import { createRelay } from '@/lib/db/relay-db';
import { resolveSessionName } from '@/lib/cli-tools/session-name';
import { resetInstanceInputLocks } from '@/lib/session/instance-input-lock';
import { resetLiveBriefClaimsForTest } from '@/lib/session/session-brief';
import { getSessionStartingMaxMs } from '@/config/session-starting-config';

function emptyProbe() {
  return { status: 'ok' as const, entries: [], reason: null };
}

function isTaskReadSql(sql: string): boolean {
  const normalized = sql.replace(/\s+/g, ' ').toLowerCase();
  return /\b(?:from|join)\s+"?tasks"?(?=\s|$|\b)/.test(normalized);
}

function baselineSnapshot(worktreeId: string): EnvSnapshot {
  return {
    version: 1,
    capturedAt: T0,
    worktreeId,
    probes: {
      listeners: emptyProbe(),
      'tmux-sessions': emptyProbe(),
      'home-entries': emptyProbe(),
      'commandmate-entries': emptyProbe(),
    },
  };
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface WorldContext {
  dir: string;
  worktreePath: string;
  db: Database.Database;
  releases: Array<() => void>;
  addRaw(raw: string, token: string): void;
  placeTask(task: TaskMaterial): void;
  takeSnapshot(): WriteSnapshot;
  normalizeValue(value: unknown): unknown;
  normalizeRecord(record: Record<string, unknown>): Record<string, unknown>;
  normalizeKey(key: string): string;
  normalizedTableDiff(before: WriteSnapshot, after: WriteSnapshot): DiffItem[];
  observe(
    response: Response,
    options: { target: TargetMaterial; mark: 'present' | 'absent'; before: WriteSnapshot; after: WriteSnapshot },
  ): Promise<Observation>;
}

async function simulateLaunchEvidence(
  ctx: WorldContext,
  target: { worktreeId: string; cliToolId: string; instanceId?: string },
): Promise<void> {
  const snapshot = await resolveLaunchRole(ctx.db, {
    worktreeId: target.worktreeId,
    cliToolId: target.cliToolId as CLIToolType,
    ...(target.instanceId !== undefined ? { instanceId: target.instanceId } : {}),
    worktreePath: ctx.worktreePath,
    readEnv: fixedEnvReader({}),
  });
  await runWithLaunchRole(snapshot, async () => {
    buildAgentLaunchCommandLine({
      target: {
        worktreeId: target.worktreeId,
        cliToolId: target.cliToolId as CLIToolType,
        ...(target.instanceId !== undefined ? { instanceId: target.instanceId } : {}),
      },
      executablePath: target.cliToolId,
      worktreePath: ctx.worktreePath,
    });
  });
}

async function withWorld<T>(fn: (ctx: WorldContext) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'send-extra-session-4863-'));
  const worktreePath = join(dir, 'wt');
  const codexHome = join(dir, 'codex');
  mkdirSync(worktreePath, { recursive: true });
  mkdirSync(codexHome, { recursive: true });
  mkdirSync(join(dir, 'other'), { recursive: true });
  const releases: Array<() => void> = [];
  let database: Database.Database | null = null;
  try {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.setSystemTime(T0);
    envState.dbPath = join(dir, 'cm.db');
    vi.stubEnv('CM_OPENCODE_SESSION_FILE', join(dir, 'opencode-sessions.json'));
    vi.stubEnv('CM_AGENT_HOOKS_INJECT', '0');
    vi.stubEnv('CM_AGENT_ROLE_ARTIFACTS_DIR', join(dir, 'data'));
    vi.stubEnv('CODEX_HOME', codexHome);

    clearSendAttempts();
    resetSessionLaunchFlightsForTest();
    resetInstanceInputLocks();
    resetLaunchRoleStateForTest();
    resetOpencodeSessionMemories();
    resetLiveBriefClaimsForTest();
    resetRelayServerBootId();
    setAskVersionProbeForTest(async (tool) => (tool === 'codex' ? '0.167.2 (codex)' : null));
    world.running.clear();
    world.starts.length = 0;
    world.sends.length = 0;
    world.isRunningHook = null;
    world.startSessionHook = null;
    readCount.active = false;
    readCount.tasks = 0;
    readCount.baselines = 0;

    const db = new Database(':memory:', {
      verbose: (message?: unknown) => {
        if (!readCount.active || typeof message !== 'string') return;
        if (isTaskReadSql(message)) readCount.tasks += 1;
      },
    });
    database = db;
    runMigrations(db);
    const { setMockDb } = (await import('@/lib/db/db-instance')) as unknown as {
      setMockDb: (db: Database.Database | null) => void;
    };
    setMockDb(db);
    setLaunchRoleDatabaseForTest(db);
    upsertWorktree(db, {
      id: WT,
      name: WT,
      path: worktreePath,
      repositoryPath: join(dir, 'root'),
      repositoryName: 'repo',
      cliToolId: 'codex',
    } as Worktree);
    db.prepare('UPDATE worktrees SET selected_agents = ? WHERE id = ?').run(JSON.stringify(['codex', 'claude']), WT);
    upsertWorktree(db, {
      id: OTHER_WT,
      name: OTHER_WT,
      path: join(dir, 'other'),
      repositoryPath: join(dir, 'root'),
      repositoryName: 'repo',
      cliToolId: 'claude',
    } as Worktree);

    const stringTokens = new Map<string, string>();
    const numberTokens = new Map<number, string>();
    for (const [msText, token] of Object.entries(NUM_TOKEN_BY_MS)) numberTokens.set(Number(msText), token);
    for (const [msText, token] of Object.entries(ISO_TOKEN_BY_MS)) {
      stringTokens.set(new Date(Number(msText)).toISOString(), token);
    }
    stringTokens.set(SENT_MESSAGE_ID, TOKEN.SENT);
    stringTokens.set(ASK_ID, TOKEN.ASK);
    stringTokens.set(OPENCODE_SESSION_ID, TOKEN.OPENCODE);
    stringTokens.set(relayServerBootId(), TOKEN.BOOT);

    const normalizeValue = (value: unknown): unknown => {
      if (typeof value === 'string') {
        let out = value;
        for (const [raw, token] of stringTokens) {
          if (raw !== '' && out.includes(raw)) out = out.split(raw).join(token);
        }
        if (UUID_PATTERN.test(out)) return TOKEN.UUID;
        return out;
      }
      if (typeof value === 'number') {
        const token = numberTokens.get(value);
        return token ?? value;
      }
      if (Array.isArray(value)) return value.map((entry) => normalizeValue(entry));
      if (typeof value === 'object' && value !== null) {
        const out: Record<string, unknown> = {};
        for (const [key, entry] of Object.entries(value)) out[key] = normalizeValue(entry);
        return out;
      }
      return value;
    };

    const normalizeKey = (key: string): string => {
      try {
        const parsed: unknown = JSON.parse(key);
        if (Array.isArray(parsed)) return JSON.stringify(parsed.map((entry) => normalizeValue(entry)));
      } catch {
        // A key that is not JSON is normalized as text below.
      }
      return String(normalizeValue(key));
    };

    const ctx: WorldContext = {
      dir,
      worktreePath,
      db,
      releases,
      addRaw(raw: string, token: string) {
        stringTokens.set(raw, token);
      },
      placeTask(task: TaskMaterial) {
        vi.setSystemTime(task.createdAt);
        const created = createTask(db, {
          worktreeId: task.worktreeId ?? WT,
          cliToolId: task.cliToolId,
          instanceId: task.instanceId,
          contract: CONTRACT,
          status: task.createdStatus ?? 'pending',
        });
        stringTokens.set(created.id, taskTokenForLabel(task.label));
        for (const step of task.steps) {
          vi.setSystemTime(step.at);
          updateTaskStatus(db, created.id, step.status);
        }
        if (task.baseline) {
          saveEnvSnapshot(created.id, baselineSnapshot(task.worktreeId ?? WT));
        }
      },
      takeSnapshot() {
        return takeWriteSnapshot(db, dir);
      },
      normalizeValue,
      normalizeRecord(record: Record<string, unknown>) {
        return normalizeValue(record) as Record<string, unknown>;
      },
      normalizeKey,
      normalizedTableDiff(before: WriteSnapshot, after: WriteSnapshot): DiffItem[] {
        const result: DiffItem[] = [];
        for (const item of diffWriteSnapshots(before, after)) {
          if (item.kind === 'row-added' || item.kind === 'row-removed') {
            result.push({
              kind: item.kind,
              table: item.table,
              key: normalizeKey(item.key),
              row: normalizeValue(item.row) as Record<string, unknown>,
            });
          } else if (item.kind === 'column') {
            result.push({
              kind: 'column',
              table: item.table,
              key: normalizeKey(item.key),
              column: item.column,
              before: normalizeValue(item.before),
              after: normalizeValue(item.after),
            });
          }
        }
        return result;
      },
      async observe(response, options) {
        const rawBody = (await response.json()) as Record<string, unknown>;
        const evidenceInstance =
          options.target.instanceId !== null && options.target.instanceId !== options.target.cliToolId
            ? options.target.instanceId
            : undefined;
        const evidence = getLaunchRoleEvidence({
          worktreeId: WT,
          cliToolId: options.target.cliToolId as CLIToolType,
          ...(evidenceInstance !== undefined ? { instanceId: evidenceInstance } : {}),
        });
        if (evidence) stringTokens.set(evidence.sessionGeneration, TOKEN.SESSION_GEN);
        const last = getLastSendAttempt({
          worktreeId: WT,
          cliToolId: options.target.cliToolId,
          instanceId: options.target.instanceId ?? options.target.cliToolId,
        });
        const remembered = getRememberedOpencodeSession({ worktreeId: WT, cliToolId: 'opencode' })?.sessionId ?? null;
        return {
          status: response.status,
          body: normalizeValue(rawBody) as Record<string, unknown>,
          starts: [...world.starts],
          sends: world.sends.map((entry) => ({ ...entry })),
          dbDiff: ctx.normalizedTableDiff(options.before, options.after),
          lastSend: last ? { state: String(last.state), reason: String(last.reason) } : null,
          rememberedOpencodeSession: remembered === null ? null : String(normalizeValue(remembered)),
          unmarkedReads:
            options.mark === 'present'
              ? null
              : { tasks: readCount.tasks, baselines: readCount.baselines },
        };
      },
    };
    return await fn(ctx);
  } finally {
    for (const release of releases) {
      try {
        release();
      } catch {
        // A release already called on the row is a no-op.
      }
    }
    resetSessionLaunchFlightsForTest();
    resetLaunchRoleStateForTest();
    resetOpencodeSessionMemories();
    clearSendAttempts();
    resetInstanceInputLocks();
    resetLiveBriefClaimsForTest();
    setAskVersionProbeForTest(null);
    resetRelayServerBootId();
    try {
      const { setMockDb } = (await import('@/lib/db/db-instance')) as unknown as {
        setMockDb: (db: Database.Database | null) => void;
      };
      setMockDb(null);
    } catch {
      // The mock database may already be gone after a setup failure.
    }
    if (database) database.close();
    envState.dbPath = '';
    vi.unstubAllEnvs();
    vi.useRealTimers();
    world.running.clear();
    world.starts.length = 0;
    world.sends.length = 0;
    world.isRunningHook = null;
    world.startSessionHook = null;
    readCount.active = false;
    readCount.tasks = 0;
    readCount.baselines = 0;
    rmSync(dir, { recursive: true, force: true });
  }
}

function requestBodyFor(
  target: TargetMaterial,
  extra: {
    model?: string;
    roleNone?: boolean;
    relayId?: string;
    ask?: boolean;
    opencodeNewConversation?: boolean;
  } = {},
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    content: REQUEST_TEXT,
    cliToolId: target.cliToolId,
  };
  if (target.instanceId !== null) body.instanceId = target.instanceId;
  if (extra.model !== undefined) body.model = extra.model;
  if (extra.roleNone) body.role = { state: 'none' };
  if (extra.relayId !== undefined) body.relayId = extra.relayId;
  if (extra.ask) body.ask = { id: ASK_ID, protocol: 1 };
  if (extra.opencodeNewConversation) body.newConversation = true;
  return body;
}

function postSend(body: Record<string, unknown>, mark: 'present' | 'absent'): Promise<Response> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (mark === 'present') headers['x-commandmate-refuse-extra-session'] = '1';
  const request = new Request(`http://localhost:3000/api/worktrees/${WT}/send`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  return sendRoute(request as unknown as NextRequest, {
    params: Promise.resolve({ id: WT }),
  }) as unknown as Promise<Response>;
}

async function flushTicks(count: number): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
}

async function waitUntil(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 1000 && !predicate(); i += 1) {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
  if (!predicate()) throw new Error('condition not reached');
}

function closeRunningTask(ctx: WorldContext, status: 'succeeded'): void {
  const row = ctx.db
    .prepare(`SELECT id FROM tasks WHERE worktree_id = ? AND status = 'running' ORDER BY created_at DESC LIMIT 1`)
    .get(WT) as { id: string } | undefined;
  if (!row) throw new Error('no running task to close');
  updateTaskStatus(ctx.db, row.id, status);
}

async function runSimpleCase(material: CrossMaterial): Promise<Observation> {
  return withWorld(async (ctx) => {
    for (const task of material.tasks) ctx.placeTask(task);
    const targetSession = resolveSessionName(
      material.target.cliToolId as CLIToolType,
      WT,
      material.target.instanceId ?? undefined,
    );
    if (material.target.initialRunning) world.running.add(targetSession);
    vi.setSystemTime(REQUEST_AT);
    const before = ctx.takeSnapshot();
    readCount.tasks = 0;
    readCount.baselines = 0;
    readCount.active = material.mark === 'absent';
    let response: Response | null = null;
    try {
      response = await postSend(requestBodyFor(material.target), material.mark);
    } finally {
      readCount.active = false;
    }
    if (!response) throw new Error('the route answered nothing');
    const after = ctx.takeSnapshot();
    return ctx.observe(response, { target: material.target, mark: material.mark, before, after });
  });
}

async function runNamedCase(row: NamedRow): Promise<Observation> {
  return withWorld(async (ctx) => {
    const targetSession = resolveSessionName(
      row.target.cliToolId as CLIToolType,
      WT,
      row.target.instanceId ?? undefined,
    );
    if (row.target.initialRunning) world.running.add(targetSession);
    for (const task of row.tasks) ctx.placeTask(task);
    if (row.kind === 'older-updated-last') {
      const rows = ctx.db
        .prepare('SELECT instance_id, status, created_at, started_at, updated_at FROM tasks ORDER BY created_at ASC')
        .all();
      expect(rows).toEqual([
        { instance_id: 'codex-2', status: 'running', created_at: T0, started_at: T4, updated_at: T4 },
        { instance_id: 'codex-3', status: 'running', created_at: T2, started_at: T3, updated_at: T3 },
      ]);
    }
    const toolName =
      row.target.cliToolId === 'claude'
        ? 'Claude Code'
        : row.target.cliToolId === 'codex'
          ? 'Codex CLI'
          : row.target.cliToolId === 'opencode'
            ? 'OpenCode'
            : row.target.cliToolId;

    let relayId: string | undefined;
    if (row.relay) {
      vi.setSystemTime(REQUEST_AT);
      const relay = createRelay(ctx.db, {
        from: { worktreeId: OTHER_WT, instanceId: 'claude' },
        to: { worktreeId: WT, instanceId: row.target.instanceId ?? row.target.cliToolId },
        hops: 1,
        expiresAt: REQUEST_AT + 600_000,
        now: REQUEST_AT,
        bindMode: 'bound',
      });
      relayId = relay.id;
      ctx.addRaw(relay.id, TOKEN.RELAY);
    }
    if (row.rememberOpencodeBefore) {
      vi.setSystemTime(REQUEST_AT);
      rememberOpencodeSession(
        { worktreeId: WT, cliToolId: 'opencode' },
        { sessionId: OPENCODE_SESSION_ID, worktreePath: ctx.worktreePath },
      );
    }

    let releaseFlight: (() => void) | null = null;
    let flightPromise: Promise<void> | null = null;
    let duringFlightStarted = false;

    if (row.kind === 'role-flight-finishes-stopped') {
      let readyResolve!: () => void;
      const ready = new Promise<void>((resolve) => {
        readyResolve = resolve;
      });
      let release!: () => void;
      flightPromise = runSessionLaunch(
        targetSession,
        toolName,
        async () => {
          readyResolve();
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        },
        { cliToolId: row.target.cliToolId as CLIToolType },
      );
      await ready;
      const releaseFn = () => release();
      releaseFlight = releaseFn;
      ctx.releases.push(releaseFn);
    }
    if (row.kind === 'role-flight-finishes-running') {
      let readyResolve!: () => void;
      const ready = new Promise<void>((resolve) => {
        readyResolve = resolve;
      });
      let release!: () => void;
      flightPromise = runSessionLaunch(
        targetSession,
        toolName,
        async () => {
          await simulateLaunchEvidence(ctx, {
            worktreeId: WT,
            cliToolId: row.target.cliToolId,
          });
          readyResolve();
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        },
        { cliToolId: row.target.cliToolId as CLIToolType },
      );
      await ready;
      const releaseFn = () => release();
      releaseFlight = releaseFn;
      ctx.releases.push(releaseFn);
    } else if (row.kind === 'role-flight-timeout') {
      let release!: () => void;
      flightPromise = runSessionLaunch(
        targetSession,
        toolName,
        () =>
          new Promise<void>((resolve) => {
            release = resolve;
          }),
        { cliToolId: row.target.cliToolId as CLIToolType },
      );
      const releaseFn = () => release();
      releaseFlight = releaseFn;
      ctx.releases.push(releaseFn);
    }

    if (row.kind === 'no-role-flight-task-closes-stopped') {
      world.isRunningHook = (session) => {
        if (session !== targetSession) return undefined;
        if (!duringFlightStarted) {
          duringFlightStarted = true;
          let release!: () => void;
          flightPromise = runSessionLaunch(
            session,
            toolName,
            () =>
              new Promise<void>((resolve) => {
                release = resolve;
              }),
            { cliToolId: row.target.cliToolId as CLIToolType },
          );
          const releaseFn = () => release();
          releaseFlight = releaseFn;
          ctx.releases.push(releaseFn);
          return false;
        }
        return undefined;
      };
    }
    if (row.kind === 'no-role-flight-timeout') {
      world.isRunningHook = (session) => {
        if (session !== targetSession) return undefined;
        if (!duringFlightStarted) {
          duringFlightStarted = true;
          let release!: () => void;
          flightPromise = runSessionLaunch(
            session,
            toolName,
            () =>
              new Promise<void>((resolve) => {
                release = resolve;
              }),
            { cliToolId: row.target.cliToolId as CLIToolType },
          );
          const releaseFn = () => release();
          releaseFlight = releaseFn;
          ctx.releases.push(releaseFn);
          return false;
        }
        return undefined;
      };
    }
    if (row.kind === 'role-task-opens-late') {
      let opened = false;
      world.isRunningHook = (session) => {
        if (session !== targetSession) return undefined;
        if (!opened && row.lateTask) {
          opened = true;
          ctx.placeTask(row.lateTask);
          vi.setSystemTime(REQUEST_AT);
        }
        return false;
      };
    } else if (row.kind === 'role-running-then-stops') {
      let calls = 0;
      world.isRunningHook = (session) => {
        if (session !== targetSession) return undefined;
        calls += 1;
        return calls === 1;
      };
    } else if (
      row.kind === 'no-role-flight-finishes-running' ||
      row.kind === 'no-role-flight-finishes-stopped' ||
      row.kind === 'claude-model-flight-finishes-running'
    ) {
      world.isRunningHook = (session) => {
        if (session !== targetSession) return undefined;
        if (!duringFlightStarted) {
          duringFlightStarted = true;
          let release!: () => void;
          flightPromise = runSessionLaunch(
            session,
            toolName,
            () =>
              new Promise<void>((resolve) => {
                release = resolve;
              }),
            { cliToolId: row.target.cliToolId as CLIToolType },
          );
          const releaseFn = () => release();
          releaseFlight = releaseFn;
          ctx.releases.push(releaseFn);
          return false;
        }
        return undefined;
      };
    } else if (row.kind === 'role-no-task-stopped') {
      world.startSessionHook = async (target) => {
        await simulateLaunchEvidence(ctx, target);
      };
    }

    vi.setSystemTime(REQUEST_AT);
    const body = requestBodyFor(row.target, {
      model: row.model,
      roleNone: row.roleNone === true,
      relayId,
      ask: row.ask === true,
      opencodeNewConversation: row.opencodeNewConversation === true,
    });
    if (row.kind === 'ask-unreserved-slash-refused') body.content = '/review';
    const before = ctx.takeSnapshot();
    readCount.tasks = 0;
    readCount.baselines = 0;
    readCount.active = row.mark === 'absent';
    let response: Response | null = null;
    try {
      const responsePromise = postSend(body, row.mark);
      if (row.kind === 'no-role-flight-task-closes-stopped') {
        await waitUntil(() => duringFlightStarted);
        await flushTicks(5);
        closeRunningTask(ctx, 'succeeded');
        releaseFlight?.();
        if (flightPromise) await flightPromise;
        response = await responsePromise;
      }
      if (row.kind === 'no-role-flight-timeout') {
        await waitUntil(() => duringFlightStarted);
        await flushTicks(5);
        await vi.advanceTimersByTimeAsync(getSessionStartingMaxMs('codex') + 1);
        response = await responsePromise;
        releaseFlight?.();
        if (flightPromise) await flightPromise;
      }
      if (row.kind === 'role-flight-finishes-stopped') {
        await flushTicks(5);
        releaseFlight?.();
        if (flightPromise) await flightPromise;
        response = await responsePromise;
      }
      if (row.kind === 'role-flight-finishes-running') {
        await flushTicks(5);
        if (row.target.finalRunning) world.running.add(targetSession);
        releaseFlight?.();
        if (flightPromise) await flightPromise;
        response = await responsePromise;
      } else if (row.kind === 'role-flight-timeout') {
        await flushTicks(5);
        await vi.advanceTimersByTimeAsync(getSessionStartingMaxMs('codex') + 1);
        response = await responsePromise;
        releaseFlight?.();
        if (flightPromise) await flightPromise;
      } else if (
        row.kind === 'no-role-flight-finishes-running' ||
        row.kind === 'no-role-flight-finishes-stopped' ||
        row.kind === 'claude-model-flight-finishes-running'
      ) {
        await waitUntil(() => duringFlightStarted);
        if (row.target.finalRunning) world.running.add(targetSession);
        releaseFlight?.();
        if (flightPromise) await flightPromise;
        response = await responsePromise;
      } else {
        response = await responsePromise;
      }
    } finally {
      readCount.active = false;
    }
    if (!response) throw new Error(`the route answered nothing for kind ${row.kind}`);
    const after = ctx.takeSnapshot();
    return ctx.observe(response, { target: row.target, mark: row.mark, before, after });
  });
}

afterEach(() => {
  resetSessionLaunchFlightsForTest();
  resetLaunchRoleStateForTest();
  resetOpencodeSessionMemories();
  clearSendAttempts();
  resetInstanceInputLocks();
  resetLiveBriefClaimsForTest();
  setAskVersionProbeForTest(null);
  resetRelayServerBootId();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  world.running.clear();
  world.starts.length = 0;
  world.sends.length = 0;
  world.isRunningHook = null;
  world.startSessionHook = null;
});

const statusCrossBase: Omit<TableSpec<Observation>, 'oracle' | 'run'> = {
  name: 'POST /send: extra-session refusal across task status, destination, mark and baseline (Issue #4863)',
  axes: {
    status: { values: STATUS_AXIS, neutral: STATUS_NEUTRAL, alike: STATUS_ALIKE },
    target: { values: DEST_AXIS, neutral: DEST_NEUTRAL },
    mark: { values: MARK_AXIS, neutral: MARK_NEUTRAL },
    baseline: { values: BASELINE_AXIS, neutral: BASELINE_NEUTRAL },
  },
  exclude: [
    {
      when: (row) => row.status === 'task-none' && row.baseline === 'present',
      reason: 'no task exists to own an env-clean baseline',
    },
  ],
};
const statusCrossRun = async (row: Record<string, unknown>): Promise<Observation> =>
  runSimpleCase(statusCrossMaterial(row));
const statusCrossSpec: TableSpec<Observation> = {
  ...statusCrossBase,
  oracle: expectedStatusCrossObservation,
  run: statusCrossRun,
};
const statusCrossBuilt = buildTable(statusCrossSpec);
const statusCrossRegister: TableRegister = {
  describe: VITEST_REGISTER.describe,
  it: (name, body) => {
    const index = statusCrossBuilt.names.indexOf(name);
    const title = index >= 0 ? `${name} ${statusCrossMarker(statusCrossBuilt.rows[index])}` : name;
    VITEST_REGISTER.it(title, body);
  },
};
defineTableTest<Observation>(
  {
    ...statusCrossBase,
    oracle: expectedStatusCrossObservation,
    run: statusCrossRun,
  },
  statusCrossRegister,
);

const nameCrossBase: Omit<TableSpec<Observation>, 'oracle' | 'run'> = {
  name: 'POST /send: extra-session refusal across task instance and destination (Issue #4863)',
  axes: {
    taskInstance: { values: NAME_TASK_INSTANCE_AXIS, neutral: NAME_TASK_INSTANCE_NEUTRAL },
    target: { values: NAME_DEST_AXIS, neutral: NAME_DEST_NEUTRAL },
  },
};
const nameCrossRun = async (row: Record<string, unknown>): Promise<Observation> =>
  runSimpleCase(nameCrossMaterial(row));
const nameCrossSpec: TableSpec<Observation> = {
  ...nameCrossBase,
  oracle: expectedNameCrossObservation,
  run: nameCrossRun,
};
const nameCrossBuilt = buildTable(nameCrossSpec);
const nameCrossRegister: TableRegister = {
  describe: VITEST_REGISTER.describe,
  it: (name, body) => {
    const index = nameCrossBuilt.names.indexOf(name);
    const title = index >= 0 ? `${name} ${nameCrossMarker(nameCrossBuilt.rows[index])}` : name;
    VITEST_REGISTER.it(title, body);
  },
};
defineTableTest<Observation>(
  {
    ...nameCrossBase,
    oracle: expectedNameCrossObservation,
    run: nameCrossRun,
  },
  nameCrossRegister,
);

describe('POST /send: read counting control (Issue #4863)', () => {
  it('the read counter sees a task read and a baseline read [対照]', async () => {
    const counts = await withWorld(async (ctx) => {
      readCount.tasks = 0;
      readCount.baselines = 0;
      readCount.active = true;
      try {
        getVerifiableTask(ctx.db, WT);
        loadEnvSnapshot('none');
        return { tasks: readCount.tasks, baselines: readCount.baselines };
      } finally {
        readCount.active = false;
      }
    });
    expect(counts).toEqual({ tasks: 1, baselines: 1 });
  });
});

describe('POST /send: tasks across sessions and scope (Issue #4863)', () => {
  for (const row of MULTI_TASK_ROWS) {
    it(`${row.name} ${row.marker}`, async () => {
      const actual = await runNamedCase(row);
      expect(actual).toStrictEqual(expectedNamedObservation(row));
    });
  }
});

describe('POST /send: when the extra-session check happens (Issue #4863)', () => {
  for (const row of JUDGEMENT_ROWS) {
    it(`${row.name} ${row.marker}`, async () => {
      const actual = await runNamedCase(row);
      expect(actual).toStrictEqual(expectedNamedObservation(row));
    });
  }
});

describe('POST /send: cleanup after an extra-session refusal (Issue #4863)', () => {
  for (const row of CLEANUP_ROWS) {
    it(`${row.name} ${row.marker}`, async () => {
      const actual = await runNamedCase(row);
      expect(actual).toStrictEqual(expectedNamedObservation(row));
    });
  }
});
