/**
 * The merge tools go on only when what they read says so (Issue #4974, holes 2, 3 and 4).
 *
 * - hole 2: precheck.mjs on a table contract of another work item starts no step, and its record still
 *   holds the options a later precheck takes from it;
 * - hole 3: the result of a precheck is ok only when every planned step wrote a word that allows it. Every
 *   combination of one and of two steps is compared with develop's expression (copied in the oracle):
 *   nothing that was not ok becomes ok. The locks of merge-pr and merge-train are taken only when
 *   `acquired === true`, and wait-verify takes a verdict only on the states it knows;
 * - hole 4: a train whose report cannot be written still says what it had come to.
 *
 * The names say which rows are red before the change (`先に赤`) and which are controls (`対照`), green on both
 * sides. The mouth's table holds rows of both kinds; the comparison after it tells them apart.
 *
 * git, gh, the checks and the clock are fakes (merge-train: real git in repositories under os.tmpdir(), with
 * a local bare origin). HOME, the locks and CM_VERIFY_LOCK_ROOT are under os.tmpdir() too, and everything is
 * removed after each test.
 *
 * @vitest-environment node
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineTableTest, type TableRow } from '../../../helpers/table-test';
import * as precheckModule from '../../../../scripts/orchestrate/precheck.mjs';
import { LAST_REQUIRED_CHECKS, main as mergePrMain } from '../../../../scripts/orchestrate/merge-pr.mjs';
import { formatReport, main as mergeTrainMain } from '../../../../scripts/orchestrate/merge-train.mjs';
import { appendRecord, precheckFor, readRecords } from '../../../../scripts/orchestrate/run-log.mjs';
import { UNCONFIRMED_EXIT, confirmCompletion, main as waitVerifyMain } from '../../../../scripts/orchestrate/wait-verify.mjs';
import {
  COUNTS, EARLY_STOP, JUDGE_CASES, LOCK_NOT_TAKEN_EXIT, NOT_TRUE, NO_WORD, WORDS, developRule, ruleOf, type JudgeCase, type Result, type Word,
} from './merge-tools-judge-4974.oracle';
import { fakeGit, openPr } from './pr-fake';

/** What `applySeal` answers instead of its own `step`: the one place a word of a step can be given from outside. */
const seal = vi.hoisted(() => ({ step: null as null | { is: unknown } }));
vi.mock('../../../../scripts/orchestrate/table-seal.mjs', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../../scripts/orchestrate/table-seal.mjs')>();
  const applySeal = (args: Parameters<typeof real.applySeal>[0]) => {
    const answer = real.applySeal(args);
    return seal.step === null ? answer : { ...answer, step: seal.step.is };
  };
  return { ...real, applySeal };
});

const ISSUE = 4974;
const ISSUES = '4974';
const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const T0 = Date.UTC(2026, 11, 24, 0, 0);

let tmp: string;
let runDir: string;
let home: string;
let lockRoot: string;
let savedLockRoot: string | undefined;
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cm-judge-4974-')));
  runDir = path.join(tmp, 'runs', '2026-12-24');
  home = path.join(tmp, 'home');
  lockRoot = path.join(tmp, 'locks');
  for (const dir of [runDir, home]) fs.mkdirSync(dir, { recursive: true });
  savedLockRoot = process.env.CM_VERIFY_LOCK_ROOT;
  process.env.CM_VERIFY_LOCK_ROOT = lockRoot;
  seal.step = null;
});
afterEach(() => {
  if (savedLockRoot === undefined) delete process.env.CM_VERIFY_LOCK_ROOT;
  else process.env.CM_VERIFY_LOCK_ROOT = savedLockRoot;
  fs.rmSync(tmp, { recursive: true, force: true });
});

function write(root: string, file: string, text: string) {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), text);
}
const ok = (stdout = '') => ({ status: 0, stdout, stderr: '' });

// ------------------------------------------------------------------ hole 3: the result of the steps

