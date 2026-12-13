/**
 * #4559 PR-3b (redirect 12 (1)): the comparison of the bash fault table's rows with the JS core (`sameAnswer`), and
 * §2's permanent mapping END_WORD_MAP — the acquisition's <lock>-stage failure ends the given-up generation `released`
 * in bash and `withdrawn` in the JS. Mostly pure: the bash-only rules' disks are read from the scene's runs (redirect 25 (1):
 * the scene stopped at fault_on, the run without a fault) — the rows themselves run in the tables.
 */
import { describe, expect, it, vi } from 'vitest';
import { REAL_SHELL_TEST_TIMEOUT_MS } from '../../helpers/real-shell-budget';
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
  ANSWER_ENTRIES,
  ANSWER_TABLE,
  unknownIs,
  extrasOf,
  preRun,
  answerDisk,
  judgeByTable,
  runRow,
  ruleId,
  withoutRule,
  answerRowOf,
  STDERR_NAMING,
  stderrNamingFails,
  withOwnFields,
  type AnswerRow,
  resolvedRun,
  summaryOf,
  alterLine,
  componentOf,
  judge,
  mutants,
  setDiskCatalogue,
  valueClass,
  type Answer,
  type FaultRow,
  type Run,
} from './lock-bash-fault-rows-4559';

