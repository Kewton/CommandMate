/**
 * #4559 PR-3b (redirect 12 (1)): the comparison of the bash fault table's rows with the JS core (`sameAnswer`), and
 * §2's permanent mapping END_WORD_MAP — the acquisition's <lock>-stage failure ends the given-up generation `released`
 * in bash and `withdrawn` in the JS. Pure: no bash and no JS core is run here (the rows that run them are the tables').
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { END_WORD_MAP, HOLDING_KEPT, judgeRow, jsSpan, RELEASE_READ_TRIES, REPO, ROW_RULES, ruleOf, sameAnswer, type Answer } from './lock-bash-fault-rows-4559';

const GIVEN_UP = (word: string): string[] => [`g000000000001 new -> caller ${word}`];
const bashAnswer: Answer = { result: 'not acquired', unknown: 'mkdir-lock EIO', disk: GIVEN_UP('released') };
const jsAnswer: Answer = { result: 'not acquired', unknown: 'mkdir-lock EIO', disk: GIVEN_UP('withdrawn'), thrown: true };

describe('§2 mapping: the given-up generation’s end word (bash released ↔ JS withdrawn)', () => {
  it('the mapping is this one pair, for the two acquisition entries, with both sources at the lines they name', () => {
    expect(END_WORD_MAP).toHaveLength(1);
    const [m] = END_WORD_MAP;
    expect([...m.entries].sort()).toEqual(['lock_acquire', 'lock_acquire_path', 'run_lock_acquire']);
    expect([m.bash, m.js]).toEqual(['released', 'withdrawn']);
    const vr = fs.readFileSync(path.join(REPO, '.claude/skills/cmate-verify/scripts/verify-run.sh'), 'utf8').split('\n');
    const js = fs.readFileSync(path.join(REPO, 'scripts/orchestrate/machine-lock-sync.mjs'), 'utf8').split('\n');
    expect(vr[3232 - 1]).toMatch(/lock_gen_give_up released/);
    expect(js[1979 - 1]).toMatch(/giveUpGen\('withdrawn'\)/);
  });

  it('matches where the JS threw at an acquisition entry', () => {
    expect(sameAnswer(bashAnswer, jsAnswer, 'lock_acquire')).toBe(true);
    expect(sameAnswer(bashAnswer, jsAnswer, 'lock_acquire_path')).toBe(true);
    expect(sameAnswer(bashAnswer, jsAnswer, 'run_lock_acquire')).toBe(true);
  });

  it('negative controls: any other row whose end words differ is red', () => {
    // another entry
    expect(sameAnswer(bashAnswer, jsAnswer, 'lock_recover_only')).toBe(false);
    // no entry given
    expect(sameAnswer(bashAnswer, jsAnswer)).toBe(false);
    // the JS did not throw (the end word is not #4288's form)
    expect(sameAnswer(bashAnswer, { ...jsAnswer, thrown: false }, 'lock_acquire')).toBe(false);
    // the other direction: bash withdrawn, JS released
    expect(sameAnswer({ ...bashAnswer, disk: GIVEN_UP('withdrawn') }, { ...jsAnswer, disk: GIVEN_UP('released') }, 'lock_acquire')).toBe(false);
    // another word on the JS side
    expect(sameAnswer(bashAnswer, { ...jsAnswer, disk: GIVEN_UP('dead') }, 'lock_acquire')).toBe(false);
    // a generation that is not the caller's new one (a holder's): never read through the mapping
    expect(sameAnswer({ ...bashAnswer, disk: ['g000000000001 D open -> D released'] }, { ...jsAnswer, disk: ['g000000000001 D open -> D withdrawn'] }, 'lock_acquire')).toBe(false);
  });

  it('negative control: the mapping does not hide another difference (the unknown named)', () => {
    expect(sameAnswer(bashAnswer, { ...jsAnswer, unknown: 'owner-create EIO' }, 'lock_acquire')).toBe(false);
  });
});

describe('the rows read by a rule of their own (redirect 14: D-2 … D-5)', () => {
  const row = (entry: string, point: string, code = 'EIO') => ({ entry, point, k: 1, code });

  it('each rule is for its entry and its points only', () => {
    expect(ROW_RULES.map((r) => `${r.kind} ${r.entry} ${[...r.points].join(',')}`).sort()).toEqual([
      'bash-only lock_release_held pid',
      'bash-only run_lock_release pid',
      'form-4288 run_lock_acquire owner-pid',
      'reread lock_release release-owner',
      'reread lock_release_held release-owner',
      'unnamed-4795 run_lock_release end-link,end-tmp,gen-tmp-mkdir,holder-read,release-owner',
    ]);
    // #4795's rows are cut by the cause: every point carries the way it is reached
    for (const r of ROW_RULES.filter((x) => x.kind === 'unnamed-4795')) expect(Object.keys(r.reached ?? {}).sort()).toEqual([...r.points].sort());
    for (const r of ROW_RULES) expect(r.why.length > 0 && r.sources.length > 0).toBe(true);
    // the same point at another entry is not read by the rule
    expect(ruleOf(row('lock_acquire', 'owner-pid'))).toBeUndefined();
    expect(ruleOf(row('lock_release', 'holder-read'))).toBeUndefined();
    expect(ruleOf(row('product_lock_release', 'pid'))).toBeUndefined();
    expect(ruleOf(row('lock_release_as_head', 'release-owner'))).toBeUndefined();
  });

  it('REREAD: the JS is injected at every read of the judgement (RELEASE_READ_TRIES, read from the source)', () => {
    expect(RELEASE_READ_TRIES).toBe(3);
    expect(jsSpan(row('lock_release', 'release-owner'))).toBe(RELEASE_READ_TRIES);
    expect(jsSpan(row('lock_release', 'holder-read'))).toBe(1);
    // D-7: #4795's release-owner row is injected at every read too; its other points once
    expect(jsSpan(row('run_lock_release', 'release-owner'))).toBe(RELEASE_READ_TRIES);
    expect(jsSpan(row('run_lock_release', 'end-link'))).toBe(1);
  });

  const deferred: Answer = { result: 'deferred', unknown: 'end-link EIO', disk: HOLDING_KEPT };
  it('#4795: the TS names nothing — matches; negative controls: the TS names it, or the answer or the disk differs', () => {
    const r = row('run_lock_release', 'end-link');
    expect(judgeRow(r, deferred, { ...deferred, unknown: null }).ok).toBe(true);
    expect(judgeRow(r, deferred, deferred).ok).toBe(false);
    expect(judgeRow(r, deferred, { ...deferred, unknown: null, result: 'released' }).ok).toBe(false);
    expect(judgeRow(r, deferred, { ...deferred, unknown: null, disk: [] }).ok).toBe(false);
    // bash must name it
    expect(judgeRow(r, { ...deferred, unknown: null }, { ...deferred, unknown: null }).ok).toBe(true);
    expect(judgeRow(r, { ...deferred, unknown: 'holder-read EIO' }, { ...deferred, unknown: null }).ok).toBe(false);
  });

  const refused: Answer = { result: 'not acquired', unknown: 'owner-pid EIO', disk: [] };
  it("#4288's form at owner-pid — matches; negative controls: another text, a disk change, taken", () => {
    const r = row('run_lock_acquire', 'owner-pid');
    const ts: Answer = { result: 'not acquired', unknown: null, disk: [], text: 'run-lock: pid 123 is not this process (456): the record' };
    expect(judgeRow(r, refused, ts).ok).toBe(true);
    expect(judgeRow(r, refused, { ...ts, text: 'something else' }).ok).toBe(false);
    expect(judgeRow(r, refused, { ...ts, disk: ['lock none -> caller'] }).ok).toBe(false);
    expect(judgeRow(r, { ...refused, result: 'acquired' }, { ...ts, result: 'acquired' }).ok).toBe(false);
  });

  it('bash-only (kill -0 of $$): the holding is kept; negative control: released or taken out', () => {
    const r = row('lock_release_held', 'pid');
    expect(judgeRow(r, { result: 'needs-head', unknown: null, disk: HOLDING_KEPT }, null).ok).toBe(true);
    expect(judgeRow(r, { result: 'released', unknown: null, disk: ['g000000000001 new -> caller released'] }, null).ok).toBe(false);
  });

  it("bash-only through run_lock_release (D-6): released, the <lock> gone, the generation ended `dead` (D5's word); negative controls", () => {
    const r = row('run_lock_release', 'pid');
    expect(judgeRow(r, { result: 'released', unknown: null, disk: ['g000000000001 new -> caller dead'] }, null).ok).toBe(true);
    // another end word is red: the word is fixed, never left open
    expect(judgeRow(r, { result: 'released', unknown: null, disk: ['g000000000001 new -> caller released'] }, null).ok).toBe(false);
    // the holding kept, or another answer, is red
    expect(judgeRow(r, { result: 'needs-head', unknown: null, disk: HOLDING_KEPT }, null).ok).toBe(false);
    expect(judgeRow(r, { result: 'kept', unknown: null, disk: ['g000000000001 new -> caller dead'] }, null).ok).toBe(false);
  });
});
