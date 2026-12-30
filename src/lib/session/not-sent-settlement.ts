/**
 * Settling the records of a send that was not sent — its brief, its relay, its ask —
 * all together or not at all (Issue #4961).
 *
 * One of them left behind makes the next send misread the last one (a brief read as
 * used up, a relay still waiting), so a failure rolls all of them back and the
 * settlement is held in memory, per seat, for another try: at the end of the same
 * request, and at the entrance of the next send to that seat. A restart forgets it.
 *
 * Nothing here throws, awaits or sets a timer: the send already ended as `not_sent`,
 * and that answer does not depend on these records.
 *
 * @module lib/session/not-sent-settlement
 */

import type Database from 'better-sqlite3';
import { createLogger } from '@/lib/logger';
import { getOrInitGlobal } from '../global-state';

const logger = createLogger('session/not-sent-settlement');

/** Settlements held per seat; past it the oldest is dropped. */
export const NOT_SENT_HELD_PER_SEAT = 8;

/** The entrance starts no further retry once this long has passed (each may wait for the database). */
export const NOT_SENT_RETRY_BUDGET_MS = 1_000;

export type NotSentRecord = 'brief' | 'relay' | 'ask';

/** The order the records are written in. */
const RECORD_ORDER: readonly NotSentRecord[] = ['brief', 'relay', 'ask'];

/** Whose sends these are. */
export interface NotSentSeat {
  worktreeId: string;
  /** Resolved (`instanceId ?? cliToolId`). */
  instanceId: string;
}

/** One record of the send, and how it is told "not sent". */
export interface NotSentPart {
  record: NotSentRecord;
  id: string;
  /** A brief the person chose about on the screen: {@link retryNotSentSettlements} says when it is back. */
  chosenOnScreen?: true;
  /**
   * Write it, synchronously, with the same IDs and tokens on every try. Answers whether a
   * row changed; none is not a failure (it was closed meanwhile). A throw rolls all back.
   */
  apply(db: Database.Database): boolean;
  /** After the commit, never inside it: a commit that fails must leave memory as it was. */
  committed?(changed: boolean): void;
  /** The settlement was given up; no other try is made. */
  dropped?(): void;
}

/** One send's settlement. The same object is held and answered, so whoever settles it tells the request too. */
export interface NotSentSettlement {
  readonly seat: NotSentSeat;
  readonly parts: readonly NotSentPart[];
  state: 'settled' | 'pending' | 'dropped';
  /** Whether its first try failed, so that it was held for another. Stays true once settled. */
  wasHeld: boolean;
  /** Once settled: whether each record's row changed. */
  changed: Partial<Record<NotSentRecord, boolean>>;
}

/** The records the send service does not know of, for the settlement it makes under the input lock. */
export interface NotSentCompanions {
  /** The caller's parts, asked for once the send is known not to have been sent. */
  parts(): NotSentPart[];
  /** The settlement they went into, settled or not. */
  settledIn(settlement: NotSentSettlement): void;
}

declare global {
  // eslint-disable-next-line no-var
  var __heldNotSentSettlements: Map<string, NotSentSettlement[]> | undefined;
}

/** On `globalThis` (#1736), oldest first. */
const heldBySeat = getOrInitGlobal('__heldNotSentSettlements', () => new Map<string, NotSentSettlement[]>());

const seatKey = (seat: NotSentSeat): string => JSON.stringify([seat.worktreeId, seat.instanceId]);

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The records' IDs, for a log line: never a body or a token. */
function idsOf(settlement: NotSentSettlement): Partial<Record<NotSentRecord, string>> {
  return Object.fromEntries(settlement.parts.map((part) => [part.record, part.id]));
}

/** Tell a part what became of it. One that throws does not keep the others from hearing. */
function tell(settlement: NotSentSettlement, notify: (part: NotSentPart) => void): void {
  for (const part of settlement.parts) {
    try {
      notify(part);
    } catch (error) {
      logger.warn('not-sent-settlement-notify-failed', { record: part.record, id: part.id, error: errorText(error) });
    }
  }
}

function hold(settlement: NotSentSettlement): void {
  settlement.wasHeld = true;
  const key = seatKey(settlement.seat);
  const held = heldBySeat.get(key) ?? [];
  held.push(settlement);
  heldBySeat.set(key, held);
  while (held.length > NOT_SENT_HELD_PER_SEAT) {
    const oldest = held.shift()!;
    oldest.state = 'dropped';
    tell(oldest, (part) => part.dropped?.());
    logger.warn('not-sent-settlement-dropped', idsOf(oldest));
  }
}

function release(settlement: NotSentSettlement): void {
  const key = seatKey(settlement.seat);
  const rest = (heldBySeat.get(key) ?? []).filter((one) => one !== settlement);
  if (rest.length > 0) heldBySeat.set(key, rest);
  else heldBySeat.delete(key);
}

/** One try: every part in one transaction, then — only once it committed — the memory that follows it. */
function trySettle(db: Database.Database, settlement: NotSentSettlement): void {
  const changed: Partial<Record<NotSentRecord, boolean>> = {};
  try {
    db.transaction(() => {
      for (const part of settlement.parts) changed[part.record] = part.apply(db);
    }).immediate();
  } catch (error) {
    logger.warn('not-sent-settlement-failed', { ...idsOf(settlement), error: errorText(error) });
    return;
  }
  settlement.state = 'settled';
  settlement.changed = changed;
  tell(settlement, (part) => part.committed?.(changed[part.record] === true));
}

/**
 * Settle the records of a send that was not sent, in one transaction. When it fails, none
 * is changed and the settlement answered is `pending`, held for another try.
 */
export function settleNotSentTogether(db: Database.Database, seat: NotSentSeat, parts: readonly NotSentPart[]): NotSentSettlement {
  const settlement: NotSentSettlement = {
    seat,
    parts: [...parts].sort((a, b) => RECORD_ORDER.indexOf(a.record) - RECORD_ORDER.indexOf(b.record)),
    state: 'pending',
    wasHeld: false,
    changed: {},
  };
  trySettle(db, settlement);
  if (settlement.state === 'pending') hold(settlement);
  return settlement;
}

/** Try one settlement again. One already settled or dropped is left as it is. */
export function retryNotSentSettlement(db: Database.Database, settlement: NotSentSettlement): void {
  if (settlement.state !== 'pending') return;
  trySettle(db, settlement);
  if (settlement.state !== 'pending') release(settlement);
}

/**
 * The entrance of a send: try again what earlier sends to this seat left, oldest first.
 * One that fails does not keep the next from its try, and none refuses this send.
 *
 * Answers the IDs of the briefs put back here that the person had chosen about on the screen: the
 * screen looked before they were back and did not ask, so this send must not carry them unasked.
 */
export function retryNotSentSettlements(db: Database.Database, seat: NotSentSeat): string[] {
  const unasked: string[] = [];
  const held = heldBySeat.get(seatKey(seat));
  if (!held) return unasked;
  const enteredAt = Date.now();
  for (const settlement of [...held]) {
    if (Date.now() - enteredAt >= NOT_SENT_RETRY_BUDGET_MS) break;
    retryNotSentSettlement(db, settlement);
    if (settlement.changed.brief !== true) continue;
    for (const part of settlement.parts) {
      if (part.record === 'brief' && part.chosenOnScreen) unasked.push(part.id);
    }
  }
  return unasked;
}

/** Test hook: forget what is held (a "restarted" server). */
export function resetNotSentSettlementsForTest(): void {
  heldBySeat.clear();
}
