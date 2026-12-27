/**
 * Issue #4919: what `/worktree-cleanup` did before the change. These rows are the harm the Issue is about, and
 * they stay green: they run the file and the blocks as they were (tests/fixtures/worktree-cleanup-owner-4919),
 * in bash and behind the same fence, never in zsh, where their bare `kill` would be the real one.
 *
 * @vitest-environment node
 */
import fs from 'node:fs';
import { describe, expect, it, vi } from 'vitest';

import {
  SKIP_CLEANUP,
  TIMEOUT,
  beforeChange,
  entryOf,
  makeCleanupBox,
  observeCleanup,
  removedDirs,
  start,
  startTimeOf,
  unreadable,
  writeRecord,
  type CleanupBox,
} from './stop-owner-4919-helpers';

vi.setConfig({ testTimeout: TIMEOUT });

/** The one block of bash between the heading of the phase and the next one. */
function oldBlock(number: 2 | 4): string {
  const parts = beforeChange('worktree-cleanup').split(/^(?=### )/m).filter((part) => part.startsWith(`### Phase ${number}:`));
  const blocks = parts.flatMap((part) => [...part.matchAll(/^```bash\n([\s\S]*?)^```/gm)].map((match) => match[1]));
  if (parts.length !== 1 || blocks.length !== 1) throw new Error(`phase ${number}: ${parts.length} headings, ${blocks.length} blocks`);
  return blocks[0];
}

const LOAD = 'source "$(git rev-parse --show-toplevel)/.claude/lib/process-utils.sh"\n';
const NOBODY = { on3000: 'nobody' } as const;

async function oldBox(): Promise<CleanupBox> {
  const box = await makeCleanupBox();
  fs.writeFileSync(entryOf(box.here), beforeChange('process-utils'));
  return box;
}

describe.skipIf(SKIP_CLEANUP)('Issue #4919: before the change', () => {
  // Linux has the name of the program in `comm`, not its path, and the server was stopped there.
  it.skipIf(process.platform !== 'darwin')('the server of the worktree was not stopped (macOS shows node with its path)', async () => {
    const box = await oldBox();
    await start(box, 'ours', { cwd: box.work, listen: box.port! });
    const { answer } = await observeCleanup(box, NOBODY, { block: oldBlock(2) });
    expect(answer).toMatchObject({ signals: [], alive: ['ours'] });
  });

  it('a look that failed was "nobody"', async () => {
    const box = await oldBox();
    await start(box, 'ours', { cwd: box.work, listen: box.port! });
    const block = `${LOAD}stop_server_by_port ${box.port} "${box.work}" ${box.issue}\n`;
    const { answer } = await observeCleanup(box, { ...NOBODY, env: { FAIL_PORTS: 'port/silent' } }, { block });
    expect(answer).toMatchObject({ signals: [], alive: ['ours'], exit: 0 });
  });

  it('a record that was only a number got its number signalled, whoever had it', async () => {
    const box = await oldBox();
    const { pid } = await start(box, 'unrelated', { cwd: box.there });
    writeRecord(box, `${pid}\n`);
    const { answer } = await observeCleanup(box, NOBODY, { block: oldBlock(2) });
    // It may get SIGKILL too, when it has not ended within the (shortened) wait.
    expect(answer.signals[0]).toBe('TERM unrelated');
    expect(answer).toMatchObject({ alive: [], record: 'removed' });
  });

  it('a record of today got no signal, and was removed while its server ran', async () => {
    const box = await oldBox();
    const { pid } = await start(box, 'server', { cwd: box.there });
    writeRecord(box, `${pid}\n${JSON.stringify({ pid, port: box.port, startTime: startTimeOf(box, pid) })}\n`);
    const { answer } = await observeCleanup(box, NOBODY, { block: oldBlock(2) });
    expect(answer).toMatchObject({ signals: [], alive: ['server'], record: 'removed' });
  });

  it('the worktree was removed although its server was not stopped', async () => {
    const box = await oldBox();
    const { pid } = await start(box, 'ours', { cwd: box.work, listen: box.port! });
    // On Linux the old look at the directory cannot be made to fail, so there the signal is.
    const scene = { ...NOBODY, env: unreadable(box, pid), refuse: [`TERM ${pid}`] };
    const { answer } = await observeCleanup(box, scene, { block: oldBlock(2) });
    await observeCleanup(box, scene, { block: oldBlock(4) });
    expect(answer).toMatchObject({ signals: [], alive: ['ours'] });
    expect(removedDirs(box)).toEqual([box.work]);
  });

  it('a path that begins the same was taken for the worktree', async () => {
    const box = await oldBox();
    const block = `${LOAD}is_worktree_process "${box.neighbour}" "${box.work}"\n`;
    expect((await observeCleanup(box, NOBODY, { block })).answer.exit).toBe(0);
  });
});
