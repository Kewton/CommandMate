/**
 * The gate of form C (Issue #4466): a `/send` refused before the first body character leaves
 * only what the ledger names.
 *
 * Today's route, drivers and stores run for real over a fake tmux, a temporary database and a
 * temporary HOME. Before and after each send every table (listed from `sqlite_master`) and every
 * file under the test's own directory (HOME, the worktree, TMPDIR, the log and database
 * directories) is read, and each difference must be one line of the oracle's `LEDGER`, in the
 * number the stage says. The second reading is SETTLE_MS of the fake clock after the answer:
 * a write later than that, or by the agent's own hooks, is outside this gate. No agent, no tmux server and no CommandMate
 * is reached: the fake throws at any command it does not know, and the row prints it.
 * The clock takes the real I/O it counts as 0 seconds, so a timer that fires before that I/O answers (a membership check over its 1.4 s, the brief leaving as `provider_failed`) is outside this gate: #4466 ① handles it.
 *
 * @vitest-environment node
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import SqliteDatabase from 'better-sqlite3';
import type Database from 'better-sqlite3';
import type { NextRequest } from 'next/server';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, realpathSync, readFileSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/**
 * The machine the product talks to: tmux sessions in memory, what is typed recorded in
 * `typed`, git real but isolated, and anything else refused and recorded in `unexpected`.
 */
const tmux = vi.hoisted(() => ({
  sessions: new Map<string, { cwd: string; command: string; screen: string }>(),
  /** Everything that reached a pane and is neither a launch line nor a named key. */
  typed: [] as string[],
  /** The screens the product read, in order. */
  frames: [] as string[],
  /** Commands the fake knows and failed, but for the two questions whose answer is a failure. */
  failed: [] as string[],
  unexpected: [] as string[],
  /** Real git commands and real `fs/promises` calls not answered yet: the fake clock stands still for them. */
  realInFlight: 0,
  /** The `fs/promises` function that takes `ms` real milliseconds more, and how often it was called: a slow machine. */
  slow: null as null | { call: string; ms: number; hits: number },
  gitEnv: {} as Record<string, string | undefined>,
  onLaunch: null as null | ((session: { cwd: string; command: string; screen: string }, line: string) => void),
  onCall: null as null | ((args: string[]) => void),
}));

