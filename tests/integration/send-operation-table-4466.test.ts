/**
 * Issue #4466 PR0: the table of one send operation — the vessel of `docs/design/send-atomic-4466.md`
 * (第 3.2 版) §6.1 (rows generated from its axes) and §4.3 (the hooks). Tests only; `src/` unchanged.
 * Observed everywhere the same way (§6.1): every table, and what an operation does outside.
 *  (i)   The new route `POST /api/worktrees/:id/send-operation`, one row per generated case
 *        (`tests/helpers/send-operation-table-4466/table.ts`: the axes, the reduction, and what no row
 *        expects — U4 / U5 / U7 and the values the design does not give). `it.fails` — `// #4466 PR1b` —
 *        that fails only because the route is not there; the expectations themselves are pinned green.
 *  (ii)  The CLI on K1 / K2 (§1): today's defect pinned green, and the design's outcome as `it.fails`
 *        that fails only by that defect — both `// #4466 PR2`.
 *  (iii) What already holds, green: C3b (exit 31), §6.2's control (exit 99 without proof), today's
 *        refusals leave nothing, the negative controls, the fixtures.
 * Not observed: the antigravity notice's mark (`antigravity-notice.json`); in or outside I1 is undecided (PM).
 * In-process against the real route modules: an in-memory database per test, fake CLI tools (no agy,
 * no `~/.gemini`; PATH = an empty `bin` and git's; HOME = the test's), no tmux, a recording fake
 * WebSocket, no server. Every directory is under os.tmpdir() and removed in afterEach / afterAll.
 *
 * @vitest-environment node
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import { execFileSync } from 'child_process';
import { NextRequest } from 'next/server';
import { runMigrations } from '@/lib/db/db-migrations';
import { getAgentInstances, setAgentInstances } from '@/lib/db/agent-instances-db';
import { upsertWorktree } from '@/lib/db';
import { createRepository } from '@/lib/db/db-repository';
import { createAgentRole, getInstanceRoleState, setInstanceRoleState } from '@/lib/db/agent-roles-db';
import { getMemSettings, saveMemSettings, MEM_OPEN_LIMITS } from '@/lib/db/mem-db';
import { computeRosterRevision } from '@/lib/agent-roles/management';
import { MEM_EXIT_BY_CODE } from '@/types/mem';
import { RoleExitCode, SendTargetExitCode, ToolPolicyExitCode } from '@/cli/types';
import { resetSessionLaunchFlightsForTest } from '@/lib/session/session-launch-flight';
import { resetLaunchRoleStateForTest, resolveLaunchRole, runWithLaunchRole, setLaunchRoleDatabaseForTest } from '@/lib/session/role-launch';
import { beginAgentSession, buildAgentLaunchCommandLine } from '@/lib/session/agent-session-lifecycle';
import { fixedEnvReader } from '@/lib/agent-roles/composition';
import { noteInputStart, resetInstanceInputLocks } from '@/lib/session/instance-input-lock';
import { MAX_AGENT_INSTANCES } from '@/lib/cli-tools/types';
import type { AgentInstance, CLIToolType } from '@/lib/cli-tools/types';
import type { Worktree } from '@/types/models';
import { FIXTURE, FIXTURE_ROSTER, GIT_PATH, fillerRows, gitInit, isolatedGitEnv, seedRosterNeighbours } from '../helpers/send-operation-table-4466/fixture';
import { BASE_OPS, EXIT, MEM_EXIT, ORIGINS, ROSTER_LIMIT_REFUSAL, sendOperationBody, sendOperationRows, type Expected, type TableRow, type Tool } from '../helpers/send-operation-table-4466/table';
import { OBSERVED_TABLES, diffSnapshots, summarizeChanges, takeSnapshot, withoutOwnChanges, type Change, type OperationSnapshot } from '../helpers/send-operation-table-4466/observe';
import { SEND_OPERATION_HOOK_POINTS, SendOperationStop, clearSendOperationHooks, firedSendOperationHooks, runSendOperationHook, setSendOperationHook, stoppedSendOperationHooks } from '../helpers/send-operation-table-4466/hooks';
import { SEND_OPERATION_ROUTE_FILE, SEND_OPERATION_ROUTE_MISSING, freePort, loadSendOperationRoute, loadSendOperationRouteIfPresent, runCli, type CliResult, type RouteHandler } from '../helpers/send-operation-table-4466/harness';

/** What the fakes recorded: keys, launches, broadcasts, pollers. */
const record = vi.hoisted(() => ({
  running: new Set<string>(), typed: [] as string[], launched: [] as string[], broadcasts: [] as string[], pollers: [] as string[],
  onStart: null as null | ((tool: string, instanceId: string | undefined) => Promise<void>),
}));

/** A fake tool: no tmux, no binary; it records what it is asked to do. */
const fakeToolClass = vi.hoisted(() => (tool: string, name: string, command: string) => class {
  id = tool; name = name; command = command;
  async isInstalled() { return true; }
  async isRunning(_id: string, instanceId?: string) { return record.running.has(`${tool}:${instanceId ?? tool}`); }
  async startSession(_id: string, _worktreePath: string, instanceId?: string) {
    await record.onStart?.(tool, instanceId);
    record.launched.push(`${tool}:${instanceId ?? tool}`);
    record.running.add(`${tool}:${instanceId ?? tool}`);
  }
  async sendMessage(_id: string, message: string, instanceId?: string) {
    noteInputStart();
    record.typed.push(`${tool}:${instanceId ?? tool}:${message.slice(0, 40)}`);
  }
  async killSession(_id: string, instanceId?: string) { record.running.delete(`${tool}:${instanceId ?? tool}`); }
  getSessionName(id: string, instanceId?: string) { return `mcbd-${tool}-${id}-${instanceId ?? tool}`; }
});

vi.mock('@/lib/cli-tools/codex', () => ({ CodexTool: fakeToolClass('codex', 'Codex CLI', 'codex') }));
vi.mock('@/lib/cli-tools/antigravity', () => ({ AntigravityTool: fakeToolClass('antigravity', 'Antigravity', 'agy') }));
vi.mock('@/lib/cli-tools/claude', () => ({ ClaudeTool: fakeToolClass('claude', 'Claude Code', 'claude') }));
vi.mock('@/lib/cli-tools/session-ownership', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/cli-tools/session-ownership')>()), checkSessionOwnership: vi.fn(async () => ({ verdict: 'absent' })) }));
vi.mock('@/lib/cli-tools/worktree-session-ownership', () => ({ checkWorktreeSessionOwnership: vi.fn(async () => ({ verdict: 'owned', sessionPath: '/wt' })) }));
vi.mock('@/app/api/worktrees/[id]/send/pane-shell', () => ({ isPaneBackAtShell: vi.fn(async () => false) }));
vi.mock('@/lib/session/prompt-waiting-guard', () => ({ isPromptWaiting: vi.fn(async () => ({ waiting: false })), promptWaitingMessage: vi.fn(() => 'prompt waiting') }));
vi.mock('@/lib/session/cli-session', () => ({ captureSessionOutputFresh: vi.fn(async () => '') }));
vi.mock('@/lib/polling/response-poller', () => ({ startPolling: vi.fn((worktreeId: string, cliToolId: string) => void record.pollers.push(`start:response:${worktreeId}/${cliToolId}`)), getActivePollers: vi.fn(() => []) }));
vi.mock('@/lib/assistant-response-saver', () => ({ savePendingAssistantResponse: vi.fn() }));
vi.mock('@/lib/ws-server', () => ({
  broadcast: vi.fn((room: string) => void record.broadcasts.push(`broadcast:${room}`)),
  broadcastMessage: vi.fn((type: string) => void record.broadcasts.push(`message:${type}`)),
  cleanupRooms: vi.fn(),
}));
vi.mock('@/lib/session-cleanup', () => ({ cleanupMultipleWorktrees: vi.fn(async () => ({ results: [], warnings: [] })), createOwnedSessionKiller: vi.fn(() => vi.fn(async () => false)) }));
vi.mock('@/lib/git/git-utils', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/git/git-utils')>()), getGitStatus: vi.fn(async () => Promise.reject(new Error('not a repository'))) }));
vi.mock('@/lib/realtime/terminal-broadcast', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/realtime/terminal-broadcast')>()), broadcastSessionStatus: vi.fn((worktreeId: string) => void record.broadcasts.push(`session-status:${worktreeId}`)) }));
vi.mock('@/lib/db/db-instance', () => {
  const holder: { db: Database.Database | null } = { db: null };
  return {
    getDbInstance: () => holder.db ?? (() => { throw new Error('Mock database not initialized'); })(),
    setMockDb: (value: Database.Database | null) => void (holder.db = value),
  };
});
vi.mock('@/lib/polling/auto-yes-manager', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/polling/auto-yes-manager')>()),
  startAutoYesPolling: vi.fn((worktreeId: string, cliToolId: string, instanceId?: string) => (record.pollers.push(`start:auto-yes:${worktreeId}/${cliToolId}/${instanceId ?? cliToolId}`), { started: true })),
  stopAutoYesPolling: vi.fn((worktreeId: string, cliToolId?: string, instanceId?: string) => void record.pollers.push(`stop:auto-yes:${worktreeId}/${cliToolId ?? ''}/${instanceId ?? ''}`)),
  stopAutoYesPollingByWorktree: vi.fn((worktreeId: string) => void record.pollers.push(`stop:auto-yes:${worktreeId}/*`)),
}));
vi.mock('@/lib/hooks/pending-decision-recheck', () => ({ recheckPendingDecisions: vi.fn(async () => ({ reason: 'test', examined: 0, delivered: 0, skipped: 0 })) }));
/** §6.1 「端の解決の失敗」: a roster read that throws for one instance id (the #4496 fault), and how often it hit. */
const rosterFault = vi.hoisted(() => ({ instanceId: null as string | null, hits: 0 }));
vi.mock('@/lib/db/agent-instances-db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db/agent-instances-db')>();
  return {
    ...actual,
    getAgentInstance: (...args: Parameters<typeof actual.getAgentInstance>) => {
      if (rosterFault.instanceId !== null && args[2] === rosterFault.instanceId) {
        rosterFault.hits += 1;
        throw new Error('roster unreadable (injected)');
      }
      return actual.getAgentInstance(...args);
    },
  };
});

