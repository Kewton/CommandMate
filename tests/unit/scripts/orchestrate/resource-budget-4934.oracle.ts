/**
 * The table of Issue #4934 S1b (design 4934-s1b §4): what merge-pr (MP), merge-train (MT) and wait-verify
 * (WV) answer when the budget of their waits runs out, or when `ps` / the machine lock cannot be read.
 *
 * Written by hand from the design, never from the product. One row is one id of the design; the columns are
 *   now     whether the row is red before S1b, or a green control
 *   source  the function that makes the answer (`<file>:<function>`), checked to exist by the test
 *   reader  the design's reader symbol (§3-1) and where the fault is put
 *   expect  what is seen; an object is compared by the keys it has
 *
 * G 42 + S 29 + X 38 + F 19 + W 44 + A 5 + M 57 = 234. The A rows run in
 * tests/unit/guards/unobservable-not-free-4934.test.ts. The M rows are mutations of the product, put in by
 * hand and taken out again; here they are data only: which rows must turn red. One of the 57 (M14b) is
 * expected to change nothing (`equivalent` says why): it is put in once all the same, and its rows stay green.
 *
 * The W rows (design §12) hold the wiring: with a budget, a key that is missing stops the tool. Their `now` is
 * read against the product of the 9th version (ec2bf92cf), not against the one before S1b.
 */

export type Now = 'red' | 'green';
export type Entry = 'MP' | 'MT' | 'WV' | '-';
export type Tool = 'merge-pr' | 'merge-train' | 'wait-verify';

/** The hold as an entry writes it: `held=<stage> reason=…`, or wait-verify's `unconfirmed: heavy-wait …`. */
export interface Held {
  stage?: string;
  reason?: string;
  cause?: string | null;
  heldBy?: string | null;
  point?: string | null;
  errno?: string | null;
  release?: string | null;
  step?: string | null;
  attempt?: number;
}

export interface Row {
  id: string;
  entry: Entry;
  now: Now;
  title: string;
  source: string;
  reader: string;
  expect: Record<string, unknown>;
}

export interface Mutation {
  id: string;
  title: string;
  source: string;
  reader: string;
  /** The rows that turn red; for an equivalent one, the rows that look where it is put in. */
  reds: string[];
  /** Why no row can tell it from the product: expected to stay green. */
  equivalent?: string;
}

/** The text of a hold in merge-pr's stderr and queue record, and in merge-train's report. */
export const HELD_TEXT =
  /held=(outer|step-ps|acquire|precheck) reason=(deadline|unobservable|unknown)(?: cause=(unconfirmed) held-by=(.*?)(?= waited=\d+s))?(?: waited=(\d+)s)?(?: point=([\w-]+) errno=([\w-]+))?(?: release=(unconfirmed))?(?: step=([\w-]+))?(?=$|\s|;)/;
/** The text of a hold in wait-verify's record. */
export const UNCONFIRMED_TEXT =
  /unconfirmed: heavy-wait outer (deadline|unobservable) \(attempt (\d+) not started\); waited=(\d+)s(?: point=([\w-]+) errno=([\w-]+))? task=(\S+)/;
/** The same two forms as docs/orchestrate/exit-codes.md writes them (X11). */
export const HELD_DOC =
  'held=<stage> reason=<deadline|unobservable|unknown>[ cause=unconfirmed held-by=<字>] waited=<秒>s[ point=<point> errno=<errno>][ release=unconfirmed][ step=<段>]';
/** What the hint and the document name to run before the tool, outside its lock (design §7, 10th version). */
export const WAIT_FIRST = 'node scripts/orchestrate/heavy-runs.mjs wait';
export const UNCONFIRMED_DOC = 'heavy-wait outer <deadline|unobservable> (attempt <k> not started); waited=<秒>s[ point=<point> errno=<errno>] task=<id|unknown>';

/** What {@link HELD_TEXT} says, with null for a part that is not there; null when there is no hold in the text. */
export function heldOf(text: string): (Held & { waitedSec: number | null }) | null {
  const m = HELD_TEXT.exec(text);
  if (!m) return null;
  return {
    stage: m[1], reason: m[2], cause: m[3] ?? null, heldBy: m[4] ?? null, waitedSec: m[5] === undefined ? null : Number(m[5]),
    point: m[6] ?? null, errno: m[7] ?? null, release: m[8] ?? null, step: m[9] ?? null,
  };
}

export function unconfirmedOf(text: string): (Held & { waitedSec: number; task: string }) | null {
  const m = UNCONFIRMED_TEXT.exec(text);
  if (!m) return null;
  return { stage: 'outer', reason: m[1], attempt: Number(m[2]), waitedSec: Number(m[3]), point: m[4] ?? null, errno: m[5] ?? null, cause: null, release: null, task: m[6] };
}

const BOTH = ['related', 'tests'];
const PLAIN = { cause: null, release: null };
const DEADLINE = { reason: 'deadline', point: null, errno: null, ...PLAIN };
const PS_EXIT = { reason: 'unobservable', point: 'ps-exit', errno: 'exit-1', ...PLAIN };
const PS_TIMEOUT = { reason: 'unobservable', point: 'ps-timeout', errno: 'ETIMEDOUT', ...PLAIN };

/** Nothing was started, nothing went out, the waits kept to the budget, the entry's own lock was given back. */
const STOPPED = { steps: [], merges: [], pushes: 0, capsOk: true, inBudget: true, lockFree: true };
const HOLD = { exit: 3, ...STOPPED };
/** A hold of the wait before the precheck: no precheck line was written, and cpu.heavy is free. */
const outer = (held: Held, more: Record<string, unknown> = {}) => ({ ...HOLD, heavyFree: true, prechecks: 0, held: { stage: 'outer', step: null, ...held }, ...more });
/** A hold inside the precheck: its line says `held` for both heavy steps. */
const inner = (stage: string, held: Held, more: Record<string, unknown> = {}) => ({
  ...HOLD, prechecks: 1, status: { related: 'held', tests: 'held' }, held: { stage, step: 'related', ...held }, ...more,
});
const UNCONFIRMED_CAUSE = { cause: 'unconfirmed', release: null, point: null, errno: null };
/** merge-pr goes on to the merge; merge-train goes on to its push (the test stops it there, exit 1). */
const mpGoes = { exit: 0, steps: BOTH, merges: [4263], capsOk: true, inBudget: true, lockFree: true, heavyFree: true, held: null };
const mtGoes = { exit: 1, steps: BOTH, prechecks: 1, precheckResult: 'ok', reachedPush: true, capsOk: true, inBudget: true, lockFree: true, heavyFree: true, held: null };
const wvGoes = { exit: 0, verifies: 1, result: 'ok', capsOk: true, inBudget: true, held: null };
const wvHold = (held: Held, more: Record<string, unknown> = {}) => ({
  exit: 3, verifies: 0, records: 1, result: 'fail', capsOk: true, inBudget: true, heavyFree: true, autoYesKept: true, held: { stage: 'outer', attempt: 1, ...held }, ...more,
});

const MP = 'merge-pr.mjs:mergeOne';
const MPQ = 'merge-pr.mjs:runQueue';
const MT = 'merge-train.mjs:oneTrain';
const WV = 'wait-verify.mjs:runVerifyOnce';
const PRE = 'precheck.mjs:main';
const WAIT = 'resource-budget.mjs:budgetedWait';
const TAKE = 'resource-budget.mjs:budgetedAcquire';
const START = 'resource-budget.mjs:boundedStartOf';

const row = (id: string, entry: Entry, title: string, source: string, reader: string, expect: Record<string, unknown>, now: Now = 'red'): Row => ({
  id, entry, now, title, source, reader, expect,
});

const BUSY = 'ps は vitest の行を出し続ける';
const CLOCK = '偽の時計を進める';
const EXIT1 = 'ps を exit 1 に';
const HANG = '偽の ps が眠る';
const SELF_ROWS = 'ps は自分の行だけ、読む間に偽の時計を進める';

