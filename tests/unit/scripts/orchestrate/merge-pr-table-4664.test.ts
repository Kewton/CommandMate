/**
 * The readers of a precheck record hold it to the table contract it was taken with (Issue #4664
 * PR-2b, design-4664-pr2.md r2 §3-5, §4-3 M10〜M16; I9).
 *
 * precheck writes `,table:<sidecarHash>` at the end of its options token whenever the worktree has a
 * sidecar (`<worktree>/.commandmate/tasks/table-<issue>.json`). pr-common.mjs `tableStale(record,
 * worktree, issue)` compares that value (absent: none) with the hash of the sidecar now (absent:
 * none), reading the file system only:
 *
 *   - merge-pr's R2 runs the precheck again when it is stale (M10), and not when it is not (M11);
 *   - `missingRecords` (R6, read by publish-pr, merge-pr and the train) lists it as a missing
 *     precheck (M12) and lists nothing new when there is no sidecar and no token (M13);
 *   - publish-pr writes the waiver's reason as the last line of the PR body (M14), and nothing when
 *     there is no waiver (M15);
 *   - merge-train hands precheck `table: false`: the train never judges the table (M16; the precheck
 *     side is in precheck-table-4664.test.ts).
 *
 * No new `precheckFor` call is added (precheck-record-select-4617.test.ts keeps R1〜R6). `git` and
 * `gh` are the fake of ./pr-fake.ts; the run record, the worktree and HOME are under os.tmpdir().
 *
 * @vitest-environment node
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendRecord, readRecords } from '../../../../scripts/orchestrate/run-log.mjs';
import { LAST_REQUIRED_CHECKS, main as mergeMain } from '../../../../scripts/orchestrate/merge-pr.mjs';
import { main as publishMain } from '../../../../scripts/orchestrate/publish-pr.mjs';
import { missingRecords, tableStale } from '../../../../scripts/orchestrate/pr-common.mjs';
import { sidecarHash } from '../../../../scripts/orchestrate/table-contract.mjs';
import { HEAD_A, type Check, fakeGit, openPr } from './pr-fake';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const ISSUE = 3477;
const OPTS = 'opts=base:origin/develop,kind:-,metrics:false,allow-removed:false,build:false';
const fillCi = (checks: Check[]): Check[] => [
  ...checks,
  ...LAST_REQUIRED_CHECKS.filter((name: string) => !checks.some((check) => check.name === name)).map((name: string) => ({ name, bucket: 'pass' })),
];
const GREEN: Check[] = fillCi([{ name: 'Lint', bucket: 'pass' }, { name: 'Build', bucket: 'pass' }, { name: 'Unit Tests', bucket: 'pass' }]);

const DECLARED = {
  version: 1,
  issue: ISSUE,
  key: '3477-x',
  item: null,
  scopeAreas: [{ area: 'gate', pattern: 'scripts/orchestrate/**' }],
  risk: { areas: ['gate'] },
  table: { test: 'tests/unit/x/t.test.ts', oracle: 'tests/unit/x/t.oracle.ts', writers: null },
};
const WAIVER_REASON = 'merge-pr の文言だけで、判定は変えない';
const WAIVED = { ...DECLARED, risk: { none: WAIVER_REASON }, table: null };

let tmp: string;
let runDir: string;
let worktree: string;
let home: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-merge-pr-table-4664-'));
  runDir = path.join(tmp, 'runs', '2026-12-02');
  worktree = path.join(tmp, 'wt');
  home = path.join(tmp, 'home');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(path.join(worktree, 'dev-reports', 'module-reference'), { recursive: true });
  fs.writeFileSync(path.join(worktree, 'dev-reports', 'module-reference', `issue-${ISSUE}.md`), '追記なし\n');
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function writeSidecar(value: Record<string, unknown> | string) {
  const file = path.join(worktree, '.commandmate', 'tasks', `table-${ISSUE}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
}

/** The worker's stages, and precheck.mjs's own record on HEAD_A with `token` (`,table:<hash>`) or none. No env=: read as before H-8. */
function recordWork(token = '') {
  appendRecord(runDir, String(ISSUE), { issue: ISSUE, stage: 'verify', result: 'ok', head: HEAD_A, note: 'exit=0(passed) passed=lint,typecheck failed=-' });
  appendRecord(runDir, String(ISSUE), { issue: ISSUE, stage: 'review', result: 'ok', head: HEAD_A });
  appendRecord(runDir, String(ISSUE), { issue: ISSUE, stage: 'findings', result: 'ok', head: HEAD_A });
  appendRecord(runDir, String(ISSUE), {
    issue: ISSUE,
    stage: 'precheck',
    result: 'ok',
    head: HEAD_A,
    key: 'k-tool',
    note: `changelog=ok tsc=ok tests=ok ${OPTS}${token}`,
  });
}