import * as instanceRolesRoute from '@/app/api/worktrees/[id]/instances/roles/route';
import * as sendRoute from '@/app/api/worktrees/[id]/send/route';
import * as tasksRoute from '@/app/api/worktrees/[id]/tasks/route';
import * as taskRoute from '@/app/api/tasks/[taskId]/route';
import * as resolveTargetRoute from '@/app/api/worktrees/[id]/resolve-target/route';
import * as autoYesRoute from '@/app/api/worktrees/[id]/auto-yes/route';
import * as toolPolicyRoute from '@/app/api/worktrees/[id]/tool-policy/route';
import * as memItemsRoute from '@/app/api/worktrees/[id]/mem/items/route';
import * as rolesRoute from '@/app/api/roles/route';
import * as roleRoute from '@/app/api/roles/[id]/route';
import * as worktreeRoute from '@/app/api/worktrees/[id]/route';
import * as relaysRoute from '@/app/api/relays/route';
import * as relayCancelRoute from '@/app/api/relays/[relayId]/cancel/route';
import { beginAutoYesShutdown, clearAllAutoYesStates, getAutoYesStateCompositeKeys, peekAutoYesState, resetAutoYesShutdownForTesting, setAutoYesEnabled } from '@/lib/auto-yes-state';
import { resolveEnvSnapshotDir } from '@/lib/verification/env-snapshot';
import { createSendCommand } from '@/cli/commands/send';

const WT = FIXTURE.worktreeId;
const OPERATION = `POST /api/worktrees/${WT}/send-operation`;
/** A contract that runs the env-clean gate, so `POST /tasks` writes an env baseline (that observation's control). */
const ENV_CONTRACT_PATH = '.commandmate/tasks/env.yaml';
const ENV_CONTRACT = `${FIXTURE.contract}verify:\n  gates:\n    - env-clean\n`;
const VERIFY_YAML = 'version: 1\ngates:\n  - id: noop\n    command: "true"\n    timeoutSec: 10\n';
/** The capability list of a server with the new route (§4.6). */
const NEW_CAPABILITIES = ['resolve-session-target', 'send-operation-v1'];

// ---------------------------------------------------------------------------
// The world: one git worktree (and a second holding a reply-to end), templates built once
// ---------------------------------------------------------------------------

type TemplateKind = 'base' | 'mem-on' | 'mem-off' | 'mem-limit';
const templates = new Map<TemplateKind, Buffer>();
let [sharedDir, dir, db]: [string | undefined, string | undefined, Database.Database | undefined] = [undefined, undefined, undefined];
let [worktreePath, roleId, repositoryId, port]: [string, string, string, number] = ['', '', '', 0];
let worktreeFilesAtStart: string[];
/** Runs right after a route answered the CLI: a change between two of today's requests. */
let afterRoute: ((request: string) => void) | null;
/** Answers a request instead of the route (§6.2's control of a 409 without proof). */
let answerInstead: ((request: string) => Response | null) | null;
let stdinTTY: PropertyDescriptor | undefined;
/** What the test itself changed during an operation (an interrupt's input), taken out of its result. */
let ownChanges: Change[];

const liveDb = (): Database.Database => db ?? (() => { throw new Error('no database for this test'); })();
const listFiles = (root: string): string[] =>
  fs.readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((entry) => !entry.startsWith('.git')).sort();

const setMockDb = async (value: Database.Database | null): Promise<void> =>
  ((await import('@/lib/db/db-instance')) as unknown as { setMockDb: (v: Database.Database | null) => void }).setMockDb(value);

function setMemMode(build: Database.Database, mode: 'on' | 'off'): void {
  const current = getMemSettings(build, repositoryId);
  saveMemSettings(build, repositoryId, { version: current.version, features: current.features, rules: [{ match: 'glob', pattern: '**', mode }] });
}

async function postMemItem(text: string): Promise<{ status: number; payload: Record<string, unknown> }> {
  const body = JSON.stringify({ instanceId: FIXTURE.replyTo, kind: 'waiting', text, closeWhen: 'at:2099-01-01T00:00:00Z' });
  const response = await memItemsRoute.POST(new NextRequest(`http://localhost/api/worktrees/${WT}/mem/items`, { method: 'POST', headers: { 'content-type': 'application/json' }, body }), { params: Promise.resolve({ id: WT }) });
  return { status: response.status, payload: (await response.json().catch(() => ({}))) as Record<string, unknown> };
}

beforeAll(async () => {
  port = await freePort();
  sharedDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cm-send-operation-4466-shared-')));
  worktreePath = path.join(sharedDir, 'wt');
  fs.mkdirSync(path.join(worktreePath, '.commandmate', 'tasks'), { recursive: true });
  fs.mkdirSync(path.join(sharedDir, 'wt-r'));
  gitInit(worktreePath);
  for (const [file, text] of [[FIXTURE.contractPath, FIXTURE.contract], [ENV_CONTRACT_PATH, ENV_CONTRACT], ['.commandmate/verify.yaml', VERIFY_YAML]]) fs.writeFileSync(path.join(worktreePath, file), text);
  worktreeFilesAtStart = listFiles(worktreePath);

  const build = new Database(':memory:');
  try {
    runMigrations(build);
    const worktree = (id: string, where: string, cliToolId: string) =>
      upsertWorktree(build, { id, name: id, path: where, repositoryPath: worktreePath, repositoryName: 'repo', cliToolId } as Worktree);
    worktree(WT, worktreePath, 'codex');
    worktree(FIXTURE.replyWorktreeId, path.join(sharedDir, 'wt-r'), 'claude');
    build.prepare('UPDATE worktrees SET selected_agents = ? WHERE id = ?').run(JSON.stringify(['codex', 'antigravity', 'claude']), WT);
    setAgentInstances(build, WT, FIXTURE_ROSTER.map((row) => ({ ...row })) as AgentInstance[]);
    setAgentInstances(build, FIXTURE.replyWorktreeId, [{ id: FIXTURE.replyTo, cliTool: 'claude', alias: 'Review', order: 0 }] as AgentInstance[]);
    repositoryId = createRepository(build, { name: 'repo', path: worktreePath, cloneSource: 'local' }).id;
    roleId = createAgentRole(build, { name: FIXTURE.roleName, body: 'REVIEW' }).id;
    seedRosterNeighbours(build);
    templates.set('base', build.serialize());
    for (const mode of ['off', 'on'] as const) {
      setMemMode(build, mode);
      templates.set(`mem-${mode}`, build.serialize());
    }
    // At the limit: `MEM_OPEN_LIMITS.waiting.max` open waiting items on the branch, written by mem itself.
    await setMockDb(build);
    for (let index = 0; index < (MEM_OPEN_LIMITS.waiting.max ?? 0); index += 1) {
      const written = await postMemItem(`filler ${index}`);
      if (written.status !== 201) throw new Error(`mem filler ${index}: ${written.status} ${JSON.stringify(written.payload)}`);
    }
    templates.set('mem-limit', build.serialize());
  } finally {
    await setMockDb(null);
    build.close();
  }
});