const G: Row[] = [
  row('G1', 'MP', 't1 期限切れ: 残り 0 では読まない', MP, `R10 grant。${CLOCK}`, outer(DEADLINE, { reads: 0, tickets: 0 })),
  row('G2', 'MT', 't1 期限切れ: 残り 0 では読まない', MT, `R10 grant。${CLOCK}`, outer(DEADLINE, { reads: 0, tickets: 0 })),
  row('G3', 'WV', 't1 期限切れ: 残り 0 では読まず起動もしない', WV, `R10 grant。${CLOCK}`, wvHold(DEADLINE, { reads: 0, task: 't-1' })),
  row('G4', 'MP', 't2 空いた: 残りの内なら進み、読んだ後に残り 0 なら期限切れ', WAIT, `R1 readPsBounded・R10 grant。${SELF_ROWS}`, { free: mpGoes, late: outer(DEADLINE, { reads: 1, inBudget: true }) }),
  row('G5', 'MP', 't2 期限切れ: 1 回の待ちで 3 回読み、締め切りは固定', WAIT, `R1 readPsBounded・R10 grant。${BUSY}`, outer(DEADLINE, { reads: 3, waited: 40 })),
  row('G6', 'MP', 't2 観測不能: ps が残りより長く眠る', WAIT, `R1 readPsBounded。${HANG}`, outer(PS_TIMEOUT, { reads: 1, zeroTimeouts: 0 })),
  row('G7', 'MT', 't2 空いた: G4 と同じ', WAIT, `R1 readPsBounded・R10 grant。${SELF_ROWS}`, { free: mtGoes, late: outer(DEADLINE, { reads: 1 }) }),
  row('G8', 'MT', 't2 期限切れ: G5 と同じ', WAIT, `R1 readPsBounded・R10 grant。${BUSY}`, outer(DEADLINE, { reads: 3, waited: 40 })),
  row('G9', 'MT', 't2 観測不能: G6 と同じ', WAIT, `R1 readPsBounded。${HANG}`, outer(PS_TIMEOUT, { reads: 1, zeroTimeouts: 0 })),
  row('G10', 'WV', 't2 空いた: 残りの内なら起動 1 回、読んだ後に残り 0 なら起動 0', WV, `R1 readPsBounded・R10 grant。${SELF_ROWS}`, { free: wvGoes, late: wvHold(DEADLINE, { reads: 1 }) }),
  row('G11', 'WV', 't2 期限切れ', WV, `R1 readPsBounded・R10 grant。${BUSY}`, wvHold(DEADLINE, { reads: 32, waited: 480 })),
  row('G12', 'WV', 't2 観測不能', WV, `R1 readPsBounded。${HANG}`, wvHold(PS_TIMEOUT, { reads: 1, zeroTimeouts: 0 })),
  row('G13', 'MP', 't3 空いた: entry 1 の 100 秒の後、entry 2 は残りの 20 秒', MPQ, `R1 readPsBounded・R10 grant。${CLOCK}`, { exit: 0, merges: [4263, 4264], capsOk: true, inBudget: true, lastOuterCap: 5000, held: null }),
  row('G14', 'MP', 't3 期限切れ: entry 2 で尽きる。再試行も後ろの entry も無い', MPQ, `R1 readPsBounded・R10 grant。${BUSY}`, {
    exit: 3, merges: [4263], capsOk: true, inBudget: true, lockFree: true, retrySleeps: 0, attempts: 1,
    queue: ['4245:merged', '4257:stopped', '4243:waiting'], held: { stage: 'outer', ...DEADLINE }, waited: 20,
  }),
  row('G15', 'MP', 't3 観測不能: G14 と同じ', MPQ, `R1 readPsBounded。${EXIT1}`, {
    exit: 3, merges: [4263], capsOk: true, inBudget: true, lockFree: true, retrySleeps: 0, attempts: 1,
    queue: ['4245:merged', '4257:stopped', '4243:waiting'], held: { stage: 'outer', ...PS_EXIT },
  }),
  row('G16', 'MT', 't3 空いた: rebuild の 2 回目も同じ予算の残りだけ', 'merge-train.mjs:main', `R1 readPsBounded・R10 grant。${CLOCK}`, { trains: 2, prechecks: 2, capsOk: true, inBudget: true, lastOuterCap: 5000, held: null }),
  row('G17', 'MT', 't3 期限切れ: rebuild の 2 回目で尽きる', 'merge-train.mjs:main', `R1 readPsBounded・R10 grant。${BUSY}`, { exit: 3, trains: 2, prechecks: 1, capsOk: true, inBudget: true, lockFree: true, held: { stage: 'outer', ...DEADLINE }, waited: 20 }),
  row('G18', 'MT', 't3 観測不能: rebuild の 2 回目で読めない', 'merge-train.mjs:main', `R1 readPsBounded。${EXIT1}`, { exit: 3, trains: 2, prechecks: 1, capsOk: true, inBudget: true, lockFree: true, held: { stage: 'outer', ...PS_EXIT } }),
  row('G19', 'WV', 't3 空いた: 409 の後・並び直し・再検証の 2 回目は 480 秒の残りで締める', 'wait-verify.mjs:runVerify', `R1 readPsBounded・R10 grant。${CLOCK}`, {
    busy: { exit: 0, verifies: 2, capsOk: true, inBudget: true, lastOuterCap: 5000 },
    requeue: { exit: 0, verifies: 2, capsOk: true, inBudget: true, lastOuterCap: 5000 },
    reverify: { exit: 0, verifies: 2, capsOk: true, inBudget: true, lastOuterCap: 5000 },
  }),
  row('G20', 'WV', 't3 期限切れ: 2 回目で尽きる。注は残り、前の run の裁定は使わない', 'wait-verify.mjs:runVerify', `R1 readPsBounded・R10 grant。${BUSY}`, {
    busy: wvHold(DEADLINE, { verifies: 1, held: { ...DEADLINE, attempt: 2 }, waited: 20, notes: ['waited-for=run 11'], verdictUsed: false }),
    requeue: wvHold(DEADLINE, { verifies: 1, held: { ...DEADLINE, attempt: 2 }, waited: 20, notes: ['mutex-runs=12 '], verdictUsed: false }),
  }),
  row('G21', 'WV', 't3 観測不能: 2 回目が読めない。確認の再検証の道でも記録が抜けない', 'wait-verify.mjs:confirmCompletion', `R1 readPsBounded。${EXIT1}`, {
    busy: wvHold(PS_EXIT, { verifies: 1, held: { ...PS_EXIT, attempt: 2 }, notes: ['waited-for=run 11'], verdictUsed: false }),
    reverify: wvHold(PS_EXIT, { verifies: 1, held: { ...PS_EXIT, attempt: 2 }, verdictUsed: false }),
  }),
  row('G22', 'MP', 't4a 空いた: 待ちの間に HEAD が動いた', MP, 'R7 rev-parse。偽の run が別の SHA を返す', { exit: 1, steps: [], merges: [], pushes: 0, prechecks: 0, lockFree: true, saidMoved: true }, 'green'),
  row('G23', 'MP', 't4a 期限切れ: HEAD の照らしが先', MP, `R7 rev-parse・R1 readPsBounded。別の SHA、${BUSY}`, { exit: 1, ...STOPPED, prechecks: 0, saidMoved: true, held: null }),
  row('G24', 'MP', 't4a 観測不能: HEAD の照らしが先（今と違うのは、ps に渡す上限）', MP, `R7 rev-parse・R1 readPsBounded。別の SHA、${EXIT1}`, { exit: 1, ...STOPPED, prechecks: 0, saidMoved: true, held: null }),
  row('G25', 'MT', 't4a 空いた: 作業木が T′ に進んだ', MT, 'R7 rev-parse。本物の git で T′ へ', { exit: 1, ...STOPPED, prechecks: 0, saidMoved: true, held: null }),
  row('G26', 'MT', 't4a 期限切れ: T′ の exit 1 が先', MT, `R7 rev-parse・R1 readPsBounded。T′、${BUSY}`, { exit: 1, ...STOPPED, prechecks: 0, saidMoved: true, held: null }),
  row('G27', 'MT', 't4a 観測不能: T′ の exit 1 が先', MT, `R7 rev-parse・R1 readPsBounded。T′、${EXIT1}`, { exit: 1, ...STOPPED, prechecks: 0, saidMoved: true, held: null }),
  row('G31', 'MP', 't4b 空いた: 記録を読み直して決め直す', MP, 'R14 decidePrecheck。待ちの間に 1 行足す', { exit: 0, steps: [], merges: [4263], prechecks: 0, lockFree: true }, 'green'),
  row('G32', 'MP', 't4b 期限切れ: 読み直さずに exit 3', MP, `R14 decidePrecheck・R1 readPsBounded。1 行足す、${BUSY}`, outer(DEADLINE)),
  row('G33', 'MP', 't4b 観測不能: 読み直さずに exit 3', MP, `R14 decidePrecheck・R1 readPsBounded。1 行足す、${EXIT1}`, outer(PS_EXIT)),
  row('G37', 'MP', 't5 空いた: 対照。後から別の取得が取れる', MP, 'R3 acquireMachineLockSync。故障なし', { exit: 0, merges: [4263], lockFree: true, heavyFree: true }, 'green'),
  row('G38', 'MP', 't5 期限切れ: merge の錠と cpu.heavy を別の取得が取れる', 'merge-pr.mjs:runOne', `R3 acquireMachineLockSync・R1 readPsBounded。${BUSY}`, outer(DEADLINE)),
  row('G39', 'MP', 't5 観測不能: 同上', 'merge-pr.mjs:runOne', `R3 acquireMachineLockSync・R1 readPsBounded。${EXIT1}`, outer(PS_EXIT)),
  row('G40', 'MT', 't5 空いた: 対照', 'merge-train.mjs:main', 'R3 acquireMachineLockSync。故障なし', { steps: BOTH, precheckResult: 'ok', reachedPush: true, lockFree: true, heavyFree: true }, 'green'),
  row('G41', 'MT', 't5 期限切れ: train の錠と cpu.heavy を別の取得が取れる', 'merge-train.mjs:main', `R3 acquireMachineLockSync・R1 readPsBounded。${BUSY}`, outer(DEADLINE)),
  row('G42', 'MT', 't5 観測不能: 同上', 'merge-train.mjs:main', `R3 acquireMachineLockSync・R1 readPsBounded。${EXIT1}`, outer(PS_EXIT)),
  row('G43', 'WV', 't5 空いた: 対照', 'wait-verify.mjs:main', 'R3 acquireMachineLockSync・R1 readPsBounded。ps は自分の行だけ', { exit: 0, verifies: 1, result: 'ok', heavyFree: true }, 'green'),
  row('G44', 'WV', 't5 期限切れ: 起動 0、--reverify が進む', 'wait-verify.mjs:main', `R3 acquireMachineLockSync・R1 readPsBounded。${BUSY}`, { first: wvHold(DEADLINE), again: wvGoes }),
  row('G45', 'WV', 't5 観測不能: 起動 0、--reverify が進む', 'wait-verify.mjs:main', `R3 acquireMachineLockSync・R1 readPsBounded。${EXIT1}`, { first: wvHold(PS_EXIT), again: wvGoes }),
  row('G46', 'MT', 't4b 空いた: run log が増えても答えは同じ', MT, 'R14 decidePrecheck。1 行足す', { steps: BOTH, precheckResult: 'ok', reachedPush: true, lockFree: true }, 'green'),
  row('G47', 'MT', 't4b 期限切れ', MT, `R14 decidePrecheck・R1 readPsBounded。1 行足す、${BUSY}`, outer(DEADLINE)),
  row('G48', 'MT', 't4b 観測不能', MT, `R14 decidePrecheck・R1 readPsBounded。1 行足す、${EXIT1}`, outer(PS_EXIT)),
];