const records = () => readRecords(runDir, String(ISSUE)).records;
const precheckRecord = () => records().find((r: { stage: string }) => r.stage === 'precheck');
const missing = () =>
  missingRecords(records(), ISSUE, { head: HEAD_A, workHead: HEAD_A }, null, { runDir, worktree, home, warn: () => {} });

describe('tableStale (pr-common.mjs): the recorded hash against the sidecar now, fs only', () => {
  it('no token, no sidecar: not stale (today)', () => {
    recordWork();
    expect(tableStale(precheckRecord(), worktree, ISSUE)).toBe(false);
  });

  it('the token equals the sidecar now: not stale', () => {
    recordWork(`,table:${sidecarHash(DECLARED)}`);
    writeSidecar(DECLARED);
    expect(tableStale(precheckRecord(), worktree, ISSUE)).toBe(false);
  });

  it('the sidecar differs only in key: not stale (the hash leaves key out)', () => {
    recordWork(`,table:${sidecarHash(DECLARED)}`);
    writeSidecar({ ...DECLARED, key: '3477-x-r3' });
    expect(tableStale(precheckRecord(), worktree, ISSUE)).toBe(false);
  });

  it('no token, a sidecar now: stale', () => {
    recordWork();
    writeSidecar(DECLARED);
    expect(tableStale(precheckRecord(), worktree, ISSUE)).toBe(true);
  });

  it('a token, no sidecar now: stale', () => {
    recordWork(`,table:${sidecarHash(DECLARED)}`);
    expect(tableStale(precheckRecord(), worktree, ISSUE)).toBe(true);
  });

  it('a token, another sidecar now: stale', () => {
    recordWork(`,table:${sidecarHash(DECLARED)}`);
    writeSidecar(WAIVED);
    expect(tableStale(precheckRecord(), worktree, ISSUE)).toBe(true);
  });

  it('a sidecar that is not JSON: stale (fail-closed), no exception', () => {
    recordWork(`,table:${sidecarHash(DECLARED)}`);
    writeSidecar('{ "version": ');
    expect(tableStale(precheckRecord(), worktree, ISSUE)).toBe(true);
  });

  it('another issue\'s sidecar is not this one\'s', () => {
    recordWork();
    const other = path.join(worktree, '.commandmate', 'tasks', 'table-9999.json');
    fs.mkdirSync(path.dirname(other), { recursive: true });
    fs.writeFileSync(other, JSON.stringify({ ...DECLARED, issue: 9999 }));
    expect(tableStale(precheckRecord(), worktree, ISSUE)).toBe(false);
  });
});

describe('R6 missingRecords (publish-pr, merge-pr, the train): M12 / M13', () => {
  it('M12: the hash differs — a missing precheck naming both hashes', () => {
    recordWork(`,table:${sidecarHash(DECLARED)}`);
    writeSidecar(WAIVED);
    expect(missing()).toEqual([`precheck: the table contract changed since ${sidecarHash(DECLARED)} (now ${sidecarHash(WAIVED)}); precheck again (6-1-1)`]);
  });

  it('M12: a sidecar now and no token in the record — missing, the old one named as none', () => {
    recordWork();
    writeSidecar(DECLARED);
    expect(missing()).toEqual([`precheck: the table contract changed since none (now ${sidecarHash(DECLARED)}); precheck again (6-1-1)`]);
  });

  it('M13: no sidecar and no token — nothing missing (today)', () => {
    recordWork();
    expect(missing()).toEqual([]);
  });

  it('M13: the same hash — nothing missing', () => {
    recordWork(`,table:${sidecarHash(DECLARED)}`);
    writeSidecar(DECLARED);
    expect(missing()).toEqual([]);
  });

  it('without env (no worktree to read) nothing new is judged', () => {
    recordWork();
    writeSidecar(DECLARED);
    expect(missingRecords(records(), ISSUE, { head: HEAD_A, workHead: HEAD_A }, null)).toEqual([]);
  });
});