beforeEach(async () => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cm-send-operation-4466-')));
  for (const sub of ['home', 'bin', 'codex']) fs.mkdirSync(path.join(dir, sub));
  await loadTemplate('base');
  resetInstanceInputLocks();
  resetWorld();
  record.running.clear();
  Object.assign(record, { typed: [], launched: [], broadcasts: [], pollers: [], onStart: null });
  Object.assign(rosterFault, { instanceId: null, hits: 0 });
  [afterRoute, answerInstead, ownChanges] = [null, null, []];
  stdinTTY = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  // No agy / claude / codex on PATH (git only, for mem), no real HOME: no agy, no ~/.gemini is reachable.
  const env: Record<string, string> = {
    PATH: `${path.join(dir, 'bin')}:${GIT_PATH}`, HOME: path.join(dir, 'home'), CM_ANTIGRAVITY_NOTICE_DIR: path.join(dir, 'notice'),
    CM_AGENT_HOOKS_INJECT: '0', CM_AGENT_ROLE_ARTIFACTS_DIR: path.join(dir, 'data'), CM_AGENT_ROLE_ANTIGRAVITY_AGENTS_DIR: path.join(dir, 'agy-agents'),
    CODEX_HOME: path.join(dir, 'codex'), CM_PORT: String(port), CM_ANTIGRAVITY_USAGE: '',
    // The default caller is a session (the CLI's `session` origin); asOrigin() changes it.
    CM_AGENT_TOOL: 'codex',
  };
  for (const name of ['TMUX', 'CLAUDECODE', 'CM_RUN_ORIGIN', 'CM_WORKTREE_ID', 'CM_AGENT_WORKTREE_ID', 'CM_INSTANCE_ID', 'CM_AGENT_INSTANCE_ID', 'CM_CLI_TOOL']) env[name] = '';
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  vi.stubGlobal('fetch', dispatch);
});

afterEach(async () => {
  if (stdinTTY) Object.defineProperty(process.stdin, 'isTTY', stdinTTY);
  else delete (process.stdin as { isTTY?: boolean }).isTTY;
  resetWorld();
  resetLaunchRoleStateForTest();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await setMockDb(null);
  db?.close();
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
  [db, dir] = [undefined, undefined];
});

function resetWorld(): void {
  resetSessionLaunchFlightsForTest();
  clearSendOperationHooks();
  clearAllAutoYesStates();
  resetAutoYesShutdownForTesting();
}

afterAll(() => {
  // Also when a setup failed half-way.
  db?.close();
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
  if (sharedDir) fs.rmSync(sharedDir, { recursive: true, force: true });
  templates.clear();
});

async function loadTemplate(kind: TemplateKind): Promise<void> {
  db?.close();
  db = new Database(templates.get(kind));
  await setMockDb(db);
  setLaunchRoleDatabaseForTest(db);
}

// ---------------------------------------------------------------------------
// Driving
// ---------------------------------------------------------------------------

const ROUTES: Array<[RegExp, Record<string, unknown>, string]> = [
  [/^\/api\/roles$/, rolesRoute, ''],
  [/^\/api\/relays$/, relaysRoute, ''],
  [/^\/api\/roles\/([^/]+)$/, roleRoute, 'id'],
  [/^\/api\/relays\/([^/]+)\/cancel$/, relayCancelRoute, 'relayId'],
  [/^\/api\/tasks\/([^/]+)$/, taskRoute, 'taskId'],
  [/^\/api\/worktrees\/([^/]+)\/instances\/roles$/, instanceRolesRoute, 'id'],
  [/^\/api\/worktrees\/([^/]+)\/send$/, sendRoute, 'id'],
  [/^\/api\/worktrees\/([^/]+)\/tasks$/, tasksRoute, 'id'],
  [/^\/api\/worktrees\/([^/]+)\/resolve-target$/, resolveTargetRoute, 'id'],
  [/^\/api\/worktrees\/([^/]+)\/auto-yes$/, autoYesRoute, 'id'],
  [/^\/api\/worktrees\/([^/]+)\/tool-policy$/, toolPolicyRoute, 'id'],
  [/^\/api\/worktrees\/([^/]+)\/mem\/items$/, memItemsRoute, 'id'],
  [/^\/api\/worktrees\/([^/]+)$/, worktreeRoute, 'id'],
];

async function dispatch(input: unknown, init?: RequestInit): Promise<Response> {
  const url = new URL(String(input));
  const method = init?.method ?? 'GET';
  const key = `${method} ${url.pathname}`;
  const instead = answerInstead?.(key);
  if (instead) return instead;
  if (url.pathname === '/api/capabilities') return Response.json({ serverVersion: 'test', capabilities: NEW_CAPABILITIES });
  if (url.pathname === `/api/worktrees/${WT}/current-output`) return Response.json({ isRunning: record.running.size > 0 });
  if (url.pathname === `/api/worktrees/${WT}/opencode/session`) return Response.json({ instances: [] });
  if (url.pathname === '/api/worktrees') return Response.json({ worktrees: [{ id: WT }, { id: FIXTURE.replyWorktreeId }] });
  let handler: RouteHandler | undefined;
  let params: Record<string, string> = {};
  if (key === OPERATION) {
    // The new route (§4.1): a 404 while it does not exist, as a server without it answers.
    const route = await loadSendOperationRouteIfPresent();
    if (!route) return Response.json({ error: 'Not Found' }, { status: 404 });
    [handler, params] = [route.POST, { id: WT }];
  } else {
    const found = ROUTES.map(([pattern, handlers, name]) => ({ match: url.pathname.match(pattern), handlers, name })).find(({ match }) => match);
    if (!found?.match) throw new Error(`Not stubbed: ${key}`);
    handler = found.handlers[method] as RouteHandler | undefined;
    params = found.name ? { [found.name]: found.match[1] } : {};
  }
  if (!handler) return Response.json({ error: `no ${method}` }, { status: 405 });
  const response = await handler(new NextRequest(url, init as ConstructorParameters<typeof NextRequest>[1]), { params: Promise.resolve(params) });
  afterRoute?.(key);
  return response;
}

/** A real launch's effect on what is known (the cli-roles-4116 way), without tmux. */
async function launch(tool: string, instanceId: string | undefined): Promise<void> {
  const launchTarget = { worktreeId: WT, cliToolId: tool as CLIToolType, instanceId };
  const snapshot = await resolveLaunchRole(liveDb(), { ...launchTarget, worktreePath, readEnv: fixedEnvReader({}) });
  await runWithLaunchRole(snapshot, async () => {
    beginAgentSession(launchTarget);
    buildAgentLaunchCommandLine({ target: launchTarget, executablePath: tool === 'antigravity' ? 'agy' : tool, worktreePath });
  });
}

/** Make a change as the test (an interrupt's input): recorded, so the result does not count it. */
function asTestInput(change: () => void): void {
  const before = snapshot();
  change();
  ownChanges.push(...diffSnapshots(before, snapshot()));
}

/** One instance's tool changed on a worktree's roster (the h-S2 / h-S3 / K1 changes). */
function retool(instanceId: string, tool: Tool, worktreeId: string = WT): void {
  asTestInput(() => {
    const roster = getAgentInstances(liveDb(), worktreeId).map((entry) => (entry.id === instanceId ? { ...entry, cliTool: tool } : entry));
    setAgentInstances(liveDb(), worktreeId, roster as AgentInstance[]);
  });
}

/** An instance no end is, added to the roster: only its revision moves (C3b). */
function addUnrelatedInstance(): void {
  asTestInput(() => {
    const roster = getAgentInstances(liveDb(), WT);
    setAgentInstances(liveDb(), WT, [...roster, ...fillerRows(roster.length + 1, roster.length)] as AgentInstance[]);
  });
}

const redefault = (tool: Tool): void => asTestInput(() => void liveDb().prepare('UPDATE worktrees SET cli_tool_id = ? WHERE id = ?').run(tool, WT));

/** The env baselines, `name:sha256` (beside `CM_DB_PATH`, which tests/setup.ts points under os.tmpdir()). */
function envSnapshotFiles(): string[] {
  try {
    const where = resolveEnvSnapshotDir();
    if (!fs.existsSync(where)) return [];
    return fs.readdirSync(where).map((name) => `${name}:${crypto.createHash('sha256').update(fs.readFileSync(path.join(where, name))).digest('hex')}`);
  } catch (error) {
    // A directory that cannot be read is still an observation, never a silent "nothing".
    return [`<unreadable: ${error instanceof Error ? error.message : String(error)}>`];
  }
}

