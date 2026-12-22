/**
 * Issue #4525 — env-clean counts an added listener by key **and** pid.
 *
 * Before: the listeners diff compared keys (`tcp/<port>`) only, so a worker's
 * process that started listening on a port the baseline already had (another
 * pid on the same key, SO_REUSEPORT and the like) never reached the diff.
 *
 * Now (design v2 §1 M1・M1′・M2): on a baseline key, the pids the baseline did
 * not record are added processes, judged by their own launch marks through
 * `attributeListener` (unchanged); a pid set that cannot be observed is not
 * "the same". Table T1 (§2-1) is held row by row on status, place and owner;
 * the oracle writes it out without importing src/.
 *
 * Fixtures are real directories under `os.tmpdir()` (removed in afterEach), so
 * the path checks of `attributeListener` resolve for real; every process lookup
 * is a stub.
 *
 * @vitest-environment node
 */

import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { defineTableTest, type TableRow } from '../../helpers/table-test';
import {
  diffEnvSnapshots,
  evaluateEnvClean,
  formatEnvCleanReport,
  type EnvCleanDiff,
} from '@/lib/verification/env-clean-gate';
import {
  ENV_SNAPSHOT_VERSION,
  probeListeners,
  type CommandResult,
  type EnvEntry,
  type EnvProbeDeps,
  type EnvProbeResult,
  type EnvSnapshot,
} from '@/lib/verification/env-snapshot';
import { envCleanItems } from '../../../scripts/orchestrate/wait-verify.mjs';
import { envCleanItemsNote, envCleanShared } from '../../../scripts/orchestrate/run-log.mjs';
import {
  OLD_BASELINE_NOTE,
  UNOBSERVABLE,
  PID_A,
  PID_B,
  PID_C,
  ROW_IDS,
  listenerPidOracle,
  type ListenerOutcome,
  type RowId,
} from './env-clean-listener-pid-4525.oracle';

const WORKTREE_ID = 'commandmate-issue-4525';
const OTHER_SESSION = 'mcbd-claude-commandmate-judge';
const KEY = 'tcp/3871';
/** The judge's UAT port, started by run-server.sh (row 11u). */
const UAT_KEY = 'tcp/3011';