const NAMED_KEYS = vi.hoisted(() => new Set(['C-m', 'C-e', 'C-u', 'Enter', 'BSpace', 'Escape', 'Up', 'Down']));
/** A line that starts a tool: `… '/path/claude' …`, `… 'codex' …`. */
const LAUNCH_LINE = vi.hoisted(() => / '(?:[^']*\/)?(?:claude|codex)'(?:\s|$)/);

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  const { promisify } = await import('node:util');
  const { Writable } = await import('node:stream');
  type Done = (error: Error | null, stdout: string, stderr: string) => void;
  const fail = (text: string): Error => Object.assign(new Error(`Command failed: ${text}`), { code: 1, stderr: text });
  const nameOf = (args: string[]): string => {
    const at = args.indexOf('-t');
    return at < 0 ? '' : args[at + 1].replace(/^=/, '').replace(/:.*$/, '');
  };
  const runTmux = (args: string[]): string => {
    tmux.onCall?.(args);
    const [verb] = args;
    const target = nameOf(args);
    const session = tmux.sessions.get(target);
    if (verb === 'new-session') {
      tmux.sessions.set(args[args.indexOf('-s') + 1], { cwd: args[args.indexOf('-c') + 1], command: 'zsh', screen: 'me@host wt % ' });
      return '';
    }
    if (verb === 'list-sessions') return [...tmux.sessions].map(([name, s]) => `${name}\t1\t0\t${s.cwd}`).join('\n');
    if (verb === 'show-environment') throw fail('unknown variable');
    if (['set-option', 'set-hook', 'set-environment', 'new-window', 'resize-window', 'set-window-option', 'delete-buffer'].includes(verb)) return '';
    if (verb === 'show-options' || verb === 'list-clients') return '';
    if (verb === 'show-window-options') return 'manual';
    if (verb === 'load-buffer') {
      tmux.typed.push(args.join(' '));
      return '';
    }
    // As tmux answers for a name with no session (Issue #5027): exit 0, only the server's pid filled in.
    if (!session && verb === 'display-message' && args[args.length - 1].includes('#{session_id}')) {
      return `${args[args.length - 1].replace(/#\{([a-z_]+)\}/g, (_match, key: string) => (key === 'pid' ? '4242' : ''))}\n`;
    }
    if (!session) {
      if (verb !== 'has-session') tmux.failed.push(args.join(' '));
      throw fail(`can't find session: ${target}`);
    }
    if (verb === 'has-session') return '';
    if (verb === 'kill-session') {
      tmux.sessions.delete(target);
      return '';
    }
    if (verb === 'capture-pane') {
      tmux.frames.push(session.screen);
      return session.screen;
    }
    if (verb === 'display-message') {
      return args[args.length - 1]
        .replace('#{session_id}', () => '$1')
        .replace('#{pid}', '4242')
        .replace('#{session_path}', session.cwd)
        .replace('#{pane_current_path}', session.cwd)
        .replace('#{pane_current_command}', session.command)
        .replace('#{pane_pid}', '4242')
        .replace('#{window_width}', '200')
        .replace('#{window_height}', '1000') + '\n';
    }
    if (verb === 'send-keys') {
      const keys = args.slice(args.indexOf('-t') + 2);
      const launch = session.command === 'zsh' && keys.length === 2 && keys[1] === 'C-m' && LAUNCH_LINE.test(keys[0]);
      const prepares = session.command === 'zsh' && keys.join(' ') === 'unset CLAUDECODE C-m';
      if (!launch && !prepares && !keys.every((key) => NAMED_KEYS.has(key))) tmux.typed.push(args.join(' '));
      if (launch) tmux.onLaunch?.(session, keys[0]);
      return '';
    }
    if (verb === 'paste-buffer') {
      tmux.typed.push(args.join(' '));
      return '';
    }
    tmux.unexpected.push(`tmux ${args.join(' ')}`);
    throw fail(`unexpected tmux ${verb}`);
  };
  const answer = (file: string, args: string[]): string => {
    if (file === 'tmux') return runTmux(args);
    if (file === 'ps') return '1\n';
    tmux.unexpected.push(`${file} ${args.join(' ')}`);
    throw fail(`unexpected ${file}`);
  };
  const settle = (done: Done | undefined, make: () => string): void => {
    let out = '';
    let error: Error | null = null;
    try {
      out = make();
    } catch (thrown) {
      error = thrown as Error;
    }
    setImmediate(() => done?.(error, out, error ? String((error as { stderr?: string }).stderr) : ''));
  };
  const execFile = (file: string, args: string[], options?: unknown, callback?: unknown): unknown => {
    const done = (typeof options === 'function' ? options : callback) as Done | undefined;
    if (file === 'git') {
      tmux.realInFlight += 1;
      const given = (typeof options === 'object' ? options : {}) as Record<string, unknown>;
      return actual.execFile('git', args, { ...given, env: tmux.gitEnv as NodeJS.ProcessEnv, encoding: 'utf8' }, (error, stdout, stderr) => {
        tmux.realInFlight -= 1;
        done?.(error, String(stdout), String(stderr));
      });
    }
    settle(done, () => answer(file, args));
    return {
      stdin: new Writable({
        write(chunk, _encoding, next) {
          tmux.typed.push(`stdin ${String(chunk)}`);
          next();
        },
      }),
    };
  };
  const exec = (command: string, options?: unknown, callback?: unknown): void => {
    const done = (typeof options === 'function' ? options : callback) as Done | undefined;
    settle(done, () => {
      if (/^which (claude|codex)$/.test(command)) return `/fake/bin/${command.slice(6)}\n`;
      if (command.startsWith('tmux set-environment -g -u CLAUDECODE')) return '';
      tmux.unexpected.push(command);
      throw fail(`unexpected ${command}`);
    });
  };
  const promised = (fn: (...args: never[]) => unknown) => (...args: unknown[]) =>
    new Promise((resolve, reject) => {
      (fn as (...given: unknown[]) => unknown)(...args, (error: Error | null, stdout: string, stderr: string) =>
        error ? reject(Object.assign(error, { stdout, stderr })) : resolve({ stdout, stderr })
      );
    });
  Object.defineProperty(execFile, promisify.custom, { value: promised(execFile as never) });
  Object.defineProperty(exec, promisify.custom, { value: promised(exec as never) });
  const refuse = (what: string) => (...args: unknown[]): never => {
    tmux.unexpected.push(`${what} ${JSON.stringify(args.slice(0, 2))}`);
    throw new Error(`unexpected ${what}`);
  };
  const mocked = { ...actual, execFile, exec, spawn: refuse('spawn'), spawnSync: (file: string, args: string[]) => (file === 'codex' && args[0] === '--help' ? { status: 0, stdout: '', stderr: '' } : refuse('spawnSync')(file, args)), execSync: refuse('execSync'), execFileSync: refuse('execFileSync'), fork: refuse('fork') };
  return { ...mocked, default: mocked };
});

vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  // Taken before any row fakes the timers.
  const realSetTimeout = globalThis.setTimeout;
  /** Every function is counted, whatever its name; what answers no promise (`watch`, `glob`) has nothing to wait for. */
  const counted = (name: string, call: (...args: unknown[]) => unknown) => (...args: unknown[]): unknown => {
    const slow = tmux.slow?.call === name ? tmux.slow : null;
    if (slow) slow.hits += 1;
    const answer = slow ? new Promise((resolve) => realSetTimeout(resolve, slow.ms)).then(() => call(...args)) : call(...args);
    if (!(answer instanceof Promise)) return answer;
    tmux.realInFlight += 1;
    return answer.finally(() => { tmux.realInFlight -= 1; });
  };
  const mocked = Object.fromEntries(Object.entries(actual).map(([name, value]) => [name, typeof value === 'function' ? counted(name, value as (...args: unknown[]) => unknown) : value]));
  return { ...mocked, default: mocked };
});

