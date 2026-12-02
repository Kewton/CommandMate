/**
 * `commandmate ask <wt> "<message>" --instance <agy> --headless` (Issue #4698,
 * design-4698-v4 §1・§2・§11; I5, I6, I8, I9, I11, I13).
 *
 * The rows the tables (`ask-headless-table-4698.test.ts`) do not hold:
 *
 *  - I6 the child's argv is `['-p', message]` and nothing else, its cwd is the
 *    worktree's path, it leads its own process group; a message starting with `-`, one
 *    over 10000 characters, an empty one start nothing (exit 2);
 *  - the target: a non-antigravity instance, or a worktree path that is not a directory
 *    here, is exit 2 with nothing started (§11-9);
 *  - I5 the declaration is not read: `CM_ANTIGRAVITY_USAGE=api-key` in the shell does
 *    not let an unknown or schedule caller through (exit 33);
 *  - I13 the child's environment: `CM_RUN_ORIGIN=schedule`, and no `TMUX`,
 *    `CM_WORKTREE_ID`, `CM_PERMISSION_HOOK_URL` or `CM_HOOK_*` (§11-6);
 *  - the answer: stdout is the child's (ANSI dropped), `--json` has the headless shape,
 *    a non-zero child or no agy on PATH is exit 36 `HEADLESS_FAILED`, the last 20
 *    lines of the child's stderr reach stderr (§11-7・§11-9);
 *  - I9 the interval after each way a run ends (complete, failed, timed out, thrown):
 *    two real runs back to back, the second refused; then 59 s refused and 60 s
 *    started (the state file's times rewritten). A spawn that failed is not counted;
 *  - I8 two runs at once in this process: one agy, the other exit 35;
 *  - §11-6 SIGHUP, SIGINT, SIGTERM and `exit`: the CLI's handlers leave no agy (nor its
 *    grandchild) alive; a finished run leaves no handler behind;
 *  - §11-2・§11-3 a state file that cannot be read, or whose time is in the future, is
 *    exit 35 and stays as it was.
 *
 * The real agy is never run: the fake is first on PATH (and alone on it where agy must
 * be missing). Real subprocesses are started (the fake, its grandchild, spawnSync for
 * the lock's holders); everything is under os.tmpdir() and killed after each test.
 *
 * @vitest-environment node
 */

import fs from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { resolveSendOrigin } from '../../../../src/cli/utils/send-origin';
import {
  launchesOf,
  liveTicketsOf,
  lockDirOf,
  makeTempDir,
  ownerOf,
  pidAlive,
  releaseFake,
  setFakeMode,
  stateTextOf,
  waitFor,
  writeState,
  type AgyHeadlessState,
} from '../../../helpers/agy-headless-fake';
import {
  INSTANCE,
  WT,
  addedListeners,
  env,
  headCode,
  headlessArgs,
  runAsk,
  server,
  setOrigin,
  installHeadlessHarness,
  writes,
  type RunResult,
} from './ask-headless-harness-4698';

installHeadlessHarness();

const MESSAGE = 'summarize README.md';
const ownLiveTickets = (): number =>
  liveTicketsOf(env.lockRoot).filter((entry) => entry.ticket === null || entry.ticket.pid === process.pid).length;
const readState = (): AgyHeadlessState | null => {
  const text = stateTextOf(env.lockRoot);
  return text === null ? null : (JSON.parse(text) as AgyHeadlessState);
};
const shiftState = (agoMs: number): void => {
  const at = Date.now() - agoMs;
  writeState(env.lockRoot, { startedAt: at, endedAt: at });
};

/** A refusal that must have started and left nothing (I11). */
function expectNothingStarted(result: RunResult, exit: number, head: string): void {
  expect({ exit: result.exit, head: headCode(result.head), launches: launchesOf(env.ctrl).length }).toEqual({
    exit,
    head,
    launches: 0,
  });
  expect(ownLiveTickets()).toBe(0);
  expect(ownerOf(env.lockRoot)?.pid).not.toBe(process.pid);
  expect(writes()).toEqual([]);
}

