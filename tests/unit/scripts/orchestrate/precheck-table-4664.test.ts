/**
 * precheck.mjs's table stage and its reuse (Issue #4664 PR-2b α; r6.5 §1-3, §1-4, T1 on the reuse,
 * T5, I7).
 *
 * - The input is read once after the dirty check; the seal is left before every other step:
 *   the acceptance (`table=ok`, the options token ends `,tin:`), the rejection (`table=fail`, exit 1),
 *   or no file (no table step: the note as before). A write or a removal that fails is `table=fail`.
 * - T5: a rejection is removed by a later precheck of the same HEAD that reads acts false.
 * - T1 (reuse): an ok record is reused only over the seal sealAllows asks for now. The right seal is
 *   broken mechanically (a field removed / added, a type, the order, a newline at the end, cut short,
 *   the genuine seal of another issue / item / head / base / tin, the rejection, a directory, a link)
 *   → never reused, and the seal is written again. Controls: the right bytes, and acts false with no
 *   seal, are reused.
 * - merge-train's `table: false` reads nothing of the table and touches no seal; a dirty tree
 *   (exit 2) and an unreadable HEAD touch no seal either.
 *
 * git and the checks are a fake; the worktree, the run directory and HOME are under os.tmpdir() and
 * removed after each test.
 *
 * @vitest-environment node
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { main } from '../../../../scripts/orchestrate/precheck.mjs';
import { readRecords } from '../../../../scripts/orchestrate/run-log.mjs';
import { JUDGE, applySeal } from '../../../../scripts/orchestrate/table-seal.mjs';
import { acceptText, rejectText } from './table-seal-4664.oracle';

const ISSUE = 4664;
const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const OWN = 'e'.repeat(40);
const MARKER = 'scripts/orchestrate/table-gate.json';
const BLOB = `100644 blob ${'9'.repeat(40)}\t${MARKER}\0`;

let tmp: string;
let runDir: string;
let worktree: string;
let home: string;
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cm-precheck-table-4664-')));
  runDir = path.join(tmp, 'runs', '2026-12-06');
  worktree = path.join(tmp, 'wt');
  home = path.join(tmp, 'home');
  for (const dir of [runDir, worktree, home]) fs.mkdirSync(dir, { recursive: true });
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

interface Table {
  marker: boolean;
  /** `rev-list --parents` lines; 'fail' exits 128. */
  history: string[] | 'fail';
  root: boolean;
  /** NUL pairs of `diff -z --name-status`. */
  changes: Array<[string, string]>;
}
const ACTS_FALSE: Table = { marker: false, history: [], root: false, changes: [['M', 'docs/x.md']] };
const ACCEPTED: Table = { marker: true, history: [`${OWN} ${BASE}`], root: true, changes: [['M', 'docs/x.md']] };
const FAILING: Table = { marker: true, history: [`${OWN} ${BASE}`], root: true, changes: [['M', 'src/lib/db/x.ts']] };

function harness(table: Table, { status = '', headFails = false } = {}) {
  const gitCalls: string[][] = [];
  const out: string[] = [];
  const err: string[] = [];
  const run = (command: string, args: string[]) => {
    if (command === 'git') {
      const sub = args.slice(2);
      gitCalls.push(sub);
      const ok = (stdout: string) => ({ status: 0, stdout, stderr: '' });
      if (sub[0] === 'rev-parse' && sub[1] === 'HEAD') return headFails ? { status: 128, stdout: '', stderr: 'not a repo' } : ok(`${HEAD}\n`);
      if (sub[0] === 'rev-parse' && sub[1] === '--verify') return ok(`${BASE}\n`);
      if (sub[0] === 'status') return ok(sub.includes('-z') ? status.replace(/\n/g, '\0') : status);
      if (sub.includes('--diff-filter=ACMR')) return ok(table.changes.filter(([s]) => s !== 'D').map(([, f]) => f).join('\n'));
      if (sub.includes('--diff-filter=D')) return ok(table.changes.filter(([s]) => s === 'D').map(([, f]) => f).join('\n'));
      if (sub.includes('--unified=0')) return ok('');
      if (sub[0] === 'log' && sub.includes('--first-parent')) return ok(`${HEAD} ${'f'.repeat(40)}\n`);
      if (sub[0] === 'diff-tree') return ok(`${table.changes[0][1]}\n`);
      if (sub[0] === 'ls-tree') return ok(sub[2] === HEAD ? (table.marker ? BLOB : '') : table.root ? BLOB : '');
      if (sub.includes('-z') && sub.includes('--name-status')) return ok(table.changes.map(([s, f]) => `${s}\0${f}\0`).join(''));
      if (sub[0] === 'rev-list' && sub.includes('--parents')) return table.history === 'fail' ? { status: 128, stdout: '', stderr: 'shallow' } : ok(table.history.map((line) => `${line}\n`).join(''));
      if (sub[0] === 'ls-files') return ok('');
      throw new Error(`unexpected git ${sub.join(' ')}`);
    }
    return { status: 0, stdout: `${command} ok\n`, stderr: '' };
  };
  const deps = {
    run,
    home,
    findTestsNaming: () => [],
    estimateRelatedTests: () => 0,
    now: () => new Date(Date.UTC(2026, 11, 6, 3, 0)),
    log: (line: string) => out.push(line),
    error: (line: string) => err.push(line),
  };
  return { deps, gitCalls, out, err };
}