function outside() {
  const grants = getAutoYesStateCompositeKeys().map((key) => `${key}=${JSON.stringify(peekAutoYesState(...(key.split(':') as [string, CLIToolType, string])))}`);
  return { grants, pollers: record.pollers, envSnapshots: envSnapshotFiles(), typed: record.typed, launched: record.launched, broadcasts: record.broadcasts };
}

const snapshot = (): OperationSnapshot => takeSnapshot(liveDb(), outside);

const templateOf = (row: TableRow): TemplateKind => (row.modifiers.includes('note') ? `mem-${row.mem}` : 'base');

/** Put the world in the row's state and register its hook (§6.1 「割り込み」). */
async function arrangeRow(row: TableRow): Promise<void> {
  await loadTemplate(templateOf(row));
  const current = liveDb();
  if (row.worktreeDefault !== 'codex') current.prepare('UPDATE worktrees SET cli_tool_id = ? WHERE id = ?').run(row.worktreeDefault, WT);
  if (row.rosterFull) setAgentInstances(current, WT, [...getAgentInstances(current, WT), ...fillerRows(MAX_AGENT_INSTANCES)] as AgentInstance[]);
  if (row.existingGrant) setAutoYesEnabled(WT, row.targetTool, true, 3_600_000, undefined, row.typedInstance, 'careful');
  if (row.existingRole) setInstanceRoleState(current, WT, row.typedInstance, { state: row.existingRole });
  if (row.shutdown) beginAutoYesShutdown();
  vi.stubEnv('CM_ANTIGRAVITY_USAGE', row.declaration === 'api-key' ? 'api-key' : '');
  rosterFault.instanceId = row.rosterFault ?? null;
  record.onStart = (tool, instanceId) => launch(tool, instanceId);
  const interrupt = row.interrupt;
  if (interrupt.kind === 'h-S2') {
    const deny = interrupt.direction === 'to-deny';
    setSendOperationHook('h-S2', () => {
      if (interrupt.input === 'roster-tool') retool(FIXTURE.instanceOf.codex, deny ? 'antigravity' : 'claude');
      if (interrupt.input === 'default') redefault(deny ? 'antigravity' : 'claude');
      if (interrupt.input === 'reply-to-roster') retool(FIXTURE.replyTo, deny ? 'antigravity' : 'codex');
      if (interrupt.input === 'declaration') vi.stubEnv('CM_ANTIGRAVITY_USAGE', deny ? '' : 'api-key');
      if (interrupt.input === 'unrelated-roster') addUnrelatedInstance();
    });
  } else if (interrupt.kind === 's0-first') {
    // The refusing value would be turned allowing here; S0 refuses before (the hook must not run).
    setSendOperationHook('h-S2', () => {
      if (interrupt.input === 'roster-tool') retool(FIXTURE.instanceOf.antigravity, 'codex');
      if (interrupt.input === 'default') redefault('codex');
      if (interrupt.input === 'reply-to-roster') retool(FIXTURE.replyToAntigravity, 'claude');
      if (interrupt.input === 'declaration') vi.stubEnv('CM_ANTIGRAVITY_USAGE', 'api-key');
    });
  }
  if (interrupt.kind === 'h-S3') setSendOperationHook('h-S3', () => retool(FIXTURE.instanceOf.codex, 'antigravity'));
  // The delivery stage is not driven here: PR1b drives the pump and checks the relay is withdrawn (#4456 (5), outside I1).
  if (interrupt.kind === 'h-S3b') setSendOperationHook('h-S3b', () => retool(FIXTURE.replyTo, 'antigravity'));
  if (interrupt.kind === 'h-S1-stop') setSendOperationHook('h-S1', () => Promise.reject(new SendOperationStop('h-S1')));
}

/** `stopPropagated`: the route let the hook's stop out (rather than answering it). */
interface RouteResult { status: number; payload: Record<string, unknown>; stopPropagated: boolean; changes: Change[] }

/** One (i) row: load the route, arrange, POST, observe. */
async function driveSendOperation(row: TableRow): Promise<RouteResult> {
  const route = await loadSendOperationRoute();
  await arrangeRow(row);
  const revision = computeRosterRevision(getAgentInstances(liveDb(), WT));
  const before = snapshot();
  let [status, payload, stopPropagated] = [0, {} as Record<string, unknown>, false];
  try {
    const body = JSON.stringify(sendOperationBody(row, roleId, revision));
    const response = await route.POST(new NextRequest(`http://localhost/api/worktrees/${WT}/send-operation`, { method: 'POST', headers: { 'content-type': 'application/json' }, body }), { params: Promise.resolve({ id: WT }) });
    status = response.status;
    payload = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  } catch (error) {
    if (!(error instanceof SendOperationStop)) throw error;
    stopPropagated = true;
  }
  return { status, payload, stopPropagated, changes: withoutOwnChanges(diffSnapshots(before, snapshot()), ownChanges) };
}

const asRecord = (value: unknown): Record<string, unknown> => (typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {});
const unless = (ok: boolean, problem: string): string[] => (ok ? [] : [problem]);

/** What a row's result breaks; empty when it is what the design expects. */
function routeRowBroken(row: TableRow, result: RouteResult): string[] {
  const current = liveDb();
  const expected = row.expected;
  const changed = summarizeChanges(result.changes);
  const fired = firedSendOperationHooks();
  const typed = result.changes.find(({ part }) => part === 'typed')?.added ?? [];
  const problems = [
    ...row.hooks.reached.filter((point) => !fired.includes(point)).map((point) => `${point} not reached`),
    ...row.hooks.notReached.filter((point) => fired.includes(point)).map((point) => `${point} reached`),
    ...unless(row.rosterFault === undefined || rosterFault.hits > 0, 'the injected roster fault never hit'),
  ];
  if (expected.kind === 'open-u7') {
    return [...problems, ...unless(!typed.some((entry) => entry.startsWith(`${expected.neverTypedInto}:`)), `typed into ${expected.neverTypedInto}: ${JSON.stringify(typed)}`)];
  }
  if (expected.kind === 'stopped') {
    return [
      ...problems,
      ...unless(stoppedSendOperationHooks().includes('h-S1'), 'not stopped at h-S1'),
      ...unless(result.stopPropagated || result.status >= 500, `answered ${result.status} after the stop`),
      ...unless(changed.length === 0, `S1 wrote: ${changed.join(', ')}`),
    ];
  }
  if (expected.kind === 'refused') {
    // U3: the new route names a refusal in `code`; `roster_changed` (C3b) is today's `error` of the roster API, read in either.
    const code = result.payload.code ?? (expected.codes?.includes('roster_changed') ? result.payload.error : undefined);
    const policy = asRecord(result.payload.policy);
    return [
      ...problems,
      ...unless(expected.status === null ? result.status >= 400 : result.status === expected.status, `status ${result.status}`),
      ...unless(expected.codes === null || expected.codes.includes(String(code)), `code ${String(code)}`),
      ...unless(expected.sendOutcome === undefined || result.payload.sendOutcome === expected.sendOutcome, `sendOutcome ${String(result.payload.sendOutcome)}`),
      ...unless(expected.stage === undefined || policy.stage === expected.stage, `policy.stage ${String(policy.stage)}`),
      // §6.1: the copy of the origin sent (a legacy caller sends none).
      ...unless(expected.stage === undefined || row.origin === 'legacy' || policy.origin === row.origin, `policy.origin ${String(policy.origin)}`),
      ...unless(changed.length === 0, `left: ${changed.join(', ')}`),
    ];
  }
  const parts = new Set(result.changes.map(({ part }) => part));
  const { writes } = expected;
  const tasks = current.prepare('SELECT cli_tool_id AS tool, instance_id AS instance FROM tasks').all() as Array<{ tool: string; instance: string | null }>;
  const relays = current.prepare('SELECT from_instance_id AS fromId, to_instance_id AS toId, requester_tool AS requester FROM session_relays').all() as Array<{ fromId: string; toId: string; requester: string | null }>;
  const policy = asRecord(result.payload.policy);
  const judgedRelay = asRecord(policy.relay);
  const [grantTool, grantInstance] = writes.grant?.key.split('/') ?? [];
  const grant = writes.grant ? peekAutoYesState(WT, grantTool as CLIToolType, grantInstance) : null;
  const role = writes.role ? getInstanceRoleState(current, WT, writes.role.instanceId) : null;
  return [
    ...problems,
    ...unless(result.status >= 200 && result.status < 300, `status ${result.status}`),
    ...unless(result.payload.ok === true, 'ok is not true'),
    ...unless(typed.length === 1 && typed[0].startsWith(`${expected.typed.tool}:${expected.typed.instanceId}:`), `typed ${JSON.stringify(typed)}`),
    ...(writes.task
      ? unless(tasks.length === 1 && tasks[0].tool === expected.typed.tool && tasks[0].instance === expected.typed.instanceId, `tasks ${JSON.stringify(tasks)}`)
      : unless(!parts.has('tasks'), 'a task row')),
    ...(writes.rosterRow !== null
      ? unless(getAgentInstances(current, WT).some(({ id }) => id === writes.rosterRow), `${writes.rosterRow} not on the roster`)
      : unless(!parts.has('agent_instances'), 'a roster change')),
    ...(writes.role !== null ? unless(role?.state === writes.role.state, `role ${JSON.stringify(role)}`) : unless(!parts.has('agent_instance_roles'), 'a role change')),
    ...(writes.relay !== null
      ? unless(relays.length === 1 && JSON.stringify(relays[0]) === JSON.stringify({ fromId: writes.relay.from, toId: writes.relay.to, requester: writes.relay.requesterTool }), `relays ${JSON.stringify(relays)}`)
      : unless(!parts.has('session_relays'), 'a relay row')),
    ...unless(writes.note === parts.has('mem_items'), writes.note ? 'no note item' : 'a mem item'),
    ...(writes.grant !== null
      ? unless(grant?.enabled === true && (grant as { answerMode?: string }).answerMode === writes.grant.answerMode, `grant ${JSON.stringify(grant)}`)
      : unless(!result.changes.some(({ part, added }) => part === 'grants' && added.some((entry) => entry.includes('"enabled":true'))), 'a grant')),
    ...unless(asRecord(policy.target).tool === expected.judged.target, `policy.target ${JSON.stringify(policy.target)}`),
    ...unless(expected.judged.relay === undefined || (judgedRelay.from === expected.judged.relay.from && judgedRelay.to === expected.judged.relay.to), `policy.relay ${JSON.stringify(policy.relay)}`),
  ];
}