vi.setConfig({ testTimeout: REAL_SHELL_TEST_TIMEOUT_MS });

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
    // bash must name it (redirect 24 C7: an unnamed bash is not passed by the JS's silence)
    expect(judgeRow(r, { ...deferred, unknown: null }, { ...deferred, unknown: null }).ok).toBe(false);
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
    // redirect 25 (1): the holding kept is the scene's disk at fault_on (the whole observed state), not two summary lines
    const kept = preRun('lock_release_held').disk;
    expect(summaryOf(kept)).toEqual(HOLDING_KEPT);
    expect(judgeRow(r, { result: 'needs-head', unknown: null, disk: kept }, null).ok).toBe(true);
    expect(judgeRow(r, { result: 'needs-head', unknown: null, disk: HOLDING_KEPT }, null).ok).toBe(false);
    expect(judgeRow(r, { result: 'released', unknown: null, disk: ['g000000000001 new -> caller released'] }, null).ok).toBe(false);
  });

  it("bash-only through run_lock_release (D-6): released, the <lock> gone, the generation ended `dead` (D5's word); negative controls", () => {
    const r = row('run_lock_release', 'pid');
    // redirect 25 (1): the summary fixed, every other observed line as the resolved release's
    // redirect 26 T7: and the ticket D5 took as the head, retired done
    const ticket = ['#done: none -> true', '#doneAt: none -> <t>', '#token: none -> caller', ': none -> file'].map((x) => `locks/<name>.queue/000000000002${x}`);
    const dead = ['g000000000001 new -> caller dead', ...extrasOf(resolvedRun('run_lock_release').disk), ...ticket].sort();
    expect(judgeRow(r, { result: 'released', unknown: null, disk: dead }, null).ok).toBe(true);
    expect(judgeRow(r, { result: 'released', unknown: null, disk: dead.filter((d) => !d.includes('#done:')) }, null).ok).toBe(false);
    // another end word is red: the word is fixed, never left open
    expect(judgeRow(r, { result: 'released', unknown: null, disk: dead.map((d) => d.replace(/ dead$/, ' released')) }, null).ok).toBe(false);
    // the holding kept, or another answer, is red
    expect(judgeRow(r, { result: 'needs-head', unknown: null, disk: preRun('run_lock_release').disk }, null).ok).toBe(false);
    expect(judgeRow(r, { result: 'kept', unknown: null, disk: dead }, null).ok).toBe(false);
    // a ticket left (another observed line) is red
    expect(judgeRow(r, { result: 'released', unknown: null, disk: [...dead, 'locks/<name>.queue/000000000009#token: none -> caller'].sort() }, null).ok).toBe(false);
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
      if (x.kind === 'as-core') expect(BASH_SCENARIOS[x.core ?? '']?.js).toBeDefined();
      // the product's words are its own answers, one per core answer (lib.sh), never a wildcard
      for (const [k, v] of Object.entries(x.words ?? {})) expect(k.length > 0 && v.length > 0 && v !== '*').toBe(true);
    }
    // a point not listed is not read by a rule
    expect(bashRuleOf({ entry: 'lock_take_ticket', point: 'pid' })).toBeUndefined();
    expect(bashRuleOf({ entry: 'lock_drain_group', point: 'release-owner' })).toBeUndefined();
    // redirect 24 C1 (a): an as-core entry reads every point as its core's
    expect(bashRuleOf({ entry: 'lock_cleanup_on_exit', point: 'release-owner' })).toMatchObject({ kind: 'as-core', core: 'lock_release', shift: { 'release-owner': 1 } });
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
    // redirect 27 (2): lock_take_ticket's rows are the answer table's (its form rule could not change a verdict)
    expect(bashRuleOf({ entry: 'lock_take_ticket', point: 'list-queue' })).toBeUndefined();
    expect(answerRowOf(row('lock_take_ticket', 'list-queue'))).toBeDefined();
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
    // redirect 27 (2): the stages are the answer table's rows (the form rules are gone); negative controls by the table
    const pre = preRun('run_lock_set_pid').disk;
    const res = resolvedRun('run_lock_set_pid');
    const pub = row('run_lock_set_pid', 'handoff-publish');
    const pubDisk = answerDisk(answerRowOf(pub)!, 'run_lock_set_pid', res.disk);
    expect(judgeByTable(pub, run({ result: 'rc1 mv', disk: pubDisk }), res)).toBeNull();
    expect(judgeByTable(pub, run({ result: 'rc1 token', disk: pubDisk }), res)).toMatch(/^answer table/);
    expect(judgeByTable(row('run_lock_set_pid', 'handoff-read'), run({ result: 'rc0', disk: pre }), res)).toMatch(/^answer table/);
  });

  it('the answer table where the forms were: negative controls (another errno, another answer, a deleted record)', () => {
    const tr = row('lock_take_ticket', 'list-queue');
    const tres = resolvedRun('lock_take_ticket');
    const tpre = preRun('lock_take_ticket').disk;
    expect(judgeByTable(tr, run({ result: 'rc0 unknown EIO', disk: tpre }), tres)).toBeNull();
    expect(judgeByTable(tr, run({ result: 'rc0 unknown EACCES', disk: tpre }), tres)).toMatch(/^answer table/);
    expect(judgeByTable(tr, run({ result: 'rc0 ticket', disk: tpre }), tres)).toMatch(/^answer table/);
    const og = row('lock_release_own_gone', 'gone-owner');
    const ores = resolvedRun('lock_release_own_gone');
    const opre = preRun('lock_release_own_gone').disk;
    const named = 'verify-run: machine-lock-gone-unreadable /t/locks/x.lock.gone-T-1 EIO';
    expect(judgeByTable(og, run({ result: 'done', err: named, disk: opre }), ores)).toBeNull();
    expect(judgeByTable(og, run({ result: 'done', err: named.replace('EIO', 'EACCES'), disk: opre }), ores)).toMatch(/^answer table/);
    // the record deleted (the resolved disk) is red
    expect(judgeByTable(og, run({ result: 'done', err: named, disk: ores.disk }), ores)).toMatch(/^answer table/);
    const rj = row('lock_recover_judged', 'recover-owner');
    const rres = resolvedRun('lock_recover_judged');
    const rDisk = answerDisk(answerRowOf(rj)!, 'lock_recover_judged', rres.disk);
    expect(judgeByTable(rj, run({ result: answerRowOf(rj)!.result, disk: rDisk }), rres)).toBeNull();
    expect(judgeByTable(rj, run({ result: 'removed', disk: rDisk }), rres)).toMatch(/^answer table/);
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

  it("R8: product_lock_release's pid is lock_release_held's (as-core): needs-head, the holding kept, the text said", () => {
    // redirect 27 (2): its own bash-only rule could not change a verdict (the core's row reads the same) — taken out
    const r = row('product_lock_release', 'pid');
    expect(ruleOf(r)).toBeUndefined();
    expect(bashRuleOf(r)).toMatchObject({ kind: 'as-core', core: 'lock_release_held' });
    const x = runRow(r);
    expect(x.failures).toEqual([]);
    expect(x.run.result).toBe('needs-head');
    expect(x.run.disk).toEqual(preRun('product_lock_release').disk);
    expect(x.run.err).toMatch(/machine-lock-release-needs-head \S+\/supervisor\.lock \(recorded pid \d+ is not this shell; release as the head\)/);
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

/** Every `docs/….md:N(・:M)*` the source cites, as [file, line]. */
const citesOf = (src: string): Array<[string, number]> =>
  [...src.matchAll(/(docs\/[\w/.-]+\.md):(\d+)((?:・:\d+)*)/g)].flatMap((m) => [m[2], ...m[3].split('・:').filter(Boolean)].map((n): [string, number] => [m[1], Number(n)]));

describe('redirect 27 (3): the citation parser reads every file; negative controls', () => {
  it('two files, several lines; a row of another point is not its own', () => {
    expect(citesOf('docs/design/a.md:1・:2 and docs/design/b-4370.md:211 (x)')).toEqual([
      ['docs/design/a.md', 1],
      ['docs/design/a.md', 2],
      ['docs/design/b-4370.md', 211],
    ]);
    expect(citesOf('code: no design line')).toEqual([]);
  });
});

describe('redirect 24: C1 (a) as-core on every point, C1 (b) the answer table, C7', () => {
  const run = (o: Partial<Run>): Run => ({ result: '', unknown: null, disk: [], reach: new Map(), err: '', tmpLeft: [], tmpNew: [], token: '', ...o });
  const row = (entry: string, point: string, code = 'EIO', k = 1): FaultRow => ({ entry, point, k, code });

  it('C1 (a): the five entries are their cores on every point, each with the JS-diff source and an anchor', () => {
    const all = BASH_ROW_RULES.filter((x) => x.allPoints);
    expect(Object.fromEntries(all.flatMap((x) => x.entries.map((e) => [e, `${x.kind} ${x.core}`])))).toEqual({
      product_lock_acquire: 'as-core lock_acquire_path',
      product_lock_recover_only: 'as-core lock_recover_only',
      product_lock_release: 'as-core lock_release_held',
      lock_cleanup_on_exit: 'as-core lock_release',
      lock_process_undrained: 'as-core lock_release',
    });
    for (const x of all) {
      expect(x.why).toContain('写し元の核は JS との差分の表で確かめ済み');
      expect(x.anchors?.length).toBeGreaterThan(0);
      expect(BASH_SCENARIOS[x.core ?? '']?.js).toBeDefined();
    }
    // no other rule reads a point of theirs
    for (const x of BASH_ROW_RULES.filter((y) => !y.allPoints)) for (const e of x.entries) expect(all.some((y) => y.entries.includes(e))).toBe(false);
  });

  it('C1 (b), redirect 25 P3: every table row cites the claim — its word in each cited design line, or in the code line it cites', () => {
    expect([...ANSWER_ENTRIES].sort()).toEqual(
      [
        'lock_child_wait',
        'lock_collect_garbage',
        'lock_reclaim_gone',
        'lock_recover_judged',
        'lock_release_own_gone',
        'lock_take_ticket',
        'lock_ticket_retirable',
        'run_lock_set_pid',
      ].sort(),
    );
    const lines = (f: string): string[] => fs.readFileSync(path.join(REPO, f), 'utf8').split('\n');
    for (const a of ANSWER_TABLE) {
      for (const e of a.entries) expect(ANSWER_ENTRIES.has(e) || e === 'lock_cleanup_on_exit').toBe(true);
      // one of the two, never neither
      expect(Boolean(a.claims) !== Boolean(a.anchors), a.source).toBe(true);
      if (a.anchors) {
        expect(a.source.startsWith('code: '), a.source).toBe(true);
        for (const x of a.anchors) {
          expect(resolveAnchor(x), `${a.source}: ${x.text}`).not.toHaveProperty('error');
          expect(x.text, a.source).toContain(x.claim);
        }
        continue;
      }
      // redirect 27 (3): every cited line, in every file the source names, is parsed
      const cites = citesOf(a.source);
      expect(cites.length, a.source).toBeGreaterThan(0);
      expect(a.claims!.length, a.source).toBe(cites.length);
      const own = new Set<string>();
      cites.forEach(([f, n], i) => {
        const l = lines(f)[n - 1] ?? '';
        // the row of one of the row's own points (`| \`<point>\``), with the claim
        const pt = a.points.find((p) => l.startsWith(`| \`${p}\` |`) || l.startsWith(`| \`${p}\`（`));
        expect(pt, `${a.source} ${f}:${n} is not a row of ${a.points.join(',')}`).toBeDefined();
        own.add(pt!);
        expect(l, `${a.source} line ${n}`).toContain(a.claims![i]);
      });
      // and every point of the row has its own row cited
      expect([...own].sort(), a.source).toEqual([...a.points].sort());
    }
    // no two rows answer the same (entry, point, k, value class)
    const keys = ANSWER_TABLE.flatMap((a) => a.entries.flatMap((e) => a.points.flatMap((pt) => a.cls.map((c) => `${e} ${pt} ${a.k ?? '*'} ${c}`))));
    expect(new Set(keys).size).toBe(keys.length);
    // review B2: handoff-group is a ps -o pgid= read — no gone / alive class (they could never match)
    expect(ANSWER_TABLE.filter((a) => a.points.includes('handoff-group')).flatMap((a) => a.cls)).toEqual(['unknown']);
    // redirect 27 (3): an observer with no absent answer reads ENOENT as an unknown (lock_obs_mkdir, lock_obs_pgid)
    expect(valueClass('handoff-group', 'ENOENT')).toBe('unknown');
    expect(valueClass('handoff-signal', 'ENOENT')).toBe('unknown');
    expect(valueClass('list-queue', 'ENOENT')).toBe('absent');
  });

  it('C1 (b): the value classes are read from the observers (kill -0 points), not listed', () => {
    expect(valueClass('pid', 'ESRCH')).toBe('gone');
    expect(valueClass('pid', 'EPERM')).toBe('alive');
    expect(valueClass('reclaim-owner', 'ESRCH')).toBe('unknown');
    expect(valueClass('handoff-group', 'ESRCH')).toBe('unknown');
    expect(valueClass('list-queue', 'ENOENT')).toBe('absent');
    expect(valueClass('handoff-ack', 'EEXIST')).toBe('exists');
    // an exclusive create's EEXIST (its design row: 排他作成) is the create failing — an unknown; end-link's is the end found
    expect(valueClass('end-tmp', 'EEXIST')).toBe('unknown');
    expect(valueClass('handoff-gen-tmp', 'EEXIST')).toBe('unknown');
    expect(valueClass('end-link', 'EEXIST')).toBe('exists');
  });

  it('redirect 25 P3: no default reading — a row of an entry with no pair, no rule and no table row is red', () => {
    const v = judge(row('no_such_entry', 'pid'), run({ result: 'x' }), { js: null, res: run({ result: 'x' }) });
    expect(v.failures.map((f) => f.detail).join()).toMatch(/^no rule/);
  });

  it('C7: #4795 and #4288 rows check the point and the errno; negative controls', () => {
    expect(unknownIs('end-link EIO', row('run_lock_release', 'end-link'))).toBe(true);
    expect(unknownIs('end-link EINVAL', row('run_lock_release', 'end-link'))).toBe(false);
    expect(unknownIs(null, row('run_lock_release', 'end-link'))).toBe(false);
    expect(unknownIs('release-owner EUNKNOWN', row('run_lock_release', 'release-owner', 'EAGAIN'))).toBe(true);
    const d: Answer = { result: 'deferred', unknown: 'end-link EINVAL', disk: HOLDING_KEPT };
    expect(judgeRow(row('run_lock_release', 'end-link'), d, { ...d, unknown: null }).ok).toBe(false);
    expect(judgeRow(row('run_lock_release', 'end-link'), { ...d, unknown: 'end-link EIO' }, { ...d, unknown: null }).ok).toBe(true);
    // a resolved value (ENOENT) named by nothing is compared as any row; named, it must be its point and errno
    const rel: Answer = { result: 'released', unknown: null, disk: ['g000000000001 new -> caller released'] };
    expect(judgeRow(row('run_lock_release', 'holder-read', 'ENOENT'), rel, rel).ok).toBe(true);
    expect(judgeRow(row('run_lock_release', 'holder-read', 'ENOENT'), { ...rel, unknown: 'holder-read EIO' }, rel).ok).toBe(false);
    expect(judgeRow(row('run_lock_release', 'holder-read', 'ENOENT'), { ...rel, result: 'deferred' }, rel).ok).toBe(false);
    const f: Answer = { result: 'not acquired', unknown: 'owner-pid EINVAL', disk: [] };
    expect(judgeRow(row('run_lock_acquire', 'owner-pid'), f, { ...f, text: 'pid 1 is not this process' }).ok).toBe(false);
  });
});

describe('redirect 25: the wrong answers per component, orNamed in three, the trap read by its disk', () => {
  const run = (o: Partial<Run>): Run => ({ result: '', unknown: null, disk: [], reach: new Map(), err: '', tmpLeft: [], tmpNew: [], token: '', ...o });
  const row = (entry: string, point: string, code = 'EIO', k = 1): FaultRow => ({ entry, point, k, code });

  it('(2) every component of the observation gets wrong answers: each line taken away and changed, each catalogued one added', () => {
    const lines = [
      'g000000000001 new -> caller open',
      'lock none -> caller',
      'aside [D] -> []',
      'locks/<name>.queue/000000000001#done: none -> true',
      'locks/<name>.lock/owner#label: none -> t',
      'locks/go: none -> dir',
    ];
    const cat = new Map([...lines.map((l) => [componentOf(l), l] as const), ['locks/ack', 'locks/ack: none -> dir']]);
    setDiskCatalogue(cat);
    try {
      const b = run({ result: 'rc0', disk: lines });
      const kinds = mutants(row('lock_child_wait', 'handoff-ack'), b, { js: null, res: run({ result: 'rc0' }) }).map((m) => m.kind);
      for (const l of lines) {
        const c = componentOf(l);
        expect(kinds).toContain(`disk-:${c}`);
        expect(kinds).toContain(`disk~:${c}`);
        expect(alterLine(l)).not.toBe(l);
        expect(componentOf(alterLine(l))).toBe(c);
      }
      // the component the row does not have is added
      expect(kinds).toContain('disk+:locks/ack');
      // redirect 29 (1): and a dot entry there before the run, removed (the catalogue has no line of the dot class)
      expect(kinds.filter((k) => k.startsWith('disk+:'))).toEqual(['disk+:locks/ack', 'disk+:dot']);
      // the components are the path's key, the generation and ticket numbers taken out
      expect(componentOf('locks/<name>.queue/000000000007#done: none -> true')).toBe('locks/<name>.queue/<N>#done');
    } finally {
      setDiskCatalogue(null);
    }
  });

  it('(2) the naming wrong answers are made where an entry names the errno without the point (review B2 Q2)', () => {
    setDiskCatalogue(new Map());
    try {
      const r = row('lock_take_ticket', 'list-queue');
      const b = run({ result: 'rc0 unknown EIO' });
      const ms = mutants(r, b, { js: null, res: run({ result: 'rc0 ticket' }) });
      const un = ms.find((m) => m.kind === 'unnamed');
      const er = ms.find((m) => m.kind === 'errno');
      expect(un?.run.result).toBe('rc0 unknown');
      expect(er?.run.result).toBe('rc0 unknown EACCES');
    } finally {
      setDiskCatalogue(null);
    }
  });

  it('(3) orNamed holds all three — named, rc1 (that poll not the head), the disk by k; negative controls: rc1 blocked, a ticket left', () => {
    const rule = bashRuleOf({ entry: 'lock_wait_head', point: 'list-queue' })!;
    expect(rule).toMatchObject({ kind: 'read-again', orNamed: true, namedResult: 'rc1', namedPreK: [1] });
    // redirect 26 T5: k = 1 (inside lock_take_ticket, before the link) took no ticket — the scene's disk
    const r1 = row('lock_wait_head', 'list-queue', 'EIO', 1);
    const res1 = run({ result: 'rc0', disk: ['locks/<name>.queue/000000000001#done: none -> true'] });
    const pre = preRun('lock_wait_head').disk;
    expect(judgeBashRow(rule, r1, run({ result: 'rc1', unknown: 'list-queue EIO', disk: pre }), res1)).toBeNull();
    expect(judgeBashRow(rule, r1, run({ result: 'rc1', unknown: 'list-queue EIO', disk: res1.disk }), res1)).toMatch(/^read-again \(named\)/);
    // a later k: the ticket taken, withdrawn done (the resolved disk)
    const r = row('lock_wait_head', 'list-queue', 'EIO', 3);
    const res = run({ result: 'rc0', disk: ['locks/<name>.queue/000000000001#done: none -> true'] });
    const b = run({ result: 'rc1', unknown: 'list-queue EIO', disk: res.disk });
    expect(judgeBashRow(rule, r, b, res)).toBeNull();
    expect(judgeBashRow(rule, r, { ...b, result: 'rc1 blocked' }, res)).toMatch(/^read-again \(named\)/);
    expect(judgeBashRow(rule, r, { ...b, result: 'rc0' }, res)).toMatch(/^read-again \(named\)/);
    expect(judgeBashRow(rule, r, { ...b, disk: [...res.disk, 'locks/<name>.queue/000000000002#token: none -> caller'] }, res)).toMatch(/^read-again \(named\)/);
    expect(judgeBashRow(rule, r, { ...b, disk: [] }, res)).toMatch(/^read-again \(named\)/);
  });

  it('redirect 26 T2: an unknown named on stderr only is judged by its line (the word and the errno); negative controls', () => {
    const r = row('lock_release_held', 'release-list', 'EIO');
    const reach = new Map([['release-list', 1]]);
    const b = run({ result: 'released', reach, err: 'verify-run: machine-lock-gone-unreadable /t/locks EIO\n' });
    expect(stderrNamingFails(r, b)).toBeNull();
    expect(stderrNamingFails(r, { ...b, err: '' })).toMatch(/^stderr naming/);
    expect(stderrNamingFails(r, { ...b, err: 'verify-run: machine-lock-gone-unreadable /t/locks EACCES\n' })).toMatch(/^stderr naming/);
    expect(stderrNamingFails(r, { ...b, err: 'verify-run: something else /t/locks EIO\n' })).toMatch(/^stderr naming/);
    // not the unknown class, not reached, or an answer that carries the unknown: not this check's
    expect(stderrNamingFails(row('lock_release_held', 'release-list', 'ENOENT'), { ...b, err: '' })).toBeNull();
    expect(stderrNamingFails(r, { ...b, err: '', reach: new Map() })).toBeNull();
    expect(stderrNamingFails(r, { ...b, err: '', unknown: 'release-list EIO' })).toBeNull();
    expect(stderrNamingFails(r, { ...b, err: '', result: 'rc0 yes unknown /x EIO' })).toBeNull();
    for (const n of STDERR_NAMING) expect(resolveAnchor(n.anchor)).not.toHaveProperty('error');
  });

  it('redirect 26 T1: the naming wrong answers change the point and errno the answer names (not the injected one when another is named)', () => {
    setDiskCatalogue(new Map());
    try {
      const r = row('lock_acquire', 'gen-tmp-mkdir', 'EEXIST');
      const b = run({ result: 'not acquired', unknown: 'gen-owner-tmp ENOENT', err: 'verify-run: machine-lock-unknown point=gen-owner-tmp path=/x errno=ENOENT\n' });
      const ms = mutants(r, b, { js: null, res: run({ result: 'not acquired' }) });
      expect(ms.find((m) => m.kind === 'errno')?.run.unknown).toBe('gen-owner-tmp EACCES');
      expect(ms.find((m) => m.kind === 'errno')?.run.err).toContain('errno=EACCES');
      const un = ms.find((m) => m.kind === 'unnamed')?.run;
      expect(un?.unknown).toBeNull();
      expect(un?.err).toBe('');
    } finally {
      setDiskCatalogue(null);
    }
  });

  it('redirect 26 T6: an owner the entry writes carries its own fields, a tomb none (lock_format_owner); negative controls', () => {
    const rule = bashRuleOf({ entry: 'product_lock_acquire', point: 'gen-owner-tmp' })!;
    const o = 'locks/<name>.gen/g000000000001/owner';
    expect(withOwnFields(rule, [`${o}: none -> file`])).toEqual([`${o}#label: none -> t`, `${o}#lstart: none -> <t>`, `${o}: none -> file`]);
    expect(withOwnFields(rule, [`${o}: none -> file`, `${o}#tomb: none -> 1`])).toEqual([`${o}#tomb: none -> 1`, `${o}: none -> file`]);
    const t = 'locks/<name>.gen.tmp/caller.g000000000001.owner.<n>';
    expect(withOwnFields(rule, [`${t}: none -> file`])).toContain(`${t}#label: none -> t`);
    expect(withOwnFields(bashRuleOf({ entry: 'product_lock_recover_only', point: 'end-link' })!, [`${o}: none -> file`])).toEqual([`${o}: none -> file`]);
  });

  it('redirect 26 (T3, I2): every made disk of the answer table cites its source with the claim; I1: handoff-read absent is stage token', () => {
    const lines = (f: string): string[] => fs.readFileSync(path.join(REPO, f), 'utf8').split('\n');
    const made = ANSWER_TABLE.filter((a) => typeof a.disk === 'object');
    expect(made.length).toBeGreaterThanOrEqual(13);
    for (const a of made) {
      const d = (a.disk as Exclude<AnswerRow['disk'], string>).source;
      if ('line' in d) expect(lines(d.file)[d.line - 1], a.source).toContain(d.claim);
      else {
        expect(resolveAnchor(d), a.source).not.toHaveProperty('error');
        expect(d.text).toContain(d.claim);
      }
    }
    expect(answerRowOf(row('run_lock_set_pid', 'handoff-read', 'ENOENT'))).toMatchObject({ result: 'rc1 token', unknown: 'handoff-read ENOENT', disk: 'pre' });
    // I2: the publish that failed leaves h1 in the generation, the <lock> owner T0's (machine-lock-generation-4559.md:162)
    const pub = answerRowOf(row('run_lock_set_pid', 'handoff-publish'))!;
    const res = ['locks/<name>.gen/g000000000001/owner.h1: none -> file', 'locks/<name>.lock/owner#pid: none -> pid', 'locks/go: none -> dir'];
    expect(answerDisk(pub, 'run_lock_set_pid', res)).toEqual([...preRun('run_lock_set_pid').disk, res[0]].sort());
  });

  it("P3: the trap's answer is read from the core's disk (kept / released), not one word for both; negative controls", () => {
    const rule = bashRuleOf({ entry: 'lock_cleanup_on_exit', point: 'end-link' })!;
    expect(rule.words).toBeUndefined();
    expect(rule.answerByDisk).toEqual({ line: 'lock none -> caller', present: 'kept', absent: 'released' });
    const r = row('lock_cleanup_on_exit', 'end-link');
    const reach = new Map([['end-link', 1]]);
    const kept = run({ result: 'rc1', disk: ['lock none -> caller'], reach });
    const released = run({ result: 'rc1', disk: ['g000000000001 new -> caller open'], reach });
    expect(judgeBashRow(rule, r, run({ result: 'kept', disk: kept.disk }), kept)).toBeNull();
    expect(judgeBashRow(rule, r, run({ result: 'released', disk: kept.disk }), kept)).toMatch(/^as-core/);
    expect(judgeBashRow(rule, r, run({ result: 'released', disk: released.disk }), released)).toBeNull();
    expect(judgeBashRow(rule, r, run({ result: 'kept', disk: released.disk }), released)).toMatch(/^as-core/);
    // redirect 27 (2): the rule takes effect — taken out, the same row is red; another rule taken out changes nothing
    expect(withoutRule(`answerByDisk ${ruleId(rule)}`, () => judgeBashRow(rule, r, run({ result: 'kept', disk: kept.disk }), kept))).toMatch(/^as-core/);
    expect(withoutRule('EUNKNOWN', () => judgeBashRow(rule, r, run({ result: 'kept', disk: kept.disk }), kept))).toBeNull();
    // review B2 Q4: a k the shift takes to 0 is never compared with the core's run
    expect(judgeBashRow(rule, row('lock_cleanup_on_exit', 'release-owner'), run({ result: 'kept' }), kept)).toMatch(/entry's own read/);
  });
});
