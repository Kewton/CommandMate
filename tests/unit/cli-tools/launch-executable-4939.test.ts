/**
 * Issue #4939: which executable a launch line names.
 *
 * The server decides "is codex installed?" on its own PATH, but the bare name it
 * then typed was resolved again by the pane's login shell, whose rc rebuilds PATH.
 * In UAT isolation the two disagreed and the real codex was started in place of
 * the fake one. Under isolation the line now names the absolute path the server's
 * PATH gives, and nothing changes outside it.
 *
 * Positive controls (red on the code before this Issue): every isolated row of the
 * five tools, the refusals, the `--help` / install-check rows and the relaunch; and on
 * the first fix of it: the executable that changes between the check and the start, the
 * CODEX_HOME in other letters, through a link or swapped later, and the role's file
 * written before the refusal.
 * Negative controls (green on it): all nine lines with isolation unset, and the
 * four launches isolation does not touch.
 *
 * The expectation of the tables is the oracle's (launch-executable-4939.oracle.ts,
 * which does not import src/). No real agent can start here: PATH holds the
 * directory of fakes and a directory with a link to `which`, and nothing else. tmux is
 * replaced; HOME, CODEX_HOME and every other home are under a `mkdtemp` directory
 * removed in `afterEach`.
 *
 * @vitest-environment node
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTempDir } from '../../helpers/temp-dir';
import { defineTableTest } from '../../helpers/table-test';
import {
  BIN_DIRECTORIES,
  CHANGES,
  CODEX_HOME_CASES,
  DRIVERS,
  ISOLATIONS,
  changedExecutableOracle,
  codexHomeOracle,
  codexHomeRefusal,
  codexLine,
  launchLineOracle,
  missingExecutableOracle,
  RESOLVED_DRIVERS,
  type Change,
  type CodexHomeCase,
  type Driver,
  type Isolation,
  type LaunchOutcome,
  type Refusal,
  type RefusalOutcome,
  type Started,
} from './launch-executable-4939.oracle';

/** What the server itself started and looked up, and what it typed. */
const seen = vi.hoisted(() => ({
  processes: [] as string[][],
  lookups: [] as Array<[string, string | null]>,
  typed: [] as string[],
  sessions: new Set<string>(),
  frames: [] as string[],
  paneCommand: 'zsh',
  stopAtLine: true,
  /** Run when a launch asks tmux for its pane: after the install check, before the start. */
  onPaneLookup: null as (() => void) | null,
  onPaneCreated: null as (() => void) | null,
  onTyped: null as ((text: string) => void) | null,
}));

// Every way child_process starts something, so no lookup can go by unseen.
vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  const { promisify } = await import('node:util');
  type Loose = (...args: unknown[]) => unknown;
  const watch = (name: 'exec' | 'execFile' | 'execSync' | 'execFileSync' | 'spawn' | 'spawnSync'): Loose => {
    const real = actual[name] as unknown as Loose;
    const note = (args: unknown[]): void => {
      seen.processes.push([name, String(args[0]), ...(Array.isArray(args[1]) ? args[1].map(String) : [])]);
    };
    const watched: Loose = (...args) => {
      note(args);
      return real(...args);
    };
    if (name === 'exec' || name === 'execFile') {
      // `promisify()` of these two answers `{ stdout, stderr }` only through this symbol.
      const promised = promisify(actual[name]) as unknown as Loose;
      Object.defineProperty(watched, promisify.custom, {
        value: (...args: unknown[]) => {
          note(args);
          return promised(...args);
        },
      });
    }
    return watched;
  };
  const watched = {
    exec: watch('exec'),
    execFile: watch('execFile'),
    execSync: watch('execSync'),
    execFileSync: watch('execFileSync'),
    spawn: watch('spawn'),
    spawnSync: watch('spawnSync'),
  };
  return { ...actual, ...watched, default: { ...actual, ...watched } };
});
vi.mock('@/lib/cli-tools/copilot-executable', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/cli-tools/copilot-executable')>();
  return {
    ...actual,
    findExecutableOnPath: (name: string) => {
      const found = actual.findExecutableOnPath(name);
      seen.lookups.push([name, found]);
      return found;
    },
  };
});

vi.mock('@/lib/tmux/tmux', () => ({
  hasSession: vi.fn(async (name: string) => {
    seen.onPaneLookup?.();
    return seen.sessions.has(name);
  }),
  createSession: vi.fn(async ({ sessionName }: { sessionName: string }) => {
    seen.sessions.add(sessionName);
    seen.onPaneCreated?.();
  }),
  sendKeys: vi.fn(async (_session: string, text: string) => {
    seen.typed.push(text);
    seen.onTyped?.(text);
    if (seen.stopAtLine && text.includes('CM_PORT=')) throw new Error('stop after the launch line');
  }),
  sendSpecialKey: vi.fn(async (_session: string, key: string) => {
    seen.typed.push(`<${key}>`);
  }),
  sendSpecialKeys: vi.fn(async (_session: string, keys: string[]) => {
    seen.typed.push(...keys.map((key) => `<${key}>`));
  }),
  capturePane: vi.fn(async () => (seen.frames.length > 1 ? seen.frames.shift() : seen.frames[0]) ?? ''),
  killSession: vi.fn(async () => true),
  reconcileSessionGeometry: vi.fn(async () => false),
  getPaneCurrentCommand: vi.fn(async () => seen.paneCommand),
  getSessionWorkingDirectory: vi.fn(async () => null),
  exactTarget: (name: string) => `=${name}:`,
}));
vi.mock('@/lib/tmux/tmux-capture-cache', () => ({ invalidateCache: vi.fn() }));
vi.mock('@/lib/tmux/session-ownership', () => ({
  assertSessionNotForeign: vi.fn(async () => ({ verdict: 'owned', sessionPath: null })),
}));
vi.mock('@/lib/db/db-instance', () => ({
  getDbInstance: () => {
    throw new Error('no database in this suite');
  },
}));
// No port: the two opencode lines are then the same text on every run.
vi.mock('@/lib/hooks/sources/opencode/runtime', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/hooks/sources/opencode/runtime')>()),
  reserveOpencodeServerPort: vi.fn(async () => null),
  attachOpencodeEventStream: vi.fn(async () => true),
  releaseOpencodeEventStream: vi.fn(async () => undefined),
}));
vi.mock('@/lib/hooks/sources/opencode-v2/runtime', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/hooks/sources/opencode-v2/runtime')>()),
  reserveOpencodeV2Server: vi.fn(async () => null),
  attachOpencodeV2EventStream: vi.fn(async () => true),
  releaseOpencodeV2Server: vi.fn(async () => undefined),
}));
vi.mock('@/lib/cli-tools/opencode-config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/cli-tools/opencode-config')>()),
  ensureOpencodeConfig: vi.fn(async () => undefined),
}));