let root: string;
/** The task's worktree. */
let self: string;
/** Another worktree: where a verified mark of another worker was launched. */
let other: string;
/** The package root a detached daemon runs in. */
let pkg: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'cm4525-')));
  self = join(root, 'lane', WORKTREE_ID);
  other = join(root, 'judge', 'commandmate-judge');
  pkg = join(root, 'pkg');
  for (const dir of [self, other, pkg]) mkdirSync(dir, { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const context = () => ({ worktreeId: WORKTREE_ID, worktreePath: self });

type Mark = Record<string, unknown>;

function noMark(pid: number, anchor: string | null = pkg): Mark {
  return { pid, pgid: 4300, anchor, status: 'absent', reason: 'no-mark' };
}

function invalidMark(pid: number): Mark {
  return { pid, pgid: 4300, anchor: pkg, status: 'invalid', reason: 'pgid-mismatch' };
}

function verifiedMark(pid: number, fields: Mark = {}): Mark {
  return {
    pid,
    pgid: 4300,
    anchor: pkg,
    status: 'verified',
    reason: null,
    launcherCwd: other,
    worktreeRoot: other,
    repoRoot: null,
    session: OTHER_SESSION,
    ...fields,
  };
}

/** A listener entry as the probe stores it: the first process's command and cwd, every process's mark. */
function entry(key: string, marks: Mark[]): EnvEntry {
  const first = marks[0] ?? {};
  return {
    key,
    detail: `node pid=${String(first.pid)}`,
    anchor: (first.anchor as string | null | undefined) ?? null,
    marks,
  } as unknown as EnvEntry;
}

const NO_FIELD = Symbol('no marks field');

/** An entry with no `marks` field at all (written before #4433), or with `marks` set to `value`. */
function entryWithMarks(key: string, value: unknown | typeof NO_FIELD): EnvEntry {
  const base: Record<string, unknown> = { key, detail: `node pid=${PID_A}`, anchor: pkg };
  if (value !== NO_FIELD) base.marks = value;
  return base as unknown as EnvEntry;
}

function snapshot(entries: EnvEntry[]): EnvSnapshot {
  const empty: EnvProbeResult = { status: 'ok', entries: [], reason: null };
  return {
    version: ENV_SNAPSHOT_VERSION,
    capturedAt: 1_700_000_000_000,
    worktreeId: WORKTREE_ID,
    probes: {
      listeners: { status: 'ok', entries, reason: null },
      'tmux-sessions': empty,
      'home-entries': empty,
      'commandmate-entries': empty,
    },
  };
}

/** Table T1's rows: the baseline's and the final snapshot's listener entries. */
function fixture(row: RowId): { before: EnvEntry[]; after: EnvEntry[] } {
  const A = noMark(PID_A);
  switch (row) {
    case '1':
      return { before: [], after: [entry(KEY, [noMark(PID_B)])] };
    case '2':
      return { before: [], after: [entry(KEY, [verifiedMark(PID_B)])] };
    case '3':
      return { before: [entry(KEY, [verifiedMark(PID_A)])], after: [entry(KEY, [invalidMark(PID_A)])] };
    case '4':
      return { before: [entry(KEY, [A])], after: [entry(KEY, [A])] };
    case '5':
      return { before: [entry(KEY, [A])], after: [entry(KEY, [A, noMark(PID_B)])] };
    case '6':
      return { before: [entry(KEY, [A])], after: [entry(KEY, [A, invalidMark(PID_B)])] };
    case '7':
      return { before: [entry(KEY, [A])], after: [entry(KEY, [A, verifiedMark(PID_B)])] };
    case "7'": {
      // A runs inside this worktree; the entry's own anchor is A's (the probe keeps the first process's cwd).
      const selfA = noMark(PID_A, self);
      return { before: [entry(KEY, [selfA])], after: [entry(KEY, [selfA, verifiedMark(PID_B)])] };
    }
    case '8':
      return {
        before: [entry(KEY, [A])],
        after: [entry(KEY, [A, verifiedMark(PID_B, { session: 'no-tmux' })])],
      };
    case '9':
      return {
        before: [entry(KEY, [A])],
        after: [entry(KEY, [A, verifiedMark(PID_B, { launcherCwd: self })])],
      };
    case '9a':
      return {
        before: [entry(KEY, [A])],
        after: [entry(KEY, [A, verifiedMark(PID_B, { anchor: null })])],
      };
    case '9b':
      return {
        before: [entry(KEY, [A])],
        after: [entry(KEY, [A, verifiedMark(PID_B, { launcherCwd: join(root, 'judge', 'removed') })])],
      };
    case '9c':
      return {
        before: [entry(KEY, [A])],
        after: [entry(KEY, [A, verifiedMark(PID_B, { repoRoot: root })])],
      };
    case '10':
      return { before: [entry(KEY, [A])], after: [entry(KEY, [verifiedMark(PID_B)])] };
    case '11':
      return { before: [entry(KEY, [A])], after: [entry(KEY, [noMark(PID_B)])] };
    case '11u':
      return { before: [entry(UAT_KEY, [A])], after: [entry(UAT_KEY, [noMark(PID_B)])] };
    case '12':
      return {
        before: [entry(KEY, [A])],
        after: [entry(KEY, [verifiedMark(PID_B), noMark(PID_C)])],
      };
    case '13':
      return {
        before: [entry(KEY, [A])],
        after: [entry(KEY, [verifiedMark(PID_B), verifiedMark(PID_C)])],
      };
    case '14':
      return { before: [entryWithMarks(KEY, NO_FIELD)], after: [entry(KEY, [noMark(PID_B)])] };
    case '14u':
      return { before: [entryWithMarks(KEY, NO_FIELD)], after: [entryWithMarks(KEY, [])] };
    case '15':
      return { before: [entryWithMarks(KEY, null)], after: [entry(KEY, [noMark(PID_B)])] };
    case '15e':
      return { before: [entryWithMarks(KEY, [])], after: [entry(KEY, [A, noMark(PID_B)])] };
    case '16':
      return {
        before: [entry(KEY, [noMark(-1)])],
        after: [entry(KEY, [A, noMark(PID_B)])],
      };
    case '17':
      return { before: [entry(KEY, [A])], after: [entryWithMarks(KEY, [])] };
    case '17o':
      return { before: [entry(KEY, [A])], after: [entryWithMarks(KEY, { pid: PID_A })] };
    case '17p':
      return { before: [entry(KEY, [A])], after: [entry(KEY, [noMark(-1)])] };
    case '18':
      return { before: [entry(KEY, [A])], after: [entryWithMarks(KEY, NO_FIELD)] };
    case '19':
      return { before: [entry(KEY, [A, noMark(PID_B)])], after: [entry(KEY, [A])] };
  }
}

function judge(before: EnvEntry[], after: EnvEntry[]) {
  const diff = diffEnvSnapshots(snapshot(before), snapshot(after), context());
  const listeners = diff.probes.find((probe) => probe.probeId === 'listeners')!;
  return { diff, listeners, report: formatEnvCleanReport(diff) };
}

function judgeRow(row: RowId) {
  const { before, after } = fixture(row);
  return judge(before, after);
}

/** The pids a change line names: `pid=<n>[,<n>…]`. */
function pidsOf(detail: string | null): number[] {
  const match = /(?:^|\s)pid=(\d+(?:,\d+)*)/.exec(detail ?? '');
  return match ? match[1].split(',').map(Number) : [];
}

function observe(diff: EnvCleanDiff): ListenerOutcome {
  const listeners = diff.probes.find((probe) => probe.probeId === 'listeners')!;
  const changes = [...listeners.added, ...listeners.ignoredAdded];
  // One key per row: a second change would be a row the table does not describe.
  if (changes.length > 1) throw new Error(`more than one change: ${JSON.stringify(changes)}`);
  const change = changes[0];
  return {
    status: diff.status,
    place: listeners.added.length > 0 ? 'added' : listeners.ignoredAdded.length > 0 ? 'ignoredAdded' : 'none',
    pids: change ? pidsOf(change.detail) : [],
    owner: change ? change.owner : null,
  };
}

defineTableTest<ListenerOutcome>({
  name: 'env-clean listeners: an added pid on a baseline key is judged by its own mark (Issue #4525, T1)',
  axes: {
    row: {
      values: ROW_IDS,
      neutral: '4',
      alike: [
        { value: '3', reason: 'the same pid set: a mark changing state adds no process (negative control)' },
        { value: '14', reason: 'an old baseline is compared by key as before; its note is held by its own test' },
        {
          value: '14u',
          reason: 'an old baseline is compared by key whatever the current side holds (keeps the existing fixtures, design §5)',
        },
        { value: '19', reason: 'a pid leaving a baseline key is out of scope (D3), as before' },
      ],
    },
  },
  oracle: listenerPidOracle,
  run: (row: TableRow) => {
    const { before, after } = fixture(row.row as RowId);
    return observe(diffEnvSnapshots(snapshot(before), snapshot(after), context()));
  },
});

// =============================================================================
// M1′: what the table holds on status only
// =============================================================================

describe('M1′: an unobservable pid set is not "the same" (#4525)', () => {
  it('row 14: an old baseline (no marks field) is compared by key, and the report says the pids were not compared', () => {
    const { before, after } = fixture('14');
    const { diff, listeners, report } = judge(before, after);
    expect(diff.status).toBe('clean');
    const notes = (listeners as unknown as { pidNotes?: string[] }).pidNotes;
    expect(notes).toEqual([OLD_BASELINE_NOTE(KEY)]);
    expect(report.split('\n')).toContain(`    · ${OLD_BASELINE_NOTE(KEY)}`);
  });

  it('row 14u: an old baseline and an empty current list are compared by key, with the note', () => {
    const { before, after } = fixture('14u');
    const { diff, listeners, report } = judge(before, after);
    expect(diff.status).toBe('clean');
    expect(listeners.pidNotes).toEqual([OLD_BASELINE_NOTE(KEY)]);
    expect(report.split('\n')).toContain(`    · ${OLD_BASELINE_NOTE(KEY)}`);
  });

  it('neither side recorded marks (the fixtures of the earlier tests): clean and no note, as before', () => {
    const { diff, listeners } = judge([entryWithMarks(KEY, NO_FIELD)], [entryWithMarks(KEY, NO_FIELD)]);
    expect(diff.status).toBe('clean');
    expect((listeners as unknown as { pidNotes?: string[] }).pidNotes ?? []).toEqual([]);
  });

  it('a baseline whose marks are an object (not an array) makes every current pid added', () => {
    const { diff, listeners } = judge([entryWithMarks(KEY, { pid: PID_A })], [entry(KEY, [noMark(PID_B)])]);
    expect(diff.status).toBe('violated');
    expect(listeners.added.map((change) => [change.key, pidsOf(change.detail), change.owner])).toEqual([
      [KEY, [PID_B], 'unattributed'],
    ]);
  });

  it('a baseline whose mark carries a pid that is not a number makes every current pid added', () => {
    const { diff, listeners } = judge(
      [entry(KEY, [{ ...noMark(PID_A), pid: 'A' }])],
      [entry(KEY, [noMark(PID_A), noMark(PID_B)])]
    );
    expect(diff.status).toBe('violated');
    expect(listeners.added.map((change) => pidsOf(change.detail))).toEqual([[PID_A, PID_B]]);
  });

  it('rows 17 and 18: the current side unobservable is a gate error naming the key', () => {
    for (const row of ['17', '18'] as const) {
      const { before, after } = fixture(row);
      const { diff, listeners, report } = judge(before, after);
      const why = row === '17' ? 'no process recorded' : 'no marks recorded';
      const reason = UNOBSERVABLE(KEY, why);
      expect(diff.status).toBe('unknown');
      expect(listeners.status).toBe('unknown');
      expect(listeners.reason).toBe(reason);
      expect(report.split('\n')).toContain(`  listeners UNKNOWN (CommandMate TCP listeners): ${reason}`);
    }
  });

  it('a measured violation elsewhere in the probe still outranks the unobservable key', async () => {
    const { before } = fixture('17');
    const after = [entryWithMarks(KEY, []), entry('tcp/3999', [noMark(PID_C)])];
    const { diff, listeners, report } = judge(before, after);
    expect(diff.status).toBe('violated');
    expect(listeners.added.map((change) => change.key)).toEqual(['tcp/3999']);
    // (b) the violation's line and (c) the unobservable key's note, both whole.
    const note = UNOBSERVABLE(KEY, 'no process recorded');
    expect(listeners.pidNotes).toEqual([note]);
    const lines = report.split('\n');
    expect(lines).toContain(`    + tcp/3999 node pid=${PID_C} mark=no-mark [unattributed]`);
    expect(lines).toContain(`    · ${note}`);
    // (a) the gate's verdict: failed, not error.
    const outcome = await evaluateEnvClean({
      ...context(),
      taskId: 'task-4525',
      baseline: snapshot(before),
      sources: ['test'],
      isOtherWorktree: () => false,
      readSessionKills: () => [],
      capture: async () => snapshot(after),
    });
    expect(outcome.status).toBe('failed');
    expect(outcome.exitCode).toBe(1);
  });

  it('an unknown probe still lists its notes and excused additions (#4525 r2)', () => {
    const before = [entryWithMarks(KEY, NO_FIELD), entry('tcp/3999', [noMark(PID_A)])];
    const after = [
      entry(KEY, [noMark(PID_B)]),
      entryWithMarks('tcp/3999', []),
      entry('tcp/4000', [verifiedMark(PID_C)]),
    ];
    const { diff, listeners, report } = judge(before, after);
    expect(diff.status).toBe('unknown');
    expect(listeners.ignoredAdded.map((change) => change.key)).toEqual(['tcp/4000']);
    const lines = report.split('\n');
    expect(lines).toContain(
      `  listeners UNKNOWN (CommandMate TCP listeners): ${UNOBSERVABLE('tcp/3999', 'no process recorded')}`
    );
    expect(lines).toContain(`    · ${OLD_BASELINE_NOTE(KEY)}`);
    expect(lines).toContain('    ignored (attributed to another worktree): tcp/4000');
    // A `·` line and the excused line are not items: wait-verify reads none from an unknown probe.
    expect(envCleanItems(`GATE env-clean ERROR\n${report}\n`)).toEqual([]);
  });
});

// =============================================================================
// G3: the report line
// =============================================================================

describe('G3: the line of an added pid on a baseline key (#4525)', () => {
  it('names the added pids and their marks only, key first and owner last', () => {
    const { report } = judgeRow('12');
    expect(report.split('\n')).toContain(
      `    + ${KEY} pid=${PID_B},${PID_C} (key in baseline) mark=verified,no-mark [unattributed]`
    );
  });

  it('row 7′: the excused line is built from B alone (the entry the owner was decided on)', () => {
    const { listeners } = judgeRow("7'");
    expect(listeners.ignoredAdded).toEqual([
      { key: KEY, detail: `pid=${PID_B} (key in baseline) mark=verified`, owner: 'other' },
    ]);
  });

  it('wait-verify reads the key as the item, and run-log shares it across work items by key', () => {
    const { report } = judgeRow('5');
    expect(report.split('\n')).toContain(`    + ${KEY} pid=${PID_B} (key in baseline) mark=no-mark [unattributed]`);
    const items = envCleanItems(`GATE env-clean FAIL\n${report}\n`);
    expect(items).toEqual([`listeners:+${KEY}`]);
    const note = envCleanItemsNote(items);
    expect(
      envCleanShared([
        { stage: 'verify', issue: 4525, note },
        { stage: 'verify', issue: 4526, note },
      ])
    ).toEqual([{ item: `listeners:+${KEY}`, workItems: ['#4525', '#4526'] }]);
  });
});

// =============================================================================
// The real probe: {A} → {A,B} through probeListeners and diffEnvSnapshots
// =============================================================================

const ok = (stdout: string): CommandResult => ({ code: 0, stdout, stderr: '', failure: null });

/** The probe's commands for processes listening on one port, none of them marked. */
function probeDeps(pids: number[], port: number): EnvProbeDeps {
  const list = pids.join(',');
  const server = `node ${pkg}/dist/server/server.js`;
  const commands: Record<string, CommandResult> = {
    'lsof -nP -iTCP -sTCP:LISTEN -F pcn': ok(pids.flatMap((pid) => [`p${pid}`, 'cnode', `n127.0.0.1:${port}`]).join('\n')),
    'ps -A -o pid=,command=': ok(pids.map((pid) => `${pid} ${server}`).join('\n')),
    [`lsof -a -d cwd -p ${list} -F pn`]: ok(pids.flatMap((pid) => [`p${pid}`, `n${pkg}`]).join('\n')),
    [`ps -o pid=,pgid= -p ${list}`]: ok(pids.map((pid) => `${pid} 4300`).join('\n')),
    [`ps -E -ww -o pid=,command= -p ${list}`]: ok(pids.map((pid) => `${pid} ${server} A=1`).join('\n')),
  };
  return {
    run: async (command, args) =>
      commands[[command, ...args].join(' ')] ?? {
        code: null,
        stdout: '',
        stderr: '',
        failure: `not stubbed (${[command, ...args].join(' ')})`,
      },
    readDir: () => [],
    homeDir: () => root,
    platform: () => 'darwin',
    readProcEnviron: () => null,
    getuid: () => 501,
  };
}

describe('the real probe: a second unmarked process on a baseline port (#4525)', () => {
  it('is a violation naming the new pid only', async () => {
    const baseline = await probeListeners(probeDeps([PID_A], 3871));
    const final = await probeListeners(probeDeps([PID_A, PID_B], 3871));
    expect(baseline.status).toBe('ok');
    expect(final.status).toBe('ok');
    expect(final.entries.map((e) => e.key)).toEqual([KEY]);
    expect(final.entries[0].marks?.map((mark) => mark.pid)).toEqual([PID_A, PID_B]);

    const { diff, listeners } = judge(baseline.entries, final.entries);
    expect(diff.status).toBe('violated');
    expect(listeners.added).toEqual([
      { key: KEY, detail: `pid=${PID_B} (key in baseline) mark=no-mark`, owner: 'unattributed' },
    ]);
  });

  it('the same process alone on both sides stays clean', async () => {
    const baseline = await probeListeners(probeDeps([PID_A], 3871));
    const final = await probeListeners(probeDeps([PID_A], 3871));
    expect(judge(baseline.entries, final.entries).diff.status).toBe('clean');
  });
});
