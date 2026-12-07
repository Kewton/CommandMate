/**
 * #4559 PR-3b (redirect 12 (1)): the comparison of the bash fault table's rows with the JS core (`sameAnswer`), and
 * §2's permanent mapping END_WORD_MAP — the acquisition's <lock>-stage failure ends the given-up generation `released`
 * in bash and `withdrawn` in the JS. Pure: no bash and no JS core is run here (the rows that run them are the tables').
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { END_WORD_MAP, REPO, sameAnswer, type Answer } from './lock-bash-fault-rows-4559';

const GIVEN_UP = (word: string): string[] => [`g000000000001 new -> caller ${word}`];
const bashAnswer: Answer = { result: 'not acquired', unknown: 'mkdir-lock EIO', disk: GIVEN_UP('released') };
const jsAnswer: Answer = { result: 'not acquired', unknown: 'mkdir-lock EIO', disk: GIVEN_UP('withdrawn'), thrown: true };

describe('§2 mapping: the given-up generation’s end word (bash released ↔ JS withdrawn)', () => {
  it('the mapping is this one pair, for the two acquisition entries, with both sources at the lines they name', () => {
    expect(END_WORD_MAP).toHaveLength(1);
    const [m] = END_WORD_MAP;
    expect([...m.entries].sort()).toEqual(['lock_acquire', 'lock_acquire_path']);
    expect([m.bash, m.js]).toEqual(['released', 'withdrawn']);
    const vr = fs.readFileSync(path.join(REPO, '.claude/skills/cmate-verify/scripts/verify-run.sh'), 'utf8').split('\n');
    const js = fs.readFileSync(path.join(REPO, 'scripts/orchestrate/machine-lock-sync.mjs'), 'utf8').split('\n');
    expect(vr[3221 - 1]).toMatch(/lock_gen_give_up released/);
    expect(js[1979 - 1]).toMatch(/giveUpGen\('withdrawn'\)/);
  });

  it('matches where the JS threw at an acquisition entry', () => {
    expect(sameAnswer(bashAnswer, jsAnswer, 'lock_acquire')).toBe(true);
    expect(sameAnswer(bashAnswer, jsAnswer, 'lock_acquire_path')).toBe(true);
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