type Judge = (given: {
  planned: Array<{ step: string; runs: boolean; wide: boolean }>;
  results: Record<string, string | undefined>;
  heavyToCi: boolean;
  envChanged: boolean;
}) => Result;
const { main: precheckMain, optionsFromNote, parseNote } = precheckModule;
const resultOfSteps = (precheckModule as unknown as { resultOfSteps?: Judge }).resultOfSteps;

function wordsOf({ steps }: JudgeCase): Record<string, string> {
  return Object.fromEntries(steps.flatMap(({ word }, i) => (word === NO_WORD ? [] : [[`s${i}`, word]])));
}
/** The product's answer. Before it had this function its rule was develop's: that is then what is compared. */
function productResult(given: JudgeCase): Result {
  const results = wordsOf(given);
  if (!resultOfSteps) return developRule(results, given.envChanged);
  const planned = given.steps.map(({ runs, wide }, i) => ({ step: `s${i}`, runs, wide }));
  return resultOfSteps({ planned, results, heavyToCi: given.heavyToCi, envChanged: given.envChanged });
}
const nameOf = ({ steps, heavyToCi, envChanged }: JudgeCase) =>
  `${steps.map((s) => `${s.word}${s.runs ? '' : ' no-command'}${s.wide ? ' wide' : ''}`).join(' + ')}${heavyToCi ? ' [heavy-to-ci]' : ''}${envChanged ? ' [env changed]' : ''}`;

defineTableTest<{ result: Result }>({
  name: '#4974 hole 3: the result of one step',
  axes: {
    word: { values: WORDS, neutral: 'ok' },
    runs: { values: [true, false], neutral: true },
    wide: { values: [false, true], neutral: false },
    heavyToCi: { values: [false, true], neutral: false },
    envChanged: { values: [false, true], neutral: false },
  },
  oracle: (row: TableRow) => ({ result: ruleOf(caseOf(row)) }),
  run: (row: TableRow) => ({ result: productResult(caseOf(row)) }),
});
function caseOf(row: TableRow): JudgeCase {
  return {
    steps: [{ word: row.word as Word, runs: row.runs as boolean, wide: row.wide as boolean }],
    heavyToCi: row.heavyToCi as boolean,
    envChanged: row.envChanged as boolean,
  };
}

describe('#4974 hole 3: every combination of one and two steps, before and after', () => {
  const rows = JUDGE_CASES.map((given) => ({
    name: nameOf(given), before: developRule(wordsOf(given), given.envChanged), expected: ruleOf(given), after: productResult(given),
  }));
  const wrong = (of: typeof rows) => of.filter((r) => r.after !== r.expected).map((r) => `${r.name}: ${r.after}, not ${r.expected}`);

  it('先に赤: precheck.mjs has the function (without it the rows below read develop\'s rule)', () => {
    expect(typeof resultOfSteps).toBe('function');
  });

  it('先に赤: the rows develop called ok and the rule does not are fail', () => {
    const turned = rows.filter((r) => r.before === 'ok' && r.expected !== 'ok');
    expect(turned).toHaveLength(COUNTS.okToFail);
    expect(turned.every((r) => r.expected === 'fail')).toBe(true);
    expect(wrong(turned)).toEqual([]);
  });

  it('対照: every other row answers as develop did', () => {
    const same = rows.filter((r) => r.before === r.expected);
    expect(same).toHaveLength(COUNTS.all - COUNTS.okToFail);
    expect(same.filter((r) => r.expected === 'ok')).toHaveLength(COUNTS.okToOk);
    expect(wrong(same)).toEqual([]);
  });

  it('対照 (I1): no row that was not ok becomes ok', () => {
    expect(rows).toHaveLength(COUNTS.all);
    expect(rows.filter((r) => r.before !== 'ok' && r.after === 'ok').map((r) => r.name)).toHaveLength(COUNTS.loosened);
  });

  it.runIf(resultOfSteps !== undefined)('nothing planned is not ok, and a missing answer about the inputs is not "unchanged"', () => {
    expect(resultOfSteps!({ planned: [], results: {}, heavyToCi: false, envChanged: false })).toBe('fail');
    const planned = [{ step: 'tsc', runs: true, wide: false }];
    expect(resultOfSteps!({ planned, results: { tsc: 'ok' }, heavyToCi: false, envChanged: undefined as unknown as boolean })).toBe('fail');
  });
});

