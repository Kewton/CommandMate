/**
 * #4559 PR-3b (redirect 12 (1)): the comparison of the bash fault table's rows with the JS core (`sameAnswer`), and
 * §2's permanent mapping END_WORD_MAP — the acquisition's <lock>-stage failure ends the given-up generation `released`
 * in bash and `withdrawn` in the JS. Pure: no bash and no JS core is run here (the rows that run them are the tables').
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  BASH_ROW_RULES,
  BASH_SCENARIOS,
  bashRuleOf,
  END_WORD_MAP,
  HOLDING_KEPT,
  judgeBashRow,
  judgeRow,
  jsSpan,
  ownOwnerTmp,
  RELEASE_READ_TRIES,
  REPO,
  resolveAnchor,
  ROW_RULES,
  ruleOf,
  sameAnswer,
  SET_PID_STAGE,
  type Answer,
  type FaultRow,
  type Run,
} from './lock-bash-fault-rows-4559';

const GIVEN_UP = (word: string): string[] => [`g000000000001 new -> caller ${word}`];
const bashAnswer: Answer = { result: 'not acquired', unknown: 'mkdir-lock EIO', disk: GIVEN_UP('released') };
const jsAnswer: Answer = { result: 'not acquired', unknown: 'mkdir-lock EIO', disk: GIVEN_UP('withdrawn'), thrown: true };

describe('§2 mapping: the given-up generation’s end word (bash released ↔ JS withdrawn)', () => {
  it('the mapping is this one pair, for the three acquisition entries, with both sources at the lines they name', () => {
    expect(END_WORD_MAP).toHaveLength(1);
    const [m] = END_WORD_MAP;
    expect([...m.entries].sort()).toEqual(['lock_acquire', 'lock_acquire_path', 'run_lock_acquire']);
    expect([m.bash, m.js]).toEqual(['released', 'withdrawn']);
    // pinned by function and text, not by line (redirect 17 (1))
    expect(m.anchors.bash).toMatchObject({ fn: 'lock_acquire_path', text: 'lock_gen_give_up released' });
    expect(m.anchors.js).toMatchObject({ fn: 'machineLockAcquisition', text: "giveUpGen('withdrawn');" });
    expect('line' in resolveAnchor(m.anchors.bash)).toBe(true);
    expect('line' in resolveAnchor(m.anchors.js)).toBe(true);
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

  it("redirect 23 P2-2: the mapping is the <lock>'s stage only — a generation's point (the row's, or the JS's unknown's) is red", () => {
    const gen = { ...bashAnswer, unknown: 'gen-mkdir EIO' };
    const jgen = { ...jsAnswer, unknown: 'gen-mkdir EIO' };
    expect(sameAnswer(gen, jgen, 'lock_acquire')).toBe(false);
    expect(sameAnswer(bashAnswer, jsAnswer, 'lock_acquire', 'holder-read')).toBe(false);
    expect(sameAnswer(bashAnswer, jsAnswer, 'lock_acquire', 'mkdir-lock')).toBe(true);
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
      'bash-only product_lock_release pid',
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
    expect(ruleOf(row('product_lock_acquire', 'pid'))).toBeUndefined();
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

describe("the bash rows' own readings (redirect 16: R2 … R10)", () => {
  const vr = fs.readFileSync(path.join(REPO, '.claude/skills/cmate-verify/scripts/verify-run.sh'), 'utf8');
  const design = fs.readFileSync(path.join(REPO, 'docs/design/verify-lock-holder-group-4288.md'), 'utf8');
  const row = (entry: string, point: string, code = 'EIO'): FaultRow => ({ entry, point, k: 1, code });
  const run = (o: Partial<Run>): Run => ({ result: '', unknown: null, disk: [], reach: new Map(), err: '', tmpLeft: [], tmpNew: [], token: '', ...o });

  it('each rule is for entries without a JS pair, with its reason and sources; no field is left unasked', () => {
    for (const x of BASH_ROW_RULES) {
      expect(x.why.length > 0 && x.sources.length > 0).toBe(true);
      for (const e of x.entries) expect(BASH_SCENARIOS[e]?.js).toBeUndefined();
      if (x.kind === 'form') expect(typeof x.form).toBe('function');
      if (x.kind === 'as-core') expect(BASH_SCENARIOS[x.core ?? '']?.js).toBeDefined();
      // the product's words are its own answers, one per core answer (lib.sh), never a wildcard
      for (const [k, v] of Object.entries(x.words ?? {})) expect(k.length > 0 && v.length > 0 && v !== '*').toBe(true);
    }
    // a point not listed is not read by a rule
    expect(bashRuleOf({ entry: 'lock_take_ticket', point: 'pid' })).toBeUndefined();
    expect(bashRuleOf({ entry: 'lock_cleanup_on_exit', point: 'release-owner' })).toBeUndefined();
  });

  it('the design rows and the source lines the rules name are there', () => {
    for (const p of [
      'gen-tmp-unlink',
      'gen-tmp-list',
      'owner-unlink',
      'rename-aside',
      'recover-owner',
      'group',
      'handoff-ack',
      'handoff-read',
      'handoff-group',
      'handoff-token',
      'handoff-publish',
      'handoff-verify',
      'handoff-signal',
    ])
      // a row of §2.8's table, or of the table under it of the points outside verify-run.sh (`<point>`（run-lock.sh）; redirect 21)
      expect(design).toMatch(new RegExp(`^\\| \`${p}\`(?:（run-lock\\.sh）)? \\|`, 'm'));
    expect(design).toMatch(/期限の規則は今どおり/);
    const lib = fs.readFileSync(path.join(REPO, 'scripts/agent-health/product/lib.sh'), 'utf8');
    expect(lib).toMatch(/PRODUCT_LOCK_RESULT=acquired/);
    expect(lib).toMatch(/PRODUCT_LOCK_RESULT=refused/);
    expect(vr).toMatch(/LTT_UNKNOWN=\$LTN_CODE/);
    expect(vr).toMatch(/LRG_UNKNOWN="\$lrg_mine \$LOB_CODE"/);
    const daily = fs.readFileSync(path.join(REPO, 'scripts/agent-health/daily.sh'), 'utf8');
    expect(daily).toMatch(/fail_sync "handoff-failed stage=ack"/);
  });

  it("redirect 22: lock_wait_head's poll listing is named or read again to the resolved answer; negative controls", () => {
    const rule = bashRuleOf({ entry: 'lock_wait_head', point: 'list-queue' });
    expect(rule).toMatchObject({ kind: 'read-again', orNamed: true, evidence: 'ENOENT' });
    expect((rule?.anchors ?? []).length).toBeGreaterThan(0);
    const r = { ...row('lock_wait_head', 'list-queue'), k: 2 };
    const res = run({ result: 'rc0', reach: new Map([['list-queue', 3]]) });
    // the heavy table's row: the next poll read it, the wait ended as without the fault
    expect(judgeBashRow(rule!, r, run({ result: 'rc0', reach: new Map([['list-queue', 5]]) }), res)).toBeNull();
    // named (k = 1, the budget ends on it): the naming passes it
    expect(judgeBashRow(rule!, r, run({ result: 'rc1', unknown: 'list-queue EIO', reach: new Map([['list-queue', 1]]) }), res)).toBeNull();
    // redirect 23 P2-1: named, but that same poll became the head (the resolved rc0): red
    expect(judgeBashRow(rule!, r, run({ result: 'rc0', unknown: 'list-queue EIO', reach: new Map([['list-queue', 1]]) }), res)).toMatch(/^read-again \(named\)/);
    // named, not the head, but a holding taken: red
    expect(judgeBashRow(rule!, r, run({ result: 'rc1', unknown: 'list-queue EIO', disk: ['lock none -> caller'], reach: new Map([['list-queue', 1]]) }), res)).toMatch(
      /^read-again \(named\)/,
    );
    // not named and not read again (the unknown dropped): red
    expect(judgeBashRow(rule!, r, run({ result: 'rc0', reach: new Map([['list-queue', 3]]) }), res)).toMatch(/^read-again: /);
    // not named, read again, but another answer: red
    expect(judgeBashRow(rule!, r, run({ result: 'rc1', reach: new Map([['list-queue', 5]]) }), res)).toMatch(/^read-again: /);
    // ENOENT (no queue) is the resolved reading: the resolved run, no new read needed — and another answer is red
    expect(judgeBashRow(rule!, { ...r, code: 'ENOENT' }, run({ result: 'rc0', reach: new Map([['list-queue', 3]]) }), res)).toBeNull();
    expect(judgeBashRow(rule!, { ...r, code: 'ENOENT' }, run({ result: 'rc1', reach: new Map([['list-queue', 3]]) }), res)).toMatch(/^read-again: /);
    // the rule is the poll's listing of lock_wait_head only: not the other read-again rows, not lock_take_ticket
    expect(bashRuleOf({ entry: 'lock_drain_group', point: 'group' })?.orNamed).toBeUndefined();
    expect(bashRuleOf({ entry: 'lock_take_ticket', point: 'list-queue' })?.kind).toBe('form');
  });

  it("redirect 22: product_lock_recover_only's listings are the core's (as-core); negative control: an unknown dropped", () => {
    const rule = bashRuleOf({ entry: 'product_lock_recover_only', point: 'list-queue' });
    expect(rule).toMatchObject({ kind: 'as-core', core: 'lock_recover_only' });
    const r = { ...row('product_lock_recover_only', 'list-queue'), k: 2 };
    const core = run({ result: 'removed', disk: ['g<N> D open -> D dead'], reach: new Map([['list-queue', 5]]) });
    // redirect 23 P3: a core run that did not reach the row's k is no reference
    expect(judgeBashRow(rule!, r, run({ result: 'removed', disk: ['g<N> D open -> D dead'] }), { ...core, reach: new Map([['list-queue', 1]]) })).toMatch(/did not reach/);
    expect(judgeBashRow(rule!, r, run({ result: 'removed', disk: ['g<N> D open -> D dead'] }), core)).toBeNull();
    expect(judgeBashRow(rule!, r, run({ result: 'removed', disk: ['g<N> D open -> D dead'] }), { ...core, result: 'not-head', unknown: 'list-queue EIO' })).toMatch(/^as-core /);
  });

  it("run_lock_set_pid's stages are the design rows' (handoff-read is stage token, R9)", () => {
    for (const [point, stage] of Object.entries(SET_PID_STAGE)) {
      const line = design.split('\n').find((l) => l.startsWith(`| \`${point}\` |`) || l.startsWith(`| \`${point}\`（run-lock.sh） |`)) ?? '';
      expect(line).toContain(`stage=${stage.replace(/-unreadable$/, '')}`);
    }
    const f = bashRuleOf({ entry: 'run_lock_set_pid', point: 'handoff-publish' })?.form;
    expect(f?.(run({ result: 'rc1 mv', disk: HOLDING_KEPT }), row('run_lock_set_pid', 'handoff-publish'))).toBe(true);
    // negative controls: another stage, a published owner, rc0
    expect(f?.(run({ result: 'rc1 token', disk: HOLDING_KEPT }), row('run_lock_set_pid', 'handoff-publish'))).toBe(false);
    expect(f?.(run({ result: 'rc1 mv', disk: [] }), row('run_lock_set_pid', 'handoff-publish'))).toBe(false);
    expect(f?.(run({ result: 'rc0', disk: HOLDING_KEPT }), row('run_lock_set_pid', 'handoff-read'))).toBe(false);
  });

  it('forms: negative controls (another errno, another answer, a deleted record)', () => {
    const tt = bashRuleOf({ entry: 'lock_take_ticket', point: 'list-queue' })?.form;
    expect(tt?.(run({ result: 'rc0 unknown EIO' }), row('lock_take_ticket', 'list-queue'))).toBe(true);
    expect(tt?.(run({ result: 'rc0 unknown EACCES' }), row('lock_take_ticket', 'list-queue'))).toBe(false);
    expect(tt?.(run({ result: 'rc0 ticket' }), row('lock_take_ticket', 'list-queue'))).toBe(false);
    const gc = bashRuleOf({ entry: 'lock_collect_garbage', point: 'list-queue' })?.form;
    expect(gc?.(run({ result: '000000000002 unknown EIO' }), row('lock_collect_garbage', 'list-queue'))).toBe(false);
    const og = bashRuleOf({ entry: 'lock_release_own_gone', point: 'gone-owner' })?.form;
    const named = 'verify-run: machine-lock-gone-unreadable /t/locks/x.lock.gone-T-1 EIO';
    expect(og?.(run({ err: named }), row('lock_release_own_gone', 'gone-owner'))).toBe(true);
    expect(og?.(run({ err: `${named}\nverify-run: machine-lock-gone-recovered /t/locks/x.lock.gone-T-1 (…)` }), row('lock_release_own_gone', 'gone-owner'))).toBe(false);
    expect(og?.(run({ err: named.replace('EIO', 'EACCES') }), row('lock_release_own_gone', 'gone-owner'))).toBe(false);
    const rj = bashRuleOf({ entry: 'lock_recover_judged', point: 'recover-owner' })?.form;
    expect(rj?.(run({ result: 'restored' }), row('lock_recover_judged', 'recover-owner'))).toBe(true);
    expect(rj?.(run({ result: 'removed' }), row('lock_recover_judged', 'recover-owner'))).toBe(false);
  });

  it('R2: only the own `.owner-<token>` of a taken lock is the one a row may leave', () => {
    const r = row('lock_acquire', 'owner-unlink');
    expect(ownOwnerTmp(r, run({ result: 'acquired', token: 'T', tmpNew: ['x.lock/.owner-T'] }), 'x.lock')).toBe(true);
    expect(ownOwnerTmp(r, run({ result: 'acquired', token: 'T', tmpNew: ['x.lock/.owner-U'] }), 'x.lock')).toBe(false);
    expect(ownOwnerTmp(r, run({ result: 'acquired', token: 'T', tmpNew: ['x.lock/.owner-T', 'x.lock/.undo-T'] }), 'x.lock')).toBe(false);
    expect(ownOwnerTmp(r, run({ result: 'not acquired', token: 'T', tmpNew: ['x.lock/.owner-T'] }), 'x.lock')).toBe(false);
    expect(ownOwnerTmp(row('lock_acquire', 'gen-tmp-unlink'), run({ result: 'acquired', token: 'T', tmpNew: ['x.lock/.owner-T'] }), 'x.lock')).toBe(false);
    for (const e of ['lock_acquire', 'lock_acquire_path', 'run_lock_acquire', 'product_lock_acquire']) expect(BASH_SCENARIOS[e].release).toBeTruthy();
  });

  it("R8: product_lock_release's pid — needs-head, the holding kept, the text fixed", () => {
    const r = row('product_lock_release', 'pid');
    const err = 'verify-run: machine-lock-release-needs-head /t/locks/supervisor.lock (recorded pid 1 is not this shell; release as the head)';
    expect(judgeRow(r, { result: 'needs-head', unknown: null, disk: HOLDING_KEPT, err }, null).ok).toBe(true);
    expect(judgeRow(r, { result: 'needs-head', unknown: null, disk: HOLDING_KEPT, err: '' }, null).ok).toBe(false);
    expect(judgeRow(r, { result: 'released', unknown: null, disk: HOLDING_KEPT, err }, null).ok).toBe(false);
  });
});

describe('the sources the rows rest on are pinned by function and text (redirect 17 (1))', () => {
  it('every anchor of the mapping and the rules is one line of its function', () => {
    const all = [...END_WORD_MAP.flatMap((m) => [m.anchors.bash, m.anchors.js]), ...ROW_RULES.flatMap((r) => r.anchors ?? []), ...BASH_ROW_RULES.flatMap((r) => r.anchors ?? [])];
    expect(all.length).toBeGreaterThan(10);
    for (const r of ROW_RULES) if (r.kind !== 'reread' || r.entry === 'lock_release') expect((r.anchors ?? []).length, `${r.kind} ${r.entry}`).toBeGreaterThan(0);
    for (const a of all) expect(resolveAnchor(a), JSON.stringify(a)).toHaveProperty('line');
  });

  it('negative controls: a text not in the function, a function not there, a text twice without its `near`', () => {
    const vr = '.claude/skills/cmate-verify/scripts/verify-run.sh';
    expect(resolveAnchor({ file: vr, fn: 'lock_release_own_gone', text: 'lock_gen_give_up released' })).toHaveProperty('error');
    expect(resolveAnchor({ file: vr, fn: 'no_such_function', text: 'lock_gen_give_up released' })).toHaveProperty('error');
    expect(resolveAnchor({ file: 'scripts/orchestrate/machine-lock-sync.mjs', fn: 'machineLockAcquisition', text: "giveUpGen('withdrawn');" })).toHaveProperty('error');
    expect(resolveAnchor({ file: vr, fn: 'lock_acquire_path', text: 'lock_gen_give_up released', near: 'no such text' })).toHaveProperty('error');
  });
});
