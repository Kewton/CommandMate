/**
 * The gate of form C (Issue #4466): a `/send` refused before the first body character leaves
 * only what the ledger names.
 *
 * Today's route, drivers and stores run for real over a fake tmux, a temporary database and a
 * temporary HOME. Before and after each send every table (listed from `sqlite_master`) and every
 * file under HOME, the worktree and TMPDIR is read, and each difference must be one line of the
 * oracle's `LEDGER`, in the number the stage says. No agent, no tmux server and no CommandMate
 * is reached: the fake throws at any command it does not know, and the row prints it.
 *
 * @vitest-environment node
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type Database from 'better-sqlite3';
import type { NextRequest } from 'next/server';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/**
 * The machine the product talks to: tmux sessions in memory, every key and paste recorded in
 * `sent`, git real but isolated, and anything else refused and recorded in `unexpected`.
 */
const tmux = vi.hoisted(() => ({
  sessions: new Map<string, { cwd: string; command: string; screen: string }>(),
  sent: [] as string[],
  unexpected: [] as string[],
  gitInFlight: 0,
  gitEnv: {} as Record<string, string | undefined>,
  onLaunch: null as null | ((session: { cwd: string; command: string; screen: string }, line: string) => void),
  onCall: null as null | ((args: string[]) => void),
}));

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
    if (verb === 'load-buffer') return '';
    if (!session) throw fail(`can't find session: ${target}`);
    if (verb === 'has-session') return '';
    if (verb === 'kill-session') {
      tmux.sessions.delete(target);
      return '';
    }
    if (verb === 'capture-pane') return session.screen;
    if (verb === 'display-message') {
      return args[args.length - 1]
        .replace('#{session_path}', session.cwd)
        .replace('#{pane_current_path}', session.cwd)
        .replace('#{pane_current_command}', session.command)
        .replace('#{pane_pid}', '4242')
        .replace('#{window_width}', '200')
        .replace('#{window_height}', '1000') + '\n';
    }
    if (verb === 'send-keys' || verb === 'paste-buffer') {
      tmux.sent.push(args.slice(1).join(' '));
      if (args[args.length - 1] === 'C-m' && / '(?:[^']*\/)?(?:claude|codex)'(?:\s|$)/.test(args[3] ?? '')) tmux.onLaunch?.(session, args[3]);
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
      tmux.gitInFlight += 1;
      const given = (typeof options === 'object' ? options : {}) as Record<string, unknown>;
      return actual.execFile('git', args, { ...given, env: tmux.gitEnv as NodeJS.ProcessEnv, encoding: 'utf8' }, (error, stdout, stderr) => {
        tmux.gitInFlight -= 1;
        done?.(error, String(stdout), String(stderr));
      });
    }
    settle(done, () => answer(file, args));
    return {
      stdin: new Writable({
        write(chunk, _encoding, next) {
          tmux.sent.push(`stdin ${String(chunk)}`);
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
import { clearSendAttempts } from '@/lib/session/send-attempt-state';
import { createRelay } from '@/lib/db/relay-db';
import { setAskVersionProbeForTest } from '@/lib/ask/ask-correlation';
import { createAgentRole } from '@/lib/db/agent-roles-db';
import { setAgentInstances } from '@/lib/db/agent-instances-db';
import { getMemSettings, saveMemSettings } from '@/lib/db/mem-db';
import { openBoundary, readInstanceLifetime } from '@/lib/db/session-brief-db';
import { resolveSessionName } from '@/lib/cli-tools/session-name';
import { resetSessionLaunchFlightsForTest } from '@/lib/session/session-launch-flight';
import { resetLaunchRoleStateForTest } from '@/lib/session/role-launch';
import { resetInstanceInputLocks } from '@/lib/session/instance-input-lock';
import type { Worktree } from '@/types/models';
import { openMigratedFileDb } from '../../helpers/migrated-file-db';
import { makeTempDir, removeTempDir } from '../../helpers/temp-dir';
import { defineTableTest } from '../../helpers/table-test';
import { diffWriteSnapshots, takeWriteSnapshot, type SnapshotRow, type WriteItem } from '../../helpers/write-diff-snapshot';
import {
  CONTEXT_COLUMNS, FRESH_ROWS, LEDGER, ROW_COLUMNS, STAGES, expectedRefusal,
  type LedgerId, type Refusal, type Stage, type Tool,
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

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

async function world(tool: Tool, mem: 'on' | 'off') {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'], now: NOW });
  const dir = makeTempDir('send-write-diff-4466-');
  const home = path.join(dir, 'home');
  const wt = path.join(dir, 'wt');
  const tmp = path.join(dir, 'tmp');
  mkdirSync(home); mkdirSync(wt); mkdirSync(tmp); mkdirSync(path.join(dir, 'db'));
  const saved = { ...process.env };
  for (const key of Object.keys(process.env)) if (/^(CM_|CODEX_HOME|COPILOT_HOME|XDG_|GIT_|CLAUDE)/.test(key)) delete process.env[key];
  process.env.HOME = home;
  process.env.TMPDIR = tmp;
  tmux.gitEnv = { PATH: '/usr/bin:/bin', HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
  const real = await vi.importActual<typeof import('child_process')>('child_process');
  const git = (...args: string[]) => real.execFileSync('git', ['-C', wt, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { env: tmux.gitEnv as NodeJS.ProcessEnv });
  git('init', '-q', '-b', 'feature/a');
  writeFileSync(path.join(wt, 'README.md'), 'x\n');
  git('add', '-A'); git('commit', '-q', '-m', 'init');
  const db = openMigratedFileDb(path.join(dir, 'db', 'cm.db'), { foreignKeys: true });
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
    tmux.sessions.clear(); tmux.sent.length = 0; tmux.unexpected.length = 0; tmux.onLaunch = null; tmux.onCall = null;
    removeTempDir(dir);
  });
  const run = (screen: string, command: string = tool, cwd = wt) => void tmux.sessions.set(resolveSessionName(tool, WT), { cwd, command, screen });
  const pending = () => openBoundary(db, { worktreeId: WT, instanceId: tool, cliToolId: tool, lifetime: readInstanceLifetime(db, WT, tool), kind: 'launch', evidence: 'launch', openedAt: 1_700_000_000_000 });
  return { dir, roots: { home, wt, tmp }, wt, db, run, pending };
}

type World = Awaited<ReturnType<typeof world>>;

async function send(body: Record<string, unknown>) {
  const request = new Request(`http://localhost/api/worktrees/${WT}/send`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content: BODY, ...body }) });
  let response: Response | undefined;
  let error: unknown;
  void POST(request as unknown as NextRequest, { params: Promise.resolve({ id: WT }) }).then((r) => { response = r; }, (e) => { error = e; });
  const start = Date.now();
  while (!response && !error && Date.now() - start < 200_000) {
    for (let i = 0; i < 10 || tmux.gitInFlight > 0; i++) await new Promise((resolve) => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(100);
  }
  for (let i = 0; i < 50; i++) await new Promise((resolve) => setImmediate(resolve));
  if (!response) throw error ?? new Error('no answer');
  return { status: response.status, body: (await response.json()) as { sendOutcome?: string } };
}

type Prepare = (w: World, tool: Tool) => Record<string, unknown>;

/** The launch line starts a tool that draws `screen`. */
function launches(screen: string): void {
  tmux.onLaunch = (session) => Object.assign(session, { command: 'node', screen });
}

/** The tool starts and shows its composer, which is gone by the time the send looks for it. */
function launchesThenLoses(tool: Tool): void {
  launches(READY[tool]);
  let reads = 0;
  tmux.onCall = ([verb]) => {
    const [session] = tmux.sessions.values();
    if (verb === 'capture-pane' && session?.screen === READY[tool] && ++reads > 3) session.screen = LOADING;
  };
}

const newRole = (w: World) => ({ state: 'role', roleId: createAgentRole(w.db, { name: 'r', body: 'be brief' }).id });

const PREPARE: Record<Stage, { mem?: 'off'; prepare: Prepare }> = {
  'foreign session': { prepare: (w, tool) => { w.run(READY[tool], tool, '/somewhere/else'); return {}; } },
  'launched, composer never shown': { prepare: () => { launches(LOADING); return {}; } },
  'launched, composer gone': { prepare: (_w, tool) => { launchesThenLoses(tool); return {}; } },
  // The running process has no record of what it was started with, so the asked role is refused.
  'role refused': { prepare: (w, tool) => { w.run(READY[tool]); return { role: newRole(w) }; } },
  'role launched, composer gone': { prepare: (w, tool) => { launchesThenLoses(tool); return { role: newRole(w) }; } },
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

const named = (row: SnapshotRow, columns: readonly string[]): string => columns.map((name) => `${name}=${JSON.stringify(row[name])}`).join(' ');

/** A write as the ledger spells it. */
function lineOf(item: WriteItem): string {
  if ('path' in item) return `${item.kind} ${item.path.replace(/(?<=-)[0-9a-f]{8,}/g, '<hash>')}`;
  const ids = (text: string): string => text.replace(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, '<id>');
  const at = ids(`${item.table}${item.key}`);
  if (item.kind !== 'column') {
    const columns = ROW_COLUMNS[item.table];
    return ids(`${item.kind} ${at}${columns ? ` ${named(item.row, columns)}` : ''}`);
  }
  const value = (raw: unknown): string => {
    if (typeof raw === 'number' && raw >= 1_600_000_000_000) return '<time>';
    if (typeof raw === 'number' && raw > 0 && item.column === 'brief_bytes') return '<bytes>';
    return ids(JSON.stringify(raw) ?? String(raw));
  };
  const context = CONTEXT_COLUMNS[item.table];
  return `${at}.${item.column}: ${value(item.before)} -> ${value(item.after)}${context ? ` (${named(item.row, context)})` : ''}`;
}

/** Each write into its one line of the ledger; what has none, or two, is returned with its content. */
function classify(items: WriteItem[]): Pick<Refusal, 'unlisted' | 'writes'> {
  const writes: Partial<Record<LedgerId, number>> = {};
  const unlisted: string[] = [];
  for (const item of items) {
    const line = lineOf(item);
    const ids = (Object.keys(LEDGER) as LedgerId[]).filter((id) => LEDGER[id].line === line);
    if (ids.length === 1) writes[ids[0]] = (writes[ids[0]] ?? 0) + 1;
    else unlisted.push(`${ids.length} lines: ${line} ${'row' in item ? JSON.stringify(item.row) : ''}`);
  }
  return { unlisted, writes };
}

/** What reached the pane as text: a literal key, a paste, or any character of the body. */
const typedText = (): string[] =>
  tmux.sent.filter((line) => / -l /.test(line) || line.startsWith('stdin ') || [...BODY].some((character) => line.includes(character)));

async function refuse(stage: Stage, tool: Tool): Promise<Refusal> {
  const { mem = 'on', prepare } = PREPARE[stage];
  const w = await world(tool, mem);
  const body = prepare(w, tool);
  const before = takeWriteSnapshot(w.db, w.roots);
  const answer = await send(body);
  const after = takeWriteSnapshot(w.db, w.roots);
  return {
    status: answer.status,
    sendOutcome: answer.body.sendOutcome as Refusal['sendOutcome'],
    tables: Object.keys(after.tables).length,
    typed: typedText(),
    unknownCommands: [...tmux.unexpected],
    ...classify(diffWriteSnapshots(before, after, FRESH_ROWS)),
  };
}

defineTableTest<Refusal>({
  name: 'what a /send refused before the first body character leaves (Issue #4466)',
  axes: {
    stage: { values: STAGES, neutral: 'foreign session' },
    tool: { values: ['claude', 'codex'], neutral: 'claude' },
  },
  oracle: (row) => expectedRefusal(row.stage as Stage, row.tool as Tool),
  run: (row) => refuse(row.stage as Stage, row.tool as Tool),
});

describe('the gate itself', () => {
  it.each(['claude', 'codex'] as const)('sees the body when %s is ready and the send types it', async (tool) => {
    const w = await world(tool, 'on');
    w.run(READY[tool].replace(/^([❯›]).*$/gmu, '$1 '));
    await send({});
    expect(typedText()).toEqual([`-t =${resolveSessionName(tool, WT)}: -l -- ${BODY}`]);
  });

  it('returns a write the ledger does not name, with its content', () => {
    const { unlisted, writes } = classify([
      { kind: 'file-added', path: 'home/.commandmate/stray' },
      { kind: 'row-added', table: 'tasks', key: '["t"]', row: { title: 'left behind' } },
      { kind: 'column', table: 'worktrees', key: '["wt-4466"]', column: 'initial_branch', before: null, after: 'feature/b', row: {} },
    ]);
    expect(writes).toEqual({});
    expect(unlisted).toEqual([
      '0 lines: file-added home/.commandmate/stray ',
      '0 lines: row-added tasks["t"] {"title":"left behind"}',
      '0 lines: worktrees["wt-4466"].initial_branch: null -> "feature/b" {}',
    ]);
  });

  it('names every write once, and has no line that no stage leaves', () => {
    const lines = Object.values(LEDGER).map(({ line }) => line);
    expect(new Set(lines).size).toBe(lines.length);
    const used = new Set(STAGES.flatMap((stage) => (['claude', 'codex'] as const).flatMap((tool) => Object.keys(expectedRefusal(stage, tool).writes))));
    expect([...used].sort()).toEqual(Object.keys(LEDGER).sort());
  });
});
