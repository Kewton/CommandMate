/**
 * Issue #4506: agy takes its model at launch only, so a relaunch in the pane of
 * an agy that exited (#2070) has to name the model of the launch before it. The
 * model is kept on the tmux session; the tmux here keeps its options and nothing
 * else, as a server restart leaves them.
 *
 * @vitest-environment node
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, realpathSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { removeTempDir } from '@tests/helpers/temp-dir';
import { AntigravityTool } from '@/lib/cli-tools/antigravity';

const MODEL = 'Gemini 3.1 Pro (High)';
const SHELL = 'user@host wt % ';
const IDLE = readFileSync(
  resolve(__dirname, '../../fixtures/antigravity-live-2478/after-plain-turns.txt'),
  'utf8',
);

const tmux = vi.hoisted(() => ({
  session: false,
  agy: false,
  lines: [] as string[],
  options: new Map<string, string>(),
  /** What the next option call fails with. */
  fails: null as string | null,
}));

vi.mock('@/lib/tmux/session-ownership', () => ({
  assertSessionNotForeign: vi.fn(async () => ({ verdict: 'owned', sessionPath: null })),
}));

vi.mock('@/lib/tmux/tmux', () => ({
  hasSession: vi.fn(async () => tmux.session),
  createSession: vi.fn(async () => {
    tmux.session = true;
    tmux.options.clear();
  }),
  sendKeys: vi.fn(async (_session: string, line: string) => {
    tmux.lines.push(line);
    tmux.agy = true;
  }),
  sendSpecialKey: vi.fn(async () => undefined),
  killSession: vi.fn(async () => true),
  capturePane: vi.fn(async () => (tmux.agy ? IDLE : SHELL)),
  reconcileSessionGeometry: vi.fn(async () => false),
  getSessionWorkingDirectory: vi.fn(async () => '/path/to/wt'),
}));

vi.mock('@/lib/cli-tools/submit-verified-sender', () => ({
  sendMessageWithSubmitVerification: vi.fn(async () => undefined),
}));

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  const execFile = (...args: unknown[]): unknown => {
    const [file, argv] = args as [string, string[]];
    const done = args[args.length - 1] as (error: Error | null, out?: { stdout: string; stderr: string }) => void;
    if (file !== 'tmux') return (actual.execFile as (...a: unknown[]) => unknown)(...args);
    const why = tmux.fails;
    if (why !== null) return done(new Error(why));
    if (argv[0] === 'set-option') {
      tmux.options.set(argv[3], argv[4]);
      return done(null, { stdout: '', stderr: '' });
    }
    const value = argv[0] === 'show-options' ? tmux.options.get(argv[4]) : undefined;
    return value === undefined
      ? done(new Error(`Command failed: tmux ${argv.join(' ')}\ninvalid option: ${argv[4]}`))
      : done(null, { stdout: `${value}\n`, stderr: '' });
  };
  return { ...actual, execFile, default: { ...actual, execFile } };
});

describe('agy relaunched in its own pane (Issue #4506)', () => {
  let home: string;

  beforeEach(() => {
    Object.assign(tmux, { session: false, agy: false, lines: [], fails: null });
    tmux.options.clear();
    // The launch merges a hook into `~/.gemini/config/hooks.json`.
    home = realpathSync(mkdtempSync(join(tmpdir(), 'antigravity-relaunch-4506-')));
    vi.stubEnv('HOME', home);
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    removeTempDir(home);
  });

  /** A tool of its own each time: nothing of the launch is left in the object. */
  const agy = (): AntigravityTool => {
    const tool = new AntigravityTool();
    vi.spyOn(tool, 'isInstalled').mockResolvedValue(true);
    return tool;
  };

  async function settled<T>(work: Promise<T>): Promise<T> {
    work.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(60_000);
    return work;
  }

  const start = (model?: string): Promise<void> => settled(agy().startSession('wt', '/path/to/wt', undefined, model));
  const send = (): Promise<void> => settled(agy().sendMessage('wt', 'hello'));
  const pinned = ` --model '${MODEL}'`;

  it('names the model of the first launch, each time agy has exited', async () => {
    await start(MODEL);
    for (let exit = 0; exit < 2; exit++) {
      tmux.agy = false;
      await send();
    }
    expect(tmux.lines).toHaveLength(3);
    for (const line of tmux.lines) expect(line.endsWith(pinned)).toBe(true);
  });

  it('names none when the first launch named none', async () => {
    await start();
    tmux.agy = false;
    await send();
    expect(tmux.lines).toHaveLength(2);
    for (const line of tmux.lines) expect(line).not.toContain('--model');
  });

  it('a new session does not take the model of the one before it', async () => {
    await start(MODEL);
    Object.assign(tmux, { session: false, agy: false });
    await start();
    expect(tmux.lines[1]).not.toContain('--model');
  });

  it('is not relaunched on the default model when tmux cannot say which one it had', async () => {
    await start(MODEL);
    Object.assign(tmux, { agy: false, fails: 'Command failed: tmux show-options\nserver exited unexpectedly' });
    await expect(send()).rejects.toThrow('server exited unexpectedly');
    expect(tmux.lines).toHaveLength(1);
  });

  it('starts on the model it was asked for when tmux does not take the record', async () => {
    tmux.fails = 'Command failed: tmux set-option';
    await start(MODEL);
    expect(tmux.lines[0].endsWith(pinned)).toBe(true);
  });
});
