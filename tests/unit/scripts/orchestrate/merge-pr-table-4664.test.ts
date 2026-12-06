/**
 * merge-pr.mjs step 4 and the table seal (Issue #4664 PR-2b α; r6.5 §1-4, C1, P1, W30, W31, W48, W57,
 * T1 on step 4).
 *
 * Step 4 decides whether the precheck of the HEAD runs again (one function, before the wait and after
 * it). Once it decided to, after the wait:
 *   (a) HEAD is read again: moved → stop (W57);
 *   (b) the record is read again and the decision made again: a precheck that passed meanwhile → no
 *       run (W31); the options come from the record read after the wait (W48);
 *   (c) the table's input and seal: an input that does not read → stop; a seal there that is not this
 *       input's acceptance (the rejection, another judge, any byte changed) → stop, the precheck is not
 *       run (W30, T1);
 *   (d) the latest precheck of this HEAD says table=fail → stop even with no seal.
 *   Otherwise (no seal, or the acceptance itself) the precheck runs as today.
 * Step 4 judges nothing (C1): the guard tests/unit/guards/table-seal-branches-4664.test.ts holds
 * merge-pr.mjs to no sealFor / sealAllows / judgeFacts.
 *
 * git and gh are the fakes of ./pr-fake.ts (the PR is behind: the refresh makes HEAD_M, whose precheck
 * is not in the record); precheck.mjs is a stub that counts its runs. Every directory is under
 * os.tmpdir() and removed after each test.
 *
 * @vitest-environment node
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { appendRecord } from '../../../../scripts/orchestrate/run-log.mjs';
import { LAST_REQUIRED_CHECKS, main } from '../../../../scripts/orchestrate/merge-pr.mjs';
import { readTableInput } from '../../../../scripts/orchestrate/table-read.mjs';
import { JUDGE } from '../../../../scripts/orchestrate/table-seal.mjs';
import { HEAD_A, HEAD_B, HEAD_M, type Check, fakeGit, openPr } from './pr-fake';
import { acceptText, rejectText } from './table-seal-4664.oracle';

const ISSUE = 3477;
const GREEN: Check[] = LAST_REQUIRED_CHECKS.map((name: string) => ({ name, bucket: 'pass' }));

let tmp: string;
let runDir: string;
let worktree: string;
let home: string;
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cm-merge-pr-table-4664-')));
  runDir = path.join(tmp, 'runs', '2026-12-06');
  worktree = path.join(tmp, 'wt');
  home = path.join(tmp, 'home');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(path.join(worktree, 'dev-reports', 'module-reference'), { recursive: true });
  fs.writeFileSync(path.join(worktree, 'dev-reports', 'module-reference', `issue-${ISSUE}.md`), '追記なし\n');
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

const argv = () => ['--run-dir', runDir, '--issues', String(ISSUE), '--issue', String(ISSUE), '--worktree', worktree];
const sealFile = () => path.join(runDir, 'table-seal', `${ISSUE}-${HEAD_M}`);

function recordReady(precheckNote = 'tsc=ok tests=ok opts=base:origin/develop,kind:feature,metrics:false,allow-removed:false,build:false') {
  appendRecord(runDir, String(ISSUE), { issue: ISSUE, stage: 'verify', result: 'ok', head: HEAD_A, note: 'exit=0(passed) passed=lint,typecheck failed=-' });
  appendRecord(runDir, String(ISSUE), { issue: ISSUE, stage: 'review', result: 'ok', head: HEAD_A });
  appendRecord(runDir, String(ISSUE), { issue: ISSUE, stage: 'findings', result: 'ok', head: HEAD_A });
  appendRecord(runDir, String(ISSUE), { issue: ISSUE, stage: 'precheck', result: 'ok', head: HEAD_A, note: precheckNote });
}

interface Run {
  /** rev-list --parents exits 128: the table's input does not read. */
  unreadable?: boolean;
  /** What happens during the wait before the precheck. */
  duringWait?: (fake: ReturnType<typeof fakeGit>) => void;
}

