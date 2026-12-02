/**
 * The r4 review's fixes at the CLI (Issue #4698 t7; review-4698-pr1-r4-codex P2-1・P2-2・P2-4・P3-2,
 * -opus P3; disposition-4698-pr1-fix 「r4 の処分」), in this process against the harness's fake
 * server and fake agy:
 *
 *  - P2-2: a run whose --timeout ran out right before the line to agy (the line surely not written:
 *    124, agy started 0 times) does not start the interval — the next ask runs. Controls: a line
 *    that could not be written (the sentry gone: sent or not, unknown) and a run that timed out after
 *    agy started both leave the interval (35) as before;
 *  - P2-1 (S8): D5's wait counts on the same --timeout: a queue ahead at the release keeps the seat
 *    (36) without waiting a budget of its own past the command's;
 *  - P2-4: "free once this CLI has exited" only when the hand-off stopped before the lock was
 *    rewritten (T0 checked, stage `tmp`); a hand-off whose publish went out and whose read-back
 *    failed, with D5 unable to tell, is kept and a person looks. `kept` is said without naming the
 *    record "another" one;
 *  - P3-2: the stop is said as it went: TERM only / TERM and KILL / TERM sent and KILL failed / TERM
 *    failed / only observed; a run over the output limit whose group could not be seen gone does not
 *    say "it was stopped with its process group".
 *
 * fccdac8ee fails the rows marked (red).
 *
 * @vitest-environment node
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as core from '@/lib/verification/machine-lock-sync-core.generated';
import { agyHeadlessSeams } from '@/lib/antigravity/headless-lock';
import { stopClause } from '../../../../src/cli/commands/ask-headless';
import { groupAlive, launchesOf, queueDirOf, setFakeMode } from '../../../helpers/agy-headless-fake';
import { env, headlessArgs, installHeadlessHarness, runAsk } from './ask-headless-harness-4698';

installHeadlessHarness();
vi.setConfig({ testTimeout: 30_000 });

const saved = { ...agyHeadlessSeams, timing: { ...agyHeadlessSeams.timing } };
afterEach(() => {
  for (const key of Object.keys(agyHeadlessSeams) as Array<keyof typeof agyHeadlessSeams>) if (!(key in saved)) delete agyHeadlessSeams[key];
  Object.assign(agyHeadlessSeams, saved, { timing: { ...saved.timing } });
  delete (agyHeadlessSeams.timing as { headMs?: number }).headMs;
});

const short = (): void => {
  agyHeadlessSeams.timing.graceMs = 50;
  agyHeadlessSeams.timing.settleMs = 300;
  agyHeadlessSeams.timing.pollMs = 10;
};

function killGroupOf(pgid: number | undefined): void {
  if (typeof pgid === 'number' && groupAlive(pgid)) {
    try {
      process.kill(-pgid, 'SIGKILL');
    } catch {
      // gone, or only zombies left
    }
  }
}

describe('P2-2: a --timeout that ran out before the line does not start the interval', () => {
  it('(red) the deadline ran out right before the line: 124, agy 0 times — the next ask runs (not 35)', async () => {
    short();
    let jump = 0;
    const real = performance.now.bind(performance);
    agyHeadlessSeams.monotonic = () => real() + jump;
    agyHeadlessSeams.onStep = (step) => {
      if (step === 'start-recorded') jump = 10_000_000;
    };
    const first = await runAsk(headlessArgs('x', ['--timeout', '30']));
    expect(first.exit).toBe(124);
    expect(launchesOf(env.ctrl)).toHaveLength(0);
    delete agyHeadlessSeams.monotonic;
    delete agyHeadlessSeams.onStep;
    setFakeMode(env.ctrl, { exit: 0, stdout: 'ok\n' });
    const next = await runAsk(headlessArgs('x'));
    expect({ exit: next.exit, head: next.head }).toMatchObject({ exit: 0 });
    expect(launchesOf(env.ctrl)).toHaveLength(1);
  });

  it('control: the line could not be written (the sentry gone first; sent or not cannot be told): the next ask is 35', async () => {
    short();
    agyHeadlessSeams.onStep = (step, pid) => {
      if (step === 'spawned' && typeof pid === 'number') {
        process.kill(pid, 'SIGKILL');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
      }
    };
    const first = await runAsk(headlessArgs('x'));
    delete agyHeadlessSeams.onStep;
    expect(first.exit).toBe(36);
    const next = await runAsk(headlessArgs('x'));
    expect(next.exit).toBe(35);
  });

  it('control: a run that timed out after agy started: the next ask is 35 (HEADLESS_COOLDOWN)', async () => {
    short();
    setFakeMode(env.ctrl, { end: 'hang' });
    const first = await runAsk(headlessArgs('x', ['--timeout', '1']));
    expect(first.exit).toBe(124);
    expect(launchesOf(env.ctrl)).toHaveLength(1);
    const next = await runAsk(headlessArgs('x'));
    expect(next.exit).toBe(35);
    expect(next.head).toMatch(/^Error \[HEADLESS_COOLDOWN\]: /);
  });
});

describe('S8 (codex r4 P2-1): D5 within the same --timeout', () => {
  it('(red) a queue ahead at the release after --timeout 1: 36 (kept) without a wait of D5\'s own', async () => {
    short();
    (agyHeadlessSeams.timing as { headMs?: number }).headMs = 8_000;
    setFakeMode(env.ctrl, { end: 'hang' });
    agyHeadlessSeams.onStep = (step) => {
      if (step !== 'signalled') return;
      const queue = queueDirOf(env.lockRoot);
      fs.mkdirSync(queue, { recursive: true });
      const now = Date.now();
      fs.writeFileSync(
        path.join(queue, core.ticketName(0) as string),
        JSON.stringify({ pid: process.pid, host: os.hostname(), token: 'blocker-4698-r4-cli', createdAt: now, deadline: now + 100 * 3_600_000 }),
      );
    };
    const started = performance.now();
    const result = await runAsk(headlessArgs('x', ['--timeout', '1']));
    const took = performance.now() - started;
    expect(result.exit).toBe(36);
    expect(result.stderrLines.join('\n')).toContain('the seat could not be released (not-head)');
    expect(took).toBeLessThan(4_000);
  });
});

describe('P2-4: which kept seat says "free once this CLI has exited"', () => {
  it('(red) the hand-off\'s publish went out and its read-back failed, D5 cannot tell: kept, a person looks', async () => {
    agyHeadlessSeams.coreHooks = { fault: (point: string) => (point === 'handoff-verify' ? 'EIO' : null) };
    agyHeadlessSeams.releaseAsHead = () => ({ result: 'deferred' });
    const result = await runAsk(headlessArgs('x'));
    expect(result.exit).toBe(36);
    const text = result.stderrLines.join('\n');
    expect(text).toContain('the seat could not be released (deferred)');
    expect(text).not.toContain('is free once this CLI has exited');
    expect(text).toContain('tell a person');
    expect(launchesOf(env.ctrl)).toHaveLength(0);
  });

  it('(red) kept: not said to be "another record" (the release could not show this run\'s own)', async () => {
    setFakeMode(env.ctrl, { exit: 0, stdout: 'ok\n' });
    agyHeadlessSeams.releaseAsHead = () => ({ result: 'kept' });
    const result = await runAsk(headlessArgs('x'));
    expect(result.exit).toBe(36);
    const text = result.stderrLines.join('\n');
    expect(text).toContain('the seat could not be released (kept)');
    expect(text).not.toContain('the lock names another record');
    expect(text).toContain('tell a person');
  });
});

describe('P3-2: the stop as it went', () => {
  const base = { stop: 'sent' as const, stopError: null };

  it('(red) TERM only (the group gone within the grace): no SIGKILL named', () => {
    const clause = stopClause({ ...base, signals: { term: 'sent', kill: 'none' } } as Parameters<typeof stopClause>[0]);
    expect(clause).toContain('SIGTERM');
    expect(clause).not.toContain('SIGKILL');
  });

  it('TERM and KILL: both named', () => {
    expect(stopClause({ ...base, signals: { term: 'sent', kill: 'sent' } } as Parameters<typeof stopClause>[0])).toBe('after SIGTERM and SIGKILL');
  });

  it('(red) TERM sent, KILL failed: the TERM is said sent, the KILL not', () => {
    const clause = stopClause({ stop: 'failed', stopError: 'EPERM', signals: { term: 'sent', kill: 'failed' } } as Parameters<typeof stopClause>[0]);
    expect(clause).toContain('SIGTERM was sent');
    expect(clause).toContain('SIGKILL could not be sent (EPERM)');
  });

  it('TERM failed: could not be sent, nothing more', () => {
    const clause = stopClause({ stop: 'failed', stopError: 'EPERM', signals: { term: 'failed', kill: 'none' } } as Parameters<typeof stopClause>[0]);
    expect(clause).toContain('could not be sent (EPERM)');
    expect(clause).not.toContain('SIGKILL');
  });

  it('only observed: nothing sent', () => {
    expect(stopClause({ stop: 'observed', stopError: null })).toContain('nothing was sent to it');
  });

  it('(red) over the output limit, the group not seen gone: not "it was stopped with its process group"', async () => {
    short();
    setFakeMode(env.ctrl, { end: 'flood' });
    (agyHeadlessSeams as { sendSignal?: (target: number, signal: NodeJS.Signals) => void }).sendSignal = () => {
      throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
    };
    agyHeadlessSeams.coreHooks = { fault: (point: string) => (point === 'drain-group' ? 'EPERM' : null) };
    const result = await runAsk(headlessArgs('x'));
    const pgid = launchesOf(env.ctrl)[0]?.pgid as number | undefined;
    try {
      expect(result.exit).toBe(36);
      const text = result.stderrLines.join('\n');
      expect(text).toContain('could not be observed');
      expect(text).not.toContain('it was stopped with its process group');
    } finally {
      killGroupOf(pgid);
    }
  });
});