// ------------------------------------------------------------------ precheck.mjs main

interface PrecheckGiven {
  /** `--item`. */
  item?: string;
  /** The sidecar's item; absent: no `item` in it. No `sidecar`: no file. */
  sidecar?: { item?: string; areas: string[] };
  changed?: string[];
  args?: string[];
  namingTests?: string[];
  /** Run when a step's command starts. */
  onStep?: (command: string) => void;
}
const MARKER = 'scripts/orchestrate/table-gate.json';
const ALL_CHANGED = ['scripts/orchestrate/precheck.mjs', 'scripts/x.sh'];
const ALL_FLAGS = ['--build', '--kind', 'refactor', '--metrics', '--allow-removed-tests'];
/** What starts for ALL_CHANGED and ALL_FLAGS, in order. */
const ALL_STARTED = [
  'node scripts/changelog-fragments.mjs', 'npx eslint', 'node scripts/run-lint-sh-if-changed.mjs', 'node scripts/count-suppressions.mjs', 'npx tsc',
  'npx vitest related', 'npx vitest run', 'npm run build', 'npm run build:cli', 'npm run build:server',
];

function precheck({ item, sidecar, changed = ['docs/x.md'], args = [], namingTests = [], onStep }: PrecheckGiven) {
  const worktree = path.join(tmp, 'wt');
  fs.mkdirSync(worktree, { recursive: true });
  if (sidecar) {
    write(worktree, `.commandmate/tasks/table-${ISSUE}.json`, JSON.stringify({
      version: 1, issue: ISSUE, key: 'k', ...(sidecar.item ? { item: sidecar.item } : {}), scopeAreas: [],
      risk: { areas: sidecar.areas }, table: { test: 'tests/unit/x.test.ts', oracle: 'tests/unit/x.oracle.ts' },
    }));
  }
  const started: string[] = [];
  const said: string[] = [];
  let locks = 0;
  let waits = 0;
  const run = (command: string, argv: string[]) => {
    if (command !== 'git') {
      const words = `${command} ${argv.slice(0, argv[0] === 'vitest' || argv[0] === 'run' ? 2 : 1).join(' ')}`;
      started.push(words);
      onStep?.(words);
      return ok();
    }
    const sub = argv.slice(2);
    if (sub[0] === 'rev-parse') return ok(`${sub[1] === 'HEAD' ? HEAD : BASE}\n`);
    if (sub[0] === 'status') return ok();
    if (sub.includes('--diff-filter=ACMR')) return ok(changed.join('\n'));
    if (sub.includes('--diff-filter=D') || sub.includes('--unified=0') || sub[0] === 'ls-files') return ok();
    if (sub[0] === 'log' && sub.includes('--first-parent')) return ok(`${HEAD} ${'f'.repeat(40)}\n`);
    if (sub[0] === 'diff-tree') return ok(`${changed[0]}\n`);
    if (sub[0] === 'ls-tree') return ok(`100644 blob ${'9'.repeat(40)}\t${MARKER}\0`);
    if (sub.includes('-z') && sub.includes('--name-status')) return ok(changed.map((file) => `M\0${file}\0`).join(''));
    if (sub[0] === 'rev-list' && sub.includes('--parents')) return ok(`${'e'.repeat(40)} ${BASE}\n`);
    throw new Error(`unexpected git ${sub.join(' ')}`);
  };
  const exit = precheckMain(
    ['--run-dir', runDir, '--issues', ISSUES, '--issue', ISSUES, '--worktree', worktree, ...(item ? ['--item', item] : []), ...args],
    {
      run, home,
      findTestsNaming: () => namingTests,
      estimateRelatedTests: () => 0,
      now: () => new Date(T0),
      log: (line: string) => said.push(line),
      error: (line: string) => said.push(line),
      waitHeavy: () => {
        waits += 1;
      },
      acquireHeavyLock: () => {
        locks += 1;
        return { acquired: true, waitedMs: 0, heldBy: null, release: () => {} };
      },
    }
  );
  const { records } = readRecords(runDir, ISSUES);
  const record = precheckFor(records, { issue: ISSUE, item: item ?? null, role: 'gate', head: HEAD, workHead: HEAD }) as { result: string; note: string } | null;
  return { exit, started, locks, waits, said: said.join('\n'), result: record?.result ?? null, note: record?.note ?? '', words: parseNote(record?.note) };
}