const HOLDER = '他の生きたプロセスが cpu.heavy を持つ';
const NO_LIST = 'queue の dir を chmod 300';
const NO_QUEUE = 'queue の dir を chmod 000';
const LATE = '本物の取得が返る直前に偽の時計を進める';
const LIST_QUEUE = { reason: 'unobservable', point: 'list-queue', errno: 'EACCES', ...PLAIN };
const THROWN = { reason: 'unobservable', point: 'acquire-throw', errno: 'EACCES', ...PLAIN };
const HELD_BY_PID = { reason: 'deadline', ...UNCONFIRMED_CAUSE };

const S: Row[] = [
  row('S1', 'MP', '外側の ps の期限切れ', MP, `R1 readPsBounded・R10 grant。${BUSY}`, outer(DEADLINE, { waited: 120 })),
  row('S2', 'MP', '外側の ps の観測不能（1 本の呼び出しの stderr）', MP, `R1 readPsBounded。${EXIT1}`, outer(PS_EXIT)),
  row('S3', 'MP', '段の前の ps の期限切れ', PRE, `R1 readPsBounded・R13 precheck の答え。外側の後から${BUSY}`, inner('step-ps', DEADLINE, { heavyFree: true, waited: 120 })),
  row('S4', 'MP', '段の前の ps の観測不能', PRE, `R1 readPsBounded・R13 precheck の答え。外側の後から${EXIT1}`, inner('step-ps', PS_EXIT, { heavyFree: true })),
  row('S5', 'MP', '取得の期限切れ', TAKE, `R3 acquireMachineLockSync・R13 precheck の答え。${HOLDER}`, inner('acquire', HELD_BY_PID, { heldByHolder: true })),
  row('S6', 'MP', '取得の観測不能', TAKE, `R3 acquireMachineLockSync・R13 precheck の答え。${NO_LIST}`, inner('acquire', LIST_QUEUE)),
  row('S7', 'MT', '外側の ps の期限切れ', MT, `R1 readPsBounded・R10 grant。${BUSY}`, outer(DEADLINE, { waited: 120 })),
  row('S8', 'MT', '外側の ps の観測不能', MT, `R1 readPsBounded。${EXIT1}`, outer(PS_EXIT)),
  row('S9', 'MT', '段の前の ps の期限切れ', PRE, `R1 readPsBounded・R13 precheck の答え。外側の後から${BUSY}`, inner('step-ps', DEADLINE, { heavyFree: true, waited: 120 })),
  row('S10', 'MT', '段の前の ps の観測不能', PRE, `R1 readPsBounded・R13 precheck の答え。外側の後から${EXIT1}`, inner('step-ps', PS_EXIT, { heavyFree: true })),
  row('S11', 'MT', '取得の期限切れ', TAKE, `R3 acquireMachineLockSync・R13 precheck の答え。${HOLDER}`, inner('acquire', HELD_BY_PID, { heldByHolder: true })),
  row('S12', 'MT', '取得の観測不能', TAKE, `R3 acquireMachineLockSync・R13 precheck の答え。${NO_LIST}`, inner('acquire', LIST_QUEUE)),
  row('S13', 'MP', '取得の中で尽きる', TAKE, `R3 acquireMachineLockSync・R10 grant。${HOLDER}、${CLOCK}`, inner('acquire', HELD_BY_PID, { heldByHolder: true })),
  row('S14', 'MP', '遅れて取れた錠は返し、段は走らない', TAKE, `R3 acquireMachineLockSync・R4 release・R10 grant。${LATE}`, inner('acquire', DEADLINE, { heavyFree: true })),
  row('S15', 'MT', 'S13 と同じ', TAKE, `R3 acquireMachineLockSync・R10 grant。${HOLDER}、${CLOCK}`, inner('acquire', HELD_BY_PID, { heldByHolder: true })),
  row('S16', 'MT', 'S14 と同じ', TAKE, `R3 acquireMachineLockSync・R4 release・R10 grant。${LATE}`, inner('acquire', DEADLINE, { heavyFree: true })),
  row('S17', 'MP', '外側 100 秒・段の前 15 秒の後、取得は残りの 5 秒以下', MP, `R1 readPsBounded・R3 acquireMachineLockSync・R10 grant。${CLOCK}`, { exit: 0, steps: BOTH, lockCaps: [4000, 4000], capsOk: true, inBudget: true, held: null }),
  row('S18', 'MP', '段の前の 1 回の待ちで複数回読んでも締め切りは固定', WAIT, `R1 readPsBounded・R10 grant。${BUSY}`, inner('step-ps', DEADLINE, { stepReads: 3, waited: 40 })),
  row('S19', 'MP', '段の前で空きを読んだ後に残り 0', WAIT, `R1 readPsBounded・R10 grant。${SELF_ROWS}`, inner('step-ps', DEADLINE, { stepReads: 1 })),
  row('S20', 'MT', 'S19 と同じ', WAIT, `R1 readPsBounded・R10 grant。${SELF_ROWS}`, inner('step-ps', DEADLINE, { stepReads: 1 })),
  row('S21', 'MP', '予算ありで取れる: 本物の handle が渡り、返すのは 1 回', TAKE, 'R3 acquireMachineLockSync・R4 release。故障なし', { ...mpGoes, releases: ['released', 'released'], mutexFromHandle: true }),
  row('S22', 'MT', 'S21 と同じ', TAKE, 'R3 acquireMachineLockSync・R4 release。故障なし', { ...mtGoes, releases: ['released', 'released'], mutexFromHandle: true }),
  row('S23', 'MP', '連鎖の保留: どの記録も最初の原因（related・release=unconfirmed）', PRE, `R3 acquireMachineLockSync・R4 release・R10 grant・R13 precheck の答え。${LATE}。同時に <lock> を chmod 000`, inner('acquire', { reason: 'deadline', cause: null, release: 'unconfirmed' }, { sameCause: true, lockTries: 1 })),
  row('S24', 'MT', 'S23 と同じ', PRE, `R3 acquireMachineLockSync・R4 release・R10 grant・R13 precheck の答え。${LATE}。同時に <lock> を chmod 000`, inner('acquire', { reason: 'deadline', cause: null, release: 'unconfirmed' }, { sameCause: true, lockTries: 1 })),
  row('S25', 'MP', '内側の保留の後は build の 3 段も同じ原因で held', PRE, `R3 acquireMachineLockSync・R13 precheck の答え。${NO_QUEUE}`, inner('acquire', THROWN, {
    status: { related: 'held', tests: 'held', build: 'held', 'build-cli': 'held', 'build-server': 'held' }, sameCause: true, heldLines: 5,
  })),
  row('S26', 'MP', '失敗と保留が重なれば exit 1、両方の原因を出す', PRE, `R3 acquireMachineLockSync・R13 precheck の答え。${NO_QUEUE}。eslint は偽の run の exit 1`, {
    exit: 1, ...STOPPED, status: { eslint: 'fail', related: 'held', tests: 'held' }, held: { stage: 'acquire', step: 'related', ...THROWN }, alsoNotRun: true, sameCause: true,
  }),
  row('S27', 'MT', 'S26 と同じ', PRE, `R3 acquireMachineLockSync・R13 precheck の答え。${NO_QUEUE}。eslint は偽の run の exit 1`, {
    exit: 1, ...STOPPED, status: { eslint: 'fail', related: 'held', tests: 'held' }, held: { stage: 'acquire', step: 'related', ...THROWN }, alsoNotRun: true, sameCause: true,
  }),
  row('S28', 'MP', '狭い related の保留の後は、CI に任せる広い tests も同じ原因で held', PRE, `R3 acquireMachineLockSync・R13 precheck の答え。${NO_QUEUE}。develop の取り込みと名指し 50 本は偽の run`, inner('acquire', THROWN, { sameCause: true, heldLines: 2 })),
  row('S29', 'MT', 'S28 と同じ', PRE, `R3 acquireMachineLockSync・R13 precheck の答え。${NO_QUEUE}。PR が試験を 50 本変える`, inner('acquire', THROWN, { sameCause: true, heldLines: 2 })),
];