function runStep4({ unreadable = false, duringWait }: Run = {}) {
  const fake = fakeGit({ prs: [openPr()], behind: true, checks: [GREEN] });
  const run = (command: string, args: string[], opts?: { cwd?: string; env?: Record<string, string> }) => {
    if (unreadable && command === 'git' && args.includes('--parents')) return { status: 128, stdout: '', stderr: 'fatal: shallow' };
    return fake.run(command, args, opts);
  };
  const precheckRuns: string[][] = [];
  const out: string[] = [];
  const err: string[] = [];
  let clock = Date.UTC(2026, 11, 6, 3, 0);
  const code = main(argv(), {
    run,
    home,
    sleep: (ms: number) => {
      clock += ms;
    },
    now: () => new Date(clock),
    findTestsNaming: () => [],
    log: (line: string) => out.push(line),
    error: (line: string) => err.push(line),
    waitHeavy: () => duringWait?.(fake),
    runPrecheck: (args: string[]) => {
      precheckRuns.push(args);
      appendRecord(runDir, String(ISSUE), { issue: ISSUE, stage: 'precheck', result: 'ok', head: HEAD_M, workHead: HEAD_A, note: 'tsc=ok tests=ok' });
      return 0;
    },
  });
  return { code, fake, precheckRuns, out: out.join('\n'), err: err.join('\n') };
}

/** The acceptance of HEAD_M's input on `base` as the fake answers it, written by the oracle's hand. */
function acceptanceOfM(judge = JUDGE as string, base = 'origin/develop'): string {
  const fake = fakeGit({ head: HEAD_M });
  const input = readTableInput({ run: fake.run, worktree, base, head: HEAD_M, issue: ISSUE }) as { state: string; tin: string };
  expect(input.state).toBe('read');
  return acceptText({ issue: ISSUE, item: null, head: HEAD_M, baseRef: base, tin: input.tin, judge });
}

function writeSeal(text: string) {
  fs.mkdirSync(path.dirname(sealFile()), { recursive: true });
  fs.writeFileSync(sealFile(), text);
}

const stopped = (r: ReturnType<typeof runStep4>) => {
  expect(r.code).toBe(1);
  expect(r.precheckRuns).toEqual([]);
  expect(r.fake.gitCalls('push')).toHaveLength(0);
  expect(r.fake.ghCalls('pr merge')).toHaveLength(0);
};

describe('step 4 after the wait: (c)(d) the table seal', () => {
  it('control: no seal and no table=fail → the precheck runs as today, and the PR is merged', () => {
    recordReady();
    const r = runStep4();
    expect(r.code).toBe(0);
    expect(r.precheckRuns).toHaveLength(1);
    expect(r.fake.ghCalls('pr merge')).toHaveLength(1);
  });

  it('control: the acceptance of this input → the precheck runs', () => {
    recordReady();
    writeSeal(acceptanceOfM());
    const r = runStep4();
    expect(r.code).toBe(0);
    expect(r.precheckRuns).toHaveLength(1);
  });

  it('(c) the input does not read → stop, the precheck is not run', () => {
    recordReady();
    const r = runStep4({ unreadable: true });
    stopped(r);
    expect(r.err).toContain('the table contract of ccccccc stops step 4');
  });

  const broken: Array<[string, () => string]> = [
    ['the rejection', () => rejectText({ issue: ISSUE, item: null, head: HEAD_M })],
    ['the acceptance of another judge (J)', () => acceptanceOfM('5'.repeat(64))],
    ['the acceptance with a newline at the end', () => `${acceptanceOfM()}\n`],
    ['the acceptance cut short', () => acceptanceOfM().slice(0, -1)],
    ['the acceptance of another tin', () => acceptText({ issue: ISSUE, item: null, head: HEAD_M, baseRef: 'origin/develop', tin: '4'.repeat(64), judge: JUDGE as string })],
    ['the acceptance of another base', () => acceptanceOfM().replace('"baseRef":"origin/develop"', '"baseRef":"origin/main"')],
  ];
  for (const [name, text] of broken) {
    it(`(c) W30・T1: a seal there that is ${name} → stop, the precheck is not run`, () => {
      recordReady();
      writeSeal(text());
      stopped(runStep4());
    });
  }

  it('(c) a seal that cannot be read (a directory) → stop', () => {
    recordReady();
    fs.mkdirSync(sealFile(), { recursive: true });
    stopped(runStep4());
  });

  it('(d) the latest precheck of this HEAD says table=fail → stop even with no seal', () => {
    recordReady();
    appendRecord(runDir, String(ISSUE), { issue: ISSUE, stage: 'precheck', result: 'fail', head: HEAD_M, workHead: HEAD_A, note: 'tsc=ok tests=ok table=fail' });
    stopped(runStep4());
  });

  it('(d) negative control: the latest precheck of this HEAD failed on another step (table=ok) → runs again', () => {
    recordReady();
    appendRecord(runDir, String(ISSUE), { issue: ISSUE, stage: 'precheck', result: 'fail', head: HEAD_M, workHead: HEAD_A, note: 'tsc=fail tests=ok table=ok' });
    const r = runStep4();
    expect(r.code).toBe(0);
    expect(r.precheckRuns).toHaveLength(1);
  });
});

