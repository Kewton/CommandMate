/**
 * The table input is compared at every checkpoint of merge-pr.mjs `main` and publish-pr.mjs `main`
 * (Issue #4664 PR-2b r4 §3〜§4, r4.1 P1-1 / P1-2 / P2-1, r4.2 §1 / §2 / §4).
 *
 * ## What was wrong
 *
 * r3's tests copied R2 into the test and never went through `main`: removing the compare from the
 * product left them green (b3 P1). A record's ok taken on another base covered a table that fails now
 * (a3-P1-1), and the sidecar could change between the judgement and the merge.
 *
 * ## What this holds
 *
 * The rows are generated, never written by hand:
 *
 *   - the checkpoints are read from the syntax tree of the product: `pushHead(…)` (its first push,
 *     and the retry after a transient failure), `ghWrite(run, ['pr', 'merge', …])` and
 *     `ghWrite(run, ['pr', 'create', …])` in merge-pr.mjs `mergeOne` (what `main` runs for one PR) and
 *     publish-pr.mjs `main`;
 *   - each checkpoint is crossed with what table-read.mjs `readTableInput` can answer there (the
 *     sidecar absent / unreadable / malformed / another digest; ls-tree, rev-list or diff failing,
 *     the spawn throwing), with the HEAD moving from the pin, the PR's base being another (merge-pr),
 *     and the record (`tin:`) being another or missing (where the command starts: R2 / R6);
 *   - a fault starts at the checkpoint's event: `start` before the command, `push-retry` when the
 *     first push fails with a transient error, `before-merge` at the first `gh pr checks` (the CI wait),
 *     `before-create` right after the push went through.
 *
 * The expectation (table-r4-4664.oracle.ts): a fault stops the command — exit 1, `table:` in the
 * error, no precheck run again for it, and no side effect after the point (push, `gh pr create`,
 * `gh pr merge`, an ok record of the merge / the PR). Negative controls reach the operation: no fault,
 * and the base's ref moving on between the reads (the reads are on the pinned OIDs, and the base's
 * OID is not in the fingerprint).
 *
 * The positive control of the mutation (r4 §4, the brief of the step 1): a copy of the product with
 * one `assertTableInput(…)` call taken out of `main` (written under os.tmpdir(), its imports pointed
 * at the real modules) turns at least one row red. The precheck's verdict on the sidecar's four
 * states (r4.2 §4, Q6) is the last table.
 *
 * TOCTOU (r4 §3.4): a rewrite during the waits (contract.mjs, a branch update) is in range; the few
 * milliseconds between a compare and its operation, and a deliberate swap by the same user, are not.
 * Nor is the base moving on the remote between the compare and `gh pr merge` (Q5: GitHub has no
 * merge conditional on the base's OID).
 *
 * `git` and `gh` are ./pr-fake.ts's fake with the table's reads answered here; the run record, the
 * worktree and HOME are under os.tmpdir() and removed after each row.
 *
 * @vitest-environment node
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { appendRecord, readRecords } from '../../../../scripts/orchestrate/run-log.mjs';
import { LAST_REQUIRED_CHECKS, main as mergeMain } from '../../../../scripts/orchestrate/merge-pr.mjs';
import { main as publishMain } from '../../../../scripts/orchestrate/publish-pr.mjs';
import { sidecarHash } from '../../../../scripts/orchestrate/table-contract.mjs';
import * as tableRead from '../../../../scripts/orchestrate/table-read.mjs';
import { defineTableTest, type ExcludeSpec, type TableRow } from '@tests/helpers/table-test';
import { DEVELOP, HEAD_A, HEAD_B, type Check, fakeGit, openPr } from './pr-fake';
import {
  REACHING_FAULTS,
  mergeCheckpointOracle,
  publishCheckpointOracle,
  sidecarStateOracle,
  type CheckpointObservation,
  type Fault,
  type Trigger,
} from './table-r4-4664.oracle';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const ORCH = path.join(REPO_ROOT, 'scripts/orchestrate');
const ISSUE = 3477;
const MARKER = 'scripts/orchestrate/table-gate.json';
const MARKER_BLOB = '1'.repeat(40);
const OLD_PR_HEAD = 'e'.repeat(40);
const DEVELOP_NEXT = '7'.repeat(40);
const BASE_REF = 'origin/develop';
const OPTS = 'opts=base:origin/develop,kind:-,metrics:false,allow-removed:false,build:false';
const TRANSIENT = "fatal: unable to access 'https://github.com/Kewton/CommandMate/': The requested URL returned error: 502";
const CHANGES = ['scripts/orchestrate/merge-pr.mjs', 'tests/unit/scripts/orchestrate/merge-pr.test.ts', 'changelog.d/3477.md'];

const fillCi = (checks: Check[]): Check[] => [
  ...checks,
  ...LAST_REQUIRED_CHECKS.filter((name: string) => !checks.some((check) => check.name === name)).map((name: string) => ({ name, bucket: 'pass' })),
];
const GREEN: Check[] = fillCi([{ name: 'Lint', bucket: 'pass' }, { name: 'Build', bucket: 'pass' }, { name: 'Unit Tests', bucket: 'pass' }]);

const WAIVED = {
  version: 1,
  issue: ISSUE,
  key: '3477-x',
  item: null,
  scopeAreas: [{ area: 'gate', pattern: 'scripts/orchestrate/**' }],
  risk: { none: 'merge-pr の文言だけで、判定は変えない' },
  table: null,
};
const WAIVED_OTHER = { ...WAIVED, risk: { none: 'another reason, another digest' } };

type Run = (command: string, args: string[], opts?: { cwd?: string; env?: Record<string, string> }) => { status: number | null; stdout: string; stderr: string };
type Main = (argv: string[], deps: Record<string, unknown>) => number;
type ReadTableInput = (input: { run: Run; worktree: string; pin: { head: string; baseOid: string; baseRef: string }; issue: number; item: string | null }) => {
  state: string;
  tin?: string;
};

// ---------------------------------------------------------------------------------------------
// the checkpoints, from the syntax tree of the product
// ---------------------------------------------------------------------------------------------

type Op = 'push' | 'merge' | 'create';

function functionNamed(source: ts.SourceFile, name: string): ts.FunctionDeclaration {
  let found: ts.FunctionDeclaration | null = null;
  source.forEachChild((node) => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) found = node;
  });
  if (found === null) throw new Error(`${source.fileName}: no function ${name}`);
  return found;
}

const parse = (file: string, text = fs.readFileSync(file, 'utf8')) => ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);

/** The operations a function performs: `pushHead(…)`, `ghWrite(run, ['pr', 'merge' | 'create', …])`. */
function operationsOf(fn: ts.Node): Op[] {
  const ops = new Set<Op>();
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const callee = node.expression.text;
      if (callee === 'pushHead') ops.add('push');
      const list = node.arguments[1];
      if (callee === 'ghWrite' && list && ts.isArrayLiteralExpression(list)) {
        const words = list.elements.slice(0, 2).map((element) => (ts.isStringLiteral(element) ? element.text : ''));
        if (words[0] === 'pr' && words[1] === 'merge') ops.add('merge');
        if (words[0] === 'pr' && words[1] === 'create') ops.add('create');
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(fn);
  return [...ops].sort();
}

/** The checkpoints of an operation: where a fault starts so that the compare at that point is the one that sees it. */
const TRIGGERS_OF: Record<Op, Trigger[]> = {
  push: ['start', 'push-retry'],
  merge: ['before-merge'],
  create: ['before-create'],
};

const MERGE_SOURCE = path.join(ORCH, 'merge-pr.mjs');
const PUBLISH_SOURCE = path.join(ORCH, 'publish-pr.mjs');
const MERGE_OPS = operationsOf(functionNamed(parse(MERGE_SOURCE), 'mergeOne'));
const PUBLISH_OPS = operationsOf(functionNamed(parse(PUBLISH_SOURCE), 'main'));
const triggersOf = (ops: Op[]) => {
  const order: Trigger[] = ['start', 'push-retry', 'before-merge', 'before-create'];
  const found = new Set(ops.flatMap((op) => TRIGGERS_OF[op]));
  return order.filter((trigger) => found.has(trigger));
};

const FAULTS: Fault[] = [
  'none',
  'base-advances',
  'sidecar-absent',
  'sidecar-unreadable',
  'sidecar-malformed',
  'sidecar-changed',
  'ls-tree-fails',
  'rev-list-fails',
  'diff-fails',
  'spawn-throws',
  'head-moves',
  'pr-base-differs',
  'record-other-tin',
  'record-no-tin',
];

// ---------------------------------------------------------------------------------------------
// the worktree, the record and the fake
// ---------------------------------------------------------------------------------------------

/** Every directory a row made (a mutation control runs many rows in one `it`). */
const tmps: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tmps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

interface Where {
  runDir: string;
  worktree: string;
  home: string;
}

function makeWhere(): Where {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-table-checkpoints-4664-'));
  tmps.push(tmp);
  const where = { runDir: path.join(tmp, 'runs', '2026-12-04'), worktree: path.join(tmp, 'wt'), home: path.join(tmp, 'home') };
  fs.mkdirSync(where.home, { recursive: true });
  fs.mkdirSync(path.join(where.worktree, 'dev-reports', 'module-reference'), { recursive: true });
  fs.writeFileSync(path.join(where.worktree, 'dev-reports', 'module-reference', `issue-${ISSUE}.md`), '追記なし\n');
  return where;
}

function writeSidecar(where: Where, value: unknown) {
  const file = path.join(where.worktree, '.commandmate', 'tasks', `table-${ISSUE}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
}

const ok = (stdout = '') => ({ status: 0, stdout, stderr: '' });
const failed = (stderr: string, status = 128) => ({ status, stdout: '', stderr });

/** The rev a `rev-parse` asks for, `^{commit}` and flags left out. */
const revOf = (sub: string[]) => (sub.filter((arg) => !arg.startsWith('-')).at(-1) ?? '').replace(/\^\{commit\}$/, '');
const isTableRead = (sub: string[]) =>
  (sub[0] === 'ls-tree' && sub.includes(MARKER)) || sub[0] === 'rev-list' || (sub[0] === '-c' && sub.includes('diff') && sub.includes('-z'));

interface TableFake {
  run: Run;
  fake: ReturnType<typeof fakeGit>;
  /** The index in `calls` from which the fault is on (Infinity until the trigger). */
  triggerAt: () => number;
  calls: { command: string; args: string[] }[];
}

/**
 * pr-fake's fake, with the table's reads (the marker by ls-tree, the own commits by rev-list, the
 * changes by `diff -z`) and `rev-parse` answered here, and `fault` switched on at `trigger`.
 */
function tableFake(where: Where, kind: 'merge' | 'publish', trigger: Trigger, fault: Fault): TableFake {
  const fake = fakeGit({
    prs: kind === 'merge' ? [openPr({ headRefOid: OLD_PR_HEAD })] : [],
    checks: [GREEN],
    changed: CHANGES,
    pushFailures: trigger === 'push-retry' ? [TRANSIENT] : [],
  });
  const calls: { command: string; args: string[] }[] = [];
  let at = Infinity;
  let headReads = 0;
  const activate = () => {
    if (at !== Infinity) return;
    at = calls.length;
    if (fault === 'sidecar-absent') fs.rmSync(path.join(where.worktree, '.commandmate', 'tasks', `table-${ISSUE}.json`), { force: true });
    if (fault === 'sidecar-unreadable') writeSidecar(where, '{ "version": ');
    if (fault === 'sidecar-malformed') writeSidecar(where, { ...WAIVED, version: 2 });
    if (fault === 'sidecar-changed') writeSidecar(where, WAIVED_OTHER);
    if (fault === 'pr-base-differs') for (const pr of fake.state.prs) pr.baseRefName = 'main';
  };
  const on = () => at !== Infinity;
  const headNow = () => {
    headReads += 1;
    if (fault !== 'head-moves' || !on()) return HEAD_A;
    // At `start` the first read is the pin; every later one sees the commit made meanwhile.
    return trigger === 'start' && headReads === 1 ? HEAD_A : HEAD_B;
  };
  /** Whether a range names the symbolic HEAD after it moved (a read that did not use the pin). */
  const movedHead = (sub: string[]) => fault === 'head-moves' && on() && sub.some((arg) => /(^|\.\.\.?)HEAD$/.test(arg));

  const run: Run = (command, args, opts) => {
    calls.push({ command, args });
    if (trigger === 'start') activate();
    if (command === 'gh' && args[0] === 'pr' && args[1] === 'checks' && trigger === 'before-merge') activate();
    if (command === 'git') {
      const sub = args.slice(2);
      if (sub[0] === 'rev-parse' && !sub.includes('--abbrev-ref')) {
        const rev = revOf(sub);
        if (rev === 'HEAD' || rev.startsWith('HEAD')) return ok(`${headNow()}\n`);
        if (rev.includes('develop')) return ok(`${fault === 'base-advances' && on() ? DEVELOP_NEXT : DEVELOP}\n`);
        if (/^[0-9a-f]{40}$/.test(rev)) return ok(`${rev}\n`);
        return failed(`fatal: ambiguous argument '${rev}'`);
      }
      if (isTableRead(sub) && on()) {
        if (fault === 'spawn-throws') throw new Error('spawn git EAGAIN');
        if (fault === 'ls-tree-fails' && sub[0] === 'ls-tree') return failed('fatal: not a tree object');
        if (fault === 'rev-list-fails' && sub[0] === 'rev-list') return failed('fatal: bad revision');
        if (fault === 'diff-fails' && sub[0] === '-c') return failed('fatal: bad object');
      }
      if (sub[0] === 'ls-tree' && sub.includes(MARKER)) return ok(`100644 blob ${MARKER_BLOB}\t${MARKER}\0`);
      if (sub[0] === 'rev-list') {
        if (sub.includes('--merges') && !sub.includes('--no-merges')) return ok('');
        return ok(movedHead(sub) ? `${HEAD_A}\n${HEAD_B}\n` : `${HEAD_A}\n`);
      }
      if (sub[0] === '-c' && sub.includes('diff') && sub.includes('-z')) {
        const files = movedHead(sub) ? [...CHANGES, 'scripts/orchestrate/moved.mjs'] : CHANGES;
        return ok(files.map((file) => `M\0${file}\0`).join(''));
      }
      if (sub[0] === 'push') {
        const out = fake.run(command, args, opts);
        if (trigger === 'push-retry' && out.status !== 0) activate();
        if (trigger === 'before-create' && out.status === 0) activate();
        return out;
      }
    }
    return fake.run(command, args, opts);
  };
  return { run, fake, triggerAt: () => at, calls };
}

/** The tin readTableInput answers for the clean worktree (the precheck's record), or null before it exists. */
function cleanTin(where: Where): string | null {
  const readTableInput = (tableRead as unknown as { readTableInput?: ReadTableInput }).readTableInput;
  if (typeof readTableInput !== 'function') return null;
  const clean = tableFake(where, 'merge', 'start', 'none');
  const input = readTableInput({ run: clean.run, worktree: where.worktree, pin: { head: HEAD_A, baseOid: DEVELOP, baseRef: BASE_REF }, issue: ISSUE, item: null });
  return input.state === 'read' && typeof input.tin === 'string' ? input.tin : null;
}

/** The worker's stages, and precheck.mjs's own record on HEAD_A: `table:` (r3) and `tin:` (r4) as the fault says. */
function recordWork(where: Where, fault: Fault) {
  appendRecord(where.runDir, String(ISSUE), { issue: ISSUE, stage: 'verify', result: 'ok', head: HEAD_A, note: 'exit=0(passed) passed=lint,typecheck failed=-' });
  appendRecord(where.runDir, String(ISSUE), { issue: ISSUE, stage: 'review', result: 'ok', head: HEAD_A });
  appendRecord(where.runDir, String(ISSUE), { issue: ISSUE, stage: 'findings', result: 'ok', head: HEAD_A });
  const tin = fault === 'record-other-tin' ? 'f'.repeat(64) : cleanTin(where);
  const tinToken = fault === 'record-no-tin' || tin === null ? '' : `,tin:${tin}`;
  appendRecord(where.runDir, String(ISSUE), {
    issue: ISSUE,
    stage: 'precheck',
    result: 'ok',
    head: HEAD_A,
    key: 'k-tool',
    note: `changelog=ok tsc=ok tests=ok ${OPTS},table:${sidecarHash(WAIVED)}${tinToken}`,
  });
}

/** The side effects after the trigger: push / merge / create calls, and an ok record of the merge or the PR. */
function sideEffectsAfter(t: TableFake, where: Where): string[] {
  const after = t.calls.slice(Math.min(t.triggerAt(), t.calls.length));
  const effects = new Set<string>();
  for (const call of after) {
    if (call.command === 'git' && call.args[2] === 'push') effects.add('push');
    if (call.command === 'gh' && call.args[0] === 'pr' && call.args[1] === 'merge') effects.add('merge');
    if (call.command === 'gh' && call.args[0] === 'pr' && call.args[1] === 'create') effects.add('create');
  }
  if (t.triggerAt() !== Infinity) {
    const records = readRecords(where.runDir, String(ISSUE)).records as { stage: string; result: string }[];
    if (records.some((r) => (r.stage === 'merge' || r.stage === 'pr') && r.result === 'ok')) effects.add('record');
  }
  return [...effects].sort();
}

function runCheckpoint(kind: 'merge' | 'publish', row: TableRow, impl?: Main): CheckpointObservation {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const trigger = row.trigger as Trigger;
  const fault = row.fault as Fault;
  const where = makeWhere();
  writeSidecar(where, WAIVED);
  recordWork(where, fault);
  const t = tableFake(where, kind, trigger, fault);
  const err: string[] = [];
  let prechecks = 0;
  let clock = Date.UTC(2026, 11, 4, 3, 0);
  const deps = {
    run: t.run,
    sleep: (ms: number) => {
      clock += ms;
    },
    now: () => new Date(clock),
    findTestsNaming: () => [],
    log: () => {},
    error: (line: string) => err.push(line),
    home: where.home,
    runPrecheck: () => {
      prechecks += 1;
      return 0;
    },
  };
  const argv = ['--run-dir', where.runDir, '--issues', String(ISSUE), '--issue', String(ISSUE), '--worktree', where.worktree];
  const main = impl ?? ((kind === 'merge' ? mergeMain : publishMain) as Main);
  const exit = main(argv, deps);
  return { exit, after: sideEffectsAfter(t, where), table: /\btable: /.test(err.join('\n')), prechecks };
}

// ---------------------------------------------------------------------------------------------
// the tables
// ---------------------------------------------------------------------------------------------

const AT_START_ONLY: ExcludeSpec = {
  when: (row) => (row.fault === 'record-other-tin' || row.fault === 'record-no-tin') && row.trigger !== 'start',
  reason: 'the record is read where the command starts (R2 / R6); a later checkpoint compares with the fingerprint taken there',
};
/** The fault publish-pr has no row for, and why (r4.1 P2-1: a pair that cannot be reached names its reason). */
const PUBLISH_UNREACHED = {
  fault: 'pr-base-differs' as Fault,
  reason: 'publish-pr opens the PR itself with --base (r4.2 §2): there is no PR whose base could differ before gh pr create',
};
const PUBLISH_FAULTS = FAULTS.filter((fault) => fault !== PUBLISH_UNREACHED.fault);
const REACHING_ALIKE = {
  value: 'base-advances',
  reason: 'negative control: the reads are on the pinned OIDs and the base OID is not in the fingerprint (r4.2 §2), so the base moving on reaches the operation like no fault',
};
const RETRY_ALIKE = {
  value: 'push-retry',
  reason: 'the retry is a checkpoint of its own reached after a transient push failure; its answers are the first push\'s',
};

const MERGE_TRIGGERS = triggersOf(MERGE_OPS);
const PUBLISH_TRIGGERS = triggersOf(PUBLISH_OPS);
const MERGE_ROWS_EXPECTED = 38;
const PUBLISH_ROWS_EXPECTED = 35;

describe('the checkpoints come from the syntax tree of the product', () => {
  it('merge-pr.mjs mergeOne pushes and merges; publish-pr.mjs main pushes and creates', () => {
    expect({ merge: MERGE_OPS, publish: PUBLISH_OPS }).toEqual({ merge: ['merge', 'push'], publish: ['create', 'push'] });
  });
});

const mergeHandle = defineTableTest({
  name: `merge-pr main: ${MERGE_TRIGGERS.length} checkpoints × ${FAULTS.length} faults (r4 §4, r4.1 P2-1, r4.2 §1 / §2)`,
  axes: {
    trigger: { values: MERGE_TRIGGERS, neutral: 'start', alike: [RETRY_ALIKE] },
    fault: { values: FAULTS, neutral: 'none', alike: [REACHING_ALIKE] },
  },
  exclude: [AT_START_ONLY],
  oracle: mergeCheckpointOracle,
  run: (row) => runCheckpoint('merge', row),
});

const publishHandle = defineTableTest({
  name: `publish-pr main: ${PUBLISH_TRIGGERS.length} checkpoints × ${PUBLISH_FAULTS.length} faults (r4 §4, r4.1 P1-2, r4.2 §1; no ${PUBLISH_UNREACHED.fault}: ${PUBLISH_UNREACHED.reason})`,
  axes: {
    trigger: { values: PUBLISH_TRIGGERS, neutral: 'start', alike: [RETRY_ALIKE] },
    fault: { values: PUBLISH_FAULTS, neutral: 'none', alike: [REACHING_ALIKE] },
  },
  exclude: [AT_START_ONLY],
  oracle: publishCheckpointOracle,
  run: (row) => runCheckpoint('publish', row),
});

describe('the row counts of the checkpoint tables', () => {
  it(`merge-pr: ${MERGE_ROWS_EXPECTED} rows, publish-pr: ${PUBLISH_ROWS_EXPECTED} rows`, () => {
    expect({ merge: mergeHandle.rows.length, publish: publishHandle.rows.length }).toEqual({ merge: MERGE_ROWS_EXPECTED, publish: PUBLISH_ROWS_EXPECTED });
  });
});

// ---------------------------------------------------------------------------------------------
// the positive control of the mutation: one compare taken out of main turns a row red
// ---------------------------------------------------------------------------------------------

const COMPARE = 'assertTableInput';

/** The text ranges of the compare calls inside `fnName` of `file`. */
function compareCalls(file: string, fnName: string): Array<{ start: number; end: number }> {
  const source = parse(file);
  const found: Array<{ start: number; end: number }> = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === COMPARE) {
      found.push({ start: node.getStart(source), end: node.getEnd() });
    }
    ts.forEachChild(node, visit);
  };
  visit(functionNamed(source, fnName));
  return found;
}

/** A copy of `file` with the call at `range` replaced by `undefined`, written under os.tmpdir(), its relative imports pointed at the real modules. */
async function loadMutant(file: string, range: { start: number; end: number }, dir: string): Promise<Main> {
  const text = fs.readFileSync(file, 'utf8');
  const cut = `${text.slice(0, range.start)}undefined${text.slice(range.end)}`;
  const pointed = cut.replace(/(from\s+|import\()(['"])\.\/([^'"]+)\2/g, (_m, lead: string, quote: string, rel: string) => `${lead}${quote}${pathToFileURL(path.join(ORCH, rel)).href}${quote}`);
  const copy = path.join(dir, `${path.basename(file, '.mjs')}-mutant-${range.start}.mjs`);
  fs.writeFileSync(copy, pointed);
  return ((await import(pathToFileURL(copy).href)) as { main: Main }).main;
}

describe(`mutation control: each ${COMPARE}(…) taken out of main turns a row red (r4 §4, r4.1 P2-1)`, () => {
  let mutants: string | null = null;
  afterEach(() => {
    if (mutants !== null) fs.rmSync(mutants, { recursive: true, force: true });
    mutants = null;
  });

  for (const [kind, file, fnName, handle, oracle] of [
    ['merge', MERGE_SOURCE, 'mergeOne', mergeHandle, mergeCheckpointOracle],
    ['publish', PUBLISH_SOURCE, 'main', publishHandle, publishCheckpointOracle],
  ] as const) {
    it(`${path.basename(file)} ${fnName}: every compare call is load-bearing`, async () => {
      const calls = compareCalls(file, fnName);
      expect(calls.length, `${COMPARE}(…) calls in ${fnName}`).toBeGreaterThan(0);
      mutants = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-table-mutant-4664-'));
      const stopping = handle.rows.filter((row) => !REACHING_FAULTS.includes(row.fault as Fault));
      for (const range of calls) {
        const main = await loadMutant(file, range, mutants);
        const red = stopping.filter((row) => {
          const observed = runCheckpoint(kind, row, main);
          return JSON.stringify(observed) !== JSON.stringify(oracle(row));
        });
        expect(red.length, `the call at ${range.start} taken out: rows turned red`).toBeGreaterThan(0);
      }
    });
  }
});

// ---------------------------------------------------------------------------------------------
// the precheck's verdict on the sidecar's four states (r4.2 §4, Q6)
// ---------------------------------------------------------------------------------------------

/** git for judgeTableAt: the marker at HEAD / the pin and at the root (`<own>^`), one own commit, the changes. */
function judgeRun(marker: string, areas: string): Run {
  return (_command, args) => {
    const sub = args.slice(2);
    if (sub[0] === 'ls-tree' && sub.includes(MARKER)) {
      const rev = sub[sub.indexOf('-z') + 1];
      const atRoot = rev.endsWith('^');
      const present = marker === 'present' || (marker === 'root-absent' && !atRoot);
      return ok(present ? `100644 blob ${MARKER_BLOB}\t${MARKER}\0` : '');
    }
    if (sub[0] === 'rev-list') return ok(`${HEAD_A}\n`);
    if (sub[0] === '-c' && sub.includes('diff')) return ok(`M\0${areas === 'gate' ? 'scripts/orchestrate/merge-pr.mjs' : 'README.md'}\0`);
    if (sub[0] === 'rev-parse') return ok(`${HEAD_A}\n`);
    if (sub[0] === 'log') return ok('body\n');
    return failed(`unexpected git ${sub.join(' ')}`);
  };
}

type JudgeTableAt = (input: Record<string, unknown>) => { verdict: string; reasons: Array<{ code: string }> };

defineTableTest({
  name: 'precheck (judgeTableAt): 3 marker states × 2 area states × 4 sidecar states — unreadable and malformed fail whatever the marker says (r4.2 §4, Q6)',
  axes: {
    marker: { values: ['present', 'root-absent', 'absent'], neutral: 'present' },
    areas: { values: ['gate', 'none'], neutral: 'gate' },
    sidecar: { values: ['absent', 'read-waiver', 'unreadable', 'malformed'], neutral: 'absent' },
  },
  oracle: sidecarStateOracle,
  run: (row) => {
    const where = makeWhere();
    if (row.sidecar === 'read-waiver') writeSidecar(where, WAIVED);
    if (row.sidecar === 'unreadable') writeSidecar(where, '{ "version": ');
    if (row.sidecar === 'malformed') writeSidecar(where, 'null');
    const judgeTableAt = (tableRead as unknown as { judgeTableAt: JudgeTableAt }).judgeTableAt;
    const judged = judgeTableAt({
      run: judgeRun(row.marker as string, row.areas as string),
      worktree: where.worktree,
      base: BASE_REF,
      pin: { head: HEAD_A, baseOid: DEVELOP, baseRef: BASE_REF },
      issue: ISSUE,
      item: null,
    });
    return { verdict: judged.verdict as 'not-applicable' | 'ok' | 'fail', code: judged.reasons[0]?.code ?? null };
  },
});