const PS_FIRST = { fault: false, psFirst: true, again: true, byHand: false };
const FAULT = { fault: true, psFirst: false, again: false, byHand: false };
const X: Row[] = [
  row('X1', '-', '残り 0.5 ms: ps も取得も呼ばない', 'resource-budget.mjs:makeResourceBudget', `R10 grant。${CLOCK}`, { wait: 'deadline', acquire: 'not-started', reads: 0, tickets: 0, zeroTimeouts: 0 }),
  row('X1b', '-', '残り 1.2 ms を採った後に 0.8 ms へ: 採った 1 をそのまま使う', 'resource-budget.mjs:makeResourceBudget', `R10 grant。${CLOCK}`, { granted: 1, clockReads: 1, next: null, given: [1], wait: 'deadline' }),
  row('X2a', '-', '他の者が持つ間に尽きる', TAKE, `R3 acquireMachineLockSync。${HOLDER}`, { acquired: false, outcome: 'gave-up', heldByHolder: true, unknown: null }),
  row('X2b', '-', '自分の世代を作った後、取れる前に尽きる。後で別の取得が取れる', TAKE, 'R3 acquireMachineLockSync・R2 boundedStartOf。<lock> を世代の無い古い形の生きた owner が持つ', { acquired: false, outcome: 'gave-up', heldByHolder: true, laterTaken: true }),
  row('X3a', '-', '期限の後に取れた錠は返す', TAKE, `R3 acquireMachineLockSync・R4 release・R10 grant。${LATE}`, { acquired: false, outcome: 'late-returned', releases: ['released'], laterTaken: true }),
  row('X3b', '-', 'release が 3 回とも deferred', TAKE, 'R4 release。<lock> を chmod 000', { acquired: false, outcome: 'release-unconfirmed', releases: ['deferred', 'deferred', 'deferred'] }),
  row('X3c', '-', '1 回目が例外、2 回目が kept: 返したと読まない', TAKE, 'R4 release。錠の root を chmod 555', { acquired: false, outcome: 'release-unconfirmed', firstReleases: ['threw', 'kept'] }),
  row('X4a', '-', '生きた札の ps が眠る: 1 秒以内に打ち切り、生きた札として待つ', START, `R2 boundedStartOf・R3 acquireMachineLockSync。${HANG}。札は実ファイル`, { acquired: false, outcome: 'gave-up', heldByQueue: true, unknown: null, etimeWithinSecond: true }),
  row('X4b', '-', '札が 2 枚、残り 900 ms: 1 枚目は expired で退き、2 枚目の ps は始めない', START, `R2 boundedStartOf・R10 grant。${HANG}。札は実ファイル`, { acquired: false, outcome: 'gave-up', etimeReads: 1, firstRetired: true, secondRetired: false }),
  row('X4c', '-', '壁時計が戻っても単調時計で取り消す', TAKE, 'R10 grant・R3 acquireMachineLockSync。Date.now だけ戻す', { acquired: false, outcome: 'gave-up', soon: true }),
  row('X4g', '-', '壁時計が etime を読む間に戻る: null で、札は退かない', START, 'R2 boundedStartOf・R3 acquireMachineLockSync。壁時計を ps の前後で変える。札は実ファイル', { acquired: false, outcome: 'gave-up', heldByQueue: true, firstRetired: false }),
  row('X4d', '-', '残り 3 秒: 錠の締め切りは 1 秒短く、unknown が残る', TAKE, `R3 acquireMachineLockSync。${NO_LIST}`, { acquired: false, outcome: 'unobservable', unknown: { point: 'list-queue', code: 'EACCES' }, lockCapAtMost: 2000 }),
  row('X4e', '-', '短い残りでは半分（1,000 ms と 1,500 ms）', TAKE, `R3 acquireMachineLockSync。${NO_LIST}`, {
    ms1000: { outcome: 'unobservable', unknown: { point: 'list-queue', code: 'EACCES' }, lockCapAtMost: 500 },
    ms1500: { outcome: 'unobservable', unknown: { point: 'list-queue', code: 'EACCES' }, lockCapAtMost: 750 },
  }),
  row('X4f', 'MP', '取り消しで返る: 原因は確かめていない、と書く', TAKE, `R3 acquireMachineLockSync・R10 grant。${NO_LIST}。眠りの中で偽の時計を進める`, inner('acquire', HELD_BY_PID, { heldByUnknown: true })),
  row('X5', 'MP', '段の待ちで残り 0: 読まずに hold', 'precheck.mjs:stepWaitHeld', `R10 grant。${CLOCK}`, inner('step-ps', DEADLINE, { stepReads: 0 })),
  row('X6', '-', '予算の無い段の待ちでも、読めなければ hold', 'precheck.mjs:stepHeavyWaiter', 'R1 readPsBounded。偽の ps が exit 1', { exit: 3, steps: [], status: { related: 'held', tests: 'held' }, saidPoint: true }),
  row('X7a', '-', '予算を渡さない main では undefined・数は空き', 'resource-budget.mjs:waitWithoutBudget', 'R11 askWait。入れ物が undefined・1', {
    nothing: { exit: 0, steps: BOTH, merges: [4263], lockCaps: [5_400_000, 5_400_000] }, number: { exit: 0, steps: BOTH, merges: [4263], lockCaps: [5_400_000, 5_400_000] },
  }, 'green'),
  row('X7b', 'MP', '予算ありで undefined は読めなかった答え', 'resource-budget.mjs:askWait', 'R11 askWait。入れ物が undefined', outer({ reason: 'unobservable', point: 'wait-answer', ...PLAIN })),
  row('X7c', 'MP', '錠の要る段で取得が undefined: 段は走らない（予算あり・なし）', PRE, 'R18 取得の答えの判定。入れ物が undefined', {
    budget: inner('acquire', { reason: 'unobservable', point: 'acquire-answer', ...PLAIN }), none: { exit: 3, steps: [], status: { related: 'held', tests: 'held' }, saidPoint: true },
  }),
  row('X7d', 'MP', '段の待ちが空いた後、取得の前に残り 0: 札も取らない', TAKE, `R10 grant・R18 取得の答えの判定。${CLOCK}`, inner('acquire', DEADLINE, { tickets: 0, lockTries: 0 })),
  row('X8a', 'WV', '保留の記録に signal-since= が残り、次の --reverify がその時刻で進む', 'wait-verify.mjs:recordHeld', `R1 readPsBounded。${BUSY} → 次は自分の行だけ`, { first: wvHold(DEADLINE), again: { exit: 0, verifies: 1 }, sinceKept: true }),
  row('X8b', 'WV', '--task なし、基準 A: task=A。--reverify --task A で進む', 'wait-verify.mjs:recordHeld', `R1 readPsBounded。${BUSY} → 次は自分の行だけ`, { first: wvHold(DEADLINE, { task: 'A' }), again: { exit: 0, verifies: 1 } }),
  row('X8c', 'WV', '--task なし、基準なし: task=unknown', 'wait-verify.mjs:recordHeld', `R1 readPsBounded。task の一覧は []、${EXIT1}`, wvHold(PS_EXIT, { task: 'unknown' })),
  row('X9a', 'WV', '保留の記録: 初回の道', 'wait-verify.mjs:recordHeld', `R1 readPsBounded。${EXIT1}`, wvHold(PS_EXIT)),
  row('X9b', 'WV', '保留の記録: 確認の道', 'wait-verify.mjs:recordHeld', `R1 readPsBounded。2 回目の待ちで ${EXIT1}`, wvHold(PS_EXIT, { verifies: 1, held: { ...PS_EXIT, attempt: 2 } })),
  row('X9c', 'WV', '保留の記録が書けない: stderr に出し、exit 3 のまま', 'wait-verify.mjs:recordHeld', `R17 recordHeld（書き手）・R1 readPsBounded。run log を chmod 000、${EXIT1}`, { exit: 3, verifies: 0, saidNotRecorded: true }),
  row('X10', '-', '単独の precheck: 待ちも錠も今のまま', PRE, 'R1 readPsBounded・R3 acquireMachineLockSync。故障なし', { exit: 0, steps: BOTH, stepReads: 2, lockCaps: [5_400_000], releases: ['released'] }, 'green'),
  row('X11', '-', '保留の注の形が exit-codes.md の行と合い、打ち直しの案内が文書と同じ順を言う', 'resource-budget.mjs:holdFields', 'R13 precheck の答え・R16 guard。S1〜S24 の形の出力と文書の字。develop の取り込みは偽の git', {
    waitFirstDoc: true, hints: { mp: { waitFirst: true, wideHere: false }, refreshed: { waitFirst: true, wideHere: true }, mt: { waitFirst: true, wideHere: false } },
    heldDoc: true, unconfirmedDoc: true, outer: true, acquire: true, unconfirmed: true,
  }),
  row('X17', 'WV', '並び直しの 2 回目の待ちで保留', 'wait-verify.mjs:runVerify', `R1 readPsBounded。${BUSY}`, wvHold(DEADLINE, { verifies: 1, held: { ...DEADLINE, attempt: 2 }, notes: ['mutex-runs=12 '], verdictUsed: false })),
  row('X12', '-', 'acquireMachineLockSync が投げる', TAKE, `R3 acquireMachineLockSync。${NO_QUEUE}`, { acquired: false, outcome: 'unobservable', unknown: { point: 'acquire-throw', code: 'EACCES' } }),
  row('X13a', 'MP', '列: 先頭は merge 済み。打ち直しても発行しない', 'merge-pr.mjs:resolveEntries', 'R15 resolveEntries。偽の gh が MERGED', { exit: 0, merges: [4264] }, 'green'),
  row('X13b', 'MP', '打ち直した列の予算は新しい 120 秒が 1 つ: merge 済みの次の entry が 45 秒使い、その次は残りの 75 秒で尽きる', 'merge-pr.mjs:runQueue', `R10 grant・R1 readPsBounded。偽の gh が MERGED、ps は 3 回 vitest の行を出し 1 回空き、また出し続ける`, {
    exit: 3, merges: [4264], firstOuterCap: 10_000, outerReads: 9, waited: 75, capsOk: true, inBudget: true, held: { stage: 'outer', ...DEADLINE },
  }),
  row('X14', '-', 'precheck の expectHead が違う: 記録なし、exit 1、段 0', PRE, 'R7 rev-parse。別の SHA', { exit: 1, steps: [], prechecks: 0 }),
  row('X15', '-', '待ちは if (isMain) の後ろで 1 回だけ作り、main へそのまま渡す: precheck は heavyWaiter(、ほかの 3 つは entryWaits(', 'heavy-runs.mjs:heavyWaiter', 'R16 guard。写しで、main の中へ 1 つ足す・返りを捨てる・後ろで上書きする', { entries: [true, true, true, true], copies: Array(3).fill({ changed: true, given: false }) }),
  row('X16', '-', 'precheckPeers は precheck の入口だけ', 'heavy-runs.mjs:heavyWaiter', 'R16 guard。写しで足す', { entries: [true, true, true], copy: false }),
  row('X18', '-', '段の待ち 5400 秒: ほかの vitest が 5385 秒で消えれば、空いたと見て進む', 'precheck.mjs:stepHeavyWaiter', 'R1 readPs（渡した偽の表）・R10 grant。偽の時計', { free: true, waitedSec: 5385, reads: 360 }, 'green'),
  row('X19', 'WV', '保留の案内: 道具の誤りは打ち直しを勧めず、ps は手で見るのが先', 'resource-budget.mjs:holdHint', `R11 askWait・R1 readPsBounded。入れ物が undefined、${EXIT1}、${HANG}、${BUSY}`, {
    answer: { hint: FAULT }, exit: { hint: PS_FIRST }, timeout: { hint: PS_FIRST }, deadline: { hint: { ...PS_FIRST, psFirst: false } },
    unknown: { hint: { ...PS_FIRST, byHand: true } }, unknownAnswer: { hint: FAULT },
  }),
  row('X20', 'MP', 'home を渡す呼び出し: 中へも渡せばやり直し、中で落とすと別の環境の ok を使い回す', PRE, 'R14 precheckFor・env の指紋。一時の home が 2 つ、既定の home もその 1 つ', {
    kept: { steps: BOTH, prechecks: 2 }, dropped: { steps: [], prechecks: 1 },
  }, 'green'),
];

