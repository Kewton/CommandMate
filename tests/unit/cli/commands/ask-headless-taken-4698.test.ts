/**
 * pm-answer-4698-t5-r3 §3 (codex r3 P2-3): a D5 release answered `kept` is counted free (`taken`)
 * only once the generation says so — this run's generation is over (its `end` is there, or it is
 * gone) and the `<lock>` names a later generation's holder. Another token on the `<lock>` alone
 * (the beacon) does not show the holding ended: the seat is kept (36). An observation of the
 * generation that fails keeps it too.
 *
 * The D5 seam (`agyHeadlessSeams.releaseAsHead`) stands for the core and writes what another CLI's
 * take would have left; the release's own check of the generation is the code under test.
 *
 * The rows marked (red) fail on 5c680b5e5 / e821ec02c (the beacon's token alone was `taken`).
 *
 * @vitest-environment node
 */

import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { agyHeadlessSeams } from '@/lib/antigravity/headless-lock';
import { setFakeMode } from '../../../helpers/agy-headless-fake';
import { env, headlessArgs, installHeadlessHarness, runAsk } from './ask-headless-harness-4698';

installHeadlessHarness();
vi.setConfig({ testTimeout: 20_000 });

const saved = { ...agyHeadlessSeams, timing: { ...agyHeadlessSeams.timing } };
afterEach(() => {
  for (const key of Object.keys(agyHeadlessSeams) as Array<keyof typeof agyHeadlessSeams>) if (!(key in saved)) delete agyHeadlessSeams[key];
  Object.assign(agyHeadlessSeams, saved, { timing: { ...saved.timing } });
});

const genName = (n: number): string => `g${String(n).padStart(12, '0')}`;
const genDir = (): string => path.join(env.lockRoot, 'agy-headless.gen');

/**
 * The D5 seam: another CLI's token on the `<lock>` (pid: this process, alive). `endMine`: this run's
 * generation gets its `end`; `next`: the other holder is recorded in the next generation.
 */
function anotherTook(options: { endMine: boolean; next: boolean }): { mine: () => number | null } {
  let mine: number | null = null;
  agyHeadlessSeams.releaseAsHead = (lockPath: string) => {
    const owner = path.join(lockPath, 'owner');
    const record = JSON.parse(fs.readFileSync(owner, 'utf8')) as Record<string, unknown>;
    mine = typeof record.g === 'number' ? record.g : Number(record.g);
    const replaced: Record<string, unknown> = { ...record, pid: process.pid, token: 'another-cli-token' };
    delete replaced.pgid;
    if (options.endMine) fs.writeFileSync(path.join(genDir(), genName(mine), 'end'), 'released\n');
    if (options.next) {
      const next = mine + 1;
      fs.mkdirSync(path.join(genDir(), genName(next)), { recursive: true });
      replaced.g = next;
      fs.writeFileSync(path.join(genDir(), genName(next), 'owner'), JSON.stringify(replaced));
    }
    fs.writeFileSync(owner, JSON.stringify(replaced));
    return { result: 'kept' };
  };
  return { mine: () => mine };
}

describe('pm §3: `taken` only on the generation, not on the beacon\'s token', () => {
  it('(red) the beacon alone names another token (this run\'s generation not over): 36, the seat kept', async () => {
    setFakeMode(env.ctrl, { exit: 0, stdout: 'ok\n' });
    const took = anotherTook({ endMine: false, next: false });
    const result = await runAsk(headlessArgs('x'));
    expect(took.mine()).not.toBeNull();
    expect(result.exit).toBe(36);
    expect(result.stdout).toBe('ok\n');
    expect(result.stderrLines.join('\n')).toContain('HEADLESS_FAILED');
    expect(result.stderrLines.join('\n')).toContain('the seat could not be released (kept)');
    expect(result.stderrLines.join('\n')).toContain('tell a person');
    expect(result.stderrLines.join('\n')).not.toContain('is free once this CLI has exited');
  });

  it('(red) the beacon names the next generation but this run\'s generation has no end: 36', async () => {
    setFakeMode(env.ctrl, { exit: 0, stdout: 'ok\n' });
    anotherTook({ endMine: false, next: true });
    const result = await runAsk(headlessArgs('x'));
    expect(result.exit).toBe(36);
  });

  it('this run\'s generation ended and another CLI took the next one: 0 (the seat is not this run\'s any more)', async () => {
    setFakeMode(env.ctrl, { exit: 0, stdout: 'ok\n' });
    const took = anotherTook({ endMine: true, next: true });
    const result = await runAsk(headlessArgs('x'));
    expect(took.mine()).not.toBeNull();
    expect(result.exit).toBe(0);
    expect(result.stdout).toBe('ok\n');
  });

  it('(red) the same, but the generation\'s end cannot be observed (EIO): 36, kept', async () => {
    setFakeMode(env.ctrl, { exit: 0, stdout: 'ok\n' });
    anotherTook({ endMine: true, next: true });
    agyHeadlessSeams.coreHooks = { fault: (point: string) => (point === 'headless-taken-gen-end' ? 'EIO' : null) };
    const result = await runAsk(headlessArgs('x'));
    expect(result.exit).toBe(36);
  });

  it('(red) the generation chain cannot be chosen (its realpath faulted): 36, kept', async () => {
    setFakeMode(env.ctrl, { exit: 0, stdout: 'ok\n' });
    anotherTook({ endMine: true, next: true });
    let armed = false;
    const before = agyHeadlessSeams.releaseAsHead!;
    agyHeadlessSeams.releaseAsHead = (lockPath: string, tokens: string[]) => {
      const answer = before(lockPath, tokens);
      armed = true;
      return answer;
    };
    agyHeadlessSeams.coreHooks = { fault: (point: string) => (armed && point === 'gen-realpath' ? 'EIO' : null) };
    const result = await runAsk(headlessArgs('x'));
    expect(result.exit).toBe(36);
  });
});
