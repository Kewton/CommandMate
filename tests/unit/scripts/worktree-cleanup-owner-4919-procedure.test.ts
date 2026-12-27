/**
 * Issue #4919: the procedure of `/worktree-cleanup` itself. An agent runs its blocks in the shell it has, zsh on
 * macOS, each in a shell of its own. So the two blocks that matter here, Phase 2 (stop the server) and Phase 4
 * (remove the worktree), are cut out of the document and run in both. The others are not: Phase 3 ends tmux
 * sessions and Phase 7 calls port 3000.
 *
 * `git worktree remove` is only written down. zsh does not read the fence, so a block with the word `kill` in it
 * is not run there at all.
 *
 * @vitest-environment node
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import {
  REPO_ROOT,
  SKIP_CLEANUP,
  TIMEOUT,
  ZSH,
  beforeChange,
  entryOf,
  freeIssue,
  gitLink,
  makeCleanupBox,
  portOfIssue,
  removedDirs,
  runCleanup,
  runningNames,
  sentTo,
  start,
  timesEntered,
  unreadable,
  type CleanupBox,
} from './stop-owner-4919-helpers';

vi.setConfig({ testTimeout: TIMEOUT });

const DOCUMENT = fs.readFileSync(path.join(REPO_ROOT, '.claude/commands/worktree-cleanup.md'), 'utf8');

/** From the heading of a phase to the next heading of that level. */
function phase(number: 2 | 4): string {
  const parts = DOCUMENT.split(/^(?=### )/m).filter((part) => new RegExp(`^### (?:Phase|手順) ${number}\\b`).test(part));
  if (parts.length !== 1) throw new Error(`${parts.length} headings for phase ${number}`);
  return parts[0];
}

/** Its one block of bash. */
function blockOf(number: 2 | 4): string {
  const blocks = [...phase(number).matchAll(/^```bash\n([\s\S]*?)^```/gm)].map((match) => match[1]);
  if (blocks.length !== 1) throw new Error(`${blocks.length} blocks of bash in phase ${number}`);
  return blocks[0];
}

const NOBODY = { on3000: 'nobody' } as const;
const saysSafe = (stdout: string, issue: number): boolean => stdout.split('\n').includes(`SAFE_TO_REMOVE issue=${issue}`);
/** What the block of Phase 2 itself says when the worktree may go; the line above is the entry's. */
const GO_ON = '消してよい。Phase 3 へ進む';

/** Answers of an entry that do not call the worktree of this Issue safe: the exit and the last line both count. */
const NOT_SAFE_ANSWERS: [string, (issue: number) => string][] = [
  ['exit 0, and the line is about another Issue', (issue) => `echo "SAFE_TO_REMOVE issue=${issue}0"\nexit 0\n`],
  ['exit 0, and the line is not the last one', (issue) => `echo "SAFE_TO_REMOVE issue=${issue}"\necho "and more"\nexit 0\n`],
  ['the line, and exit 1', (issue) => `echo "SAFE_TO_REMOVE issue=${issue}"\nexit 1\n`],
];

/** Puts something else in the place of the entry of the checkout. */
const replaceEntry = (box: CleanupBox, text: string): void => fs.writeFileSync(entryOf(box.here), text);

describe.skipIf(SKIP_CLEANUP).each(['bash', 'zsh'] as const)('Issue #4919: the blocks of the procedure (%s)', (shell) => {
  // Without zsh its rows are shown as skipped.
  const row = it.skipIf(shell === 'zsh' && !ZSH);
  const stop = () => ({ block: blockOf(2), shell });
  const remove = () => ({ block: blockOf(4), shell });

  row('Phase 2 stops the server of the worktree', async () => {
    const box = await makeCleanupBox();
    await start(box, 'ours', { cwd: box.work, listen: box.port! });
    const { code, stdout, screen } = await runCleanup(box, stop(), NOBODY);
    expect({ code, safe: saysSafe(stdout, box.issue), alive: await runningNames(box), entered: timesEntered(box, box.issue) }).toEqual({
      code: 0, safe: true, alive: [], entered: 1,
    });
    // Or the rows that look for its absence would look for nothing.
    expect(screen).toContain(GO_ON);
  });

  row('Phase 2 leaves the server of a neighbour alone', async () => {
    const box = await makeCleanupBox();
    await start(box, 'neighbour', { cwd: box.neighbour, listen: box.port! });
    await runCleanup(box, stop(), NOBODY);
    expect({ sent: sentTo(box), alive: await runningNames(box), entered: timesEntered(box, box.issue) }).toEqual({
      sent: [], alive: ['neighbour'], entered: 1,
    });
  });

  row('Phase 4 asks once more, and removes the worktree', async () => {
    const box = await makeCleanupBox();
    await runCleanup(box, remove(), NOBODY);
    expect({ removed: removedDirs(box), entered: timesEntered(box, box.issue) }).toEqual({ removed: [box.work], entered: 1 });
  });

  row('Phase 4 does not remove it when that is refused, and shows why', async () => {
    const box = await makeCleanupBox();
    const { pid } = await start(box, 'unknown', { cwd: box.work, listen: box.port! });
    const { screen } = await runCleanup(box, remove(), { ...NOBODY, env: unreadable(box, pid) });
    const why = screen.split('\n').some((line) => line.includes(String(pid)) && line.includes('could not be read'));
    expect({ removed: removedDirs(box), why, alive: await runningNames(box) }).toEqual({ removed: [], why: true, alive: ['unknown'] });
  });

  row('of two Issues, the second goes on when the first is refused', async () => {
    const box = await makeCleanupBox();
    const second = await freeIssue();
    const work = path.join(box.root, `commandmate-issue-${second}`);
    gitLink(box, box.here, work);
    const { pid } = await start(box, 'unknown', { cwd: box.work, listen: box.port! });
    await start(box, 'second', { cwd: work, listen: portOfIssue(second)! });
    const options = { ...NOBODY, env: unreadable(box, pid) };
    const first = await runCleanup(box, stop(), options);
    const next = await runCleanup(box, stop(), { ...options, issue: second });
    await runCleanup(box, remove(), { ...options, issue: second });
    expect({
      first: saysSafe(first.stdout, box.issue),
      second: saysSafe(next.stdout, second),
      alive: await runningNames(box),
      removed: removedDirs(box),
    }).toEqual({ first: false, second: true, alive: ['unknown'], removed: [work] });
  });

  // A worktree that was made before this change has the old file, which only defines functions: run, it does
  // nothing and exits 0.
  row('with the file from before the change, nothing is called safe and nothing is removed', async () => {
    const box = await makeCleanupBox();
    replaceEntry(box, beforeChange('process-utils'));
    const { code, stdout, screen } = await runCleanup(box, stop(), NOBODY);
    await runCleanup(box, remove(), NOBODY);
    expect({ safe: saysSafe(stdout, box.issue), removed: removedDirs(box) }).toEqual({ safe: false, removed: [] });
    expect(code).not.toBe(0);
    expect(screen).not.toContain(GO_ON);
  });

  row.each(NOT_SAFE_ANSWERS)('Phase 2 does not say to go on: %s', async (_label, answer) => {
    const box = await makeCleanupBox();
    replaceEntry(box, `#!/bin/bash\n${answer(box.issue)}`);
    const { code, screen } = await runCleanup(box, stop(), NOBODY);
    expect(code).not.toBe(0);
    expect(screen).not.toContain(GO_ON);
  });

  row.each(NOT_SAFE_ANSWERS)('Phase 4 does not remove the worktree: %s', async (_label, answer) => {
    const box = await makeCleanupBox();
    replaceEntry(box, `#!/bin/bash\n${answer(box.issue)}`);
    await runCleanup(box, remove(), NOBODY);
    expect(removedDirs(box)).toEqual([]);
  });
});

/** Without the lines that are comments. */
const codeOf = (text: string): string => text.split('\n').filter((line) => !/^\s*#/.test(line)).join('\n');

describe('Issue #4919: the text of the procedure', () => {
  it.each([2, 4] as const)('the block of Phase %s stops nobody by itself', (number) => {
    const block = blockOf(number);
    const found = [/\bkill\b/, /\bsource\b/, /\brm\s+-f\b/, /\bstop\.sh\b/, /\bstop-server\.sh\b/].filter((form) => form.test(block)).map(String);
    expect(found).toEqual([]);
  });

  it('nowhere is a forced end by hand the answer to a stop that failed', () => {
    expect(DOCUMENT).not.toMatch(/`kill -9`\s*で強制終了/);
  });

  it('says what follows when the worktree is not called safe', () => {
    // Without the block: what it prints is not what the procedure says.
    const stop = phase(2).replace(/^```bash\n[\s\S]*?^```/gm, '');
    const failed = DOCUMENT.split('\n').filter((line) => line.startsWith('| Server stop failed')).join('\n');
    const NOT_DONE = /(?:Phase|手順)\s*3\s*[〜～~–-]\s*6\s*(?:を|は)(?:しない|せず)/;
    const NOT_CALLED = /(?:Phase|手順)\s*4\s*の入口(?:も|は|を)呼ば(?:ず|ない)/;
    expect({
      laterPhasesAreNotDone: NOT_DONE.test(stop),
      phase4IsNotCalled: NOT_CALLED.test(stop),
      otherVerifications: stop.includes('env-clean'),
      aPersonChecksBeforeTheRecordGoes: /人が[^\n]*確かめ/.test(failed) || /人が[^\n]*確かめ[^\n]*記録[^\n]*消/.test(DOCUMENT),
    }).toEqual({ laterPhasesAreNotDone: true, phase4IsNotCalled: true, otherVerifications: true, aPersonChecksBeforeTheRecordGoes: true });
    // The same words with the opposite meaning are not taken for it.
    expect(['Phase 3〜6 へ進む', 'Phase 3〜6 をする'].filter((text) => NOT_DONE.test(text))).toEqual([]);
    expect(['Phase 4 の入口をもう 1 度呼んでよい', 'Phase 4 の入口も呼ぶ'].filter((text) => NOT_CALLED.test(text))).toEqual([]);
  });

  it('process-utils.sh sends no signal of its own, asks lsof nothing, and names no stop script', () => {
    const code = codeOf(fs.readFileSync(entryOf(REPO_ROOT), 'utf8'));
    expect({
      kill: [...code.matchAll(/\bkill\b(?!\s+-0\b).*/g)].map((match) => match[0]),
      lsof: [...code.matchAll(/(?:^|[;|&(`]|\bthen|\bdo|\bif|!)[ \t]*lsof\b.*|\blsof\s+[-+].*/gm)].map((match) => match[0]),
      scripts: [...code.matchAll(/\bstop(?:-server)?\.sh\b/g)].map((match) => match[0]),
    }).toEqual({ kill: [], lsof: [], scripts: [] });
  });
});