import { execFile } from 'child_process';
import Database from 'better-sqlite3';
import { UatIsolationLaunchRefusedError } from '@/config/uat-isolation';
import type { BaseCLITool } from '@/lib/cli-tools/base';
import {
  AntigravityTool,
  runAgyAgentList,
  setAgyAgentListerForTest,
  setAgyVersionReaderForTest,
} from '@/lib/cli-tools/antigravity';
import { ClaudeTool } from '@/lib/cli-tools/claude';
import { CodexTool } from '@/lib/cli-tools/codex';
import { CommandCodeTool } from '@/lib/cli-tools/command-code';
import { CopilotTool } from '@/lib/cli-tools/copilot';
import { GeminiTool } from '@/lib/cli-tools/gemini';
import { OpenCodeTool } from '@/lib/cli-tools/opencode';
import { OpenCodeV2Tool } from '@/lib/cli-tools/opencode-v2';
import { clearOpencodeExecutableCache } from '@/lib/cli-tools/opencode-executable';
import type { CLIToolType } from '@/lib/cli-tools/types';
import { createAgentRole, setSystemRoleDefault } from '@/lib/db/agent-roles-db';
import { runMigrations } from '@/lib/db/db-migrations';
import { createRepository } from '@/lib/db/db-repository';
import { isSamePlace, resetCodexNoDaemonSupportCacheForTests } from '@/lib/hooks/sources/codex/hooks-config';
import { clearCachedClaudePath } from '@/lib/session/claude-session';
import { resetInstanceInputLocks } from '@/lib/session/instance-input-lock';
import { resetLaunchRoleStateForTest, setLaunchRoleDatabaseForTest } from '@/lib/session/role-launch';
import { resetSessionLaunchFlightsForTest } from '@/lib/session/session-launch-flight';
import { SessionStartUnavailableError } from '@/lib/session/session-start-error';

const WT = 'wt-4939';
const OTHER_WT = 'wt-4939-other';
const USER = 'uat-4939';

const MAKE: Record<Driver, () => BaseCLITool> = {
  codex: () => new CodexTool(),
  antigravity: () => new AntigravityTool(),
  'command-code': () => new CommandCodeTool(),
  gemini: () => new GeminiTool(),
  'copilot (PATH)': () => new CopilotTool(),
  'copilot (gh)': () => new CopilotTool(),
  claude: () => new ClaudeTool(),
  opencode: () => new OpenCodeTool(),
  'opencode-v2': () => new OpenCodeV2Tool(),
};

/** Fake name → what it prints for any argument. */
const FAKES: Record<string, string> = {
  codex: '      --no-daemon   stay off the daemon',
  agy: '1.1.18',
  commandcode: '1.58.0',
  gemini: '0.64.0',
  copilot: 'GitHub Copilot CLI 1.0.80.',
  gh: 'gh version 2.80.0',
  claude: '2.1.0 (Claude Code)',
  opencode: '1.18.33',
  opencode2: 'opencode v2.0.18',
};

let root: string;
let home: string;
let accountHome: string;
let worktree: string;
let calls: string;
let db: Database.Database | null = null;

/**
 * A fake that records the path it was started by and each argument, one per line, so
 * two arguments never read as one. Shell builtins only. codex also records its CODEX_HOME.
 */
function writeFake(file: string, banner: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const home4939 = path.basename(file) === 'codex' ? 'printf \'+CODEX_HOME=%s\\n\' "$CODEX_HOME"; ' : '';
  fs.writeFileSync(
    file,
    `#!/bin/sh\n{ printf '=\\n'; ${home4939}printf '+%s\\n' "$0" "$@"; } >> '${calls}'\necho '${banner}'\n`,
    { mode: 0o755 }
  );
}

/** Make `<root>/<dirName>` the first PATH entry, holding the fakes but `without`. */
function putBinFirst(dirName: string, without: readonly string[] = [], after: readonly string[] = []): string {
  const bin = path.join(root, dirName);
  for (const [name, banner] of Object.entries(FAKES)) {
    if (!without.includes(name)) writeFake(path.join(bin, name), banner);
  }
  vi.stubEnv('PATH', [bin, ...after, path.join(root, 'sys')].join(path.delimiter));
  return bin;
}

/** Every fake that ran; null when none ever did, which is not the same as an empty record. */
function fakeLog(): Started[] | null {
  if (!fs.existsSync(calls)) return null;
  const log: Started[] = [];
  for (const line of normalized(fs.readFileSync(calls, 'utf8')).split('\n')) {
    if (line === '=') log.push([]);
    else if (line !== '') log[log.length - 1].push(line.slice(1));
  }
  return log;
}