describe('step 4 after the wait: (a)(b)', () => {
  it('(a) W57: HEAD moves during the wait → stop, the precheck is not run', () => {
    recordReady();
    const r = runStep4({
      duringWait: (fake) => {
        fake.state.head = HEAD_B;
      },
    });
    stopped(r);
    expect(r.err).toContain('HEAD moved from ccccccc to bbbbbbb while the precheck waited');
  });

  it('(b) W31: a precheck of this HEAD passed during the wait → the record is read again and the precheck is not run', () => {
    recordReady();
    const r = runStep4({
      duringWait: () => {
        appendRecord(runDir, String(ISSUE), { issue: ISSUE, stage: 'precheck', result: 'ok', head: HEAD_M, workHead: HEAD_A, note: 'tsc=ok tests=ok' });
      },
    });
    expect(r.code).toBe(0);
    expect(r.precheckRuns).toEqual([]);
    expect(r.fake.ghCalls('pr merge')).toHaveLength(1);
  });

  it('(b) W48: the options come from the record read after the wait', () => {
    recordReady();
    const r = runStep4({
      duringWait: () => {
        appendRecord(runDir, String(ISSUE), {
          issue: ISSUE,
          stage: 'precheck',
          result: 'ok',
          head: HEAD_A,
          note: 'tsc=ok tests=ok opts=base:origin/develop,kind:bug,metrics:false,allow-removed:false,build:false',
        });
      },
    });
    expect(r.code).toBe(0);
    expect(r.precheckRuns).toHaveLength(1);
    expect(r.precheckRuns[0].join(' ')).toContain('--kind bug');
  });
});

describe('P2-1: (c)(d) read after the wait, not before it', () => {
  it('no seal when the wait starts, the rejection written during it → stop, the precheck is not run', () => {
    recordReady();
    const r = runStep4({
      duringWait: () => writeSeal(rejectText({ issue: ISSUE, item: null, head: HEAD_M })),
    });
    stopped(r);
    expect(r.err).toContain('the table contract of ccccccc stops step 4');
  });

  it('no table=fail when the wait starts, a precheck of this HEAD with table=fail recorded during it → stop', () => {
    recordReady();
    const r = runStep4({
      duringWait: () => {
        appendRecord(runDir, String(ISSUE), { issue: ISSUE, stage: 'precheck', result: 'fail', head: HEAD_M, workHead: HEAD_A, note: 'tsc=ok tests=ok table=fail' });
      },
    });
    stopped(r);
    expect(r.err).toContain('the table contract of ccccccc stops step 4');
  });

  it('negative control: the rejection when the wait starts, the acceptance written during it → the precheck runs', () => {
    recordReady();
    writeSeal(rejectText({ issue: ISSUE, item: null, head: HEAD_M }));
    const r = runStep4({ duringWait: () => writeSeal(acceptanceOfM()) });
    expect(r.code).toBe(0);
    expect(r.precheckRuns).toHaveLength(1);
  });
});

describe('P3-1 (R-e 6): the seal is compared on the --base the precheck runs again with', () => {
  const ON_MAIN = 'tsc=ok tests=ok opts=base:origin/main,kind:feature,metrics:false,allow-removed:false,build:false';

  it('the record\'s base (origin/main, not origin/<PR base>): its acceptance → the precheck runs on that base', () => {
    recordReady(ON_MAIN);
    writeSeal(acceptanceOfM(JUDGE as string, 'origin/main'));
    const r = runStep4();
    // β (W20・W55・K3): the gate before the writes compares the seal on origin/<PR base> → push [] ∧ merge [] ∧ exit 1.
    expect(r.code).toBe(1);
    expect(r.precheckRuns).toHaveLength(1);
    expect(r.precheckRuns[0].join(' ')).toContain('--base origin/main');
    expect(r.fake.gitCalls('push')).toEqual([]);
    expect(r.fake.ghCalls('pr merge')).toEqual([]);
  });

  it('the record\'s base is origin/main: the acceptance on origin/<PR base> → stop', () => {
    recordReady(ON_MAIN);
    writeSeal(acceptanceOfM(JUDGE as string, 'origin/develop'));
    stopped(runStep4());
  });
});