function runMerge(fake: ReturnType<typeof fakeGit>) {
  const err: string[] = [];
  const prechecks: string[][] = [];
  let clock = Date.UTC(2026, 11, 2, 3, 0);
  const code = mergeMain(['--run-dir', runDir, '--issues', String(ISSUE), '--issue', String(ISSUE), '--worktree', worktree], {
    run: fake.run,
    sleep: (ms: number) => {
      clock += ms;
    },
    now: () => new Date(clock),
    findTestsNaming: () => [],
    log: () => {},
    error: (l: string) => err.push(l),
    home,
    runPrecheck: (args: string[]) => {
      prechecks.push(args);
      return 0;
    },
  });
  return { code, err: err.join('\n'), prechecks };
}

describe('R2 merge-pr: the precheck runs again when the table contract changed (M10 / M11)', () => {
  it('M10: an ok record without a token, a sidecar now — the precheck is run', () => {
    recordWork();
    writeSidecar(DECLARED);
    const r = runMerge(fakeGit({ prs: [openPr()], checks: [GREEN] }));
    expect(r.prechecks).toHaveLength(1);
    expect(r.code, r.err).toBe(0);
  });

  it('M10: a token of another sidecar — the precheck is run', () => {
    recordWork(`,table:${sidecarHash(WAIVED)}`);
    writeSidecar(DECLARED);
    expect(runMerge(fakeGit({ prs: [openPr()], checks: [GREEN] })).prechecks).toHaveLength(1);
  });

  it('M11: no sidecar and no token — no precheck (today)', () => {
    recordWork();
    const r = runMerge(fakeGit({ prs: [openPr()], checks: [GREEN] }));
    expect(r.prechecks).toHaveLength(0);
    expect(r.code, r.err).toBe(0);
  });

  it('M11: the token equals the sidecar now — no precheck', () => {
    recordWork(`,table:${sidecarHash(DECLARED)}`);
    writeSidecar(DECLARED);
    const r = runMerge(fakeGit({ prs: [openPr()], checks: [GREEN] }));
    expect(r.prechecks).toHaveLength(0);
    expect(r.code, r.err).toBe(0);
  });
});

/** publish-pr's main; the body gh is handed is read when `pr create` is called (its file is removed after). */
function runPublish(extra: string[] = []) {
  const fake = fakeGit();
  const bodies: string[] = [];
  const err: string[] = [];
  const run = (command: string, args: string[], opts?: { cwd?: string; env?: Record<string, string> }) => {
    if (command === 'gh' && args[0] === 'pr' && args[1] === 'create') {
      bodies.push(fs.readFileSync(args[args.indexOf('--body-file') + 1], 'utf8'));
    }
    return fake.run(command, args, opts);
  };
  const code = publishMain(['--run-dir', runDir, '--issues', String(ISSUE), '--issue', String(ISSUE), '--worktree', worktree, ...extra], {
    run,
    log: () => {},
    error: (l: string) => err.push(l),
    home,
  });
  return { code, err: err.join('\n'), bodies, fake };
}

const lastLine = (text: string) => text.trimEnd().split('\n').at(-1);

describe('publish-pr: the waiver\'s reason in the PR body (M14 / M15)', () => {
  it('M14: a sidecar with risk.none — the default body ends with the reason', () => {
    recordWork(`,table:${sidecarHash(WAIVED)}`);
    writeSidecar(WAIVED);
    const r = runPublish();
    expect(r.code, r.err).toBe(0);
    expect(r.bodies).toHaveLength(1);
    expect(lastLine(r.bodies[0])).toBe(`表の契約の免除（#4664）: ${WAIVER_REASON}`);
    expect(r.bodies[0]).toContain(`Refs #${ISSUE}`);
  });

  it('M14: with --body-file — a copy ends with the reason, the given file is left as it was', () => {
    recordWork(`,table:${sidecarHash(WAIVED)}`);
    writeSidecar(WAIVED);
    const given = path.join(tmp, 'body.md');
    fs.writeFileSync(given, '## 概要\n本文\n');
    const r = runPublish(['--body-file', given]);
    expect(r.code, r.err).toBe(0);
    expect(r.bodies).toHaveLength(1);
    expect(r.bodies[0].startsWith('## 概要\n本文\n')).toBe(true);
    expect(lastLine(r.bodies[0])).toBe(`表の契約の免除（#4664）: ${WAIVER_REASON}`);
    expect(fs.readFileSync(given, 'utf8')).toBe('## 概要\n本文\n');
  });

  it('M15: no sidecar — the body of today', () => {
    recordWork();
    const r = runPublish();
    expect(r.code, r.err).toBe(0);
    expect(r.bodies).toEqual([`body line\n\nRefs #${ISSUE}\n`]);
  });

  it('M15: a sidecar with risk areas (no waiver) — the body of today', () => {
    recordWork(`,table:${sidecarHash(DECLARED)}`);
    writeSidecar(DECLARED);
    const r = runPublish();
    expect(r.code, r.err).toBe(0);
    expect(r.bodies).toEqual([`body line\n\nRefs #${ISSUE}\n`]);
  });

  it('publish stops on a stale table contract (R6), as on any missing precheck', () => {
    recordWork();
    writeSidecar(WAIVED);
    const r = runPublish();
    expect(r.code).toBe(1);
    expect(r.err).toContain('precheck: the table contract changed since none');
    expect(r.bodies).toEqual([]);
  });
});