type CliOrigin = Exclude<(typeof ORIGINS)[number], 'legacy'>;

/** The CLI's origin inputs (`src/cli/utils/send-origin.ts`), the repro-4449 way. */
function asOrigin(origin: CliOrigin): void {
  vi.stubEnv('CM_AGENT_TOOL', origin === 'session' ? 'codex' : '');
  Object.defineProperty(process.stdin, 'isTTY', { value: origin !== 'unknown', configurable: true });
  if (origin === 'agent') vi.stubEnv('CLAUDECODE', '1');
  if (origin === 'schedule') vi.stubEnv('CM_RUN_ORIGIN', 'schedule');
}

type CliRowResult = CliResult & { changes: Change[] };

async function sendCli(...args: string[]): Promise<CliRowResult> {
  record.onStart ??= (tool, instanceId) => launch(tool, instanceId);
  const before = snapshot();
  const result = await runCli(createSendCommand(), [WT, ...args]);
  return { ...result, changes: withoutOwnChanges(diffSnapshots(before, snapshot()), ownChanges) };
}

/** I1 through the CLI (§2, §5.1 C2): the exit, the reason first, stdout empty, nothing left. */
function cliRefusalBroken(result: CliRowResult, exit: number, firstLine: RegExp): string[] {
  const changed = summarizeChanges(result.changes);
  return [
    ...unless(result.code === exit, `exit ${result.code}`),
    ...unless(firstLine.test(result.stderr[0] ?? ''), `stderr[0] ${result.stderr[0]}`),
    ...unless(result.stdout.length === 0, `stdout ${JSON.stringify(result.stdout)}`),
    ...unless(changed.length === 0, `left: ${changed.join(', ')}`),
  ];
}
const policyLine = (code: 'TOOL_POLICY_DENIED' | 'RELAY_TOOL_POLICY_DENIED'): RegExp => new RegExp(`^Error \\[${code}\\]: `);

const reviewEnd = `${WT}@${FIXTURE.replyTo}`;
const agyEnd = `${WT}@${FIXTURE.replyToAntigravity}`;
/** K1's reply-to end, on the second worktree: its roster change leaves the target's revision alone (no U4). */
const otherReviewEnd = `${FIXTURE.replyWorktreeId}@${FIXTURE.replyTo}`;

// ---------------------------------------------------------------------------
// The table itself
// ---------------------------------------------------------------------------

const ROUTE_ROWS = sendOperationRows();
/** The (i) expectations by family (`family: status code stage sendOutcome exit`; `*` the design names none). */
const GOLDEN: Record<string, number> = {
  'target-policy: 409 TOOL_POLICY_DENIED target - 33': 672, 'target-policy: 409 RELAY_TOOL_POLICY_DENIED relay - 33': 1344, 'relay-rule0: 409 RELAY_TOOL_POLICY_DENIED relay - 33': 2016,
  'auto-yes-policy: 409 TOOL_POLICY_DENIED auto-yes - 33': 168, 'auto-yes-policy: 409 RELAY_TOOL_POLICY_DENIED relay - 33': 336, 'relay-non-policy: * RELAY_SELF_TARGET - - 2': 336,
  'relay-non-policy: 409 RELAY_TOOL_POLICY_DENIED relay - 33': 336, 'mem: * disabled - - 50': 168, 'mem: 409 RELAY_TOOL_POLICY_DENIED relay - 33': 336, 'mem: * limit_exceeded - - 56': 168,
  'roster: 400 invalid_request - - 2': 144, 'roster: 409 TOOL_POLICY_DENIED target - 33': 48, 'roster: 409 RELAY_TOOL_POLICY_DENIED relay - 33': 96, 'roster-id: 400 invalid_request - - 2': 144,
  'roster-id: 409 TOOL_POLICY_DENIED target - 33': 48, 'roster-id: 409 RELAY_TOOL_POLICY_DENIED relay - 33': 96, 'role-refused: * * - - *': 216,
  'role-refused: 409 TOOL_POLICY_DENIED target - 33': 72, 'role-refused: 409 RELAY_TOOL_POLICY_DENIED relay - 33': 144, 'shutdown: * * - - *': 7, 'shutdown: 409 TOOL_POLICY_DENIED auto-yes - 33': 7,
  'existing-grant: 409 RELAY_TOOL_POLICY_DENIED relay - 33': 7, 'existing-grant: allowed': 7, 'role-conflict: allowed': 2, 'role-conflict: 409 RELAY_TOOL_POLICY_DENIED relay - 33': 2,
  'auto-yes-terms: allowed': 4, 'none: allowed': 3024, 'declared: allowed': 7, 'interrupt: 409 TOOL_POLICY_DENIED target - 33': 14, 'interrupt: allowed': 8,
  'interrupt: 409 SEND_TARGET_CHANGED - not_sent 34': 132, 'interrupt: 409 RELAY_TOOL_POLICY_DENIED relay - 33': 60, 'interrupt: 409 TOOL_POLICY_DENIED auto-yes - 33': 7, 'interrupt: open-u7': 1,
  'roster-revision: 409 roster_changed - - 31': 1, 's1-writes-nothing: stopped': 7, 'mismatch: 409 RELAY_TOOL_POLICY_DENIED relay - 33': 12, 'mismatch: allowed': 2,
  'endpoint-unresolved: 503 RELAY_ENDPOINT_UNRESOLVED - - 99': 1,
};

/**
 * The body of an `it.fails` that counts only the failure it is there for: any other throw, or a pass,
 * returns, and the `it.fails` turns red (a harness bug must not hide behind the expected failure).
 */
async function failsOnlyBy(expected: (error: unknown) => boolean, body: () => Promise<void>): Promise<void> {
  const error = await body().then(() => null, (thrown: unknown) => thrown);
  if (error !== null && expected(error)) throw error;
}

/** What a row expects, in one line: the green pin of the (i) expectations (a refusal turned allowed in a copy turns it red). */
const signature = ({ expected: e }: { expected: Expected }): string =>
  e.kind === 'refused' ? [e.status ?? '*', e.codes?.join('|') ?? '*', e.stage ?? '-', e.sendOutcome ?? '-', e.exit ?? '*'].join(' ') : e.kind;