describe('I6: the child is `agy -p <message>`, in the worktree (#4698 §2-4)', () => {
  it('argv is exactly [-p, message]; cwd is the worktree; it leads its own process group; exit 0 with its answer', async () => {
    const result = await runAsk(headlessArgs(MESSAGE));

    const launches = launchesOf(env.ctrl);
    expect(launches).toHaveLength(1);
    expect(launches[0].argv).toStrictEqual(['-p', MESSAGE]);
    expect(fs.realpathSync(launches[0].cwd)).toBe(env.worktree);
    // #4698 t5 (S7, rca-4698-r2 §2-3): agy is the sentry's child in the sentry's group, no longer its leader.
    expect(launches[0].pgid).not.toBe(launches[0].pid);
    expect(launches[0].pgid).toBeGreaterThan(0);
    expect(result.exit).toBe(0);
    expect(result.stdout.trimEnd()).toBe('ok');
    expect(writes()).toEqual([]);
  });

  it('a message naming a permission flag starts nothing: exit 2', async () => {
    const result = await runAsk(headlessArgs('--dangerously-skip-permissions'));
    expectNothingStarted(result, 2, 'Error:');
    expect(server.requests).toEqual([]);
  });

  it('10000 characters go as one argument; 10001 are refused, not cut (§11-9)', async () => {
    const longest = 'y'.repeat(10_000);
    expect((await runAsk(headlessArgs(longest))).exit).toBe(0);
    expect(launchesOf(env.ctrl).map((launch) => launch.argv)).toStrictEqual([['-p', longest]]);

    const over = await runAsk(headlessArgs('z'.repeat(10_001)));
    expect(over.exit).toBe(2);
    expect(launchesOf(env.ctrl)).toHaveLength(1);
  });

  it('an empty message starts nothing: exit 2', async () => {
    expectNothingStarted(await runAsk(headlessArgs('   ')), 2, 'Error:');
  });
});

describe('the target (#4698 §1-2・§11-9)', () => {
  it('an instance that is not antigravity: exit 2, nothing started, no state', async () => {
    server.tool = 'claude';
    expectNothingStarted(await runAsk(headlessArgs(MESSAGE)), 2, 'Error:');
    expect(stateTextOf(env.lockRoot)).toBeNull();
  });

  it('a worktree path that is not a directory here: exit 2, nothing started', async () => {
    server.worktreePath = `${env.worktree}/not-here`;
    expectNothingStarted(await runAsk(headlessArgs(MESSAGE)), 2, 'Error:');
  });
});

describe('I5: the declaration is not read (#4698 §12 Q5)', () => {
  for (const declaration of ['api-key', 'enterprise']) {
    for (const origin of ['unknown', 'schedule'] as const) {
      it(`CM_ANTIGRAVITY_USAGE=${declaration} in the shell, caller ${origin}: exit 33, nothing started`, async () => {
        setOrigin(origin);
        vi.stubEnv('CM_ANTIGRAVITY_USAGE', declaration);
        expectNothingStarted(await runAsk(headlessArgs(MESSAGE)), 33, 'TOOL_POLICY_DENIED');
        expect(stateTextOf(env.lockRoot)).toBeNull();
      });
    }
  }

  for (const origin of ['terminal', 'session', 'agent'] as const) {
    it(`negative control: caller ${origin} under personal starts agy once`, async () => {
      setOrigin(origin);
      expect((await runAsk(headlessArgs(MESSAGE))).exit).toBe(0);
      expect(launchesOf(env.ctrl)).toHaveLength(1);
    });
  }
});