// The product skips several of its writes in a test run; this gate has to see them.
vi.mock('@/lib/test-run-detection', () => ({ isUnderTest: () => false, isInsideVitestWorker: () => true }));
vi.mock('@/lib/db/db-instance', () => {
  const holder: { db: Database.Database | null } = { db: null };
  return {
    getDbInstance: () => holder.db ?? (() => { throw new Error('no database'); })(),
    setTestDb: (db: Database.Database | null) => void (holder.db = db),
    closeDbInstance: () => void (holder.db = null),
  };
});

import { POST } from '@/app/api/worktrees/[id]/send/route';
import * as dbInstance from '@/lib/db/db-instance';
import { createMessage, upsertWorktree } from '@/lib/db';
import { createRepository } from '@/lib/db/db-repository';
import { resetCacheForTesting } from '@/lib/tmux/tmux-capture-cache';
import { resetLiveBriefClaimsForTest } from '@/lib/session/session-brief';
import { getLogDir } from '@/config/log-config';
import { clearSendAttempts, getLastSendAttempt } from '@/lib/session/send-attempt-state';
import { createRelay } from '@/lib/db/relay-db';
import { setAskVersionProbeForTest } from '@/lib/ask/ask-correlation';
import { createAgentRole } from '@/lib/db/agent-roles-db';
import { setAgentInstances } from '@/lib/db/agent-instances-db';
import { getMemSettings, saveMemSettings } from '@/lib/db/mem-db';
import { openBoundary, readInstanceLifetime } from '@/lib/db/session-brief-db';
import { clearCachedClaudePath } from '@/lib/session/claude-session';
import { resolveSessionName } from '@/lib/cli-tools/session-name';
import { resetSessionLaunchFlightsForTest } from '@/lib/session/session-launch-flight';
import { resetLaunchRoleStateForTest } from '@/lib/session/role-launch';
import { resetInstanceInputLocks } from '@/lib/session/instance-input-lock';
import type { Worktree } from '@/types/models';
import { openMigratedFileDb } from '../../helpers/migrated-file-db';
import { makeTempDir, removeTempDir } from '../../helpers/temp-dir';
import { defineTableTest } from '../../helpers/table-test';
import { diffWriteSnapshots, measureFile, takeWriteSnapshot, type WriteItem } from '../../helpers/write-diff-snapshot';
import {
  CONTEXT_COLUMNS, COPIED_FILES, DATABASE_FILES, FRESH_ROWS, LEDGER, MASKED_COLUMNS, REFUSALS, STAGES, expectedRefusal, refusalOracle,
  type LedgerId, type Mask, type Refusal, type Stage, type Tool,
} from './send-refusal-write-diff-4466.oracle';

const FIXTURES = path.join(process.cwd(), 'tests/fixtures/tool-liveness-2070');
const frame = (name: string) => readFileSync(path.join(FIXTURES, name), 'utf8');
const READY = { claude: frame('claude-ready-21251.txt'), codex: frame('codex-ready-01491.txt') };
const EXITED = { claude: frame('claude-exited-21251.txt'), codex: frame('codex-exited-01491.txt').split('\n').filter((line) => line.trim() !== '').slice(-3).join('\n') };
/** Drawn by a tool still coming up: neither a composer nor a shell. */
const LOADING = 'Loading the workspace, please wait\n';
const BODY = '㊀㊁㊂';
const WT = 'wt-4466';
/** The clock of every row: the brief and the relay read it. */
const NOW = 1_800_000_000_000;
/** How long after the answer the second snapshot is taken. */
const SETTLE_MS = 5_000;

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