/** `ps` could not be read: the cause at every place the entry tells it — its last record, its stderr, the precheck's note (null: none was started), merge-train's report. */
const toldEverywhere = (r: Row): Row => {
  const { stage, point, errno } = r.expect.held as Held;
  const said = `point=${point} errno=${errno}`;
  const inside = { MP: { precheck: stage === 'outer' ? null : said }, MT: { precheck: stage === 'outer' ? null : said, report: said }, WV: {}, '-': {} }[r.entry];
  return { ...r, expect: { ...r.expect, told: { record: said, stderr: said, ...inside } } };
};
const F: Row[] = [
  row('F1', 'WV', 'ps exit 1: 外側', WV, 'R1 readPsBounded。PATH の偽の ps', wvHold(PS_EXIT)),
  row('F2', 'MP', 'ps exit 1: 外側', MP, 'R1 readPsBounded。PATH の偽の ps', outer(PS_EXIT)),
  row('F3', 'MT', 'ps exit 1: 外側', MT, 'R1 readPsBounded。PATH の偽の ps', outer(PS_EXIT)),
  row('F4', 'MP', 'ps exit 1: 段の前', PRE, 'R1 readPsBounded。PATH の偽の ps', inner('step-ps', PS_EXIT)),
  row('F5', 'MT', 'ps exit 1: 段の前', PRE, 'R1 readPsBounded。PATH の偽の ps', inner('step-ps', PS_EXIT)),
  row('F6', 'WV', 'ps が残りより長く眠る: 外側', WV, 'R1 readPsBounded。PATH の偽の ps', wvHold(PS_TIMEOUT)),
  row('F7', 'MP', 'ps が残りより長く眠る: 外側', MP, 'R1 readPsBounded。PATH の偽の ps', outer(PS_TIMEOUT)),
  row('F8', 'MT', 'ps が残りより長く眠る: 外側', MT, 'R1 readPsBounded。PATH の偽の ps', outer(PS_TIMEOUT)),
  row('F9', 'MP', 'ps が残りより長く眠る: 段の前', PRE, 'R1 readPsBounded。PATH の偽の ps', inner('step-ps', PS_TIMEOUT)),
  row('F10', 'MT', 'ps が残りより長く眠る: 段の前', PRE, 'R1 readPsBounded。PATH の偽の ps', inner('step-ps', PS_TIMEOUT)),
  row('F36', 'MP', 'HEAD: 待ちの後の rev-parse が exit 128', MP, 'R7 rev-parse。偽の run の exit', { exit: 1, steps: [], merges: [], pushes: 0, prechecks: 0, lockFree: true }, 'green'),
  row('F37', 'MT', 'HEAD: 待ちの後に作業木の .git が消える', MT, 'R7 rev-parse。本物の作業木の .git を消す', { exit: 1, ...STOPPED, prechecks: 0, precheckStarted: false }),
  row('F38', 'MP', '取得: queue を一覧できない', TAKE, `R3 acquireMachineLockSync。${NO_LIST}`, inner('acquire', LIST_QUEUE)),
  row('F39', 'MP', '取得: queue に書けない', TAKE, `R3 acquireMachineLockSync。${NO_QUEUE}`, inner('acquire', THROWN)),
  row('F40', 'MP', '取得: owner が読めない', TAKE, 'R3 acquireMachineLockSync。<lock>/owner を chmod 000', inner('acquire', { reason: 'unobservable', point: 'lock-owner', errno: 'EACCES', ...PLAIN })),
  row('F41', 'MP', '取得: owner が壊れた JSON', TAKE, 'R3 acquireMachineLockSync。<lock>/owner を壊す', inner('acquire', { ...HELD_BY_PID, heldBy: '-' })),
  row('F42', 'MP', '取得: 先の札が壊れた JSON', TAKE, 'R3 acquireMachineLockSync。札を壊す', inner('acquire', HELD_BY_PID, { heldByUnreadableTicket: true })),
  row('F43', '-', '対照: ps が自分の行だけなら 5 つの場所すべてで進む', WAIT, 'R1 readPsBounded。故障なし', {
    mp: { exit: 0, steps: BOTH, merges: [4263], outerReads: 1, stepReads: 2 }, mt: { steps: BOTH, precheckResult: 'ok', reachedPush: true, outerReads: 1, stepReads: 2 }, wv: { exit: 0, verifies: 1, outerReads: 1 },
  }, 'green'),
  row('F45', 'MP', '対照: 錠が空いていれば取れて段が走る', TAKE, 'R3 acquireMachineLockSync。故障なし', { exit: 0, steps: BOTH, releases: ['released', 'released'], heavyFree: true }, 'green'),
].map((r) => (r.title.startsWith('ps ') ? toldEverywhere(r) : r));