describe('I13: the child\'s environment (#4698 §11-6)', () => {
  it('CM_RUN_ORIGIN=schedule last; no TMUX, CM_WORKTREE_ID, CM_PERMISSION_HOOK_URL, CM_HOOK_*', async () => {
    setOrigin('session');
    vi.stubEnv('TMUX', '/tmp/tmux-fake/default,1,0');
    vi.stubEnv('CM_PERMISSION_HOOK_URL', 'http://127.0.0.1:1/permission');
    vi.stubEnv('CM_HOOK_PORT', '1');
    vi.stubEnv('CM_HOOK_URL', 'http://127.0.0.1:1/hook');

    expect((await runAsk(headlessArgs(MESSAGE))).exit).toBe(0);
    const childEnv = launchesOf(env.ctrl)[0].env;

    expect(childEnv.CM_RUN_ORIGIN).toBe('schedule');
    expect(Object.keys(childEnv).filter((key) =>
      key === 'TMUX' || key === 'CM_WORKTREE_ID' || key === 'CM_PERMISSION_HOOK_URL' || key.startsWith('CM_HOOK_'),
    )).toEqual([]);
    expect(resolveSendOrigin({ env: childEnv, stdinIsTTY: true, readTmuxSessionName: () => null }).origin).toBe('schedule');
  });
});

describe('the answer (#4698 §1-8・§11-7・§11-9)', () => {
  it('stdout is the child\'s, without ANSI', async () => {
    setFakeMode(env.ctrl, { stdout: '\u001b[32mgreen\u001b[0m answer\n' });
    const result = await runAsk(headlessArgs(MESSAGE));
    expect(result.exit).toBe(0);
    expect(result.stdout.trimEnd()).toBe('green answer');
  });

  it('a child that printed nothing is still exit 0, with an empty stdout', async () => {
    setFakeMode(env.ctrl, { stdout: '' });
    const result = await runAsk(headlessArgs(MESSAGE));
    expect(result.exit).toBe(0);
    expect(result.stdout.trim()).toBe('');
  });

  it('--json: { worktreeId, instanceId, cliToolId: antigravity, headless: true, output, exitCode }', async () => {
    const result = await runAsk(headlessArgs(MESSAGE, ['--json']));
    expect(result.exit).toBe(0);
    expect(JSON.parse(result.stdout)).toStrictEqual({
      worktreeId: WT,
      instanceId: INSTANCE,
      cliToolId: 'antigravity',
      headless: true,
      output: 'ok',
      exitCode: 0,
    });
  });

  it('a child that exits 3: exit 36, stderr line 1 is HEADLESS_FAILED naming exit 3', async () => {
    setFakeMode(env.ctrl, { exit: 3, stdout: 'partial' });
    const result = await runAsk(headlessArgs(MESSAGE));
    expect(result.exit).toBe(36);
    // #4698 t4 (rca-4698-ab §1-2): once agy was let run, line 1 names its process group; the failure follows it.
    const pgid = launchesOf(env.ctrl)[0]?.pgid;
    expect(result.head).toBe(`agy started: process group ${pgid} (its sentry, pid ${pgid}, holds the seat). To stop it and everything it started: kill -TERM -${pgid}; if anything is left: kill -KILL -${pgid}`);
    expect(result.stderrLines[1]).toMatch(/^Error \[HEADLESS_FAILED\]: .*\b3\b/);
    expect(launchesOf(env.ctrl)).toHaveLength(1);
  });

  it('the last 20 lines of the child\'s stderr reach stderr, the earlier ones do not', async () => {
    const lines = Array.from({ length: 30 }, (_, index) => `agy-err-${index + 1}`);
    setFakeMode(env.ctrl, { stderr: `${lines.join('\n')}\n` });
    const result = await runAsk(headlessArgs(MESSAGE));
    expect(result.exit).toBe(0);
    const seen = result.stderrLines.filter((line) => /^agy-err-\d+$/.test(line.trim())).map((line) => line.trim());
    expect(seen).toEqual(lines.slice(10));
  });

  it('no agy on PATH: exit 36, nothing recorded; the next run starts at once (a spawn that failed is not counted)', async () => {
    const empty = makeTempDir('cm-agy-cli-nopath-4698-');
    vi.stubEnv('PATH', empty);
    const missing = await runAsk(headlessArgs(MESSAGE));
    expect(missing.exit).toBe(36);
    expect(headCode(missing.head)).toBe('HEADLESS_FAILED');
    expect(stateTextOf(env.lockRoot)).toBeNull();
    expect(ownLiveTickets()).toBe(0);

    vi.stubEnv('PATH', env.path);
    expect((await runAsk(headlessArgs(MESSAGE))).exit).toBe(0);
    expect(launchesOf(env.ctrl)).toHaveLength(1);
  });

  it('after a run: the state file has startedAt ≤ endedAt and no childPid; the lock is free; no live ticket', async () => {
    expect((await runAsk(headlessArgs(MESSAGE))).exit).toBe(0);
    const state = readState();
    expect(state).not.toBeNull();
    expect(typeof state?.startedAt).toBe('number');
    expect(typeof state?.endedAt).toBe('number');
    expect(state?.endedAt ?? 0).toBeGreaterThanOrEqual(state?.startedAt ?? Infinity);
    expect(state).not.toHaveProperty('childPid');
    expect(fs.existsSync(lockDirOf(env.lockRoot))).toBe(false);
    expect(ownLiveTickets()).toBe(0);
  });
});