/** Everything typed into the pane so far, whole and in order. */
function typedLines(): string[] {
  return seen.typed.map(normalized);
}

function processes(): string[][] {
  return seen.processes.map((call) => call.map(normalized));
}

function lookups(): Array<[string, string | null]> {
  return seen.lookups.map(([name, found]) => [name, found === null ? null : normalized(found)]);
}

function resetServer(): void {
  seen.processes.length = 0;
  seen.lookups.length = 0;
  seen.onPaneLookup = null;
  seen.onPaneCreated = null;
  seen.onTyped = null;
  seen.paneCommand = 'zsh';
  seen.typed.length = 0;
  seen.sessions.clear();
  seen.frames = [''];
  seen.stopAtLine = true;
  clearCachedClaudePath();
  clearOpencodeExecutableCache();
  resetCodexNoDaemonSupportCacheForTests();
  resetInstanceInputLocks();
  resetSessionLaunchFlightsForTest();
}

function isolate(mode: Isolation): void {
  vi.stubEnv('CM_UAT_ISOLATION', mode === 'unset' ? undefined : mode);
}

/** Start `tool` to its end; what it threw, or null. */
async function start(tool: BaseCLITool, worktreeId = WT): Promise<Error | null> {
  try {
    await tool.startSession(worktreeId, worktree);
    return null;
  } catch (caught) {
    return caught as Error;
  }
}

/**
 * The shared hook files as this build writes them: the isolated launch only reads
 * them. Written by the same launch outside isolation, then everything is forgotten.
 */
async function prepareSharedHooks(driver: Driver): Promise<void> {
  isolate('unset');
  await start(MAKE[driver]());
  resetServer();
  if (fs.existsSync(calls)) fs.rmSync(calls);
}