describe('#4974 hole 2: a table contract of another work item stops the precheck before its steps', () => {
  it('先に赤: sidecar alpha, --item beta — nothing is started, no lock, no wait, exit 1, table=fail alone', () => {
    const r = precheck({ item: 'beta', sidecar: { item: 'alpha', areas: ['gate'] }, changed: ALL_CHANGED, args: ALL_FLAGS });
    expect({ exit: r.exit, started: r.started, locks: r.locks, waits: r.waits, words: r.words, result: r.result }).toEqual(EARLY_STOP);
    // Nothing but the table's word: no `ok`, `skip` or `undefined` of a step that did not run.
    expect(r.note).toMatch(/^table=fail opts=\S+,tin:[0-9a-f]{64} key=\S+ env=[0-9a-f]{12}$/);
    expect(r.said).toContain('other-item');
  });

  it('対照: the record of it still gives the options it was called with (kind and the rest)', () => {
    const r = precheck({ item: 'beta', sidecar: { item: 'alpha', areas: ['gate'] }, changed: ALL_CHANGED, args: ALL_FLAGS });
    expect(optionsFromNote(r.note)).toEqual(['--base', 'origin/develop', '--kind', 'refactor', '--metrics', '--allow-removed-tests', '--build']);
    expect(r.note).toMatch(/ opts=base:origin\/develop,kind:refactor,metrics:true,allow-removed:true,build:true,tin:[0-9a-f]{64} key=\S+ env=[0-9a-f]{12}$/);
  });

  it.each([
    ['the item is the same', { item: 'alpha', sidecar: { item: 'alpha', areas: ['gate'] } }, { exit: 0, table: 'ok' }],
    ['the sidecar has no item', { item: 'beta', sidecar: { areas: ['gate'] } }, { exit: 0, table: 'ok' }],
    ['another reason is red (the area is not declared)', { item: 'alpha', sidecar: { item: 'alpha', areas: ['send'] } }, { exit: 1, table: 'fail' }],
  ])('対照: %s — every step runs', (_title, given, expected) => {
    const r = precheck({ ...given, changed: ALL_CHANGED, args: ALL_FLAGS });
    expect({ exit: r.exit, table: r.words.table, started: r.started, locks: r.locks }).toEqual({ ...expected, started: ALL_STARTED, locks: 1 });
    expect(r.note).toContain(' tests=ok ');
  });
});

describe('#4974 hole 3: precheck.mjs records ok on those words only', () => {
  it.each([['a word nobody knows', 'odd'], ['no word', undefined]])('先に赤: a planned step with %s is a fail, exit 1', (_title, step) => {
    seal.step = { is: step };
    const r = precheck({});
    expect({ exit: r.exit, result: r.result }).toEqual({ exit: 1, result: 'fail' });
  });

  it('対照: steps that are ok, or have nothing to run, are ok', () => {
    const r = precheck({});
    expect({ exit: r.exit, result: r.result }).toEqual({ exit: 0, result: 'ok' });
    expect(r.words).toMatchObject({ eslint: 'skip', tsc: 'ok', related: 'skip', tests: 'ok', table: 'ok' });
  });

  it('対照: --heavy-to-ci leaves a wide step to CI, and is ok', () => {
    const r = precheck({ args: ['--heavy-to-ci'], namingTests: Array.from({ length: 50 }, (_, i) => `tests/unit/w${i}.test.ts`) });
    expect({ exit: r.exit, result: r.result, tests: r.words.tests, locks: r.locks }).toEqual({ exit: 0, result: 'ok', tests: 'ci', locks: 0 });
  });

  it('対照: inputs that change during the precheck are a fail, with every step ok', () => {
    const r = precheck({ onStep: (words) => words === 'npx tsc' && write(tmp, 'wt/package-lock.json', '{"lockfileVersion":3}\n') });
    expect({ exit: r.exit, result: r.result, tests: r.words.tests }).toEqual({ exit: 1, result: 'fail', tests: 'ok' });
    expect(r.note).toContain('env-changed-during-precheck=lockfile');
  });
});