describe('I9: 60 s from the end of a started run, however it ended (#4698 §11-3)', () => {
  const kinds = [
    { kind: 'completed', mode: { exit: 0, stdout: 'ok' }, extra: [] as string[], breakStdout: false, exit: 0 as number | null },
    { kind: 'failed', mode: { exit: 3 }, extra: [] as string[], breakStdout: false, exit: 36 as number | null },
    { kind: 'timed out', mode: { block: true, grandchild: true }, extra: ['--timeout', '1'], breakStdout: false, exit: 124 as number | null },
    { kind: 'thrown after the start', mode: { exit: 0, stdout: 'ok' }, extra: [] as string[], breakStdout: true, exit: null as number | null },
  ];

  for (const { kind, mode, extra, breakStdout, exit } of kinds) {
    it(`${kind}: the next run at once is 35; at 59 s 35; at 60 s it starts`, async () => {
      setFakeMode(env.ctrl, mode);
      const first = await runAsk(headlessArgs(MESSAGE, extra), { breakStdout });
      if (exit !== null) expect(first.exit).toBe(exit);
      expect(launchesOf(env.ctrl)).toHaveLength(1);
      const launched = launchesOf(env.ctrl)[0];
      expect(await waitFor(() => !pidAlive(launched.pid), 5_000)).toBe(true);
      if (launched.grandchildPid) expect(await waitFor(() => !pidAlive(launched.grandchildPid as number), 5_000)).toBe(true);
      const recorded = stateTextOf(env.lockRoot);
      expect(typeof readState()?.endedAt).toBe('number');

      setFakeMode(env.ctrl, { exit: 0, stdout: 'ok' });
      const again = await runAsk(headlessArgs(MESSAGE));
      expect({ exit: again.exit, head: headCode(again.head) }).toEqual({ exit: 35, head: 'HEADLESS_COOLDOWN' });
      expect(stateTextOf(env.lockRoot)).toBe(recorded);

      shiftState(59_000);
      const at59 = await runAsk(headlessArgs(MESSAGE));
      expect({ exit: at59.exit, head: headCode(at59.head) }).toEqual({ exit: 35, head: 'HEADLESS_COOLDOWN' });
      expect(launchesOf(env.ctrl)).toHaveLength(1);

      shiftState(60_000);
      expect((await runAsk(headlessArgs(MESSAGE))).exit).toBe(0);
      expect(launchesOf(env.ctrl)).toHaveLength(2);
      expect(ownLiveTickets()).toBe(0);
    }, 60_000);
  }
});