const argv = (...extra: string[]) => ['--run-dir', runDir, '--issues', String(ISSUE), '--issue', String(ISSUE), '--worktree', worktree, ...extra];
const sealFile = (head = HEAD, item: string | null = null) => path.join(runDir, 'table-seal', `${ISSUE}${item ? `-${item}` : ''}-${head}`);
const lastNote = () => {
  const records = readRecords(runDir, String(ISSUE)).records.filter((record: { stage: string }) => record.stage === 'precheck');
  return String(records[records.length - 1]?.note ?? '');
};
const tinOf = (note: string) => /,tin:([0-9a-f]{64})\b/.exec(note)?.[1] ?? null;

describe('the table stage leaves its seal', () => {
  it('acts false: no file, no table step, no tin — the note as before', () => {
    const h = harness(ACTS_FALSE);
    expect(main(argv(), h.deps)).toBe(0);
    expect(fs.existsSync(sealFile())).toBe(false);
    expect(fs.existsSync(path.join(runDir, 'table-seal'))).toBe(false);
    expect(lastNote()).not.toMatch(/(?:^| )table=/);
    expect(tinOf(lastNote())).toBeNull();
  });

  it('acts true and the contract holds (not-applicable at a root without the marker counts too): the acceptance, table=ok, ,tin:', () => {
    const h = harness({ ...ACCEPTED, root: false });
    expect(main(argv(), h.deps)).toBe(0);
    const tin = tinOf(lastNote());
    expect(tin).toMatch(/^[0-9a-f]{64}$/);
    expect(lastNote()).toMatch(/ table=ok /);
    expect(fs.readFileSync(sealFile(), 'utf8')).toBe(acceptText({ issue: ISSUE, item: null, head: HEAD, baseRef: 'origin/develop', tin: tin as string, judge: JUDGE as string }));
  });

  it('a fail of the contract: the rejection, table=fail, exit 1 — and the seal is left before the other steps', () => {
    const h = harness(FAILING);
    expect(main(argv(), h.deps)).toBe(1);
    expect(lastNote()).toMatch(/ table=fail /);
    expect(fs.readFileSync(sealFile(), 'utf8')).toBe(rejectText({ issue: ISSUE, item: null, head: HEAD }));
  });

  it('an input that does not read (the history exits 128): the rejection, table=fail', () => {
    const h = harness({ ...ACCEPTED, history: 'fail' });
    expect(main(argv(), h.deps)).toBe(1);
    expect(fs.readFileSync(sealFile(), 'utf8')).toBe(rejectText({ issue: ISSUE, item: null, head: HEAD }));
    expect(tinOf(lastNote())).toBeNull();
  });

  it('a work item: the seal is <issue>-<item>-<head> and the acceptance names the item', () => {
    const h = harness(ACCEPTED);
    expect(main(argv('--item', 'alpha'), h.deps)).toBe(0);
    const tin = tinOf(lastNote()) as string;
    expect(fs.readFileSync(sealFile(HEAD, 'alpha'), 'utf8')).toBe(acceptText({ issue: ISSUE, item: 'alpha', head: HEAD, baseRef: 'origin/develop', tin, judge: JUDGE as string }));
  });

  it('T5: a rejection is removed by a later precheck of the same HEAD that reads acts false', () => {
    expect(main(argv(), harness(FAILING).deps)).toBe(1);
    expect(fs.existsSync(sealFile())).toBe(true);
    expect(main(argv(), harness(ACTS_FALSE).deps)).toBe(0);
    expect(fs.existsSync(sealFile())).toBe(false);
  });

  it('a write that fails (the seal\'s path is a directory with a file in it): table=fail; a removal that fails: table=fail too', () => {
    fs.mkdirSync(sealFile(), { recursive: true });
    fs.writeFileSync(path.join(sealFile(), 'x'), '');
    expect(main(argv(), harness(ACCEPTED).deps)).toBe(1);
    expect(lastNote()).toMatch(/ table=fail /);
    expect(main(argv(), harness(ACTS_FALSE).deps)).toBe(1);
    expect(lastNote()).toMatch(/ table=fail /);
  });

  it('P3-5: a write whose rename fails leaves no temporary file next to the seal', () => {
    fs.mkdirSync(sealFile(), { recursive: true });
    fs.writeFileSync(path.join(sealFile(), 'x'), '');
    expect(main(argv(), harness(ACCEPTED).deps)).toBe(1);
    expect(fs.readdirSync(path.dirname(sealFile()))).toEqual([path.basename(sealFile())]);
  });

  it('P3-5: the seal is written through a temporary file made exclusively (flag wx) and renamed onto the seal', () => {
    const writes: Array<{ file: string; flag: unknown }> = [];
    const renames: Array<[string, string]> = [];
    const spy = {
      ...fs,
      writeFileSync: (file: string, data: string, options?: { flag?: string }) => {
        writes.push({ file, flag: options?.flag });
        return fs.writeFileSync(file, data, options);
      },
      renameSync: (from: string, to: string) => {
        renames.push([from, to]);
        return fs.renameSync(from, to);
      },
    };
    const file = sealFile();
    const r = applySeal({ file, sealed: { judged: null, write: { kind: 'reject', bytes: 'x' } }, input: { state: 'unreadable', why: 'x' }, fs: spy as unknown as typeof fs });
    expect(r.step).toBe('fail');
    expect(writes).toHaveLength(1);
    expect(writes[0].flag).toBe('wx');
    expect(writes[0].file).not.toBe(file);
    expect(writes[0].file.startsWith(`${file}.`)).toBe(true);
    expect(renames).toEqual([[writes[0].file, file]]);
    expect(fs.readFileSync(file, 'utf8')).toBe('x');
    expect(fs.readdirSync(path.dirname(file))).toEqual([path.basename(file)]);
  });

  it('merge-train (table: false) reads nothing of the table and touches no seal', () => {
    const h = harness(FAILING);
    expect(main(argv(), { ...h.deps, table: false })).toBe(0);
    expect(h.gitCalls.filter((sub) => sub[0] === 'ls-tree' || sub[0] === 'rev-list' || sub.includes('--name-status'))).toEqual([]);
    expect(fs.existsSync(path.join(runDir, 'table-seal'))).toBe(false);
  });

  it('a dirty tree (exit 2) and an unreadable HEAD touch no seal and read no table', () => {
    const dirty = harness(FAILING, { status: ' M src/a.ts\n' });
    expect(main(argv(), dirty.deps)).toBe(2);
    const noHead = harness(FAILING, { headFails: true });
    expect(main(argv(), noHead.deps)).toBe(1);
    for (const h of [dirty, noHead]) expect(h.gitCalls.filter((sub) => sub[0] === 'ls-tree' || sub[0] === 'rev-list')).toEqual([]);
    expect(fs.existsSync(path.join(runDir, 'table-seal'))).toBe(false);
  });

  it('I7: one read of the input per precheck (the marker at HEAD once, the history once)', () => {
    const h = harness(ACCEPTED);
    expect(main(argv(), h.deps)).toBe(0);
    expect(h.gitCalls.filter((sub) => sub[0] === 'rev-list' && sub.includes('--parents'))).toHaveLength(1);
    expect(h.gitCalls.filter((sub) => sub[0] === 'ls-tree' && sub[2] === HEAD)).toHaveLength(1);
  });
});