// ------------------------------------------------------------------ hole 3: the locks

const handle = (answer: Record<string, unknown>) => () => ({ waitedMs: 0, heldBy: 'someone', setOwnerFields: () => true, release: () => {}, ...answer });

function mergePr(queue: boolean, answer: Record<string, unknown>) {
  const pr = 4242;
  const worktree = path.join(tmp, 'wt-pr');
  fs.mkdirSync(worktree, { recursive: true });
  appendRecord(runDir, ISSUES, { issue: ISSUE, stage: 'pr', result: 'ok', head: HEAD, note: `pr=#${pr} opened` });
  const branch = 'feature/4974-x';
  const fake = fakeGit({ branch, prs: [openPr({ number: pr, headRefName: branch })] });
  const run = (command: string, args: string[], opts?: Parameters<typeof fake.run>[2]) =>
    command === 'git' && args[2] === 'worktree' ? ok(`worktree ${worktree}\nHEAD ${HEAD}\nbranch refs/heads/${branch}\n`) : fake.run(command, args, opts);
  const which = queue ? ['--queue', ISSUES] : ['--issue', ISSUES, '--worktree', worktree];
  const deps = {
    run, home, lockRoot, repoDir: tmp, sleep: () => {}, now: () => new Date(T0), findTestsNaming: () => [], log: () => {}, error: () => {},
    acquireMergeLock: handle(answer),
  };
  const exit = mergePrMain(['--run-dir', runDir, '--issues', ISSUES, ...which], deps as unknown as Parameters<typeof mergePrMain>[1]);
  // The queue reads each PR before the lock; what one PR's own steps ask is not among those.
  const after = fake.calls.filter((c) => !(queue && c.command === 'gh' && c.args.slice(0, 2).join(' ') === 'pr view'));
  return { exit, after: after.length };
}

function mergeTrainLock(answer: Record<string, unknown>) {
  const after: string[] = [];
  const run = (command: string, args: string[]) => {
    if (args[0] === '--version') return ok('git version 2.45.0\n');
    if (args.includes('remote.origin.url')) return ok('https://github.com/Kewton/CommandMate.git\n');
    after.push(`${command} ${args.join(' ')}`);
    return { status: 1, stdout: '', stderr: 'not asked for in this test' };
  };
  const deps = {
    run, home, repoDir: tmp, tmpdir: tmp, lockRoot, mergeLockRoot: lockRoot, sleep: () => {}, now: () => new Date(T0), log: () => {}, error: () => {}, out: () => {},
    acquireTrainLock: handle(answer),
  };
  const exit = mergeTrainMain(['--run-dir', runDir, '--issues', ISSUES, '--queue', ISSUES], deps as unknown as Parameters<typeof mergeTrainMain>[1]);
  return { exit, after: after.length };
}

describe('#4974 hole 3: a lock is taken only when `acquired === true`', () => {
  const tools: Array<[string, (answer: Record<string, unknown>) => { exit: number; after: number }]> = [
    ['merge-pr', (answer) => mergePr(false, answer)],
    ['merge-pr --queue', (answer) => mergePr(true, answer)],
    ['merge-train', mergeTrainLock],
  ];
  for (const [tool, play] of tools) {
    for (const { title, answer, redFirst } of NOT_TRUE) {
      it(`${redFirst ? '先に赤' : '対照'}: ${tool} with ${title} does not start`, () => {
        expect(play(answer)).toEqual({ exit: LOCK_NOT_TAKEN_EXIT, after: 0 });
      });
    }
    it(`対照: ${tool} with acquired: true goes on`, () => {
      const r = play({ acquired: true });
      expect(r.exit).not.toBe(LOCK_NOT_TAKEN_EXIT);
      expect(r.after).toBeGreaterThan(0);
    });
  }
});

