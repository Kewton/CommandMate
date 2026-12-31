/**
 * #4925: stopDemoServer returns only once the port is free — the next test boots on the same port. The order (SIGKILL
 * sent, port still held) is handed in through the ops, so no row depends on timing.
 *
 * @vitest-environment node
 */
import { describe, expect, it } from 'vitest';
import { stopDemoServer, type StopOps } from './demo-server-stop';

const PID = 4242;
const PORT = 24998;
/** Far past any limit: a stop that never gives up ends here instead of hanging the run. */
const RUNAWAY = 10_000;

/** `answers` are what `listening` says, in order; the last one repeats. */
function fakeOps(answers: boolean[], alive: boolean) {
  const heard: boolean[] = [];
  const killed: number[] = [];
  const ops: StopOps = {
    kill: (pid) => killed.push(pid),
    alive: () => alive,
    listening: async () => {
      if (heard.length >= RUNAWAY) throw new Error('runaway: the stop never gave up');
      const answer = answers[Math.min(heard.length, answers.length - 1)];
      heard.push(answer);
      return answer;
    },
    sleep: async () => {},
  };
  return { ops, heard, killed };
}

describe('stopDemoServer (#4925)', () => {
  it('returns only after the port has answered free', async () => {
    const { ops, heard, killed } = fakeOps([true, true, false], true);
    await stopDemoServer({ pid: PID, port: PORT }, ops);
    expect(killed).toEqual([PID]);
    expect(heard.at(-1)).toBe(false);
  });

  it('does not take a gone pid for a free port', async () => {
    const { ops, killed } = fakeOps([true], false);
    await expect(stopDemoServer({ pid: PID, port: PORT }, ops)).rejects.toThrow('still listening');
    expect(killed).toEqual([]);
  });

  it('names the pid and the port when the port never frees', async () => {
    const { ops } = fakeOps([true], true);
    await expect(stopDemoServer({ pid: PID, port: PORT }, ops)).rejects.toThrow(
      new RegExp(`port ${PORT}\\b.*pid ${PID}\\b`),
    );
  });
});