// ------------------------------------------------------------------ the wiring (design §12)

/** The budget of each entry, in ms. */
export const BUDGETS: Readonly<Record<Tool, number>> = { 'merge-pr': 120_000, 'merge-train': 120_000, 'wait-verify': 480_000 };
/** What each entry gives its `main`, and what the precheck inside merge-pr and merge-train cannot do without: each is taken out once (W1 to W5). */
const WAITS = ['resourceBudgetMs', 'waitHeavy', 'waitHeavyStep'];
export const ENTRY_KEYS: Readonly<Record<Tool, readonly string[]>> = { 'merge-pr': WAITS, 'merge-train': WAITS, 'wait-verify': WAITS.slice(0, 2) };
export const INNER_KEYS: readonly string[] = ['waitHeavy', 'acquireHeavyLock', 'expectHead', 'onHeld', 'lockNarrowTests', 'holdAllHeavy', 'budget'];
/** Given as `resourceBudgetMs`, each is refused before anything is done. */
export const NO_BUDGETS: readonly unknown[] = [Infinity, NaN, 0, -1, 1.5, null, '120000', Object.create(null)];
/** Answers without a `state`, as waits gave them before S1b: none lets a step run where there is a budget. */
export const OLD_ANSWERS: Readonly<Record<string, unknown>> = { nothing: undefined, notTimedOut: { timedOut: false }, unread: { timedOut: false, unreadable: 'ps failed' } };
const NO_ANSWER = Object.fromEntries(Object.keys(OLD_ANSWERS).map((name) => [name, inner('step-ps', { reason: 'unobservable', point: 'wait-answer', ...PLAIN }, { okRecorded: false, heavyFree: true, sameCause: true })]));
const MAY_MISS_BOTH = {
  run: '無ければ本物の spawnSync で同じ段を流す。待ち・錠・HEAD の照らしは残るので、保留が成功に変わらない',
  now: '無ければ本物の時計。記録の時刻と秒だけに使い、待ちの長さは予算の時計が決める',
  log: '無ければ console.log。出る場所だけが変わる',
  error: '無ければ console.error。出る場所だけが変わる',
  home: '本番の入口は home を渡さないので、落としても同じ。渡す呼び出しで落とすと、別の環境で取った ok を使い回しうる（X20）',
};
/** What it can do without, and why the tool does not go on where it should have stopped. */
export const MAY_MISS: Readonly<Record<'merge-pr' | 'merge-train', Readonly<Record<string, string>>>> = {
  'merge-pr': {
    ...MAY_MISS_BOTH,
    findTestsNaming: '無ければ precheck 自身の同じ名の関数で名指しの試験を探す。merge-pr が渡す既定の物と同じ',
    estimateRelatedTests: '試験の口。本番では渡らず、precheck 自身の見積もりを使う。広い段と決まっても、CI に任せるか錠を取って走るかで、待ちは飛ばない',
  },
  'merge-train': { ...MAY_MISS_BOTH, table: '無ければ表の契約も読む。止まる理由が増えるだけで、通る理由は増えない' },
};
/** What `main` of precheck.mjs reads and the tool does not give, and why it does not go on for that. */
export const NOT_GIVEN: typeof MAY_MISS = {
  'merge-pr': { table: '渡さないので表の契約を読み、印と照らす。止まる理由が増えるだけで、通る理由は増えない' },
  'merge-train': { findTestsNaming: '渡さないので precheck 自身の同じ名の関数が、train の作業木から名指しの試験を探す。待ちと錠には触れない', estimateRelatedTests: '渡さないので precheck 自身の見積もりを使う。広ければ CI に任せて手元で走らせず（train はその CI を待つ）、狭ければ待って錠を取る。待たずに走る道は無い' },
};
/** What `entryWaits` gives: [the budget in ms or whether the wait counts the other prechecks, the row that sees it, the mutation of that tool alone]; or why it is not given. */
export const WAIT_VALUES: Readonly<Record<Tool, Readonly<Record<string, readonly [value: number | boolean, row: string, only?: string] | string>>>> = {
  'merge-pr': { resourceBudgetMs: [120_000, 'W12a'], waitHeavy: [true, 'W10a', 'M32a'], waitHeavyStep: [false, 'W9a'] },
  'merge-train': { resourceBudgetMs: [120_000, 'W12b'], waitHeavy: [true, 'W10b', 'M32b'], waitHeavyStep: [false, 'W9b'] },
  'wait-verify': { resourceBudgetMs: [480_000, 'W12c'], waitHeavy: [true, 'W10c', 'M32c'], waitHeavyStep: '中で precheck を走らせないので、段の前の待ちが無い' },
};
const innerKeys = (tool: 'merge-pr' | 'merge-train') => [...INNER_KEYS, ...Object.keys(MAY_MISS[tool])].sort();
/** One row a key: `<id>a`, `<id>b`, … */
export const eachKey = <T>(id: string, keys: readonly string[], make: (id: string, key: string) => T): T[] => keys.map((key, i) => make(`${id}${'abcdefgh'[i]}`, key));

const NOT_ON = { passed: false, okRecorded: false, steps: [], merges: [], pushes: 0, prechecks: 0, lockFree: true };
const twice = (expected: Record<string, unknown>) => ({ waits: expected, skipped: expected });
const TAKEN_OUT = 'R11 askWait。入れ物が鍵を落とす。CM_HEAVY_RUNS_NO_WAIT=1 でも同じ';
const TAKEN_OUT_INSIDE = 'R13 precheck の答え。渡した deps から 1 つ落とす';
const MOVED = 'R7 rev-parse。外側の待ちの後の照らしが済んだ直後に HEAD を進める';
const BESIDE = 'R1 readPsBounded・R10 grant。偽の ps はほかの precheck の行だけを足す';