// ------------------------------------------------------------------ hole 3: wait-verify

const iso = (minute: number) => new Date(T0 + minute * 60_000).toISOString();

/** A verification that passed; `state` replaces what the completion check answered. */
function waitVerify({ state, dirty = false }: { state?: { is: unknown }; dirty?: boolean } = {}) {
  const worktree = path.join(tmp, 'wt-verify');
  fs.mkdirSync(worktree, { recursive: true });
  let clock = T0;
  let autoYesOff = 0;
  const run = (command: string, args: string[]) => {
    if (command === 'git') {
      const sub = args.slice(2);
      if (sub[0] === 'rev-parse') return ok(`${HEAD}\n`);
      if (sub[0] === 'status') return ok(dirty ? ' M src/a.ts\0' : '');
      if (sub[0] === 'log') return ok(`${iso(3)}\n`);
      throw new Error(`unexpected git ${sub.join(' ')}`);
    }
    const key = args.slice(0, 2).join(' ');
    if (key === 'task list') return ok('[]');
    if (key === 'task show') return ok(JSON.stringify({ task: { id: args[2], contract: {}, createdAt: iso(-30) }, lastVerificationRun: null }));
    if (key === 'verify show') {
      const gates = [{ gateId: 'lint', status: 'passed', exitCode: 0, durationMs: 1000, logTail: '' }];
      return ok(JSON.stringify({ run: { id: Number(args[2]), worktreeId: 'wt-1', status: 'passed', startedAt: iso(5), gates } }));
    }
    if (args[0] === 'capture') return ok(JSON.stringify({ lastStopEventAt: T0 + 4 * 60_000, autoYes: { enabled: false } }));
    if (args[0] === 'auto-yes') {
      autoYesOff += 1;
      return ok();
    }
    throw new Error(`unexpected ${command} ${args.join(' ')}`);
  };
  const deps = {
    run, home,
    spawnToLog: (_command: string, args: string[], { logFile }: { logFile: string }) => {
      fs.mkdirSync(path.dirname(logFile), { recursive: true });
      clock += 600_000;
      const verified = ['Verifying: wt-1 (run 12)', 'GATE lint PASS (exit=0, 1.0s)', 'RESULT passed', ''].join('\n');
      fs.writeFileSync(logFile, args[0] === 'verify' ? verified : 'Completed: wt-1 (basis=hook_stop)\n');
      return 0;
    },
    resolveTarget: (_wt: string, selector: string) => ({ instanceId: selector }),
    sleep: (ms: number) => {
      clock += ms;
    },
    now: () => new Date(clock), log: () => {}, error: () => {},
    ...(state ? { confirmCompletion: (ctx: Parameters<typeof confirmCompletion>[0]) => ({ ...confirmCompletion(ctx), state: state.is }) } : {}),
  };
  const argv = ['--run-dir', runDir, '--issues', ISSUES, '--issue', ISSUES, '--wt', 'wt-1', '--worktree', worktree, '--instance', 'claude', '--task', 't-1'];
  const exit = waitVerifyMain(argv, deps as unknown as Parameters<typeof waitVerifyMain>[1]);
  const record = (readRecords(runDir, ISSUES).records as { stage: string; result: string; note: string }[]).filter((r) => r.stage === 'verify').at(-1);
  return { exit, result: record?.result ?? null, note: record?.note ?? '', autoYesOff };
}