async function world(tool: Tool, mem: 'on' | 'off') {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'], now: NOW });
  const dir = makeTempDir('send-write-diff-4466-');
  const home = path.join(dir, 'home');
  const wt = path.join(dir, 'wt');
  const tmp = path.join(dir, 'tmp');
  const logs = path.join(dir, 'logs');
  const dbFile = path.join(dir, 'db', 'cm.db');
  for (const made of [home, wt, tmp, logs, path.dirname(dbFile)]) mkdirSync(made);
  const saved = { ...process.env };
  for (const key of Object.keys(process.env)) if (/^(CM_|MCBD_|DATABASE_PATH|CODEX_HOME|COPILOT_HOME|XDG_|GIT_|CLAUDE)/.test(key)) delete process.env[key];
  process.env.HOME = home;
  process.env.TMPDIR = tmp;
  // Unset, both fall back to `data/` of the checkout the tests run in.
  process.env.CM_LOG_DIR = logs;
  process.env.CM_DB_PATH = dbFile;
  tmux.gitEnv = { PATH: '/usr/bin:/bin', HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
  const real = await vi.importActual<typeof import('child_process')>('child_process');
  const git = (...args: string[]) => real.execFileSync('git', ['-C', wt, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { env: tmux.gitEnv as NodeJS.ProcessEnv });
  git('init', '-q', '-b', 'feature/a');
  writeFileSync(path.join(wt, 'README.md'), 'x\n');
  git('add', '-A'); git('commit', '-q', '-m', 'init');
  const db = openMigratedFileDb(dbFile, { foreignKeys: true });
  (dbInstance as unknown as { setTestDb: (db: Database.Database | null) => void }).setTestDb(db);
  const repo = createRepository(db, { name: 'repo', path: wt, cloneSource: 'local' });
  upsertWorktree(db, { id: WT, name: WT, path: wt, repositoryPath: wt, repositoryName: 'repo', cliToolId: tool } as Worktree);
  setAgentInstances(db, WT, [{ id: tool, cliTool: tool, alias: tool, order: 0 }]);
  const settings = getMemSettings(db, repo.id);
  saveMemSettings(db, repo.id, { version: settings.version, features: { ...settings.features, injectOnStart: true }, rules: [{ match: 'glob', pattern: '**', mode: mem === 'on' ? 'on' : 'off' }] });
  createMessage(db, { worktreeId: WT, role: 'user', content: 'before', messageType: 'normal', timestamp: new Date(1_700_000_000_000), cliToolId: tool, instanceId: tool });
  cleanups.push(() => {
    vi.useRealTimers();
    resetSessionLaunchFlightsForTest(); resetLaunchRoleStateForTest(); resetInstanceInputLocks();
    resetCacheForTesting(); resetLiveBriefClaimsForTest(); clearSendAttempts(); setAskVersionProbeForTest(null);
    (dbInstance as unknown as { setTestDb: (db: Database.Database | null) => void }).setTestDb(null);
    db.close();
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    tmux.sessions.clear(); tmux.typed.length = 0; tmux.frames.length = 0; tmux.failed.length = 0; tmux.unexpected.length = 0; tmux.slow = null; tmux.onLaunch = null; tmux.onCall = null;
    removeTempDir(dir);
  });
  const run = (screen: string, command: string = tool, cwd = wt) => void tmux.sessions.set(resolveSessionName(tool, WT), { cwd, command, screen });
  const pending = () => openBoundary(db, { worktreeId: WT, instanceId: tool, cliToolId: tool, lifetime: readInstanceLifetime(db, WT, tool), kind: 'launch', evidence: 'launch', openedAt: 1_700_000_000_000 });
  /** Random names of this world, spelled the same in every run. */
  const aliases: Array<[string, string]> = [[realpathSync(dir), '<dir>'], [dir, '<dir>'], [process.cwd(), '<checkout>'], [repo.id, '<repo>']];
  const snapshot = () => takeWriteSnapshot(db, dir, { skip: DATABASE_FILES, aliases });
  return { dir, wt, db, run, pending, aliases, snapshot };
}

type World = Awaited<ReturnType<typeof world>>;

async function send(body: Record<string, unknown>) {
  const request = new Request(`http://localhost/api/worktrees/${WT}/send`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content: BODY, ...body }) });
  let response: Response | undefined;
  let error: unknown;
  void POST(request as unknown as NextRequest, { params: Promise.resolve({ id: WT }) }).then((r) => { response = r; }, (e) => { error = e; });
  const start = Date.now();
  while (!response && !error && Date.now() - start < 200_000) {
    for (let i = 0; i < 10 || tmux.realInFlight > 0; i++) await new Promise((resolve) => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(100);
  }
  const waitedFor = `realInFlight ${tmux.realInFlight}, ${Date.now() - start} ms of the fake clock passed`;
  for (let waited = 0; waited < SETTLE_MS; waited += 100) {
    for (let i = 0; i < 5 || tmux.realInFlight > 0; i++) await new Promise((resolve) => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(100);
  }
  if (!response) throw error ?? new Error(`no answer: ${waitedFor}`);
  return { status: response.status, body: (await response.json()) as { sendOutcome?: string; error?: string } };
}

type Prepare = (w: World, tool: Tool) => Record<string, unknown>;

/** The launch line starts a tool that draws `screen`. */
function launches(screen: string): void {
  tmux.onLaunch = (session) => Object.assign(session, { command: 'node', screen });
}

/**
 * The tool starts and shows its composer, and loses it once the start is over: the route
 * records the initial branch after the start, and the next reading of the pane is the send's.
 */
function launchesThenLoses(w: World, tool: Tool): void {
  launches(READY[tool]);
  const started = w.db.prepare('SELECT initial_branch AS branch FROM worktrees WHERE id = ?');
  tmux.onCall = ([verb]) => {
    const [session] = tmux.sessions.values();
    if (verb === 'capture-pane' && session?.screen === READY[tool] && (started.get(WT) as { branch: string | null }).branch !== null) session.screen = LOADING;
  };
}

/** The claude binary is a file CLAUDE_PATH names, not what `which` answers. */
function namesClaudeByEnv(w: World): void {
  const file = path.join(w.dir, 'home', 'claude');
  writeFileSync(file, '', { mode: 0o755 });
  process.env.CLAUDE_PATH = file;
  clearCachedClaudePath();
  cleanups.push(clearCachedClaudePath);
}

function newRole(w: World) {
  const { id } = createAgentRole(w.db, { name: 'r', body: 'be brief' });
  w.aliases.push([id, '<role>']);
  return { state: 'role', roleId: id };
}

const PREPARE: Record<Stage, { mem?: 'off'; prepare: Prepare }> = {
  'foreign session': { prepare: (w, tool) => { w.run(READY[tool], tool, '/somewhere/else'); return {}; } },
  'launched, composer never shown': { prepare: () => { launches(LOADING); return {}; } },
  'launched, composer gone': { prepare: (w, tool) => { launchesThenLoses(w, tool); return {}; } },
  // The running process has no record of what it was started with, so the asked role is refused.
  'role refused': { prepare: (w, tool) => { w.run(READY[tool]); return { role: newRole(w) }; } },
  'role launched, composer gone': { prepare: (w, tool) => { launchesThenLoses(w, tool); return { role: newRole(w) }; } },
  'no brief, composer missing': { mem: 'off', prepare: (w) => { w.pending(); w.run(LOADING); return {}; } },
  'tool had exited, relaunched, composer never shown': {
    prepare: (w, tool) => { w.pending(); w.run(EXITED[tool], 'zsh'); launches(LOADING); return {}; },
  },
  'brief claimed, composer missing': { prepare: (w) => { w.pending(); w.run(LOADING); return {}; } },
  'explicit brief, composer missing': { prepare: (w) => { w.run(LOADING); return { brief: 'force' }; } },
  'relay, composer missing': {
    prepare: (w, tool) => {
      w.run(LOADING);
      upsertWorktree(w.db, { id: 'other', name: 'other', path: path.join(w.dir, 'other'), repositoryPath: w.wt, repositoryName: 'repo', cliToolId: 'claude' } as Worktree);
      const relay = createRelay(w.db, {
        from: { worktreeId: 'other', instanceId: 'claude' }, to: { worktreeId: WT, instanceId: tool }, hops: 1, expiresAt: NOW + 600_000, bindMode: 'bound',
      });
      return { relayId: relay.id };
    },
  },
  'ask, composer missing': {
    prepare: (w) => {
      w.run(LOADING);
      setAskVersionProbeForTest(async () => '99.0.0');
      return { ask: { id: '7a1f2c3d-0000-4000-8000-000000000001', protocol: 1 } };
    },
  },
};

const SHAPES: Record<Mask, RegExp> = {
  id: /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/,
  claim: /^[0-9a-f-]{36}:[0-9a-f-]{36}$/,
  time: /^1[6-9]\d{11}$/,
  hash: /^[0-9a-f]{12,64}$/,
  bytes: /^[1-9]\d*$/,
  path: /^\//,
};

const aliased = (w: Pick<World, 'aliases'>, text: string): string => w.aliases.reduce((now, [from, to]) => now.replaceAll(from, to), text);
/** A path without the fingerprints in its file name. */
const unhashed = (text: string): string => text.replace(/(?<=-)[0-9a-f]{8,}/g, '<hash>');

/** A value as the ledger spells it: masked only where the oracle says so, and only when it has that shape. */
function spell(w: Pick<World, 'aliases'>, table: string, column: string, raw: unknown): string {
  const mask = MASKED_COLUMNS[table]?.[column];
  const text = aliased(w, JSON.stringify(raw) ?? String(raw));
  if (!mask || raw === null || !SHAPES[mask].test(String(raw))) return text;
  return mask === 'path' ? unhashed(text) : `<${mask}>`;
}

/** A write as the ledger spells it. */
function lineOf(w: Pick<World, 'aliases'>, item: WriteItem): string {
  if ('path' in item) {
    const source = COPIED_FILES[item.path];
    const copied = source && measureFile(path.join(process.cwd(), source), w.aliases);
    const contents = [item.before, item.after].filter((content) => content !== undefined);
    return `${item.kind} ${unhashed(aliased(w, item.path))} ${contents.map((content) => (content === copied ? `<same as ${source}>` : content)).join(' -> ')}`;
  }
  const masked = Object.keys(MASKED_COLUMNS[item.table] ?? {});
  const at = `${item.table}${masked.includes('id') || masked.includes('ask_id') ? '["<id>"]' : item.key}`;
  const named = (columns: readonly string[]) => columns.map((name) => `${name}=${spell(w, item.table, name, item.row[name])}`).join(' ');
  if (item.kind === 'column') {
    const { table, column } = item;
    const context = CONTEXT_COLUMNS[table];
    return `${at}.${column}: ${spell(w, table, column, item.before)} -> ${spell(w, table, column, item.after)}${context ? ` (${named(context)})` : ''}`;
  }
  // Every column of the row, but for those FRESH_ROWS compares one by one.
  const fresh = Object.keys(FRESH_ROWS[item.table] ?? {});
  return `${item.kind} ${at} ${named(Object.keys(item.row).filter((name) => !fresh.includes(name)))}`;
}

/** Each write into its one line of the ledger; what has none, or two, is returned with its content. */
function classify(w: Pick<World, 'aliases'>, items: WriteItem[]): Pick<Refusal, 'unlisted' | 'writes'> {
  const writes: Partial<Record<LedgerId, number>> = {};
  const unlisted: string[] = [];
  for (const item of items) {
    const line = lineOf(w, item);
    const ids = (Object.keys(LEDGER) as LedgerId[]).filter((id) => LEDGER[id].line === line);
    if (ids.length === 1) writes[ids[0]] = (writes[ids[0]] ?? 0) + 1;
    else unlisted.push(`${ids.length} lines: ${line}`);
  }
  return { unlisted, writes };
}

const holdsBody = (text: string): boolean => [...BODY].some((character) => text.includes(character));

/** The writes that hold any character of the body, in a row or in a file. */
function bodyWrites(w: World, items: WriteItem[]): string[] {
  return items
    .filter((item) => {
      if (!('path' in item)) return holdsBody(JSON.stringify(item.kind === 'column' ? item.after : item.row) ?? '');
      const file = path.join(w.dir, item.path);
      return holdsBody(item.path) || (existsSync(file) && statSync(file).isFile() && holdsBody(readFileSync(file, 'utf8')));
    })
    .map((item) => lineOf(w, item));
}

/** The screens read, each named once per run of the same one. */
function screens(tool: Tool): string[] {
  const names = tmux.frames.map((screen) =>
    screen === READY[tool] ? 'composer' : screen === LOADING ? 'loading' : screen === EXITED[tool] ? 'exited' : 'shell'
  );
  return names.filter((name, index) => name !== names[index - 1]);
}

async function refuse(stage: Stage, tool: Tool, arrange?: (w: World) => void): Promise<Refusal> {
  const { mem = 'on', prepare } = PREPARE[stage];
  const w = await world(tool, mem);
  const body = prepare(w, tool);
  arrange?.(w);
  const before = w.snapshot();
  const answer = await send(body);
  const inTransaction = w.db.inTransaction;
  const after = w.snapshot();
  const items = diffWriteSnapshots(before, after, FRESH_ROWS);
  const said = answer.body.error ?? '';
  return {
    status: answer.status,
    sendOutcome: answer.body.sendOutcome as Refusal['sendOutcome'],
    reason: getLastSendAttempt({ worktreeId: WT, cliToolId: tool, instanceId: tool })?.reason ?? null,
    refusal: REFUSALS.find((text) => said.includes(text)) ?? said,
    screens: screens(tool),
    tables: Object.keys(after.tables).length,
    places: Object.keys(after.files).filter((name) => !name.includes(path.sep)),
    inTransaction,
    typed: [...tmux.typed],
    bodyWrites: bodyWrites(w, items),
    unknownCommands: [...tmux.unexpected],
    failedCommands: [...tmux.failed],
    ...classify(w, items),
  };
}

defineTableTest<Refusal>({
  name: 'what a /send refused before the first body character leaves (Issue #4466)',
  axes: {
    stage: { values: STAGES, neutral: 'foreign session' },
    tool: { values: ['claude', 'codex'], neutral: 'claude' },
  },
  oracle: refusalOracle,
  run: (row) => refuse(row.stage as Stage, row.tool as Tool),
});

describe('the gate itself', () => {
  const ready = (tool: Tool): string => READY[tool].replace(/^([❯›]).*$/gmu, '$1 ');

  it.each(['claude', 'codex'] as const)('sees the body when %s is ready and the send types it', async (tool) => {
    const w = await world(tool, 'on');
    w.run(ready(tool));
    await send({});
    const target = `=${resolveSessionName(tool, WT)}:`;
    // Issue #4759: codex is given it as a paste. The buffer's number is the process's own.
    const buffer = /^load-buffer -b (cm-send-\d+-\d+) -$/.exec(tmux.typed[0] ?? '')?.[1];
    expect(tmux.typed).toEqual(
      tool === 'codex'
        ? [`load-buffer -b ${buffer} -`, `stdin ${BODY}`, `paste-buffer -p -r -d -b ${buffer} -t ${target}`]
        : [`send-keys -t ${target} -l -- ${BODY}`]
    );
  });

  it('sees the body in the rows of a send that went through', async () => {
    const w = await world('claude', 'on');
    w.run(ready('claude'));
    const before = w.snapshot();
    const answer = await send({});
    expect(answer.status).toBe(201);
    expect(bodyWrites(w, diffWriteSnapshots(before, w.snapshot(), FRESH_ROWS)).map((line) => line.split(' ').slice(0, 2).join(' '))).toEqual([
      'row-added chat_messages["<id>"]',
      'worktrees["wt-4466"].last_user_message: "before"',
    ]);
  });

  it('sees a body that is pasted, from stdin or from a file, and text typed without -l', async () => {
    const w = await world('claude', 'on');
    const { execFile } = await import('child_process');
    w.run(READY.claude);
    const name = resolveSessionName('claude', WT);
    const calls: Array<[string[], string?]> = [
      [['load-buffer', '-b', 'b', '-'], 'pasted'],
      [['load-buffer', '-b', 'b', '/tmp/body']],
      [['paste-buffer', '-b', 'b', '-t', `=${name}:`]],
      [['send-keys', '-t', `=${name}:`, 'stray words']],
      [['send-keys', '-t', `=${name}:`, 'C-e', 'C-u']],
    ];
    for (const [args, input] of calls) {
      await new Promise<void>((resolve, reject) => {
        const child = execFile('tmux', args, (error) => (error ? reject(error) : resolve()));
        if (input !== undefined) child.stdin?.end(input);
      });
    }
    expect(tmux.typed).toEqual([
      'load-buffer -b b -',
      'stdin pasted',
      'load-buffer -b b /tmp/body',
      `paste-buffer -b b -t =${name}:`,
      `send-keys -t =${name}: stray words`,
    ]);
  });

  // The checkout's own `data/` is not looked at: a running server writes there too.
  it('keeps the log and database directories of the send inside the snapshot, where a new and an overwritten log show', async () => {
    const w = await world('codex', 'on');
    expect(getLogDir()).toBe(path.join(w.dir, 'logs'));
    expect(process.env.CM_DB_PATH).toBe(path.join(w.dir, 'db', 'cm.db'));
    expect(Object.keys(process.env).filter((key) => /^(MCBD_|DATABASE_PATH)/.test(key))).toEqual([]);
    PREPARE['launched, composer gone'].prepare(w, 'codex');
    const log = path.join(getLogDir(), 'old.log');
    writeFileSync(log, 'a');
    const before = w.snapshot();
    await send({});
    expect(getLogDir()).toBe(path.join(w.dir, 'logs'));
    expect(classify(w, diffWriteSnapshots(before, w.snapshot(), FRESH_ROWS)).unlisted).toEqual([]);

    const sent = w.snapshot();
    writeFileSync(log, 'b');
    writeFileSync(path.join(getLogDir(), 'new.log'), 'a');
    expect(diffWriteSnapshots(sent, w.snapshot(), FRESH_ROWS).map((item) => ('path' in item ? `${item.kind} ${item.path}` : item.table))).toEqual([
      'file-added logs/new.log',
      'file-changed logs/old.log',
    ]);
  });

  // Guards the whole loop of `send()`: while real I/O is awaited the fake clock stands still, whichever `fs/promises` function it is.
  // Without that, 20 ms ran the brief out of its time and the longer ones ran the whole send out (`no answer`).
  it.each<{ call: string; ms: number; arrange?: (w: World) => void }>([
    { call: 'realpath', ms: 20 },
    { call: 'realpath', ms: 200 },
    // `getClaudePath()` asks for it when CLAUDE_PATH names the binary.
    { call: 'access', ms: 1_000, arrange: namesClaudeByEnv },
  ])('holds the fake clock through the whole send while each real $call takes $ms ms more', async ({ call, ms, arrange }) => {
    const slow = (tmux.slow = { call, ms, hits: 0 });
    expect(await refuse('role launched, composer gone', 'claude', arrange)).toStrictEqual(expectedRefusal('role launched, composer gone', 'claude'));
    expect(slow.hits).toBeGreaterThan(0);
  }, 60_000);

  it('returns a write the ledger does not name, with its content', () => {
    const { unlisted, writes } = classify({ aliases: [] }, [
      { kind: 'file-added', path: 'home/.commandmate/stray', after: '1:ab' },
      { kind: 'row-added', table: 'tasks', key: '["t"]', row: { title: 'left behind' } },
      { kind: 'column', table: 'worktrees', key: '["wt-4466"]', column: 'initial_branch', before: null, after: 'feature/b', row: {} },
    ]);
    expect(writes).toEqual({});
    expect(unlisted).toEqual([
      '0 lines: file-added home/.commandmate/stray 1:ab',
      '0 lines: row-added tasks["t"] title="left behind"',
      '0 lines: worktrees["wt-4466"].initial_branch: null -> "feature/b"',
    ]);
  });

  it('leaves to form C only the boundary of a send with no brief, and allows the relay and ask records by name', () => {
    const idsIn = (list: string) => Object.entries(LEDGER).filter(([, entry]) => entry.list === list).map(([id]) => id);
    expect(idsIn('CURRENT_EXTRA')).toEqual([
      '§2-9 at claude', '§2-9 at codex', '§2-9 reason claude', '§2-9 reason codex', '§2-9 skipped claude', '§2-9 skipped codex',
    ]);
    expect(idsIn('ALLOWED').filter((id) => !id.startsWith('§2-'))).toEqual([
      'relay attempt claude', 'relay attempt codex', 'relay failed claude', 'relay failed codex', 'relay owner claude', 'relay owner codex',
      'relay updated claude', 'relay updated codex', 'ask claude', 'ask codex',
    ]);
    expect(idsIn('KNOWN_LIMIT')).toEqual([]);
  });

  it('names every write once, and has no line that no stage leaves', () => {
    const lines = Object.values(LEDGER).map(({ line }) => line);
    expect(new Set(lines).size).toBe(lines.length);
    const used = new Set(STAGES.flatMap((stage) => (['claude', 'codex'] as const).flatMap((tool) => Object.keys(expectedRefusal(stage, tool).writes))));
    expect([...used].sort()).toEqual(Object.keys(LEDGER).sort());
  });
});

describe('the snapshot and its difference', () => {
  it('reads rows and files that were added, changed and removed, in every directory', () => {
    const dir = makeTempDir('write-diff-snapshot-');
    const db = new SqliteDatabase(':memory:');
    try {
      db.exec("CREATE TABLE keyed (id TEXT PRIMARY KEY, a TEXT, b INTEGER); CREATE TABLE plain (a TEXT); CREATE TABLE counted (id INTEGER PRIMARY KEY AUTOINCREMENT)");
      db.exec("INSERT INTO keyed VALUES ('kept', 'x', 1), ('changed', 'x', 1), ('removed', 'x', 1); INSERT INTO plain VALUES ('one')");
      for (const made of ['one', 'two']) mkdirSync(path.join(dir, made));
      const at = (name: string) => path.join(dir, name);
      for (const name of ['one/kept', 'one/changed', 'one/removed', 'two/skipped']) writeFileSync(at(name), 'a');
      const options = { skip: ['two/skipped'], aliases: [[dir, '<dir>']] as Array<[string, string]> };
      const before = takeWriteSnapshot(db, dir, options);
      expect(Object.keys(before.tables)).toEqual(['counted', 'keyed', 'plain', 'sqlite_sequence']);

      db.exec("UPDATE keyed SET a = 'y' WHERE id = 'changed'; DELETE FROM keyed WHERE id = 'removed'; INSERT INTO keyed VALUES ('added', 'z', 2)");
      db.exec("INSERT INTO plain VALUES ('two'); INSERT INTO counted DEFAULT VALUES; DELETE FROM counted");
      writeFileSync(at('one/changed'), 'b');
      unlinkSync(at('one/removed'));
      writeFileSync(at('one/added'), `in ${dir}`);
      writeFileSync(at('two/added'), 'a');
      writeFileSync(at('two/skipped'), 'b');
      symlinkSync('added', at('two/link'));
      mkdirSync(at('two/empty'));

      const A = '1:ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb';
      const B = '1:3e23e8160039594a33894f6564e1b1348bbd7a0088d42c4acb73eeaed59c009d';
      expect(diffWriteSnapshots(before, takeWriteSnapshot(db, dir, options), { keyed: { b: 1 } })).toEqual([
        { kind: 'row-added', table: 'keyed', key: '["added"]', row: { id: 'added', a: 'z', b: 2 } },
        { kind: 'column', table: 'keyed', key: '["added"]', column: 'b', before: 1, after: 2, row: { id: 'added', a: 'z', b: 2 } },
        { kind: 'column', table: 'keyed', key: '["changed"]', column: 'a', before: 'x', after: 'y', row: { id: 'changed', a: 'y', b: 1 } },
        { kind: 'row-removed', table: 'keyed', key: '["removed"]', row: { id: 'removed', a: 'x', b: 1 } },
        { kind: 'row-added', table: 'plain', key: '[2]', row: { __rowid: 2, a: 'two' } },
        { kind: 'row-added', table: 'sqlite_sequence', key: '[1]', row: { __rowid: 1, name: 'counted', seq: 1 } },
        { kind: 'file-added', path: 'one/added', before: undefined, after: `8:${createHash('sha256').update('in <dir>').digest('hex')}` },
        { kind: 'file-changed', path: 'one/changed', before: A, after: B },
        { kind: 'file-removed', path: 'one/removed', before: A, after: undefined },
        { kind: 'file-added', path: 'two/added', before: undefined, after: A },
        { kind: 'file-added', path: 'two/empty', before: undefined, after: 'dir' },
        { kind: 'file-added', path: 'two/link', before: undefined, after: 'link:added' },
      ]);
    } finally {
      db.close();
      removeTempDir(dir);
    }
  });
});