const W: Row[] = [
  ...eachKey('W1', ENTRY_KEYS['merge-pr'], (id, key) => row(id, 'MP', `入口の ${key} が無い: 進まない`, MP, TAKEN_OUT, twice({ ...NOT_ON, inner: null }))),
  ...eachKey('W2', ENTRY_KEYS['merge-train'], (id, key) => row(id, 'MT', `入口の ${key} が無い: 進まない`, MT, TAKEN_OUT, twice({ ...NOT_ON, inner: null }))),
  ...eachKey('W3', ENTRY_KEYS['wait-verify'], (id, key) => row(id, 'WV', `入口の ${key} が無い: verify を起こさない`, WV, TAKEN_OUT, twice({ passed: false, okRecorded: false, verifies: 0 }))),
  ...eachKey('W4', INNER_KEYS, (id, key) => row(id, 'MP', `中の precheck の ${key} が無い: 鍵の名を言って止まる`, PRE, TAKEN_OUT_INSIDE, { ...NOT_ON, exit: 1, saidKey: true })),
  ...eachKey('W5', INNER_KEYS, (id, key) => row(id, 'MT', `中の precheck の ${key} が無い: 鍵の名を言って止まる`, PRE, TAKEN_OUT_INSIDE, { ...NOT_ON, exit: 1, saidKey: true })),
  row('W6', '-', '渡す鍵は、落とす鍵と落としてよい鍵の和とちょうど同じ', 'resource-budget.mjs:entryWaits', 'R16 guard。実物の返りと、中の precheck が受け取った鍵', {
    entries: Object.values(ENTRY_KEYS).map((keys) => [...keys].sort()), mp: innerKeys('merge-pr'), mt: innerKeys('merge-train'),
  }),
  row('W7', '-', 'precheck の main が deps から読む名は 15', PRE, 'R16 guard。写しで丸ごと渡す・計算した名で読む・残りを取る', {
    names: ['acquireHeavyLock', 'budget', 'error', 'estimateRelatedTests', 'expectHead', 'findTestsNaming', 'holdAllHeavy', 'home', 'lockNarrowTests', 'log', 'now', 'onHeld', 'run', 'table', 'waitHeavy'],
    hidden: [], copies: [1, 1, 1],
  }),
  row('W8', '-', '待ちの部品か precheck の main を使う入口は 5 つ', 'heavy-runs.mjs:heavyWaiter', 'R16 guard。scripts/ の全部を読む。対照は一時の場所の、待ちを使う入口 1 つと使わない入口 1 つ', {
    placed: ['new-entry.mjs'],
    files: ['heavy-runs', 'merge-pr', 'merge-train', 'precheck', 'wait-verify'].map((name) => `orchestrate/${name}.mjs`),
  }, 'green'),
  row('W9a', 'MP', 'ほかの precheck だけがある時、段の待ちは進む', WAIT, `${BESIDE}（段の前）`, { ...mpGoes, stepReads: 2 }, 'green'),
  row('W9b', 'MT', 'W9a と同じ（push は試験が止める）', WAIT, `${BESIDE}（段の前）`, { ...mtGoes, stepReads: 2 }, 'green'),
  row('W10a', 'MP', 'ほかの precheck だけがある時、外側の待ちは待つ', WAIT, `${BESIDE}（外側）`, outer(DEADLINE), 'green'),
  row('W10b', 'MT', 'W10a と同じ', WAIT, `${BESIDE}（外側）`, outer(DEADLINE), 'green'),
  row('W10c', 'WV', 'W10a と同じ', WAIT, `${BESIDE}（外側）`, wvHold(DEADLINE), 'green'),
  row('W11a', 'MP', '外側の照らしの後に HEAD が動く: 中の precheck が止める', PRE, MOVED, { ...NOT_ON, exit: 1, saidHead: true }, 'green'),
  row('W11b', 'MT', 'W11a と同じ', PRE, MOVED, { ...NOT_ON, exit: 1, saidHead: true }, 'green'),
  ...eachKey('W12', Object.keys(BUDGETS), (id, tool) => row(id, '-', `${tool} の予算の値`, 'resource-budget.mjs:entryWaits', 'R10 grant。実物の返り', { ms: BUDGETS[tool as Tool] })),
  ...eachKey('W13', Object.keys(BUDGETS), (id, tool) => row(id, (['MP', 'MT', 'WV'] as const)[Object.keys(BUDGETS).indexOf(tool)], '予算の値が不正: 何も始めずに止まる', 'resource-budget.mjs:budgetProblem', 'R10 grant。main へ値を渡す', {
    seen: NO_BUDGETS.map(() => ({ exit: 1, touched: [], reads: 0, records: false, locks: [], said: true })),
  })),
  row('W14a', 'MP', '中の precheck の holdAllHeavy が false: 鍵の名を言って止まる', PRE, TAKEN_OUT_INSIDE, { ...NOT_ON, exit: 1, saidKey: true }),
  row('W14b', 'MT', 'W14a と同じ', PRE, TAKEN_OUT_INSIDE, { ...NOT_ON, exit: 1, saidKey: true }),
  row('W15a', 'MP', '段の前の待ちが state の無い昔の形で答える: 段を走らせず、読めなかった答えの保留', PRE, 'R11 askWait。中の precheck の waitHeavy を替える', NO_ANSWER),
  row('W15b', 'MT', 'W15a と同じ', PRE, 'R11 askWait。中の precheck の waitHeavy を替える', NO_ANSWER),
  row('W16a', 'MP', '中の precheck の budget が無く holdAllHeavy が false: 両方の名を言って止まる', PRE, TAKEN_OUT_INSIDE, { ...NOT_ON, exit: 1, saidKey: true }),
  row('W16b', 'MT', 'W16a と同じ', PRE, TAKEN_OUT_INSIDE, { ...NOT_ON, exit: 1, saidKey: true }),
];

export const ROWS: readonly Row[] = [...G, ...S, ...X, ...F, ...W];

/** What the A rows hold (the rules are in the guard, by id). */
export const GUARD_ROWS: readonly Pick<Row, 'id' | 'now' | 'title' | 'source' | 'reader'>[] = [
  { id: 'A1', now: 'red', title: 'machine-lock-sync.mjs から取る名は 3 つだけ', source: TAKE, reader: 'R16 guard。listQueue・readHolder を取る写し' },
  { id: 'A3', now: 'red', title: '待ちと取得の答えを捨てる文が無い', source: MP, reader: 'R16 guard。答えを捨てる 3 つの写し' },
  { id: 'A5', now: 'red', title: '答えの判定は肯定の答えとの照らしだけ', source: PRE, reader: 'R16 guard。真偽で読む 6 つの写し' },
  { id: 'A5b', now: 'red', title: 'timedOut を読むのは stepWaitHeld だけ', source: 'precheck.mjs:stepWaitHeld', reader: 'R16 guard。main で読む写し' },
  { id: 'A6', now: 'red', title: '読めない時に null・[]・false・undefined を返すのは boundedStartOf だけ', source: START, reader: 'R16 guard。readX を 1 本足した写し' },
];

const m = (id: string, title: string, source: string, reader: string, reds: string, equivalent?: string): Mutation => ({
  id, title, source, reader: `${reader}。変異は写しでなく product の差し替え`, reds: reds.split(' '), ...(equivalent ? { equivalent } : {}),
});

