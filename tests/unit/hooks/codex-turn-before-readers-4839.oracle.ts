/**
 * Issue #4839 (PR-2b-1, before the readers) — hand-written expectations for the
 * fixes B (U/P times ahead of now), C (the marks type) and D (the time in a file
 * name), written from the invariant sentences of goal §2 (K3, K4, K5, K6).
 *
 * Neither src/ nor the tests are imported here: this file is the independent
 * reading of what the product must answer.
 */

export type BeforeReadersAnswer = 'open' | 'waiting' | 'no_record';

export interface BeforeReadersReading {
  readonly answer: BeforeReadersAnswer;
  readonly turnId: string | null;
  readonly startedAt: number | null;
}

const NOTHING: BeforeReadersReading = {
  answer: 'no_record',
  turnId: null,
  startedAt: null,
};

export const NOW = 1_800_000_000_000;

/** Turn A started 300 s ago; it is the only turn of the closed and open forms. */
const OPEN_A: BeforeReadersReading = {
  answer: 'open',
  turnId: 'A',
  startedAt: NOW - 300_000,
};
const OPEN_TAIL: BeforeReadersReading = {
  answer: 'open',
  turnId: null,
  startedAt: null,
};
const WAITING_A: BeforeReadersReading = {
  answer: 'waiting',
  turnId: 'A',
  startedAt: NOW - 300_000,
};
const WAITING_UNNAMED: BeforeReadersReading = {
  answer: 'waiting',
  turnId: null,
  startedAt: null,
};

// ---------------------------------------------------------------------------
// B: a record's last turn × the prompt hook (U) × the send (P)
// ---------------------------------------------------------------------------

export const B_RECORD_VALUES = ['no_file', 'closed', 'open', 'unread', 'nameless', 'tail'] as const;
export type BRecordKind = (typeof B_RECORD_VALUES)[number];

export const B_RECORD_LABELS: Readonly<Record<BRecordKind, string>> = {
  no_file: '無い',
  closed: '終わった',
  open: '開いている',
  unread: '読めない行つき',
  nameless: 'id の無い始まり',
  tail: '中身だけの末尾',
};

export const B_PENDING_VALUES = ['none', 'past', 'now', 'plus1ms', 'plus1h'] as const;
export type BPendingKind = (typeof B_PENDING_VALUES)[number];

export const B_PENDING_LABELS: Readonly<Record<BPendingKind, string>> = {
  none: '無い',
  past: '59.999 秒前',
  now: 'ちょうど今',
  plus1ms: '1 ミリ秒先',
  plus1h: '1 時間先',
};

/** The time of U or P for a row; null when there is none. */
export function pendingAt(value: BPendingKind): number | null {
  switch (value) {
    case 'none':
      return null;
    case 'past':
      return NOW - 59_999;
    case 'now':
      return NOW;
    case 'plus1ms':
      return NOW + 1;
    case 'plus1h':
      return NOW + 3_600_000;
    default:
      return null;
  }
}

/** K3: a time later than now cannot be the reason to wait; exactly now still can. */
function isBasisForWaiting(at: number | null): boolean {
  return at !== null && at <= NOW && NOW - at < 60_000;
}

/**
 * After the fix: the record and the two seat marks, read as K3 says.
 * The last line of the unreadable form is a future time and stays the basis
 * (K3: other evidence works as it does now); the nameless form's last start is
 * 120 s old, so only a valid U or P keeps it waiting.
 */
export function codexTurnOracle(row: Record<string, unknown>): BeforeReadersReading {
  const record = row.record as BRecordKind;
  const uAt = pendingAt(row.u as BPendingKind);
  const pAt = pendingAt(row.p as BPendingKind);

  switch (record) {
    case 'no_file':
      return { ...NOTHING };
    case 'closed':
      return isBasisForWaiting(uAt) || isBasisForWaiting(pAt) ? { ...WAITING_A } : { ...NOTHING };
    case 'open':
      return { ...OPEN_A };
    case 'unread':
      return { ...WAITING_A };
    case 'nameless':
      return isBasisForWaiting(uAt) || isBasisForWaiting(pAt)
        ? { ...WAITING_UNNAMED }
        : { ...NOTHING };
    case 'tail':
      return { ...OPEN_TAIL };
    default:
      return { ...NOTHING };
  }
}

/**
 * Before the fix: every U or P that is present (a time later than now included)
 * kept a closed or nameless form waiting. K4: every row that differs between
 * this and {@link codexTurnOracle} is `waiting` → `no_record`.
 */