describe('#4466 PR0 the table: rows generated from the axes of §6.1', () => {
  it('4466 what every family expects, counted (§9 4): code, stage, exit; a refusal leaves nothing, by its kind', () => {
    const byFamily = ROUTE_ROWS.reduce<Record<string, number>>((count, row) => ({ ...count, [`${row.family}: ${signature(row)}`]: (count[`${row.family}: ${signature(row)}`] ?? 0) + 1 }), {});
    expect(byFamily).toEqual(GOLDEN);
    expect(new Set(ROUTE_ROWS.map(({ name }) => name)).size).toBe(ROUTE_ROWS.length);
    for (const base of BASE_OPS) expect(new Set(ROUTE_ROWS.filter((row) => row.base === base).map((row) => row.expected.kind))).toEqual(new Set(['allowed', 'refused', 'stopped', ...(base === 'contract' ? ['open-u7'] : [])]));
    for (const origin of ORIGINS) expect(['allowed', 'refused'].filter((kind) => !ROUTE_ROWS.some((row) => row.origin === origin && row.expected.kind === kind))).toEqual([]);
    for (const row of ROUTE_ROWS.filter((r) => r.interrupt.kind === 's0-first')) expect([row.hooks.notReached, row.expected.kind]).toEqual([['h-S1', 'h-S2'], 'refused']);
    // C3 on every h-S2 change of a target or an end (§4.2 (a)); C3b only where only the revision moved.
    for (const row of ROUTE_ROWS.filter((r) => r.interrupt.kind === 'h-S2' && !['declaration', 'unrelated-roster'].includes(r.interrupt.input))) expect(signature(row)).toBe('409 SEND_TARGET_CHANGED - not_sent 34');
  });

  it('4466 every body has a message or a contract, never both (§4.1, N3); `expect` only on --register --role (C3b)', () => {
    for (const row of ROUTE_ROWS) {
      const body = sendOperationBody(row, roleId, 'r');
      expect(('message' in body) !== ('contract' in body)).toBe(true);
      expect('expect' in body).toBe(row.base === 'register-role');
    }
  });

  it('4466 the tables §6.1 names all exist (a renamed table must not read as "nothing changed")', () => {
    const tables = takeSnapshot(liveDb(), outside).tables;
    expect(OBSERVED_TABLES.filter((table) => !(table in tables))).toEqual([]);
    expect([tables.session_notes.length, tables.agent_instance_creation_keys.length, 'sqlite_sequence' in tables]).toEqual([3, 1, true]);
    expect(envSnapshotFiles().filter((entry) => entry.startsWith('<unreadable'))).toEqual([]);
  });

  it('4466 each kind of row can be arranged on a fresh world without the route (the vessel works now)', async () => {
    const seen = new Set<string>();
    for (const row of ROUTE_ROWS) {
      const kind = `${row.family}/${row.interrupt.kind}/${templateOf(row)}/${row.worktreeDefault}/${row.rosterFull}/${row.existingGrant}/${row.shutdown}/${row.existingRole}`;
      if (seen.has(kind)) continue;
      seen.add(kind);
      await arrangeRow(row);
      resetWorld();
    }
    expect(seen.size).toBeGreaterThanOrEqual(20);
  });

  it('4466 the hooks: the points of §4.3; a reached point is recorded, a stop is recorded and goes out', async () => {
    expect([...SEND_OPERATION_HOOK_POINTS]).toEqual(['h-S1', 'h-S2', 'h-S3', 'h-S3b']);
    setSendOperationHook('h-S1', () => Promise.reject(new SendOperationStop('h-S1')));
    await runSendOperationHook('h-S2', WT);
    await expect(runSendOperationHook('h-S1', WT)).rejects.toBeInstanceOf(SendOperationStop);
    expect([firedSendOperationHooks(), stoppedSendOperationHooks()]).toEqual([['h-S2', 'h-S1'], ['h-S1']]);
  });

  it('4466 the exits the table expects are the CLI\'s and mem\'s', () => {
    expect([EXIT.policy, EXIT.targetChanged, EXIT.conflict]).toEqual([ToolPolicyExitCode.DENIED, SendTargetExitCode.CHANGED, RoleExitCode.CONFLICT]);
    expect(MEM_EXIT).toEqual({ disabled: MEM_EXIT_BY_CODE.disabled, limit_exceeded: MEM_EXIT_BY_CODE.limit_exceeded });
  });

  it('4466 the new route is not there yet (the reason the (i) rows are it.fails)', async () => {
    // #4466 PR1b: the route is added; turn this into "it is there".
    expect(fs.existsSync(SEND_OPERATION_ROUTE_FILE)).toBe(false);
    await expect(loadSendOperationRoute()).rejects.toThrow(SEND_OPERATION_ROUTE_MISSING);
    expect(await loadSendOperationRouteIfPresent()).toBeNull();
  });
});

describe('#4466 PR0 the judgment of a row, on synthetic results (it runs before the route exists)', () => {
  const find = (family: string, origin: string): TableRow => ROUTE_ROWS.find((r) => r.family === family && r.base === 'send' && r.modifiers.length === 0 && r.origin === origin) as TableRow;
  const [refusedRow, allowedRow] = [find('target-policy', 'agent'), find('none', 'terminal')];
  const result = (status: number, payload: Record<string, unknown>, ...changes: Array<[string, string]>): RouteResult =>
    ({ status, payload, stopPropagated: false, changes: changes.map(([part, added]) => ({ part, added: [added], removed: [] })) });
  const refusal = (policy: Record<string, unknown> = { stage: 'target', origin: 'agent' }) => result(409, { code: 'TOOL_POLICY_DENIED', policy });
  const allowed = (typed: string) => result(200, { ok: true, policy: { target: { tool: 'codex' } } }, ['typed', typed]);
  it.each([
    ['a refusal as the design says', refusedRow, refusal(), null],
    ['a refusal that left a row', refusedRow, result(409, refusal().payload, ['tasks', '{}']), 'left: tasks +1 -0'],
    ['a refusal with another origin than the one sent', refusedRow, refusal({ stage: 'target', origin: 'terminal' }), 'policy.origin terminal'],
    ['a refusal at another stage', refusedRow, refusal({ stage: 'relay', origin: 'agent' }), 'policy.stage relay'],
    ['an allowed answer where the design refuses', refusedRow, allowed('antigravity:agy:hello'), 'status 200'],
    ['an allowed send as the design says', allowedRow, allowed('codex:cx:hello'), null],
    ['typed into another instance', allowedRow, allowed('claude:cl:hello'), 'typed ["claude:cl:hello"]'],
    ['a refusal where the design allows', allowedRow, refusal(), 'status 409'],
  ] as const)('4466 %s', (_label, row, given, problem) => {
    const broken = routeRowBroken(row, given);
    if (problem === null) expect(broken).toEqual([]);
    else expect(broken).toContain(problem);
  });
});

// ---------------------------------------------------------------------------
// (i) the new route — it.fails until PR1b
// ---------------------------------------------------------------------------

describe('#4466 (i) POST /api/worktrees/:id/send-operation, one row per generated case', () => {
  // #4466 PR1b: the route is added there; remove `.fails` (and the gate) with it.
  it.fails.each(ROUTE_ROWS.map((row) => [row.name, row] as const))('4466 (i) %s', (_name, row) =>
    failsOnlyBy((error) => error instanceof Error && error.message === SEND_OPERATION_ROUTE_MISSING, async () => {
      const result = await driveSendOperation(row);
      expect(routeRowBroken(row, result)).toEqual([]);
    }));
});

// ---------------------------------------------------------------------------
// (ii) the CLI on K1 and K2 — today's defect (green) and the design's outcome (it.fails), until PR2
// ---------------------------------------------------------------------------

describe('#4466 (ii) the CLI on the shapes of K1 and K2', () => {
  const contract = ['--contract', FIXTURE.contractPath];
  const cx = [...contract, '--instance', FIXTURE.instanceOf.codex];
  const turnEnd = (): void => retool(FIXTURE.replyTo, 'antigravity', FIXTURE.replyWorktreeId);
  /** label, args, the change (after `POST /tasks` today, at h-S2 on the new path), the design's exit (null: open), today's exit and what it leaves. */
  const K: Array<[string, string[], (() => void) | null, number | null, number, string]> = [
    ['K1 stage 3: --contract --role --reply-to, the end turns antigravity', [...cx, '--role', FIXTURE.roleName, '--reply-to', otherReviewEnd], turnEnd, EXIT.targetChanged, EXIT.policy, 'tasks +1 -0'],
    ['K1 stage 4: --contract --auto-yes --reply-to, the end turns antigravity', [...cx, '--auto-yes', '--reply-to', otherReviewEnd], turnEnd, EXIT.targetChanged, EXIT.policy, 'tasks +1 -0'],
    ['K1 stage 5: --contract --reply-to, the end turns antigravity', [...cx, '--reply-to', otherReviewEnd], turnEnd, EXIT.targetChanged, EXIT.policy, 'tasks +1 -0'],
    ['K1 the default turns antigravity (outcome open: table.ts): --contract --agent codex (ad-hoc) --reply-to', [...contract, '--agent', 'codex', '--instance', FIXTURE.adHoc, '--reply-to', otherReviewEnd], () => redefault('antigravity'), null, EXIT.policy, 'tasks +1 -0'],
    ['K2 --model --auto-yes to antigravity from a person', ['hello', '--instance', FIXTURE.instanceOf.antigravity, '--model', FIXTURE.antigravityModel, '--auto-yes'], null, EXIT.policy, 0, 'typed +1 -0'],
    ['K2 --register --model --auto-yes of a new antigravity instance from a person', ['hello', '--agent', 'antigravity', '--instance', FIXTURE.adHoc, '--register', '--model', FIXTURE.antigravityModel, '--auto-yes'], null, EXIT.policy, 0, 'typed +1 -0'],
  ];
  async function driveK(args: string[], turn: (() => void) | null): Promise<CliRowResult> {
    asOrigin('terminal');
    if (turn) {
      afterRoute = (request) => request === `POST /api/worktrees/${WT}/tasks` && turn();
      setSendOperationHook('h-S2', turn);
    }
    return sendCli(...args);
  }

  // #4466 PR2: the defect goes; remove these with the `.fails` below.
  it.each(K)('4466 (ii) today %s: the defect, exit %s', async (_label, args, turn, _design, exit, left) => {
    const result = await driveK(args, turn);
    expect({ code: result.code, left: summarizeChanges(result.changes).filter((change) => change === left) }).toEqual({ code: exit, left: [left] });
  });

  // #4466 PR2: `send` goes through the new route; remove `.fails` (and the gate) with it.
  it.fails.each(K.filter((k) => k[3] !== null))('4466 (ii) %s: the design\'s exit, the reason first, nothing left', async (_label, args, turn, design, exit, left) => {
    let result: CliRowResult | null = null;
    await failsOnlyBy(() => result?.code === exit && summarizeChanges(result.changes).includes(left), async () => {
      result = await driveK(args, turn);
      expect(cliRefusalBroken(result, design ?? -1, /^(?!Task created)\S/)).toEqual([]);
    });
  });
});

