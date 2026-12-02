/**
 * The r2 review's other fixes (Issue #4698 t5, brief-4698-s15-t5 「r2 のほかの直し」;
 * review-4698-pr1-r2-codex / -opus): in this process against the fake server and the fake agy
 * of the harness.
 *
 *  - opus P2-2: a message that a shell would read as code (`$(…)`, backquotes, `;`, quotes, a
 *    newline, `*`) reaches agy as one argument, byte for byte; nothing it names is run;
 *  - codex P2-2: "agy started" (the group's line) is said only once the line to the sentry was
 *    written; a sentry gone before it: no such line, agy was not started;
 *  - codex P2-5: the server not answering before `--timeout` is 124 with `--json`'s JSON
 *    (`started: false`, `code: TIMEOUT`, the instance null: not resolved); 33's JSON names the
 *    instance null (the policy is decided before anything is resolved);
 *  - codex P3-2: agy is looked up on the child's PATH as spawn does — a relative entry from the
 *    worktree (the child's cwd), an absolute one as is;
 *  - opus P2-1 / codex P3-1: a seat whose holder's number the core probe answers alive (another
 *    group's leader on the same number) is 35 naming where a person looks, agy 0 times;
 *  - opus P3: the kept group's line names `pgrep -l -g`; a hand-off that failed half-way says the
 *    seat stays with this CLI's own record; a release answered `kept` because another CLI took
 *    the seat after the group was gone is not a failure.
 *
 * @vitest-environment node
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { agyHeadlessSeams } from '@/lib/antigravity/headless-lock';
import { deadPid, launchesOf, makeHandedOffLock, setFakeMode, writeFakeAgy } from '../../../helpers/agy-headless-fake';
import { env, headlessArgs, installHeadlessHarness, runAsk, setOrigin, WT } from './ask-headless-harness-4698';

installHeadlessHarness();
vi.setConfig({ testTimeout: 20_000 });

const saved = { ...agyHeadlessSeams, timing: { ...agyHeadlessSeams.timing } };
afterEach(() => {
  for (const key of Object.keys(agyHeadlessSeams) as Array<keyof typeof agyHeadlessSeams>) if (!(key in saved)) delete agyHeadlessSeams[key];
  Object.assign(agyHeadlessSeams, saved, { timing: { ...saved.timing } });
});

describe('opus P2-2: the message is never shell text', () => {
  const MESSAGE = 'a $(touch X1) `touch Y1`; touch Z1 \'q\' "d"\n* end $HOME';

  it('agy receives [-p, message] exactly; X1, Y1, Z1 are made nowhere', async () => {
    const result = await runAsk(headlessArgs(MESSAGE));
    expect(result.exit).toBe(0);
    expect(launchesOf(env.ctrl).map((launch) => launch.argv)).toEqual([['-p', MESSAGE]]);
    for (const dir of [env.worktree, process.cwd(), env.home]) {
      for (const name of ['X1', 'Y1', 'Z1']) expect(fs.existsSync(path.join(dir, name))).toBe(false);
    }
  });
});

describe('codex P2-2: "agy started" only once the line was written', () => {
  it('a run: the group\'s line first, naming the sentry\'s group and how to stop it', async () => {
    const result = await runAsk(headlessArgs('x'));
    expect(result.exit).toBe(0);
    const pgid = launchesOf(env.ctrl)[0].pgid as number;
    expect(result.head).toBe(
      `agy started: process group ${pgid} (its sentry, pid ${pgid}, holds the seat). To stop it and everything it started: kill -TERM -${pgid}; if anything is left: kill -KILL -${pgid}`,
    );
  });

  it('the sentry gone before the line: no "agy started" line; 36, agy was not started', async () => {
    let sentry = 0;
    agyHeadlessSeams.onStep = (step: string, pid?: number) => {
      if (step === 'spawned' && typeof pid === 'number') sentry = pid;
      // never 0 or less: process.kill(0, …) would signal this test's own process group
      if (step !== 'start-recorded' || !(sentry > 1)) return;
      process.kill(sentry, 'SIGKILL');
      // until it is a zombie (its pipes closed); Node does not reap it while this runs
      const until = performance.now() + 1_000;
      while (performance.now() < until && !/^Z/.test(spawnSync('/bin/ps', ['-o', 'stat=', '-p', String(sentry)], { encoding: 'utf8' }).stdout.trim())) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
    };
    const result = await runAsk(headlessArgs('x'));
    expect(result.exit).toBe(36);
    expect(result.stderrLines.some((line) => line.startsWith('agy started'))).toBe(false);
    expect(result.head).toBe('Error [HEADLESS_FAILED]: the sentry was gone before agy was let run; agy was not started.');
    expect(launchesOf(env.ctrl)).toHaveLength(0);
  });
});

describe('codex P2-5: the JSON of a refusal before agy', () => {
  it('the server not answering before --timeout: 124 with the JSON, the instance null', async () => {
    global.fetch = vi.fn(() => new Promise<Response>(() => {})) as unknown as typeof fetch;
    const result = await runAsk(headlessArgs('x', ['--timeout', '1', '--json']));
    expect(result.exit).toBe(124);
    expect(JSON.parse(result.stdout)).toEqual({ worktreeId: WT, instanceId: null, cliToolId: 'antigravity', headless: true, started: false, code: 'TIMEOUT' });
    expect(result.head).toBe('Timeout: 1s ran out before agy was started (the server did not answer in time). Nothing was started.');
    expect(launchesOf(env.ctrl)).toHaveLength(0);
  });

  it('33: the instance is null (decided before anything was resolved)', async () => {
    setOrigin('schedule');
    const result = await runAsk(headlessArgs('x', ['--json']));
    expect(result.exit).toBe(33);
    const body = JSON.parse(result.stdout) as Record<string, unknown>;
    expect({ worktreeId: body.worktreeId, instanceId: body.instanceId, started: body.started }).toEqual({ worktreeId: WT, instanceId: null, started: false });
  });

  it('2: no JSON (stderr only)', async () => {
    const result = await runAsk(headlessArgs('x', ['--json']).map((a) => (a === 'agy' ? 'nope' : a)));
    expect(result.exit).toBe(2);
    expect(result.stdout).toBe('');
  });
});

describe('codex P3-2: agy on the PATH as spawn finds it', () => {
  it('a relative PATH entry is looked up from the worktree (the child\'s cwd)', async () => {
    fs.mkdirSync(path.join(env.worktree, 'rel-bin'));
    writeFakeAgy(path.join(env.worktree, 'rel-bin'), env.ctrl);
    vi.stubEnv('PATH', 'rel-bin');
    const result = await runAsk(headlessArgs('x'));
    expect(result.exit).toBe(0);
    expect(launchesOf(env.ctrl)).toHaveLength(1);
  });

  it('an absolute PATH entry is used as is', async () => {
    vi.stubEnv('PATH', env.bin);
    expect((await runAsk(headlessArgs('x'))).exit).toBe(0);
  });

  it('a relative entry that is not under the worktree finds nothing: 36, nothing ran', async () => {
    vi.stubEnv('PATH', 'no-such-rel-bin');
    const result = await runAsk(headlessArgs('x'));
    expect(result.exit).toBe(36);
    expect(launchesOf(env.ctrl)).toHaveLength(0);
  });
});

describe('opus P2-1 / codex P3-1: a seat held by a number the probe answers alive', () => {
  it('another group\'s leader on the recorded number: 35, where a person looks, agy 0 times', async () => {
    const dead = deadPid();
    makeHandedOffLock(env.lockRoot, dead, dead);
    agyHeadlessSeams.coreHooks = { kill: () => {} };
    const result = await runAsk(headlessArgs('x'));
    expect(result.exit).toBe(35);
    expect(result.head).toMatch(/^Error \[HEADLESS_BUSY\]: /);
    expect(result.head).toContain('the same number alone does not show it is that run');
    expect(result.head).toContain(path.join(env.lockRoot, 'agy-headless.lock', 'owner'));
    expect(result.head).toContain(path.join(env.lockRoot, 'agy-headless.gen'));
    expect(result.head).toContain('pgrep -l -g');
    expect(result.head).toContain('tell a person');
    expect(launchesOf(env.ctrl)).toHaveLength(0);
  });
});

describe('opus P3: the lines of a kept seat', () => {
  it('a group not seen gone names pgrep -l -g (not ps -g)', async () => {
    agyHeadlessSeams.timing.graceMs = 50;
    agyHeadlessSeams.timing.settleMs = 100;
    agyHeadlessSeams.coreHooks = { fault: (point: string) => (point === 'drain-group' ? 'EPERM' : null) };
    const result = await runAsk(headlessArgs('x'));
    expect(result.exit).toBe(36);
    const pgid = launchesOf(env.ctrl)[0].pgid as number;
    expect(result.stderrLines.find((line) => line.includes('could not be observed'))).toContain(`pgrep -l -g ${pgid}`);
    expect(result.stderrLines.join('\n')).not.toContain('ps -o pid,pgid,command -g');
  });

  it('a hand-off that failed half-way: the seat stays with this CLI\'s own record, freed when this CLI exits', async () => {
    agyHeadlessSeams.coreHooks = { fault: (point: string) => (point === 'handoff-tmp' ? 'EIO' : null) };
    const result = await runAsk(headlessArgs('x'));
    expect(result.exit).toBe(36);
    expect(result.stderrLines.join('\n')).toContain('the seat stays with this CLI\'s own record and is free once this CLI has exited');
    expect(result.stderrLines.join('\n')).not.toContain('it is kept with agy\'s process group');
    expect(launchesOf(env.ctrl)).toHaveLength(0);
  });

  it('released "kept" because another CLI\'s token is on the lock after the group was gone: 36 (the seat is kept)', async () => {
    setFakeMode(env.ctrl, { exit: 0, stdout: 'ok\n' });
    agyHeadlessSeams.releaseAsHead = (lockPath: string) => {
      const owner = path.join(lockPath, 'owner');
      const record = JSON.parse(fs.readFileSync(owner, 'utf8')) as Record<string, unknown>;
      fs.writeFileSync(owner, JSON.stringify({ ...record, pid: process.pid, token: 'another-cli-token' }));
      return { result: 'kept' };
    };
    const result = await runAsk(headlessArgs('x'));
    expect(result.exit).toBe(36);
    expect(result.stdout).toBe('ok\n');
  });

  it('kept with this run\'s own token still on the lock: 36 (kept)', async () => {
    agyHeadlessSeams.releaseAsHead = () => ({ result: 'kept' });
    const result = await runAsk(headlessArgs('x'));
    expect(result.exit).toBe(36);
  });
});
