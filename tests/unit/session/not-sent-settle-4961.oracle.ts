/**
 * Issue #4961: what a send that was not sent leaves in its records, read from the Issue's text
 * alone (no import of `src/`).
 *
 * One rule: the brief, the relay and the ask of one send are settled together, or all stay as they
 * were. The answer says `not_sent` either way; whether the records were written is said beside it.
 * What could not be written is written by the time the next send goes out.
 *
 * A brief the person chose about on the screen is not put in front of a message without asking: when
 * the next send is the one that puts it back, that send goes without it, and it waits to be asked about.
 */

/** The brief the send takes: none, the first send's own (`auto`), or the screen's "don't read". */
export const BRIEFS = ['auto', 'none', 'decline'] as const;
export type Brief = (typeof BRIEFS)[number];

/** The record whose update fails. */
export const FAULTS = ['none', 'brief', 'relay', 'ask'] as const;
export type Fault = (typeof FAULTS)[number];

/** How long it fails: its first update only, or every one until the send was answered. */
export const LASTS = ['once', 'always'] as const;
export type Lasts = (typeof LASTS)[number];

/** The state of each record of the send; `-` for one it does not have. */
export interface Records {
  brief: string;
  relay: string;
  ask: string;
}

export interface BriefSaid {
  state: string;
  reason?: string;
  /** `A`: the boundary the send took. */
  boundaryId?: string;
}

export interface Observed {
  sendOutcome: unknown;
  /** `absent` when the answer does not have the field. */
  relaySettled: unknown;
  briefReport: BriefSaid | '-';
  askState: unknown;
  /** Right after the answer. */
  after: Records;
  /** After the next plain send, and whether that one carried the brief. */
  next: Records & { carried: boolean };
}

type Row = Record<string, unknown>;

/** The rows that do not exist, each with why. */
export const EXCLUDED: ReadonlyArray<{ when: (row: Row) => boolean; reason: string }> = [
  {
    when: (row) =>
      (row.fault === 'brief' && row.brief === 'none') ||
      (row.fault === 'relay' && row.relay === false) ||
      (row.fault === 'ask' && row.ask === false),
    reason: 'a record the send does not have is never updated, so its update cannot fail',
  },
  {
    when: (row) => row.fault === 'none' && row.lasts === 'always',
    reason: 'with no failure there is nothing that lasts',
  },
  {
    when: (row) => row.brief === 'none' && row.lasts === 'always',
    reason: 'with no brief the request settles its records once, so one failure is already all of them',
  },
];

/** `fault: brief` against `fault: none`, for the table's own check. */
export const BRIEF_FAULT_ALIKE =
  'a brief that fails once is settled again before the answer, so it ends as no failure does; one that lasts is told apart by `lasts`';

export function settleOracle(row: Row): Observed {
  const brief = row.brief as Brief;
  const fault = row.fault as Fault;
  const has = { brief: brief !== 'none', relay: row.relay === true, ask: row.ask === true };
  const records = (states: Records): Records => ({
    brief: has.brief ? states.brief : '-',
    relay: has.relay ? states.relay : '-',
    ask: has.ask ? states.ask : '-',
  });
  // The request tries again only what failed under the lock, where a brief is settled.
  const unsettled = fault !== 'none' && (row.lasts === 'always' || !has.brief);
  // Put back only by the next send, which nobody was asked about.
  const waitsToBeAsked = unsettled && brief === 'decline';

  let briefReport: Observed['briefReport'] = '-';
  if (has.brief) {
    briefReport =
      unsettled && brief === 'decline'
        ? { state: 'not_sent', reason: 'claim_held', boundaryId: 'A' }
        : { state: 'not_sent', boundaryId: 'A' };
  }
  return {
    sendOutcome: 'not_sent',
    relaySettled: has.relay && unsettled ? false : 'absent',
    briefReport,
    askState: has.ask ? (unsettled ? 'reserved' : 'not_sent') : '-',
    after: records(
      unsettled
        ? { brief: 'claimed', relay: 'awaiting', ask: 'reserved' }
        : { brief: 'pending', relay: 'failed', ask: 'not_sent' }
    ),
    next: {
      ...records({ brief: waitsToBeAsked ? 'pending' : 'sent', relay: 'failed', ask: 'not_sent' }),
      carried: has.brief && !waitsToBeAsked,
    },
  };
}
