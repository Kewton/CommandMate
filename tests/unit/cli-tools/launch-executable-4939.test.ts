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
 * five tools, the refusals, the `--help` / install-check rows and the relaunch.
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
  CODEX_HOME_CASES,
  DRIVERS,
  ISOLATIONS,
  codexHomeOracle,
  launchLineOracle,
  missingExecutableOracle,
  RESOLVED_DRIVERS,
  type CodexHomeCase,
  type Driver,
  type Isolation,
  type LaunchOutcome,
  type RefusalOutcome,
} from './launch-executable-4939.oracle';

/** What the server itself started, by the file it named, and what it typed. */
const seen = vi.hoisted(() => ({
  exec: [] as string[],
  spawnSync: [] as string[],
  typed: [] as string[],
  sessions: new Set<string>(),
  frames: [] as string[],
  stopAtLine: true,
}));

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  // `promisify(exec)` answers `{ stdout, stderr }` only through this symbol.
  const { promisify } = await import('node:util');
  const runExec = promisify(actual.exec);
  const exec = (...args: Parameters<typeof actual.exec>) => {
    seen.exec.push(String(args[0]));
    return actual.exec(...args);
  };
  Object.defineProperty(exec, promisify.custom, {
    value: (command: string, options: Parameters<typeof runExec>[1]) => {
      seen.exec.push(command);
      return runExec(command, options);
    },
  });
  const spawnSync = (file: string, ...rest: unknown[]) => {
    seen.spawnSync.push(file);
    return (actual.spawnSync as unknown as (...a: unknown[]) => unknown)(file, ...rest);
  };
  return { ...actual, exec, spawnSync, default: { ...actual, exec, spawnSync } };
});

vi.mock('@/lib/tmux/tmux', () => ({
  hasSession: vi.fn(async (name: string) => seen.sessions.has(name)),
  createSession: vi.fn(async ({ sessionName }: { sessionName: string }) => {
    seen.sessions.add(sessionName);
  }),
  sendKeys: vi.fn(async (_session: string, text: string) => {
    seen.typed.push(text);
    if (seen.stopAtLine && text.includes('CM_PORT=')) throw new Error('stop after the launch line');
  }),
  sendSpecialKey: vi.fn(async () => undefined),
  sendSpecialKeys: vi.fn(async () => undefined),
  capturePane: vi.fn(async () => (seen.frames.length > 1 ? seen.frames.shift() : seen.frames[0]) ?? ''),
  killSession: vi.fn(async () => true),
  reconcileSessionGeometry: vi.fn(async () => false),
  getPaneCurrentCommand: vi.fn(async () => 'zsh'),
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

import type { BaseCLITool } from '@/lib/cli-tools/base';
import { AntigravityTool } from '@/lib/cli-tools/antigravity';
import { ClaudeTool } from '@/lib/cli-tools/claude';
import { CodexTool } from '@/lib/cli-tools/codex';
import { CommandCodeTool } from '@/lib/cli-tools/command-code';
import { CopilotTool } from '@/lib/cli-tools/copilot';
import { GeminiTool } from '@/lib/cli-tools/gemini';
import { OpenCodeTool } from '@/lib/cli-tools/opencode';
import { OpenCodeV2Tool } from '@/lib/cli-tools/opencode-v2';
import { clearOpencodeExecutableCache } from '@/lib/cli-tools/opencode-executable';
import { resetCodexNoDaemonSupportCacheForTests } from '@/lib/hooks/sources/codex/hooks-config';
import { clearCachedClaudePath } from '@/lib/session/claude-session';
import { resetInstanceInputLocks } from '@/lib/session/instance-input-lock';
import { resetSessionLaunchFlightsForTest } from '@/lib/session/session-launch-flight';

const WT = 'wt-4939';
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

/** A fake that records the path it was started by; it uses shell builtins only. */
function writeFake(file: string, banner: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `#!/bin/sh\necho "$0" >> '${calls}'\necho '${banner}'\n`, { mode: 0o755 });
}

/** Make `<root>/<dirName>` the first PATH entry, holding the fakes but `without`. */
function putBinFirst(dirName: string, without: readonly string[] = []): string {
  const bin = path.join(root, dirName);
  for (const [name, banner] of Object.entries(FAKES)) {
    if (!without.includes(name)) writeFake(path.join(bin, name), banner);
  }
  vi.stubEnv('PATH', `${bin}${path.delimiter}${path.join(root, 'sys')}`);
  return bin;
}

/** The fakes started so far, by the path each was started by. */
function fakeCalls(): string[] {
  if (!fs.existsSync(calls)) return [];
  return fs.readFileSync(calls, 'utf8').split('\n').filter((line) => line !== '');
}

function resetServer(): void {
  seen.exec.length = 0;
  seen.spawnSync.length = 0;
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

/** Start `tool`; the launch line it typed, or null, and how it ended. */
async function start(tool: BaseCLITool): Promise<{ line: string | null; error: Error | null }> {
  let error: Error | null = null;
  try {
    await tool.startSession(WT, worktree);
  } catch (caught) {
    error = caught as Error;
  }
  return { line: seen.typed.find((text) => text.includes('CM_PORT=')) ?? null, error };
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
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  removeTempDir(root);
});

/** What one launch left behind, for the refusal tables. */
function refusalOutcome(result: { line: string | null; error: Error | null }): RefusalOutcome {
  const typed = result.line !== null;
  return {
    refusal: typed || result.error === null ? null : normalized(`${result.error.name}: ${result.error.message}`),
    typed,
    started: fakeCalls().map(normalized),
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
    const { line } = await start(MAKE[driver]());
    return {
      line: line === null ? null : normalized(line),
      shellLookups: [...seen.exec],
      helpProbes: seen.spawnSync.map(normalized),
      panes: seen.sessions.size,
    };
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
    }
    if (!home4939.endsWith('not on disk yet')) {
      fs.mkdirSync(account);
      await prepareSharedHooks('codex');
    } else if (row.isolation === 'unset') {
      // Outside isolation codex's own home is made by the launch; a dangling link is not followed.
      fs.mkdirSync(account);
    }
    isolate(row.isolation as Isolation);
    return refusalOutcome(await start(new CodexTool()));
  },
});