export function beforeCodexTurnOracle(row: Record<string, unknown>): BeforeReadersReading {
  const record = row.record as BRecordKind;
  const uAt = pendingAt(row.u as BPendingKind);
  const pAt = pendingAt(row.p as BPendingKind);
  const anyPresent = uAt !== null || pAt !== null;

  switch (record) {
    case 'no_file':
      return { ...NOTHING };
    case 'closed':
      return anyPresent ? { ...WAITING_A } : { ...NOTHING };
    case 'open':
      return { ...OPEN_A };
    case 'unread':
      return { ...WAITING_A };
    case 'nameless':
      return anyPresent ? { ...WAITING_UNNAMED } : { ...NOTHING };
    case 'tail':
      return { ...OPEN_TAIL };
    default:
      return { ...NOTHING };
  }
}

// ---------------------------------------------------------------------------
// D: the time written in the file's name
// ---------------------------------------------------------------------------

/**
 * Chosen so that a rolled-over 2 月 30 日 (March 2) and a rolled-over 25 時
 * (the next day's 01:00) both fall inside now + 24 h: only checking that the
 * date and hour really exist rejects them, not the 24 h bound.
 */
export const D_NOW = Date.parse('2027-03-02T09:00:00Z');
export const D_OLD_TIME = '2027-01-01T00-00-00';

function utcStamp(ms: number): string {
  const date = new Date(ms);
  const pad = (value: number): string => String(value).padStart(2, '0');
  return (
    `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}` +
    `T${pad(date.getUTCHours())}-${pad(date.getUTCMinutes())}-${pad(date.getUTCSeconds())}`
  );
}

export const D_NAME_VALUES = [
  'normal',
  'feb30',
  'hour25',
  'plus24h',
  'plus24h1s',
  'year9999',
  'all9',
] as const;
export type DNameKey = (typeof D_NAME_VALUES)[number];

export interface DNameInfo {
  /** The time part of `rollout-<time>-<conversation>.jsonl`. */
  readonly time: string;
  /** False: not a real moment, or later than now + 24 h (K6: like an unreadable file). */
  readonly readable: boolean;
  readonly label: string;
  readonly why: string;
}

export const D_NAMES: Readonly<Record<DNameKey, DNameInfo>> = {
  normal: {
    time: '2027-03-02T08-00-00',
    readable: true,
    label: 'ふつう',
    why: 'a real time in the past',
  },
  feb30: {
    time: '2027-02-30T10-00-00',
    readable: false,
    label: '2 月 30 日',
    why: 'February has no 30th',
  },
  hour25: {
    time: '2027-01-15T25-00-00',
    readable: false,
    label: '25 時',
    why: 'a day has no 25th hour',
  },
  plus24h: {
    time: utcStamp(D_NOW + 24 * 60 * 60 * 1000),
    readable: true,
    label: '今 + 24 時間',
    why: 'exactly now + 24 h is not more than 24 h ahead',
  },
  plus24h1s: {
    time: utcStamp(D_NOW + 24 * 60 * 60 * 1000 + 1_000),
    readable: false,
    label: '今 + 24 時間 + 1 秒',
    why: 'one second past now + 24 h is too far ahead',
  },
  year9999: {
    time: '9999-01-01T00-00-00',
    readable: false,
    label: '9999 年',
    why: 'a real date, but far beyond now + 24 h',
  },
  all9: {
    time: '9999-99-99T99-99-99',
    readable: false,
    label: '全部 9',
    why: 'no such date or time',
  },
};

export const D_OLD_VALUES = ['none', 'present'] as const;
export type DOldKind = (typeof D_OLD_VALUES)[number];

export const D_OLD_LABELS: Readonly<Record<DOldKind, string>> = {
  none: '古いファイル無し',
  present: '古いファイル有り',
};

/** The reading of a usable newer file: turn B is open, started 1 s ago. */
export const D_OPEN_READING: BeforeReadersReading = {
  answer: 'open',
  turnId: 'B',
  startedAt: D_NOW - 1_000,
};

/** What the older, valid file answers if it is read (it must not be after a rejected name). */
export const D_OLD_FILE_READING: BeforeReadersReading = {
  answer: 'waiting',
  turnId: 'A',
  startedAt: D_NOW - 300_000,
};

/** A rejected name is read like an unreadable file: no record, and no older file stands in. */
export const D_INVALID_READING: BeforeReadersReading = { ...NOTHING };

export function dCodexTurnOracle(row: Record<string, unknown>): BeforeReadersReading {
  const info = D_NAMES[row.name as DNameKey];
  return info.readable ? { ...D_OPEN_READING } : { ...D_INVALID_READING };
}

/**
 * Before the fix the time in the name was never checked: a name that does not
 * exist or is far in the future sorted newest and was read, so its marks answered.
 */
export function beforeDCodexTurnOracle(_row: Record<string, unknown>): BeforeReadersReading {
  return { ...D_OPEN_READING };
}