export const MUTATIONS: readonly Mutation[] = [
  m('M1b', 'ps の失敗を「空いた」とする', WAIT, 'R1 readPsBounded', 'F1 F2 F3 F4 F5 F6 F7 F8 F9 F10 G6 G9 G12 G15 G18 G21 S2 S4 S8 S10 X6'),
  m('M2', '再試行ごとに予算を戻す', 'resource-budget.mjs:makeResourceBudget', 'R10 grant', 'G13 G14 G15 G16 G17 G18 G19 G20 G21'),
  m('M3a', '残り 0 で ps を呼ぶ', WAIT, 'R10 grant', 'G1 G2 G3 G5 X1 X5'),
  m('M3b', '残りを 2 度採る', 'resource-budget.mjs:makeResourceBudget', 'R10 grant', 'X1b'),
  m('M4', '遅れた取得をそのまま使う', TAKE, 'R3 acquireMachineLockSync', 'X3a S14 S16 S23 S24'),
  m('M4b', 'kept を「返した」と読む', 'resource-budget.mjs:givenBack', 'R4 release', 'X3c'),
  m('M5', 'hooks.startOf を渡さない', TAKE, 'R2 boundedStartOf', 'X4a X4b'),
  m('M5e', '前後の壁時計を照らさない', START, 'R2 boundedStartOf', 'X4g'),
  m('M5f', '2 枚目の札の前に残りを見ない', START, 'R2 boundedStartOf・R10 grant', 'X4b'),
  m('M5b', '錠へ渡す timeoutMs を短くしない', TAKE, 'R3 acquireMachineLockSync', 'X4d X4e S6 S12 F38'),
  m('M5c', '余りを残りが 2 秒を越える時だけ取る', TAKE, 'R3 acquireMachineLockSync', 'X4e'),
  m('M5d', 'unknown の無い時間切れに cause=unconfirmed を書かない', 'resource-budget.mjs:acquireHold', 'R3 acquireMachineLockSync', 'X4f S5 S13 F41 F42'),
  m('M6', 'QUEUE_RETRIES に 3 を残し、runQueue の tries にも 3 を戻す', MPQ, 'R13 precheck の答え', 'G14 G15'),
  m('M8', '段の待ちに予算を結ばない', 'precheck.mjs:budgetedPrecheckDeps', 'R1 readPsBounded・R10 grant', 'S3 S9 S17 S18 S19 S20'),
  m('M9', '取得を今の物に戻す', 'precheck.mjs:budgetedPrecheckDeps', 'R3 acquireMachineLockSync', 'S5 S11 S13 S14 S15 S16 S17'),
  m('M10', '試験の main の側で予算を渡す', 'resource-budget.mjs:budgetOf', 'R11 askWait', 'X7a'),
  m('M10b', 'askWait を通さず undefined を空きと読む', 'resource-budget.mjs:askWait', 'R11 askWait', 'X7b W1b W2b W3b W15a W15b'),
  m('M11', '待ちの終わりにだけ使った分を数える', 'resource-budget.mjs:makeResourceBudget', 'R10 grant', 'G5 G8 G11 S18'),
  m('M12', 'train の T との照らしを外す', MT, 'R7 rev-parse', 'G25 G26 G27 F37'),
  m('M13', 'precheck が expectHead を見ない', PRE, 'R7 rev-parse', 'X14'),
  m('M14', '受け口の原因を記録へ渡さない', 'precheck.mjs:nameHold', 'R13 precheck の答え', 'X11 S3 S5 S9 S11'),
  m('M14b', '受け口を後の通知で上書きする', PRE, 'R13 precheck の答え', 'S23 S24',
    '等価の見込み: holdAllHeavy では、最初の保留の後の重い段と build の段は通知の前に held で飛ばされるので、受け口は 1 回の precheck で 2 度呼ばれない'),
  m('M15', '空きを読んだ後の残りの確かめを外す', WAIT, 'R10 grant', 'G4 G7 G10 S19 S20'),
  m('M19', 'lock が無い時に段を走らせる', PRE, 'R18 取得の答えの判定', 'X7c'),
  m('M20', '最初の保留の後、build の 3 段を止めない', PRE, 'R13 precheck の答え', 'S25'),
  m('M21', 'exit 1 の時に保留の原因を出さない', PRE, 'R13 precheck の答え', 'S26 S27'),
  m('M17', '取得の成功で容器を返し handle を渡さない', TAKE, 'R3 acquireMachineLockSync・R4 release', 'S21 S22'),
  m('M18', 'wait-verify が保留の後も spawn する', WV, 'R1 readPsBounded・R10 grant', 'G3 G11 G12 G20 G21 X9a X9b X17'),
  m('M22a', 'RESOURCE_BUDGET_MS を 1_200_000 にする', 'resource-budget.mjs:entryWaits', 'R10 grant', 'W12a W12b'),
  m('M22b', '2 つの予算の値を入れ替える', 'resource-budget.mjs:entryWaits', 'R10 grant', 'W12a W12b W12c'),
  m('M23a', 'merge-pr の入口を heavyWaiter に戻し、resourceBudgetMs を外す', MP, 'R16 guard', 'X15'),
  m('M23b', 'merge-train の入口を heavyWaiter に戻し、resourceBudgetMs を外す', MT, 'R16 guard', 'X15'),
  m('M23c', 'wait-verify の入口を heavyWaiter に戻し、resourceBudgetMs を外す', WV, 'R16 guard', 'X15'),
  m('M23d', 'entryWaits の返りから resourceBudgetMs だけ外す', 'resource-budget.mjs:entryWaits', 'R10 grant', 'W6 W12a W12b W12c'),
  m('M24a', 'merge-pr の呼び手から expectHead を外す', MP, 'R7 rev-parse', 'W6 W11a'),
  m('M24b', 'merge-train の呼び手から expectHead を外す', MT, 'R7 rev-parse', 'W6 W11b'),
  m('M24c', 'merge-pr が expectHead に、その場で読み直した HEAD を渡す', MP, 'R7 rev-parse', 'W11a'),
  m('M24d', 'merge-train が expectHead に、その場で読み直した HEAD を渡す', MT, 'R7 rev-parse', 'W11b'),
  m('M25', '組む関数から holdAllHeavy を外す', 'precheck.mjs:budgetedPrecheckDeps', 'R13 precheck の答え', 'S25 S28 S29 W4g W5g W6 W9a W9b W11a W11b W15a W15b'),
  m('M26a', '段の待ちの precheckPeers を true にする', 'resource-budget.mjs:entryWaits', 'R1 readPsBounded', 'W9a W9b'),
  m('M26b', '段の待ちの precheckPeers を渡さない', 'resource-budget.mjs:entryWaits', 'R1 readPsBounded', 'W9a W9b'),
  m('M27', 'waitHeavyStep を外側の待ちに替える', 'resource-budget.mjs:entryWaits', 'R1 readPsBounded', 'W9a W9b'),
  m('M28', 'precheck の main の、鍵が揃っているかの確かめを外す', PRE, 'R13 precheck の答え', 'W4a W4b W4c W4d W4e W4f W4g W5a W5b W5c W5d W5e W5f W5g W14a W14b W16a W16b'),
  m('M29', 'merge-pr・merge-train の waitHeavyStep を waitHeavy で代える', MP, 'R11 askWait', 'W1c W2c'),
  m('M30', '予算なしで呼ばれた待ちが断らない', 'resource-budget.mjs:waitWithin', 'R11 askWait', 'W1a W2a W3a'),
  m('M31', 'merge-pr の入口が entryWaits の返りを main に渡さない', MP, 'R16 guard', 'X15'),
  m('M32a', 'merge-pr だけ、外側の待ちの precheckPeers を false にする', 'resource-budget.mjs:entryWaits', 'R1 readPsBounded', 'W10a'),
  m('M32b', 'merge-train だけ、外側の待ちの precheckPeers を false にする', 'resource-budget.mjs:entryWaits', 'R1 readPsBounded', 'W10b'),
  m('M32c', 'wait-verify だけ、外側の待ちの precheckPeers を false にする', 'resource-budget.mjs:entryWaits', 'R1 readPsBounded', 'W10c'),
  m('M33', '予算の値の確かめを外す', 'resource-budget.mjs:budgetProblem', 'R10 grant', 'W13a W13b W13c'),
  m('M34', 'precheck の必須の確かめから holdAllHeavy と budget を外す', PRE, 'R13 precheck の答え', 'W4f W4g W5f W5g W14a W14b W16a W16b'),
  m('M35', 'CI に任せる判定を、保留の判定より先に戻す', PRE, 'R13 precheck の答え', 'S28 S29'),
  m('M36', 'precheck の記録からだけ point を落とす', PRE, 'R13 precheck の答え', 'F4 F5 F9 F10 S25 S26 S27 S28 S29 W15a W15b'),
  m('M37', 'wait-verify の案内が原因を見ない', 'wait-verify.mjs:recordHeld', 'R11 askWait', 'X19'),
  m('M38', 'merge-train の報告の reason から原因を落とす', MT, 'R13 precheck の答え', 'F3 F5 F8 F10 S24 S29'),
  m('M39', '段の前の待ちの答えを askWait に通さず、昔の形で読む', PRE, 'R11 askWait', 'W15a W15b'),
  m('M40', '予算の印を、holdAllHeavy が true の時だけに戻す', PRE, 'R13 precheck の答え', 'W16a W16b'),
];

/** The reds of a mutation outside this table: the names of the tests in heavy-runs-4631.test.ts. */
export const OUTSIDE_REDS: Readonly<Record<string, readonly string[]>> = {
  M23a: ["merge-pr.mjs passes heavyWaiter only inside `if (isMain)`", "merge-pr.mjs: precheckPeers: false given by its entry = false", "merge-pr.mjs: its entry gives the inner precheck precheck's own step wait"],
  M23b: ["merge-train.mjs passes heavyWaiter only inside `if (isMain)`", "merge-train.mjs: precheckPeers: false given by its entry = false", "merge-train.mjs: its entry gives the inner precheck precheck's own step wait"],
  M31: ["merge-pr.mjs passes heavyWaiter only inside `if (isMain)`", "merge-pr.mjs: precheckPeers: false given by its entry = false", "merge-pr.mjs: its entry gives the inner precheck precheck's own step wait"],
  M23c: ["wait-verify.mjs passes heavyWaiter only inside `if (isMain)`", "wait-verify.mjs: precheckPeers: false given by its entry = false"],
};

/** The sizes the design counts (§4-6, §12). */
export const COUNTS = { G: 42, S: 29, X: 38, F: 19, W: 44, A: 5, M: 57 };
/** Of the 57 mutations, the ones expected to stay green. */
export const EQUIVALENT_MUTATIONS = ['M14b'];
export const GREEN_CONTROLS = ['G22', 'G31', 'G37', 'G40', 'G43', 'G46', 'X7a', 'X10', 'X13a', 'X18', 'X20', 'F36', 'F43', 'F45',
  'W8', 'W9a', 'W9b', 'W10a', 'W10b', 'W10c', 'W11a', 'W11b'];
