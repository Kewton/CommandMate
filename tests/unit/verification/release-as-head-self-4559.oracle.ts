/**
 * #4559 PR-3a2 — the oracle of release-as-head-self-4559.test.ts: D5 (`releaseAsHead`) as the caller of the record's
 * own process. Written by hand from the design (docs/design/machine-lock-generation-4559.md §4.2: "D5 の呼び手自身の記録
 * （pid と host が両方一致する記録だけ）は D12 の規則で自分の記録と読む（pgid が自分と別のグループならその生死を見る）。
 * 同じ規則を `end` の判定にも使うので、目印の判定と `end` の判定は 1 つ"), and §2.8's three values for any other record
 * (gone only when its pid answered ESRCH and — when it names a group — the group did too; another host's record is
 * alive). Never from the implementation: this file imports nothing.
 *
 * The axes:
 *   holder  self (pid and host are the caller's) / self-pid-other-host (the caller's pid on another host: a shared
 *           root — never the caller's, I3) / other-alive / other-dead / other-unknown (kill -0 fails, not ESRCH)
 *   pgid    none / own (the caller's pid as the group, D12's ownGroup) / other-alive / other-empty / other-unknown
 *   gen     legacy (a <lock> of an older writer: no `g`, no chain) / gen (`g: 1`, generation 1 holds the same record,
 *           its only one, no `end`)
 *
 * The world the oracle is told (facts measured by the test, never the implementation's answers):
 *   ownGroupLive  whether a process group whose id is the caller's pid has a member (kill -0 -<process.pid>)
 */

export type Holder = 'self' | 'self-pid-other-host' | 'other-alive' | 'other-dead' | 'other-unknown';
export type Pgid = 'none' | 'own' | 'other-alive' | 'other-empty' | 'other-unknown';
export type Gen = 'legacy' | 'gen';

export const HOLDERS: Holder[] = ['self', 'self-pid-other-host', 'other-alive', 'other-dead', 'other-unknown'];
export const PGIDS: Pgid[] = ['none', 'own', 'other-alive', 'other-empty', 'other-unknown'];
export const GENS: Gen[] = ['legacy', 'gen'];

/** The errno the test injects at kill -0 of an unknown pid / group (anything but ESRCH; EPERM would be alive). */
export const PID_UNKNOWN_CODE = 'EINVAL';
export const GROUP_UNKNOWN_CODE = 'EIO';

export interface World {
  ownGroupLive: boolean;
}

export interface Expected {
  result: 'released' | 'deferred';
  /** The named point of a deferred that could not observe (the <lock>'s judgement: pid / group), else null. */
  unknown: { point: 'pid' | 'group'; code: string } | null;
  /**
   * The disk after the call (the queue excepted: the head's own ticket):
   *   unchanged  the <lock> and the chain, byte for byte as before (I1)
   *   released   the <lock> gone; with a chain, generation 1 has an `end` (released or dead) (I2)
   */
  disk: 'unchanged' | 'released';
}

type State = { state: 'alive' } | { state: 'gone' } | { state: 'unknown'; point: 'pid' | 'group'; code: string };

/** The group's life, as kill -0 -<pgid> answers it. */
function groupState(pgid: Exclude<Pgid, 'none'>, world: World): State {
  if (pgid === 'own') return world.ownGroupLive ? { state: 'alive' } : { state: 'gone' };
  if (pgid === 'other-alive') return { state: 'alive' };
  if (pgid === 'other-empty') return { state: 'gone' };
  return { state: 'unknown', point: 'group', code: GROUP_UNKNOWN_CODE };
}

/** One judgement of the record, the <lock>'s and the end's alike (§4.2: they are one). */
export function judge(holder: Holder, pgid: Pgid, world: World): State {
  if (holder === 'self') {
    // D12's rule: the caller's own record — no group or its own group is gone; another group is judged by its members
    if (pgid === 'none' || pgid === 'own') return { state: 'gone' };
    return groupState(pgid, world);
  }
  // §2.8: another host's record is alive here (the same pid on another host is not the caller, I3)
  if (holder === 'self-pid-other-host') return { state: 'alive' };
  if (holder === 'other-alive') return { state: 'alive' };
  if (holder === 'other-unknown') return { state: 'unknown', point: 'pid', code: PID_UNKNOWN_CODE };
  // other-dead: the pid answered ESRCH — the group decides when it names one
  if (pgid === 'none') return { state: 'gone' };
  return groupState(pgid, world);
}

export function expected(holder: Holder, pgid: Pgid, _gen: Gen, world: World): Expected {
  const s = judge(holder, pgid, world);
  if (s.state === 'gone') return { result: 'released', unknown: null, disk: 'released' };
  if (s.state === 'alive') return { result: 'deferred', unknown: null, disk: 'unchanged' };
  return { result: 'deferred', unknown: { point: s.point, code: s.code }, disk: 'unchanged' };
}

export interface Row {
  holder: Holder;
  pgid: Pgid;
  gen: Gen;
}

export const ROWS: Row[] = HOLDERS.flatMap((holder) => PGIDS.flatMap((pgid) => GENS.map((gen) => ({ holder, pgid, gen }))));
export const ROW_COUNT = HOLDERS.length * PGIDS.length * GENS.length;