describe('#4974 hole 3: wait-verify takes a verdict on the states it knows only', () => {
  it.each([['a state nobody knows', 'odd'], ['no state', undefined], ['a state that is not a string', true]])('先に赤: %s is unconfirmed, and Auto-Yes stays', (_title, is) => {
    const r = waitVerify({ state: { is } });
    expect({ exit: r.exit, result: r.result, autoYesOff: r.autoYesOff }).toEqual({ exit: UNCONFIRMED_EXIT, result: 'fail', autoYesOff: 0 });
    expect(r.note).toMatch(/^unconfirmed: the completion check answered an unknown state \(.+\); .* auto-yes=kept$/);
  });

  it('対照: confirmed is the verdict', () => {
    const r = waitVerify();
    expect({ exit: r.exit, result: r.result }).toEqual({ exit: 0, result: 'ok' });
    expect(r.autoYesOff).toBeGreaterThan(0);
  });

  it('対照: dirty goes on, turns Auto-Yes off, and is unconfirmed', () => {
    const r = waitVerify({ dirty: true });
    expect({ exit: r.exit, result: r.result }).toEqual({ exit: UNCONFIRMED_EXIT, result: 'fail' });
    expect(r.note).toMatch(/^unconfirmed: uncommitted changes: src\/a\.ts; /);
    expect(r.autoYesOff).toBeGreaterThan(0);
  });
});

// ------------------------------------------------------------------ hole 4: the train's report

const GITHUB_URL = 'https://github.com/Kewton/CommandMate.git';
const GIT_ENV = {
  GIT_ALLOW_PROTOCOL: 'file', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
  GIT_AUTHOR_NAME: 'fixture', GIT_AUTHOR_EMAIL: 'fixture@localhost', GIT_COMMITTER_NAME: 'fixture', GIT_COMMITTER_EMAIL: 'fixture@localhost',
};
function realGit(args: string[], opts: { cwd?: string; env?: Record<string, string> } = {}) {
  const out = spawnSync('git', args, { cwd: opts.cwd, encoding: 'utf8', env: { ...process.env, ...GIT_ENV, ...(opts.env ?? {}) } });
  return { status: out.status ?? 1, stdout: out.stdout ?? '', stderr: out.stderr ?? '' };
}
function g(cwd: string, ...args: string[]): string {
  const out = realGit(args, { cwd });
  if (out.status !== 0) throw new Error(`git ${args.join(' ')} in ${cwd}: ${out.stderr}`);
  return out.stdout.trim();
}