describe('I8: two runs at once in this process (#4698 §2-3)', () => {
  it('one agy; the other run is exit 35 HEADLESS_BUSY; the first then answers', async () => {
    setFakeMode(env.ctrl, { block: true, stdout: 'first' });
    const first = runAsk(headlessArgs(MESSAGE));
    expect(await waitFor(() => launchesOf(env.ctrl).length === 1, 5_000)).toBe(true);

    const second = await runAsk(headlessArgs('another request'));
    expect({ exit: second.exit, head: headCode(second.head) }).toEqual({ exit: 35, head: 'HEADLESS_BUSY' });
    expect(launchesOf(env.ctrl)).toHaveLength(1);

    releaseFake(env.ctrl);
    const answered = await first;
    expect(answered.exit).toBe(0);
    expect(answered.stdout.trimEnd()).toBe('first');
  }, 30_000);
});

describe('§11-6: signals and exit leave no agy behind', () => {
  for (const event of ['SIGHUP', 'SIGINT', 'SIGTERM', 'exit']) {
    it(`${event}: the CLI's handler stops agy and its grandchild`, async () => {
      setFakeMode(env.ctrl, { block: true, grandchild: true });
      const before = process.listeners(event as NodeJS.Signals).slice();
      const run = runAsk(headlessArgs(MESSAGE));
      expect(await waitFor(() => launchesOf(env.ctrl).length === 1, 5_000)).toBe(true);
      const launched = launchesOf(env.ctrl)[0];

      const handlers = addedListeners(event, before);
      expect(handlers.length).toBeGreaterThan(0);
      for (const handler of handlers) {
        try {
          handler(event === 'exit' ? 0 : event);
        } catch {
          // a handler that exits throws the harness's ExitSignal
        }
      }

      expect(await waitFor(() => !pidAlive(launched.pid), 5_000)).toBe(true);
      expect(await waitFor(() => !pidAlive(launched.grandchildPid as number), 5_000)).toBe(true);
      releaseFake(env.ctrl);
      await Promise.race([run, new Promise((resolve) => setTimeout(resolve, 10_000))]);
    }, 30_000);
  }

  it('a finished run leaves no handler on SIGHUP, SIGINT, SIGTERM or exit', async () => {
    const events = ['SIGHUP', 'SIGINT', 'SIGTERM', 'exit'] as const;
    const before = events.map((event) => process.listenerCount(event));
    expect((await runAsk(headlessArgs(MESSAGE))).exit).toBe(0);
    expect(events.map((event) => process.listenerCount(event))).toEqual(before);
    expect(launchesOf(env.ctrl)).toHaveLength(1);
  });
});

describe('§11-2・§11-3: a state file that cannot be trusted (I11)', () => {
  it('unreadable: exit 35 HEADLESS_BUSY, nothing started, the file as it was', async () => {
    fs.mkdirSync(env.lockRoot, { recursive: true });
    fs.writeFileSync(`${env.lockRoot}/agy-headless.state`, '{not json');
    expectNothingStarted(await runAsk(headlessArgs(MESSAGE)), 35, 'HEADLESS_BUSY');
    expect(stateTextOf(env.lockRoot)).toBe('{not json');
  });

  for (const aheadMs of [30_000, 120_000]) {
    it(`a time ${aheadMs / 1000} s in the future: exit 35 HEADLESS_COOLDOWN, nothing started, the file as it was`, async () => {
      const at = Date.now() + aheadMs;
      writeState(env.lockRoot, { startedAt: at, endedAt: at });
      const before = stateTextOf(env.lockRoot);
      expectNothingStarted(await runAsk(headlessArgs(MESSAGE)), 35, 'HEADLESS_COOLDOWN');
      expect(stateTextOf(env.lockRoot)).toBe(before);
    });
  }

  it('negative control: a record 10 minutes old does not stop a run', async () => {
    shiftState(600_000);
    expect((await runAsk(headlessArgs(MESSAGE))).exit).toBe(0);
    expect(launchesOf(env.ctrl)).toHaveLength(1);
  });
});