describe('[#4939] the other roads to the same executable', () => {
  const FIXTURES = path.join(process.cwd(), 'tests/fixtures/codex-update-dialog-2068');
  const frame = (name: string): string => fs.readFileSync(path.join(FIXTURES, `${name}-01491.txt`), 'utf8');

  it.each<Isolation>(['unset', '1', 'own-home'])(
    'codex relaunched after its own update types the same whole line twice (isolation %s)',
    async (isolation) => {
      putBinFirst('bin');
      await prepareSharedHooks('codex');
      isolate(isolation);
      vi.stubEnv('CM_CODEX_UPDATE_DIALOG', 'update');
      seen.stopAtLine = false;
      seen.frames = [frame('update-dialog'), frame('updated-shell'), '› '];
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      let settled = false;
      const launch = new CodexTool().startSession(WT, worktree).finally(() => {
        settled = true;
      });
      while (!settled) {
        await vi.advanceTimersByTimeAsync(500);
        await new Promise((resolve) => setImmediate(resolve));
      }
      await launch;
      const line = launchLineOracle({ driver: 'codex', isolation, bin: 'bin' }).line;
      expect(seen.typed.map(normalized)).toEqual([line, '1', line]);
    }
  );

  it.each([
    { driver: 'gemini' as const, name: 'gemini', rest: '' },
    { driver: 'command-code' as const, name: 'commandcode', rest: ' --trust --skip-onboarding --no-auto-update' },
  ])('$driver with hook injection off: the bare plan is quoted when it is a path, and only then', async ({ driver, name, rest }) => {
    vi.stubEnv('CM_AGENT_HOOKS_INJECT', '0');
    putBinFirst("it's a $HOME bin");
    const prefix = "clear 2>/dev/null; printf '\\033[3J'; CM_PORT='4939' ";
    expect((await start(MAKE[driver]())).line).toBe(`${prefix}${name}${rest}`);
    resetServer();
    isolate('1');
    const { line } = await start(MAKE[driver]());
    expect(normalized(line as string)).toBe(`${prefix}'<root>/it'\\''s a $HOME bin/${name}'${rest}`);
  });

  it('a relative PATH entry becomes an absolute path: the pane runs in another directory', async () => {
    const bin = putBinFirst('bin');
    vi.stubEnv('PATH', `${path.relative(process.cwd(), bin)}${path.delimiter}${path.join(root, 'sys')}`);
    await prepareSharedHooks('codex');
    isolate('1');
    const { line } = await start(new CodexTool());
    expect(normalized(line as string)).toBe(launchLineOracle({ driver: 'codex', isolation: '1', bin: 'bin' }).line);
    expect(seen.spawnSync.map(normalized)).toEqual(['<root>/bin/codex']);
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
    expect(seen.exec).toEqual([]);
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

    expect(uses('codex.ts')).toEqual(['const executablePath = resolveLaunchExecutable(this.id, this.command);']);
    expect(uses('antigravity.ts')).toEqual(['const executablePath = resolveLaunchExecutable(this.id, this.command);']);
    expect(uses('command-code.ts')).toEqual(['const executablePath = resolveLaunchExecutable(this.id, this.command);']);
    expect(uses('gemini.ts')).toEqual(['const executablePath = resolveLaunchExecutable(this.id, this.command);']);
    expect(uses('copilot.ts')).toEqual([
      "return resolved.source === 'path' ? resolveLaunchExecutable(this.id, this.command, resolved.path) : COPILOT_LAUNCH_COMMAND;",
    ]);
    expect(uses('base.ts')).toEqual([
      'const located = locateLaunchExecutable(this.id, this.command);',
      'await execAsync(`which ${this.command}`, { timeout: 5000 });',
      'if (!available) resolveLaunchExecutable(this.id, this.command);',
    ]);
    const resolver = read('launch-executable.ts');
    expect(resolver.split('isUatIsolationEnabled()').length - 1).toBe(1);
    expect(resolver).not.toContain('process.env');
  });
});