describe('M16: merge-train hands precheck table: false', () => {
  it('the train\'s call of precheck\'s main passes table: false beside its deps', () => {
    const source = fs.readFileSync(path.join(REPO_ROOT, 'scripts/orchestrate/merge-train.mjs'), 'utf8');
    const call = /\(deps\.runPrecheck \?\? runPrecheckMain\)\(args, \{([^}]*)\}\)/.exec(source);
    expect(call).not.toBeNull();
    expect(call![1]).toMatch(/\btable: false\b/);
    expect(call![1]).toMatch(/\brun\b/);
  });

  it('no new precheckFor reader: merge-pr, pr-common and publish-pr name precheckFor as often as before PR-2b', () => {
    const count = (file: string) => (fs.readFileSync(path.join(REPO_ROOT, 'scripts/orchestrate', file), 'utf8').match(/\bprecheckFor\(/g) ?? []).length;
    expect({ merge: count('merge-pr.mjs'), common: count('pr-common.mjs'), publish: count('publish-pr.mjs') }).toEqual({
      merge: 3,
      common: 1,
      publish: 0,
    });
  });
});

describe('r3 (human decision 12-02 (b)): the waiver and the hash read through the read layer (P2-3, P3-3; design §5 #28)', () => {
  it('#28: a sidecar that is not JSON — publish stops before the push, naming the sidecar; no PR', () => {
    recordWork(',table:unreadable');
    writeSidecar('{ "version": 1, ');
    const r = runPublish();
    expect(r.code).not.toBe(0);
    expect(r.fake.gitCalls('push')).toEqual([]);
    expect(r.bodies).toEqual([]);
    expect(r.err).toMatch(/sidecar/);
  });

  it('#28 (P2-5 of r3.1): a sidecar of another shape (JSON null) — publish stops before the push; no PR', () => {
    recordWork(',table:malformed');
    writeSidecar('null');
    const r = runPublish();
    expect(r.code).not.toBe(0);
    expect(r.fake.gitCalls('push')).toEqual([]);
    expect(r.bodies).toEqual([]);
    expect(r.err).toMatch(/sidecar/);
  });

  it('negative: a waiver that reads — pushed and published, the reason the body\'s last line (M14 as before)', () => {
    recordWork(`,table:${sidecarHash(WAIVED)}`);
    writeSidecar(WAIVED);
    const r = runPublish();
    expect(r.code, r.err).toBe(0);
    expect(r.fake.gitCalls('push')).toHaveLength(1);
    expect(lastLine(r.bodies[0])).toBe(`表の契約の免除（#4664）: ${WAIVER_REASON}`);
  });

  it('P3-3: a record taken with a malformed sidecar (table:malformed) is not stale against the same malformed sidecar, and is against one that reads', () => {
    recordWork(',table:malformed');
    writeSidecar('null');
    expect(tableStale(precheckRecord(), worktree, ISSUE)).toBe(false);
    writeSidecar(DECLARED);
    expect(tableStale(precheckRecord(), worktree, ISSUE)).toBe(true);
  });

  it('P3-3: a malformed sidecar is not the hash of an empty one — {} and null are not equal to no sidecar, nor to a sidecar of four nulls', () => {
    recordWork(`,table:${sidecarHash({})}`);
    writeSidecar('{}');
    expect(tableStale(precheckRecord(), worktree, ISSUE)).toBe(true);
  });
});