/** A train of one PR whose wait for the machine runs out before its precheck: a hold, exit 3. */
function heldTrain({ trainIsAFile }: { trainIsAFile: boolean }) {
  const issue = 4401;
  const pr = 5401;
  const issues = '4401-4409';
  const branch = 'feature/4401-x';
  const [bare, repo, wt, tmpdir] = ['origin.git', 'repo', 'wt-4401', 'tmpdir'].map((name) => path.join(tmp, name));
  fs.mkdirSync(tmpdir);
  g(tmp, 'init', '-q', '--bare', '-b', 'develop', bare);
  g(tmp, 'init', '-q', '-b', 'develop', repo);
  g(repo, 'config', 'commit.gpgsign', 'false');
  g(repo, 'config', `url.${bare}.insteadOf`, GITHUB_URL);
  g(repo, 'remote', 'add', 'origin', GITHUB_URL);
  write(repo, '.gitignore', '/node_modules\n/dev-reports/\n');
  write(repo, 'package.json', '{"name":"fixture"}\n');
  write(repo, 'package-lock.json', '{"lockfileVersion":3}\n');
  g(repo, 'add', '-A');
  g(repo, 'commit', '-q', '-m', 'base');
  g(repo, 'push', '-q', '-u', 'origin', 'develop');
  g(repo, 'worktree', 'add', '-q', '-b', branch, wt, 'develop');
  write(wt, 'changelog.d/4401.md', '<!-- ### Added -->\n- **feat(x): y** (#4401): z\n');
  g(wt, 'add', '-A');
  g(wt, 'commit', '-q', '-m', 'feat: #4401');
  g(wt, 'push', '-q', 'origin', branch);
  write(wt, 'dev-reports/module-reference/issue-4401.md', '追記なし\n');
  fs.mkdirSync(path.join(wt, 'node_modules'));
  const head = g(wt, 'rev-parse', 'HEAD');
  const notes: Record<string, string> = {
    verify: 'exit=0(passed) passed=lint,typecheck,unit failed=-',
    review: '',
    findings: '',
    precheck: 'tsc=ok tests=ok opts=base:origin/develop,kind:-,metrics:false,allow-removed:false,build:false',
    pr: `pr=#${pr} opened`,
  };
  for (const [stage, note] of Object.entries(notes)) appendRecord(runDir, issues, { issue, stage, result: 'ok', head, note });
  if (trainIsAFile) fs.writeFileSync(path.join(runDir, 'train'), 'not a directory\n');

  const gh = (args: string[]) => {
    const key = args.slice(0, 2).join(' ');
    if (key === 'pr view') {
      return ok(JSON.stringify({
        number: pr, state: 'OPEN', headRefOid: head, headRefName: branch, baseRefName: 'develop',
        headRepository: { name: 'CommandMate' }, headRepositoryOwner: { login: 'Kewton' }, isCrossRepository: false,
      }));
    }
    if (key === 'pr checks') return ok(JSON.stringify(LAST_REQUIRED_CHECKS.map((name) => ({ name, bucket: 'pass' }))));
    const apiPath = args[args.length - 1];
    if (apiPath.endsWith('/protection')) return { status: 1, stdout: '', stderr: 'gh: Branch not protected (HTTP 404)' };
    if (apiPath.includes('/rules/branches/')) return ok('[]');
    if (args[1] === 'graphql') return ok(JSON.stringify({ data: { repository: { mergeQueue: null } } }));
    throw new Error(`unexpected gh ${args.join(' ')}`);
  };
  const errors: string[] = [];
  const outs: string[] = [];
  const deps = {
    run: (command: string, args: string[], opts?: { cwd?: string; env?: Record<string, string> }) => {
      if (command === 'gh') return gh(args);
      if (command === 'git') return realGit(args, opts);
      throw new Error(`a step was started: ${command} ${args.join(' ')}`);
    },
    sleep: () => {}, now: () => new Date(T0), random: () => '000001', pid: 4974, home, repoDir: repo, tmpdir,
    lockRoot: path.join(lockRoot, 'train'), mergeLockRoot: path.join(lockRoot, 'merge'),
    log: () => {}, error: (line: string) => errors.push(line), out: (text: string) => outs.push(text),
    waitHeavy: () => ({ state: 'deadline', waitedMs: 120_000 }),
  };
  const argv = ['--run-dir', runDir, '--issues', issues, '--queue', String(issue), '--json'];
  const exit = mergeTrainMain(argv, deps as unknown as Parameters<typeof mergeTrainMain>[1]);
  return { exit, stderr: errors.at(-1) ?? '', json: JSON.parse(outs.at(-1) ?? 'null') as { id: string; verdict: string; exit: number; reason: string } };
}
const HOLD = 'held=outer reason=deadline waited=120s';

describe('#4974 hole 4: a train whose report cannot be written says what it had come to', () => {
  it('先に赤: the hold is in stderr and in --json, behind the failure to write; still stopped, exit 1', () => {
    const r = heldTrain({ trainIsAFile: true });
    expect({ exit: r.exit, verdict: r.json.verdict, jsonExit: r.json.exit }).toEqual({ exit: 1, verdict: 'stopped', jsonExit: 1 });
    expect(r.json.reason).toMatch(/^the report could not be written: .+; before that: stopped exit=3 — on hold before checking [0-9a-f]{7}: /);
    expect(r.json.reason).toContain(HOLD);
    expect(r.stderr).toContain(`verdict=stopped exit=1 — ${r.json.reason}`);
  });

  it('対照: a report that is written is said as before', () => {
    const r = heldTrain({ trainIsAFile: false });
    const file = path.join(runDir, 'train', `${r.json.id}.json`);
    expect({ exit: r.exit, verdict: r.json.verdict, jsonExit: r.json.exit }).toEqual({ exit: 3, verdict: 'stopped', jsonExit: 3 });
    expect(r.json.reason).toMatch(/^on hold before checking [0-9a-f]{7}: held=outer /);
    expect(r.json.reason).toContain(HOLD);
    expect(r.json.reason).not.toContain('before that:');
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(r.json);
    expect(r.stderr).toBe(`${formatReport(r.json)}\n  report: ${file}`);
  });
});