/** The sandbox's paths as the oracle writes them. */
function normalized(text: string): string {
  return text.split(worktree).join('<worktree>').split(root).join('<root>');
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cm-4939-')));
  home = path.join(root, 'home');
  accountHome = home;
  worktree = path.join(root, 'wt');
  calls = path.join(root, 'calls.log');
  for (const dir of [home, worktree, path.join(root, 'sys'), path.join(home, 'codex-uat')]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.symlinkSync('/usr/bin/which', path.join(root, 'sys', 'which'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('CODEX_HOME', path.join(home, 'codex-uat'));
  vi.stubEnv('COPILOT_HOME', path.join(home, '.copilot'));
  vi.stubEnv('XDG_DATA_HOME', path.join(home, 'share'));
  vi.stubEnv('CM_AGENT_HOOKS_DIR', path.join(home, 'hooks'));
  vi.stubEnv('CM_AGENT_ROLE_ANTIGRAVITY_AGENTS_DIR', path.join(home, 'agents'));
  vi.stubEnv('CM_AGENT_HOOKS_INJECT', undefined);
  vi.stubEnv('CM_CODEX_HOOK_TRUST', undefined);
  vi.stubEnv('CM_AUTH_TOKEN_HASH', undefined);
  vi.stubEnv('CLAUDE_PATH', undefined);
  vi.stubEnv('CLAUDE_CONFIG_DIR', undefined);
  vi.stubEnv('CM_PORT', '4939');
  vi.stubEnv('CM_UAT_DEDICATED_USER', USER);
  vi.spyOn(os, 'userInfo').mockImplementation(
    () =>
      ({
        username: USER,
        uid: process.getuid!(),
        gid: process.getgid!(),
        shell: '/bin/sh',
        homedir: accountHome,
      }) as never
  );
  vi.stubEnv('TMUX', undefined);
  isolate('unset');
  resetServer();
});

afterEach(() => {
  vi.useRealTimers();
  setAgyAgentListerForTest(null);
  setAgyVersionReaderForTest(null);
  resetLaunchRoleStateForTest();
  db?.close();
  db = null;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  removeTempDir(root);
});

function refusalOf(error: Error): Refusal {
  const type =
    error instanceof UatIsolationLaunchRefusedError
      ? 'UatIsolationLaunchRefusedError'
      : error instanceof SessionStartUnavailableError
        ? 'SessionStartUnavailableError'
        : 'other';
  return { type, message: normalized(error.message) };
}

/** `sendKeys` ends a launch at its line; that is a launch that went ahead. */
const STOPPED = 'stop after the launch line';

/** What one launch left behind, for the refusal tables. */
function refusalOutcome(error: Error | null): RefusalOutcome {
  return {
    refusal: error === null || error.message.includes(STOPPED) ? null : refusalOf(error),
    typed: typedLines(),
    started: fakeLog(),
    panes: seen.sessions.size,
  };
}

defineTableTest<LaunchOutcome>({
  name: '[#4939] the launch line, whole, and what the server looked at to write it',
  axes: {
    driver: { values: DRIVERS, neutral: 'codex' },
    isolation: { values: ISOLATIONS, neutral: 'unset' },
    bin: { values: BIN_DIRECTORIES, neutral: 'bin' },
  },
  oracle: launchLineOracle,
  run: async (row) => {
    const driver = row.driver as Driver;
    putBinFirst(row.bin as string, driver === 'copilot (gh)' ? ['copilot'] : []);
    if (driver === 'copilot (gh)') writeFake(path.join(home, 'share', 'gh', 'copilot'), FAKES.copilot);
    await prepareSharedHooks(driver);
    isolate(row.isolation as Isolation);
    await start(MAKE[driver]());
    return { typed: typedLines(), processes: processes(), lookups: lookups(), started: fakeLog(), panes: seen.sessions.size };
  },
});

defineTableTest<RefusalOutcome>({
  name: '[#4939] an executable that is not on PATH: refused, no name handed to the pane',
  axes: {
    driver: { values: RESOLVED_DRIVERS, neutral: 'codex' },
    isolation: { values: ISOLATIONS, neutral: 'unset' },
  },
  oracle: missingExecutableOracle,
  run: async (row) => {
    const driver = row.driver as Driver;
    putBinFirst('bin', ['codex', 'agy', 'commandcode', 'gemini', 'copilot']);
    isolate(row.isolation as Isolation);
    return refusalOutcome(await start(MAKE[driver]()));
  },
});

defineTableTest<RefusalOutcome>({
  name: '[#4939] the executable changes between the install check and the start, another one later on PATH',
  axes: {
    driver: { values: RESOLVED_DRIVERS, neutral: 'codex' },
    isolation: { values: ISOLATIONS, neutral: 'unset' },
    change: { values: CHANGES, neutral: 'kept' },
  },
  oracle: changedExecutableOracle,
  run: async (row) => {
    const driver = row.driver as Driver;
    const later = putBinFirst('later');
    const bin = putBinFirst('bin', [], [later]);
    await prepareSharedHooks(driver);
    isolate(row.isolation as Isolation);
    const file = path.join(bin, { codex: 'codex', antigravity: 'agy', 'command-code': 'commandcode', gemini: 'gemini' }[driver as string] ?? 'copilot');
    seen.onPaneLookup = () => {
      const change = row.change as Change;
      if (change === 'removed') fs.rmSync(file, { force: true });
      if (change === 'not executable any more') fs.chmodSync(file, 0o644);
    };
    return refusalOutcome(await start(MAKE[driver]()));
  },
});

defineTableTest<RefusalOutcome>({
  name: "[#4939] codex and the account's own ~/.codex",
  axes: {
    home: { values: CODEX_HOME_CASES, neutral: 'a directory of the run', alike: [
      { value: 'unset while HOME is another', reason: 'the default follows HOME, so this is not the account home: launched, as the neutral row' },
    ] },
    isolation: { values: ISOLATIONS, neutral: 'unset' },
  },
  exclude: [
    {
      when: (row) => row.isolation === 'own-home' && row.home === 'unset while HOME is another',
      reason: 'own-home refuses a HOME that is not the account home for its own reason (#3312, uat-own-home-3312)',
    },
  ],
  oracle: codexHomeOracle,
  run: async (row) => {
    const account = path.join(accountHome, '.codex');
    const link = path.join(accountHome, 'link-to-codex');
    const other = path.join(root, 'other-home');
    fs.mkdirSync(other);
    putBinFirst('bin');
    const home4939 = row.home as CodexHomeCase;
    switch (home4939) {
      case 'a directory of the run':
        break;
      case 'the account home by value':
      case 'the account home, not on disk yet':
        vi.stubEnv('CODEX_HOME', account);
        break;
      case 'unset, so the account home':
        vi.stubEnv('CODEX_HOME', undefined);
        break;
      case 'a symlink to the account home':
      case 'a dangling symlink to the account home, not on disk yet':
        fs.symlinkSync(account, link);
        vi.stubEnv('CODEX_HOME', link);
        break;
      case 'the account home while HOME is another':
        vi.stubEnv('HOME', other);
        vi.stubEnv('CODEX_HOME', account);
        break;
      case 'unset while HOME is another':
        vi.stubEnv('HOME', other);
        vi.stubEnv('CODEX_HOME', undefined);
        break;
      case 'the account home in capitals, not on disk yet':
        vi.stubEnv('CODEX_HOME', path.join(accountHome, '.CODEX'));
        break;
      case 'a symlink to a directory of the run':
      case 'a symlink loop':
        break;
    }
    if (!home4939.endsWith('not on disk yet')) {
      fs.mkdirSync(account);
      await prepareSharedHooks('codex');
      // After the shared file, which names its relay by the home it was written under.
      if (home4939 === 'a symlink to a directory of the run') {
        fs.symlinkSync(path.join(home, 'codex-uat'), path.join(home, 'link-to-uat'));
        vi.stubEnv('CODEX_HOME', path.join(home, 'link-to-uat'));
      }
      if (home4939 === 'a symlink loop') {
        fs.symlinkSync(path.join(home, 'loop-b'), path.join(home, 'loop-a'));
        fs.symlinkSync(path.join(home, 'loop-a'), path.join(home, 'loop-b'));
        vi.stubEnv('CODEX_HOME', path.join(home, 'loop-a'));
      }
    } else if (row.isolation === 'unset') {
      // Outside isolation codex's own home is made by the launch; a dangling link is not followed.
      fs.mkdirSync(account);
    }
    isolate(row.isolation as Isolation);
    return refusalOutcome(await start(new CodexTool()));
  },
});

/** Start codex through its own update: dialog, back at the shell, the line again. */
async function startThroughUpdate(): Promise<Error | null> {
  vi.stubEnv('CM_CODEX_UPDATE_DIALOG', 'update');
  seen.stopAtLine = false;
  seen.frames = [updateFrame('update-dialog'), updateFrame('updated-shell'), '› '];
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  let settled = false;
  const launch = start(new CodexTool()).finally(() => {
    settled = true;
  });
  while (!settled) {
    await vi.advanceTimersByTimeAsync(500);
    await new Promise((resolve) => setImmediate(resolve));
  }
  return launch;
}

function updateFrame(name: string): string {
  return fs.readFileSync(path.join(process.cwd(), 'tests/fixtures/codex-update-dialog-2068', `${name}-01491.txt`), 'utf8');
}

/** Give `tool` a role by default, in a database of this test only. */
function giveRole(tool: CLIToolType): void {
  db = new Database(':memory:');
  runMigrations(db);
  db.prepare(
    `INSERT INTO worktrees (id, name, path, repository_path, repository_name) VALUES (?, ?, ?, ?, 'repo')`
  ).run(WT, WT, worktree, root);
  db.prepare(
    `INSERT INTO worktrees (id, name, path, repository_path, repository_name) VALUES (?, ?, ?, ?, 'repo')`
  ).run(OTHER_WT, OTHER_WT, path.join(root, 'other-wt'), root);
  createRepository(db, { name: 'repo', path: root, cloneSource: 'local' });
  setSystemRoleDefault(db, tool, createAgentRole(db, { name: 'Tester', body: 'ROLE BODY' }).id);
  setLaunchRoleDatabaseForTest(db);
}

/** Every file, directory and link under `dir`, by relative path, with a file's text. */
function tree(dir: string): Record<string, string> {
  const found: Record<string, string> = {};
  for (const name of (fs.readdirSync(dir, { recursive: true }) as string[]).sort()) {
    const stat = fs.lstatSync(path.join(dir, name));
    found[name] = stat.isFile() ? fs.readFileSync(path.join(dir, name), 'utf8') : stat.isDirectory() ? 'dir' : 'link';
  }
  return found;
}

/** Whether the volume of the temporary directory takes `.CODEX` and `.codex` for one name. */
const LETTERS_IGNORED = ((): boolean => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-4939v-'));
  try {
    fs.writeFileSync(path.join(dir, 'a'), '');
    return fs.existsSync(path.join(dir, 'A'));
  } finally {
    removeTempDir(dir);
  }
})();

describe('[#4939] the tables cover what the Issue names', () => {
  it('nine lines, five of them resolved, three modes, eleven homes', () => {
    expect(DRIVERS).toEqual([
      'codex', 'antigravity', 'command-code', 'gemini', 'copilot (PATH)', 'copilot (gh)', 'claude', 'opencode', 'opencode-v2',
    ]);
    expect(RESOLVED_DRIVERS).toEqual(['codex', 'antigravity', 'command-code', 'gemini', 'copilot (PATH)']);
    expect(ISOLATIONS).toEqual(['unset', '1', 'own-home']);
    expect(BIN_DIRECTORIES).toEqual(['bin', "it's a $HOME bin"]);
    expect(CHANGES).toEqual(['kept', 'removed', 'not executable any more']);
    expect(CODEX_HOME_CASES).toHaveLength(11);
  });

  it('no record and an empty record of the fakes are two answers', () => {
    expect(fakeLog()).toBeNull();
    fs.writeFileSync(calls, '');
    expect(fakeLog()).toEqual([]);
  });
});

describe("[#4939] CODEX_HOME by what is on disk, not by its letters", () => {
  const place = (ino: bigint, ...rest: string[]) => ({ path: '/not/compared', dev: 1n, ino, rest });

  it('the comparison itself: the same entry, and for a name not made yet the same parent and the name in any letters', () => {
    expect(isSamePlace(place(7n), place(7n))).toBe(true);
    expect(isSamePlace(place(7n), place(8n))).toBe(false);
    expect(isSamePlace(place(7n), { ...place(7n), dev: 2n })).toBe(false);
    expect(isSamePlace(place(7n, '.CODEX'), place(7n, '.codex'))).toBe(true);
    expect(isSamePlace(place(7n, '.CODEX'), place(8n, '.codex'))).toBe(false);
    expect(isSamePlace(place(7n, 'other'), place(7n, '.codex'))).toBe(false);
    expect(isSamePlace(place(7n, 'U', '.CODEX'), place(7n, 'u', '.codex'))).toBe(true);
    // One exists and the other does not: two entries, or one inside the other.
    expect(isSamePlace(place(7n, '.CODEX'), place(9n))).toBe(false);
    expect(isSamePlace(place(7n, '.codex', 'inner'), place(7n, '.codex'))).toBe(false);
  });

  /** `.codex` is on disk and CODEX_HOME says `.CODEX`. */
  const startInCapitals = async (): Promise<RefusalOutcome> => {
    putBinFirst('bin');
    fs.mkdirSync(path.join(accountHome, '.codex'));
    vi.stubEnv('CODEX_HOME', path.join(accountHome, '.CODEX'));
    isolate('own-home');
    return refusalOutcome(await start(new CodexTool()));
  };

  it.skipIf(!LETTERS_IGNORED)(
    `the account home on disk, named in capitals, where letters do not count: refused${LETTERS_IGNORED ? '' : ' (skipped: this volume tells .codex and .CODEX apart)'}`,
    async () => {
      expect(await startInCapitals()).toEqual({
        refusal: codexHomeRefusal('own-home', '<root>/home/.CODEX'),
        typed: [],
        started: null,
        panes: 0,
      });
    }
  );

  it.skipIf(LETTERS_IGNORED)(
    `the account home on disk and another directory .CODEX, where letters count: launched${LETTERS_IGNORED ? ' (skipped: this volume takes .codex and .CODEX for one name)' : ''}`,
    async () => {
      fs.mkdirSync(path.join(accountHome, '.CODEX'));
      expect((await startInCapitals()).typed).toEqual([codexLine('own-home', '<root>/home/.CODEX')]);
    }
  );
});

describe('[#4939] a CODEX_HOME that changes after it was allowed', () => {
  let link: string;
  let account: string;

  /** Where `from` led, the stand-in for the account's `.codex` is from now on. */
  const swap = (from: string): void => {
    fs.renameSync(from, `${from}-before`);
    fs.symlinkSync(account, from);
  };

  beforeEach(async () => {
    account = path.join(accountHome, '.codex');
    link = path.join(home, 'link-to-uat');
    fs.mkdirSync(account);
    putBinFirst('bin');
    await prepareSharedHooks('codex');
    fs.symlinkSync(path.join(home, 'codex-uat'), link);
    vi.stubEnv('CODEX_HOME', link);
  });

  it.each<Isolation>(['1', 'own-home'])(
    'the link is swapped while the pane is made: the pane gets the directory that was checked (isolation %s)',
    async (isolation) => {
      isolate(isolation);
      const before = tree(account);
      seen.onPaneCreated = () => swap(link);
      const error = await start(new CodexTool());
      expect(error?.message).toBe(`Failed to start Codex session: ${STOPPED}`);
      expect(typedLines()).toEqual([codexLine(isolation, '<root>/home/codex-uat')]);
      expect(fakeLog()).toEqual([['CODEX_HOME=<root>/home/codex-uat', '<root>/bin/codex', '--help']]);
      expect(tree(account)).toEqual(before);
    }
  );

  it.each<Isolation>(['1', 'own-home'])(
    'the directory itself is swapped during the update: the relaunch is checked again and refused (isolation %s)',
    async (isolation) => {
      isolate(isolation);
      seen.onTyped = (text) => {
        if (text === '1') swap(path.join(home, 'codex-uat'));
      };
      const error = await startThroughUpdate();
      expect(refusalOf(error as Error)).toEqual(codexHomeRefusal(isolation, '<root>/home/codex-uat'));
      expect(typedLines()).toEqual([codexLine(isolation, '<root>/home/codex-uat'), '1']);
      expect(fakeLog()).toEqual([['CODEX_HOME=<root>/home/codex-uat', '<root>/bin/codex', '--help']]);
    }
  );

  it.each<Isolation>(['1', 'own-home'])(
    'codex is gone after the update: the relaunch is refused, not typed (isolation %s)',
    async (isolation) => {
      isolate(isolation);
      seen.onTyped = (text) => {
        if (text === '1') fs.rmSync(path.join(root, 'bin', 'codex'));
      };
      const error = await startThroughUpdate();
      expect(refusalOf(error as Error)).toEqual(
        changedExecutableOracle({ driver: 'codex', isolation, change: 'removed' }).refusal
      );
      expect(typedLines()).toEqual([codexLine(isolation, '<root>/home/codex-uat'), '1']);
    }
  );
});

describe("[#4939] a codex with a role, and the account's own ~/.codex", () => {
  it.each([
    { isolation: '1' as const, made: true },
    { isolation: '1' as const, made: false },
    { isolation: 'own-home' as const, made: true },
    { isolation: 'own-home' as const, made: false },
  ])('refused before the role writes anything (isolation $isolation, .codex on disk: $made)', async ({ isolation, made }) => {
    putBinFirst('bin');
    giveRole('codex');
    const account = path.join(accountHome, '.codex');
    if (made) fs.mkdirSync(account);
    vi.stubEnv('CODEX_HOME', account);
    isolate(isolation);
    const before = tree(home);
    expect(before).toEqual(made ? { '.codex': 'dir', 'codex-uat': 'dir' } : { 'codex-uat': 'dir' });
    expect(refusalOutcome(await start(new CodexTool()))).toEqual({
      refusal: codexHomeRefusal(isolation, '<root>/home/.codex'),
      typed: [],
      started: null,
      panes: 0,
    });
    expect(tree(home)).toEqual(before);
  });

  it('negative control, not isolated: the role is written there and named on the line', async () => {
    putBinFirst('bin');
    giveRole('codex');
    vi.stubEnv('CODEX_HOME', path.join(accountHome, '.codex'));
    await start(new CodexTool());
    const profiles = Object.keys(tree(path.join(accountHome, '.codex'))).filter((name) => name.endsWith('.config.toml'));
    expect(profiles).toHaveLength(1);
    expect(typedLines()).toEqual([`${codexLine('unset', '<root>/home/.codex')} -p ${profiles[0].replace('.config.toml', '')}`]);
  });

  it('own-home through a link: the role, the hooks and the line all use the directory that was checked', async () => {
    putBinFirst('bin');
    giveRole('codex');
    const link = path.join(home, 'link-to-uat');
    fs.symlinkSync(path.join(home, 'codex-uat'), link);
    vi.stubEnv('CODEX_HOME', link);
    isolate('own-home');
    // The first look at the pane comes after the role was written.
    seen.onPaneLookup = () => {
      seen.onPaneLookup = null;
      fs.renameSync(link, `${link}-before`);
      fs.mkdirSync(path.join(home, 'another'));
      fs.symlinkSync(path.join(home, 'another'), link);
    };
    await start(new CodexTool());
    const profiles = Object.keys(tree(path.join(home, 'codex-uat'))).filter((name) => name.endsWith('.config.toml'));
    expect(profiles).toHaveLength(1);
    expect(typedLines()).toEqual([
      `${codexLine('own-home', '<root>/home/codex-uat')} -p ${profiles[0].replace('.config.toml', '')}`,
    ]);
    expect(tree(path.join(home, 'another'))).toEqual({});
  });

  it('a codex that is already running is reconnected to, as before: no refusal, nothing typed', async () => {
    putBinFirst('bin');
    giveRole('codex');
    seen.stopAtLine = false;
    seen.frames = ['› '];
    seen.paneCommand = 'codex';
    seen.sessions.add(new CodexTool().getSessionName(WT));
    vi.stubEnv('CODEX_HOME', path.join(accountHome, '.codex'));
    isolate('1');
    expect(await start(new CodexTool())).toBeNull();
    expect(typedLines()).toEqual([]);
    expect(fakeLog()).toBeNull();
  });
});

describe('[#4939] agy, asked before and after its start', () => {
  /**
   * A send's role gate for one session, which refuses here: the fakes list no agent, or there is
   * no record. Its words read agy's version, for real, of whatever file the product names.
   */
  const refusedSend = async (tool: AntigravityTool, worktreeId = WT): Promise<string> => {
    setAgyVersionReaderForTest(
      (executable) =>
        new Promise((resolve) => {
          execFile(executable, ['--version'], (error, stdout) => resolve(error ? null : String(stdout).trim()));
        })
    );
    const gate = tool as unknown as { openRoleGate: (target: object) => Promise<unknown> };
    return gate.openRoleGate({ worktreeId, cliToolId: 'antigravity', instanceId: undefined }).then(
      () => 'the gate let the send through',
      (error: Error) => normalized(error.message)
    );
  };

  /** What the fakes ran since the last call. */
  const ranSince = (): Started[] | null => {
    const log = fakeLog();
    fs.rmSync(calls, { force: true });
    return log;
  };

  /** The refusal for a session whose agent `agy agent` did not list, with the version it read. */
  const notListed = (version: string): string => {
    const [name] = fs.readdirSync(path.join(home, 'agents'));
    return (
      'The role could not be confirmed for this Antigravity session, so nothing was sent. Stop the session and start it again. ' +
      `(agy agent did not list the agent before the start, so agy runs without the role; agent ${name}; file <root>/home/agents/${name}/agent.md; agy ${version}, checked on 1.5.8) (role launch refused: not-applied)`
    );
  };
  const NO_RECORD = (version: string): string =>
    'The role could not be confirmed for this Antigravity session, so nothing was sent. Stop the session and start it again. ' +
    '(there is no record of the role being confirmed for the process now running ' +
    '(it was stopped, the server restarted, or the role was set after it started); ' +
    `agy ${version}, checked on 1.5.8) (role launch refused: not-confirmed)`;

  it('two sessions of one tool started from two executables: each refusal asks its own launch\'s, and a new launch replaces it', async () => {
    const first = path.join(root, 'first');
    const second = path.join(root, 'second');
    writeFake(path.join(first, 'agy'), '1.1.1');
    writeFake(path.join(second, 'agy'), '2.2.2');
    const use = (bin: string): void => {
      vi.stubEnv('PATH', [bin, path.join(root, 'sys')].join(path.delimiter));
    };
    giveRole('antigravity');
    setAgyAgentListerForTest(runAgyAgentList);
    isolate('own-home');
    const tool = new AntigravityTool();

    use(first);
    await start(tool, WT);
    use(second);
    await start(tool, OTHER_WT);
    expect(ranSince()).toEqual([
      ['<root>/first/agy', 'agent'],
      ['<root>/second/agy', 'agent'],
    ]);

    expect(await refusedSend(tool, WT)).toBe(notListed('1.1.1'));
    expect(ranSince()).toEqual([['<root>/first/agy', '--version']]);
    expect(await refusedSend(tool, OTHER_WT)).toBe(notListed('2.2.2'));
    expect(ranSince()).toEqual([['<root>/second/agy', '--version']]);

    // The first session is launched again, now from the second executable.
    seen.sessions.clear();
    await start(tool, WT);
    expect(ranSince()).toEqual([['<root>/second/agy', 'agent']]);
    expect(await refusedSend(tool, WT)).toBe(notListed('2.2.2'));
    expect(ranSince()).toEqual([['<root>/second/agy', '--version']]);
  });

  it.each<Isolation>(['1', 'own-home'])(
    'a session with no launch on record (a pane kept over a server restart): no `--version` at all, and the words say unknown (isolation %s)',
    async (isolation) => {
      putBinFirst('bin');
      giveRole('antigravity');
      isolate(isolation);
      const tool = new AntigravityTool();
      seen.sessions.add(tool.getSessionName(WT));
      // Another session of the same tool has a launch on record; it is not this one's.
      await start(tool, OTHER_WT);
      ranSince();
      seen.lookups.length = 0;
      expect(await refusedSend(tool, WT)).toBe(NO_RECORD('unknown'));
      expect(ranSince()).toBeNull();
      expect(lookups()).toEqual([]);
    }
  );

  it('negative control, not isolated: with no launch on record agy is asked by its name, as before', async () => {
    putBinFirst('bin');
    giveRole('antigravity');
    expect(await refusedSend(new AntigravityTool(), WT)).toBe(NO_RECORD('1.1.18'));
    // git is the role's own look at the worktree.
    expect(processes().filter(([, file]) => file !== 'git')).toEqual([['execFile', 'agy', '--version']]);
  });

  it('own-home with a role: `agy agent` runs the checked file, and `--version` is asked of it even when PATH changes', async () => {
    putBinFirst('bin');
    giveRole('antigravity');
    setAgyAgentListerForTest(runAgyAgentList);
    isolate('own-home');
    const tool = new AntigravityTool();
    await start(tool);
    expect(fakeLog()).toEqual([['<root>/bin/agy', 'agent']]);
    expect(lookups()).toEqual([['agy', '<root>/bin/agy']]);
    ranSince();
    putBinFirst('later');
    expect(await refusedSend(tool)).toBe(notListed('1.1.18'));
    expect(ranSince()).toEqual([['<root>/bin/agy', '--version']]);
    // Gone: not asked at all, rather than of the next one on PATH.
    fs.rmSync(path.join(root, 'bin', 'agy'));
    expect(await refusedSend(tool)).toBe(notListed('unknown'));
    expect(ranSince()).toBeNull();
  });

  it('agy goes away while it lists its agents: nothing is typed', async () => {
    const later = putBinFirst('later');
    const bin = putBinFirst('bin', [], [later]);
    giveRole('antigravity');
    setAgyAgentListerForTest(async (options) => {
      const listed = await runAgyAgentList(options);
      fs.rmSync(path.join(bin, 'agy'));
      return listed;
    });
    isolate('own-home');
    const expected = changedExecutableOracle({ driver: 'antigravity', isolation: 'own-home', change: 'removed' });
    expect(refusalOutcome(await start(new AntigravityTool()))).toEqual({ ...expected, started: [['<root>/bin/agy', 'agent']] });
  });
});

describe('[#4939] the other roads to the same executable', () => {
  it.each<Isolation>(['unset', '1', 'own-home'])(
    'codex relaunched after its own update types the same whole line twice (isolation %s)',
    async (isolation) => {
      putBinFirst('bin');
      await prepareSharedHooks('codex');
      isolate(isolation);
      expect(await startThroughUpdate()).toBeNull();
      const [line] = launchLineOracle({ driver: 'codex', isolation, bin: 'bin' }).typed;
      expect(typedLines()).toEqual([line, '1', line]);
    }
  );

  it.each([
    { driver: 'gemini' as const, name: 'gemini', rest: '' },
    { driver: 'command-code' as const, name: 'commandcode', rest: ' --trust --skip-onboarding --no-auto-update' },
  ])('$driver with hook injection off: the bare plan is quoted when it is a path, and only then', async ({ driver, name, rest }) => {
    vi.stubEnv('CM_AGENT_HOOKS_INJECT', '0');
    putBinFirst("it's a $HOME bin");
    const prefix = "clear 2>/dev/null; printf '\\033[3J'; CM_PORT='4939' ";
    await start(MAKE[driver]());
    expect(typedLines()).toEqual([`${prefix}${name}${rest}`]);
    resetServer();
    isolate('1');
    await start(MAKE[driver]());
    expect(typedLines()).toEqual([`${prefix}'<root>/it'\\''s a $HOME bin/${name}'${rest}`]);
  });

  it('a relative PATH entry becomes an absolute path: the pane runs in another directory', async () => {
    const bin = putBinFirst('bin');
    vi.stubEnv('PATH', `${path.relative(process.cwd(), bin)}${path.delimiter}${path.join(root, 'sys')}`);
    await prepareSharedHooks('codex');
    isolate('1');
    await start(new CodexTool());
    const expected = launchLineOracle({ driver: 'codex', isolation: '1', bin: 'bin' });
    expect(typedLines()).toEqual(expected.typed);
    expect(processes()).toEqual([['spawnSync', '<root>/bin/codex', '--help']]);
  });

  it('isInstalled() answers from the same lookup: true and false, with no `which` under isolation', async () => {
    isolate('1');
    const answers: Array<[Driver, boolean, boolean]> = [];
    for (const driver of RESOLVED_DRIVERS) {
      putBinFirst('bin');
      const present = await MAKE[driver]().isInstalled();
      vi.stubEnv('PATH', path.join(root, 'sys'));
      answers.push([driver, present, await MAKE[driver]().isInstalled()]);
    }
    expect(answers).toEqual([
      ['codex', true, false],
      ['antigravity', true, false],
      ['command-code', true, false],
      ['gemini', true, false],
      ['copilot (PATH)', true, false],
    ]);
    // copilot's own check walks PATH inside its module and asks the file it found.
    expect(processes()).toEqual([['execFile', '<root>/bin/copilot', '--version']]);
    expect(lookups()).toEqual([
      ['codex', '<root>/bin/codex'],
      ['codex', null],
      ['agy', '<root>/bin/agy'],
      ['agy', null],
      ['commandcode', '<root>/bin/commandcode'],
      ['commandcode', null],
      ['gemini', '<root>/bin/gemini'],
      ['gemini', null],
    ]);
  });

  /**
   * One place decides (I2). `this.command` handed to anything but the resolver would be a
   * second answer to "which executable", and a second reading of the mode would be a second
   * condition to take out when every launch is switched over.
   */
  it('structure: the drivers name their executable only through the resolver, which reads the mode once', () => {
    const read = (file: string): string =>
      fs
        .readFileSync(path.join(process.cwd(), 'src/lib/cli-tools', file), 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^\s*\/\/.*$/gm, '');
    const uses = (file: string): string[] =>
      read(file).split('\n').filter((line) => line.includes('this.command')).map((line) => line.trim());

    const confirmed = 'const executablePath = confirmedLaunchExecutable(this.id, this.command, checked);';
    expect(uses('codex.ts')).toEqual([confirmed, 'confirmedLaunchExecutable(this.id, this.command, checked);']);
    expect(uses('antigravity.ts')).toEqual([
      confirmed,
      'confirmedLaunchExecutable(this.id, this.command, checked);',
      'executable = confirmedLaunchExecutable(this.id, this.command, view?.executable ?? null);',
    ]);
    expect(uses('command-code.ts')).toEqual([confirmed]);
    expect(uses('gemini.ts')).toEqual([confirmed]);
    expect(uses('copilot.ts')).toEqual(['return confirmedLaunchExecutable(this.id, this.command, resolved.path);']);
    expect(uses('base.ts')).toEqual([
      'const located = locateLaunchExecutable(this.id, this.command);',
      'await execAsync(`which ${this.command}`, { timeout: 5000 });',
      'const located = locateLaunchExecutable(this.id, this.command);',
      'if (located.kind === \'on-server-path\') return resolveLaunchExecutable(this.id, this.command, located);',
    ]);
    // Nor by spelling the name out for a process.
    for (const file of ['codex.ts', 'antigravity.ts', 'command-code.ts', 'gemini.ts', 'copilot.ts', 'base.ts']) {
      expect([file, read(file).match(/\b(?:exec|execFile|execAsync|execFileAsync|spawn|spawnSync|execFileSync|execSync)\(\s*['"`](?!which \$)/g)]).toEqual([file, null]);
    }
    const resolver = read('launch-executable.ts');
    expect(resolver.split('isUatIsolationEnabled()').length - 1).toBe(1);
    expect(resolver).not.toContain('process.env');
  });
});