// ---------------------------------------------------------------------------
// (iii) what already holds — green
// ---------------------------------------------------------------------------

describe('#4466 (iii) C3b and §6.2\'s control through the CLI', () => {
  it('4466 (iii) C3b --register --role whose roster moved after it was read: exit 31 roster_changed, stdout empty, nothing left', async () => {
    asOrigin('terminal');
    let moved = false;
    const move = (): void => void (moved || (addUnrelatedInstance(), (moved = true)));
    // Today: after the CLI read the revision. After PR2 (if it reads elsewhere): at h-S2.
    afterRoute = (request) => request === `GET /api/worktrees/${WT}/instances/roles` && move();
    setSendOperationHook('h-S2', move);
    const result = await sendCli('hello', '--agent', 'codex', '--instance', FIXTURE.adHoc, '--register', '--role', FIXTURE.roleName);
    expect([...unless(moved, 'the roster never moved'), ...cliRefusalBroken(result, EXIT.conflict, /roster changed/i)]).toEqual([]);
  });

  const fenced = (sendOutcome: string | undefined) => (request: string): Response | null =>
    request === `POST /api/worktrees/${WT}/send` || request === OPERATION
      ? Response.json({ error: 'The send target changed.', code: 'SEND_TARGET_CHANGED', ...(sendOutcome ? { sendOutcome } : {}) }, { status: 409 })
      : null;
  const proofs: Array<[string, string | undefined, number]> = [['not_sent', 'not_sent', EXIT.targetChanged], ['unknown', 'unknown', EXIT.unexpected], ['no sendOutcome', undefined, EXIT.unexpected]];
  const shapes: Array<[string, string[]]> = [['a plain send (stays on /send)', []], ['--auto-yes (the new path after PR2)', ['--auto-yes']]];
  it.each(shapes.flatMap(([shape, extra]) => proofs.map(([label, outcome, exit]) => [shape, label, extra, outcome, exit] as const)))(
    '4466 (iii) §6.2 %s answered 409 SEND_TARGET_CHANGED with %s: exit as proven (34 only for not_sent)',
    async (_shape, _label, extra, outcome, exit) => {
      asOrigin('terminal');
      answerInstead = fenced(outcome);
      const result = await sendCli('hello', '--instance', FIXTURE.instanceOf.codex, ...extra);
      expect({ code: result.code, typed: record.typed }).toEqual({ code: exit, typed: [] });
    }
  );
});