describe('T1 on the reuse: only the seal sealAllows asks for now lets an ok record be reused', () => {
  const reused = (out: string[]) => out.some((line) => line.includes(' reused: ok at '));

  it('control: the right seal is reused; acts false with no seal is reused', () => {
    expect(main(argv(), harness(ACCEPTED).deps)).toBe(0);
    const again = harness(ACCEPTED);
    expect(main(argv(), again.deps)).toBe(0);
    expect(reused(again.out)).toBe(true);
    expect(main(argv(), harness(ACTS_FALSE).deps)).toBe(0);
    const noSeal = harness(ACTS_FALSE);
    expect(main(argv(), noSeal.deps)).toBe(0);
    expect(reused(noSeal.out)).toBe(true);
  });

  it('acts true with no seal (a record from before α): not reused, run once, and the seal is written', () => {
    expect(main(argv(), harness(ACTS_FALSE).deps)).toBe(0);
    const h = harness(ACCEPTED);
    expect(main(argv(), h.deps)).toBe(0);
    expect(reused(h.out)).toBe(false);
    expect(h.out.some((line) => line.includes('is not covered by the table seal (none'))).toBe(true);
    expect(fs.existsSync(sealFile())).toBe(true);
  });

  it('a rejection now: the ok record is not reused (exit 1)', () => {
    expect(main(argv(), harness(ACCEPTED).deps)).toBe(0);
    const h = harness(FAILING);
    expect(main(argv(), h.deps)).toBe(1);
    expect(reused(h.out)).toBe(false);
  });

  const breakers: Array<[string, (right: string, tin: string) => string | 'dir' | 'link']> = [
    ['a field removed', (right) => right.replace('"baseRef":"origin/develop",', '')],
    ['a field added', (right) => right.replace('{', '{"acts":true,')],
    ['a type changed (issue as a string)', (right) => right.replace(`"issue":${ISSUE}`, `"issue":"${ISSUE}"`)],
    ['the keys in another order', (right) => JSON.stringify(Object.fromEntries(Object.entries(JSON.parse(right)).reverse()))],
    ['a newline at the end', (right) => `${right}\n`],
    ['cut short', (right) => right.slice(0, -1)],
    ['the genuine seal of another issue', (_r, tin) => acceptText({ issue: ISSUE + 1, item: null, head: HEAD, baseRef: 'origin/develop', tin, judge: JUDGE as string })],
    ['the genuine seal of another item', (_r, tin) => acceptText({ issue: ISSUE, item: 'alpha', head: HEAD, baseRef: 'origin/develop', tin, judge: JUDGE as string })],
    ['the genuine seal of another head', (_r, tin) => acceptText({ issue: ISSUE, item: null, head: '3'.repeat(40), baseRef: 'origin/develop', tin, judge: JUDGE as string })],
    ['the genuine seal of another base', (_r, tin) => acceptText({ issue: ISSUE, item: null, head: HEAD, baseRef: 'origin/main', tin, judge: JUDGE as string })],
    ['the genuine seal of another tin', () => acceptText({ issue: ISSUE, item: null, head: HEAD, baseRef: 'origin/develop', tin: '4'.repeat(64), judge: JUDGE as string })],
    ['the genuine seal of another judge', (_r, tin) => acceptText({ issue: ISSUE, item: null, head: HEAD, baseRef: 'origin/develop', tin, judge: '5'.repeat(64) })],
    ['the rejection', () => rejectText({ issue: ISSUE, item: null, head: HEAD })],
    ['a directory (open fails: unreadable)', () => 'dir'],
    ['a link to the right bytes (O_NOFOLLOW: unreadable)', () => 'link'],
  ];
  for (const [name, breakSeal] of breakers) {
    it(`${name} → not reused, and the seal is written again`, () => {
      expect(main(argv(), harness(ACCEPTED).deps)).toBe(0);
      const right = fs.readFileSync(sealFile(), 'utf8');
      const tin = tinOf(lastNote()) as string;
      const broken = breakSeal(right, tin);
      fs.rmSync(sealFile(), { recursive: true, force: true });
      if (broken === 'dir') fs.mkdirSync(sealFile());
      else if (broken === 'link') {
        fs.writeFileSync(path.join(tmp, 'right'), right);
        fs.symlinkSync(path.join(tmp, 'right'), sealFile());
      } else fs.writeFileSync(sealFile(), broken);
      const h = harness(ACCEPTED);
      const code = main(argv(), h.deps);
      expect(reused(h.out)).toBe(false);
      expect(h.out.some((line) => line.includes('is not covered by the table seal'))).toBe(true);
      if (broken === 'dir') {
        // The acceptance cannot be renamed onto a directory: the write fails, and so does the table step.
        expect(code).toBe(1);
        expect(lastNote()).toMatch(/ table=fail /);
        return;
      }
      expect(code).toBe(0);
      expect(fs.lstatSync(sealFile()).isFile()).toBe(true);
      expect(fs.readFileSync(sealFile(), 'utf8')).toBe(right);
    });
  }
});