async function post(pathname: string, body: Record<string, unknown>): Promise<{ status: number; payload: Record<string, unknown>; changes: Change[] }> {
  const before = snapshot();
  const response = await dispatch(`http://localhost${pathname}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: response.status, payload: (await response.json().catch(() => ({}))) as Record<string, unknown>, changes: diffSnapshots(before, snapshot()) };
}

describe('#4466 (iii) the fixtures work now', () => {
  it('4466 (iii) mem on / off / at the limit: 201, 409 disabled, 409 limit_exceeded', async () => {
    await loadTemplate('mem-on');
    expect((await postMemItem('the review')).status).toBe(201);
    // Today's mem route makes the worktree's incarnation before it judges (§1 「S1 にできない読み」): why the new route makes it in S2.
    for (const [kind, code, left] of [['mem-off', 'disabled', ['mem_worktree_incarnations +1 -0']], ['mem-limit', 'limit_exceeded', []]] as const) {
      await loadTemplate(kind);
      const before = snapshot();
      const written = await postMemItem('one more');
      expect({ status: written.status, code: written.payload.code, left: summarizeChanges(diffSnapshots(before, snapshot())) }).toEqual({ status: 409, code, left });
    }
  });

  it('4466 (iii) POST /instances/roles on a full roster: the refusal the roster rows expect (U3), nothing left', async () => {
    setAgentInstances(liveDb(), WT, [...getAgentInstances(liveDb(), WT), ...fillerRows(MAX_AGENT_INSTANCES)] as AgentInstance[]);
    const result = await post(`/api/worktrees/${WT}/instances/roles`, { instance: { id: FIXTURE.adHoc, cliTool: 'codex', alias: 'Adhoc' }, role: { state: 'role', roleId }, origin: 'terminal', originEvidence: 'test' });
    expect({ status: result.status, code: result.payload.error, left: summarizeChanges(result.changes) }).toEqual({ ...ROSTER_LIMIT_REFUSAL, left: [] });
  });

  it('4466 (iii) an env baseline is observed: --contract with the env-clean gate writes one', async () => {
    asOrigin('terminal');
    const result = await sendCli('--contract', ENV_CONTRACT_PATH, '--instance', FIXTURE.instanceOf.codex);
    expect({ code: result.code, baselines: result.changes.find(({ part }) => part === 'envSnapshots')?.added.length }).toEqual({ code: 0, baselines: 1 });
  });

  it('4466 (iii) an existing grant is observed whole: a refused POST /auto-yes on antigravity leaves its terms as they were', async () => {
    setAutoYesEnabled(WT, 'codex', true, 3_600_000, 'stop-here', FIXTURE.instanceOf.codex, 'careful');
    const result = await post(`/api/worktrees/${WT}/auto-yes`, { enabled: true, cliToolId: 'antigravity', instanceId: FIXTURE.instanceOf.antigravity, origin: 'agent', originEvidence: 'test' });
    expect([result.status, summarizeChanges(result.changes)]).toEqual([409, []]);
    expect(outside().grants.join('\n')).toContain('"answerMode":"careful"');
  });
});

describe('#4466 (iii) today\'s routes: a policy refusal leaves nothing; the controls write', () => {
  const agent = { origin: 'agent', originEvidence: 'test:send-operation-table-4466' };
  const refused: Array<[string, string, Record<string, unknown>, string]> = [
    ['POST /tasks for antigravity from an agent', `/api/worktrees/${WT}/tasks`, { contractPath: FIXTURE.contractPath, cliToolId: 'antigravity', instanceId: FIXTURE.instanceOf.antigravity, ...agent }, 'TOOL_POLICY_DENIED'],
    ['POST /instances/roles registering antigravity from an agent', `/api/worktrees/${WT}/instances/roles`, { instance: { id: FIXTURE.adHoc, cliTool: 'antigravity', alias: 'Agy new' }, role: { state: 'role', roleId: 'r' }, ...agent }, 'TOOL_POLICY_DENIED'],
    ['POST /api/relays with antigravity at the reply-to end', '/api/relays', { from: { worktreeId: WT, instanceId: FIXTURE.replyToAntigravity }, to: { worktreeId: WT, instanceId: FIXTURE.instanceOf.codex } }, 'RELAY_TOOL_POLICY_DENIED'],
    ['POST /auto-yes on antigravity', `/api/worktrees/${WT}/auto-yes`, { enabled: true, cliToolId: 'antigravity', instanceId: FIXTURE.instanceOf.antigravity, ...agent }, 'TOOL_POLICY_DENIED'],
    ['POST /send to antigravity from an agent', `/api/worktrees/${WT}/send`, { content: 'hello', cliToolId: 'antigravity', instanceId: FIXTURE.instanceOf.antigravity, ...agent }, 'TOOL_POLICY_DENIED'],
  ];
  it.each(refused)('4466 (iii) %s: 409, nothing left', async (_label, pathname, body, code) => {
    const result = await post(pathname, body.role ? { ...body, role: { state: 'role', roleId } } : body);
    expect({ status: result.status, code: result.payload.code, left: summarizeChanges(result.changes) }).toEqual({ status: 409, code, left: [] });
  });

  it('4466 (iii) control — POST /api/relays between a claude and a codex end, POST /auto-yes on codex: written', async () => {
    const relay = await post('/api/relays', { from: { worktreeId: WT, instanceId: FIXTURE.replyTo }, to: { worktreeId: WT, instanceId: FIXTURE.instanceOf.codex } });
    expect([relay.status, relay.changes.map(({ part }) => part)]).toEqual([201, expect.arrayContaining(['session_relays'])]);
    const grant = await post(`/api/worktrees/${WT}/auto-yes`, { enabled: true, cliToolId: 'codex', instanceId: FIXTURE.instanceOf.codex, ...agent });
    expect([grant.status, grant.changes.map(({ part }) => part)]).toEqual([200, expect.arrayContaining(['grants'])]);
  });
});

describe('#4466 (iii) today\'s CLI: refused at the first write, nothing left (what #4449 / #4496 already hold)', () => {
  const agyTo = (...rest: string[]): string[] => ['--instance', FIXTURE.instanceOf.antigravity, ...rest];
  const adHocAgy = (...rest: string[]): string[] => ['hello', '--agent', 'antigravity', '--instance', FIXTURE.adHoc, ...rest];
  const refusedAtFirstWrite: Array<[string, CliOrigin, string[], 'TOOL_POLICY_DENIED' | 'RELAY_TOOL_POLICY_DENIED']> = [
    ['send to antigravity', 'agent', ['hello', ...agyTo()], 'TOOL_POLICY_DENIED'],
    ...(['agent', 'schedule', 'unknown', 'session'] as const).map((origin): [string, CliOrigin, string[], 'TOOL_POLICY_DENIED'] => ['--contract to antigravity', origin, ['--contract', FIXTURE.contractPath, ...agyTo()], 'TOOL_POLICY_DENIED']),
    ['--register --role of antigravity', 'agent', adHocAgy('--register', '--role', FIXTURE.roleName), 'TOOL_POLICY_DENIED'],
    ['--role on antigravity', 'agent', ['hello', ...agyTo('--role', FIXTURE.roleName)], 'TOOL_POLICY_DENIED'],
    ['--contract --role on antigravity', 'agent', ['--contract', FIXTURE.contractPath, ...agyTo('--role', FIXTURE.roleName)], 'TOOL_POLICY_DENIED'],
    ['--auto-yes on antigravity', 'terminal', ['hello', ...agyTo('--auto-yes')], 'TOOL_POLICY_DENIED'],
    // K2's shape where the first write is the roster or the task: #4449 judges the grant there too.
    ['--register --role --model --auto-yes of antigravity (K2 at the roster write)', 'terminal', adHocAgy('--register', '--role', FIXTURE.roleName, '--model', FIXTURE.antigravityModel, '--auto-yes'), 'TOOL_POLICY_DENIED'],
    ['--contract --model --auto-yes to antigravity (K2 at the task write)', 'terminal', ['--contract', FIXTURE.contractPath, ...agyTo('--model', FIXTURE.antigravityModel, '--auto-yes')], 'TOOL_POLICY_DENIED'],
    // C11b / C11a: #4496 judges `to` by the tool `--agent` names, so every origin is refused.
    ...(['terminal', 'session', 'agent', 'schedule', 'unknown'] as const).map((origin): [string, CliOrigin, string[], 'RELAY_TOOL_POLICY_DENIED'] => [`an ad-hoc --agent antigravity --reply-to (C11${origin === 'terminal' ? 'b' : 'a'})`, origin, adHocAgy('--reply-to', reviewEnd), 'RELAY_TOOL_POLICY_DENIED']),
    ['an ad-hoc --agent antigravity --register --reply-to (C11b)', 'terminal', adHocAgy('--register', '--reply-to', reviewEnd), 'RELAY_TOOL_POLICY_DENIED'],
    ['--contract --reply-to an antigravity end', 'terminal', ['--contract', FIXTURE.contractPath, '--instance', FIXTURE.instanceOf.codex, '--reply-to', agyEnd], 'RELAY_TOOL_POLICY_DENIED'],
    ['--auto-yes --reply-to an antigravity end', 'session', ['hello', '--instance', FIXTURE.instanceOf.codex, '--auto-yes', '--reply-to', agyEnd], 'RELAY_TOOL_POLICY_DENIED'],
  ];

  it.each(refusedAtFirstWrite)('4466 (iii) %s from %s: exit 33, the reason first, stdout empty, nothing left', async (_label, origin, args, code) => {
    asOrigin(origin);
    const result = await sendCli(...args);
    expect(cliRefusalBroken(result, EXIT.policy, policyLine(code))).toEqual([]);
  });
});

describe('#4466 (iii) negative control: today\'s CLI writes an allowed operation as before', () => {
  const cx = ['--instance', FIXTURE.instanceOf.codex];
  const adHoc = ['hello', '--agent', 'codex', '--instance', FIXTURE.adHoc, '--register'];
  const allowed: Array<[string, string[], string[]]> = [
    ['send', ['hello', ...cx], ['typed']],
    ['--contract', ['--contract', FIXTURE.contractPath, ...cx], ['tasks', 'typed']],
    ['--register', adHoc, ['agent_instances', 'typed']],
    ['--register --role', [...adHoc, '--role', FIXTURE.roleName], ['agent_instances', 'agent_instance_roles', 'typed']],
    ['--role', ['hello', ...cx, '--role', FIXTURE.roleName], ['agent_instance_roles', 'typed']],
    ['--no-role', ['hello', ...cx, '--no-role'], ['agent_instance_roles', 'typed']],
    ['--contract --role', ['--contract', FIXTURE.contractPath, ...cx, '--role', FIXTURE.roleName], ['tasks', 'agent_instance_roles', 'typed']],
    ['--contract --auto-yes --reply-to', ['--contract', FIXTURE.contractPath, ...cx, '--auto-yes', '--reply-to', reviewEnd], ['tasks', 'session_relays', 'grants', 'typed']],
  ];

  it.each(allowed)('4466 (iii) control — %s to codex from a terminal: exit 0, written and typed once', async (_label, args, parts) => {
    asOrigin('terminal');
    const result = await sendCli(...args);
    const typed = result.changes.find(({ part }) => part === 'typed')?.added ?? [];
    const into = args.includes(FIXTURE.adHoc) ? FIXTURE.adHoc : FIXTURE.instanceOf.codex;
    expect({ code: result.code, errors: result.stderr.filter((line) => line.startsWith('Error')), parts: result.changes.map(({ part }) => part), typed })
      .toEqual({ code: 0, errors: [], parts: expect.arrayContaining(parts), typed: [expect.stringMatching(new RegExp(`^codex:${into}:`))] });
  });
});

describe('#4466 the fixture stays inside the test directory', () => {
  it('4466 gitInit with GIT_DIR / GIT_WORK_TREE / GIT_INDEX_FILE pointing elsewhere commits only inside its own directory', () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cm-send-operation-4466-git-')));
    try {
      const [outsideRepo, inside] = [path.join(root, 'outside'), path.join(root, 'inside')];
      for (const where of [outsideRepo, inside]) fs.mkdirSync(where);
      const git = (cwd: string, args: string[]): string =>
        execFileSync('git', ['-C', cwd, ...args], { env: isolatedGitEnv(root), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      git(outsideRepo, ['init', '-q', '-b', 'main']);
      for (const [name, value] of [['GIT_DIR', '.git'], ['GIT_WORK_TREE', ''], ['GIT_INDEX_FILE', '.git/index'], ['GIT_COMMON_DIR', '.git']]) vi.stubEnv(name, path.join(outsideRepo, value));
      gitInit(inside);
      expect([git(inside, ['rev-parse', '--show-toplevel']), git(inside, ['rev-list', '--count', 'HEAD']), git(inside, ['symbolic-ref', '--short', 'HEAD'])]).toEqual([inside, '1', 'main']);
      expect(() => git(outsideRepo, ['rev-parse', '--verify', '-q', 'HEAD'])).toThrow();
      expect(fs.readdirSync(path.join(outsideRepo, '.git', 'refs', 'heads'))).toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('4466 no row wrote into the shared worktree', () => {
    expect(listFiles(worktreePath)).toEqual(worktreeFilesAtStart);
  });
});
