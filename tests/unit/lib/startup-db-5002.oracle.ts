/**
 * Expectations of the startup's database step (Issue #5002), written by hand
 * from the decision on that Issue. Nothing here reads the product.
 *
 * The English wording of the next step is not fixed by the decision, so a test
 * sorts it into a {@link NextStep} by the words it must contain, and this file
 * names the sort.
 */

/** First line of the closing block. */
export const HEADLINE = 'CommandMate cannot use its database, so it stopped before opening the port.';

/** What the closing block may measure. */
export const BLOCK_LIMITS = { lines: 12, width: 400, tail: 20, nextStepLines: 3 } as const;

/** Characters of an original error that are printed before the block. */
export const ORIGINAL_TEXT_LIMIT = 8000;

/** One line of 1,000 characters, which no `Reason:` line holds. */
export const ONE_LONG_LINE = 'one long line '.padEnd(1000, 'x');

/** One line that fills the `Reason:` line to its last character. */
export const ONE_FITTING_LINE = 'one line that fits '.padEnd(BLOCK_LIMITS.width - 'Reason: '.length, 'x');

/** Two lines with ESC, BEL, a tab, CR, U+2028 and U+2029 in them. */
export const TWO_LINES_WITH_CONTROLS = 'first \u001b[31mline\u0007 of\ttwo\rparts\nsecond\u2028line\u2029of two';

/** The same as printed: one space for each of them, but for the tab and the line break. */
export const TWO_LINES_AS_PRINTED = 'first  [31mline  of\ttwo parts\nsecond line of two';

export type NextStep =
  /** fix the named setting and start again */
  | 'setting'
  /** run `commandmate update` */
  | 'update'
  /** starting again does not help: report it */
  | 'report'
  /** bring back a copy or a backup */
  | 'restore'
  /** stop the other server or tool on the same database */
  | 'stop others'
  /** check permission, free space, the disk */
  | 'storage'
  /** read the `Reason` line and the log above it */
  | 'reason and log'
  /** none of the above, or more than the words allow to tell */
  | 'unclear';

/** What a stopped start answered. */
export interface FailureView {
  ok: false;
  exitCode: number;
  /** Times the database was opened. */
  opens: number;
  /** Times the port was looked at. */
  portLooks: number;
  next: NextStep;
  /** The next step offers to start without the copy. */
  skipAdvice: boolean;
  /** The next step promises instructions or a full text that may not be there. */
  overclaims: boolean;
  /** The `Reason:` line carries the expected words. */
  reasonMatches: boolean;
  /** The SQLite code at the end of the `Reason:` line. */
  reasonCode: string | null;
  database: 'path' | 'not resolved' | 'other';
  /** 'absent', 'same', 'moved +n', 'moved +n, copy named'. */
  schema: string;
  /** What is printed before the block. */
  before: 'nothing' | 'full text' | 'cut text' | 'other';
  /** Broken rules of the block itself; the same checks run on every failure. */
  problems: string[];
}

/** What a failed start left on disk. */
export interface DiskView {
  version: string;
  rows: string;
  /** Source version of each copy, relative to the version before the start. */
  copies: string[];
}

/** What became of the copies that earlier starts had left. */
export interface CopiesView {
  /** Names of the earlier copies that are gone. */
  lost: string[];
  /** Completed copies that were not there before. */
  added: number;
  /** Copies left half made. */
  partial: number;
}

export interface FailureRow {
  /** Words the `Reason:` line must carry. */
  reason: string;
  view: FailureView;
  disk?: DiskView;
}

function stopped(over: Partial<FailureView> & { next: NextStep }): FailureView {
  return {
    ok: false,
    exitCode: 78,
    opens: 1,
    portLooks: 1,
    skipAdvice: false,
    overclaims: false,
    reasonMatches: true,
    reasonCode: null,
    database: 'path',
    schema: 'same',
    before: 'nothing',
    problems: [],
    ...over,
  };
}

/** A setting is wrong: neither the port nor the database is touched. */
function wrongSetting(reason: string): FailureRow {
  return {
    reason,
    view: stopped({ next: 'setting', opens: 0, portLooks: 0, database: 'not resolved', schema: 'absent' }),
  };
}

const NOTHING_CHANGED = { version: 'same', rows: 'same' } as const;

export const FAILURE_ROWS = {
  A1: {
    reason: 'was created by a newer version of CommandMate',
    view: stopped({ next: 'update' }),
    disk: { ...NOTHING_CHANGED, copies: [] },
  },
  A2: {
    reason: 'Could not back up the database before migrating it',
    view: stopped({ next: 'storage', skipAdvice: true, before: 'full text' }),
    disk: { ...NOTHING_CHANGED, copies: [] },
  },
  A3: {
    reason: 'Could not back up the database before migrating it',
    view: stopped({ next: 'restore', before: 'full text' }),
  },
  A3b: {
    reason: 'Could not back up the database before migrating it',
    view: stopped({ next: 'stop others', exitCode: 1 }),
  },
  A4: {
    reason: 'Could not back up the database before migrating it',
    view: stopped({ next: 'restore', reasonCode: 'SQLITE_CORRUPT' }),
    disk: { version: 'same', rows: 'not compared', copies: [] },
  },
  A5: {
    reason: 'failed: refused by the test',
    view: stopped({ next: 'report', reasonCode: 'SQLITE_CONSTRAINT_TRIGGER' }),
    disk: { ...NOTHING_CHANGED, copies: ['+0'] },
  },
  A6: {
    reason: 'failed: refused by the test',
    view: stopped({
      next: 'report',
      reasonCode: 'SQLITE_CONSTRAINT_TRIGGER',
      opens: 2,
      schema: 'moved +1, copy named',
    }),
    disk: { version: '+1', rows: 'changed', copies: ['+0', '+1'] },
  },
  // The one copy is an earlier start's: this start took none, so it names none.
  A6b: {
    reason: 'failed: refused by the test',
    view: stopped({
      next: 'report',
      reasonCode: 'SQLITE_CONSTRAINT_TRIGGER',
      opens: 2,
      schema: 'moved +1',
    }),
    disk: { version: '+1', rows: 'changed', copies: ['+0'] },
  },
  A7: {
    reason: 'file is not a database',
    view: stopped({ next: 'restore', reasonCode: 'SQLITE_NOTADB', schema: 'absent' }),
  },
  // Either code may be the one shown: the decision does not say which.
  A8b: {
    reason: 'outer failure',
    view: stopped({ next: 'restore', reasonCode: 'one of the two' }),
  },
  A9: {
    reason: 'unable to open database file',
    view: stopped({ next: 'storage', reasonCode: 'SQLITE_CANTOPEN', schema: 'absent' }),
  },
  A10: {
    reason: 'EACCES',
    view: stopped({ next: 'storage' }),
  },
  A11: wrongSetting('Invalid CM_DB_PATH'),
  A12bind: wrongSetting('Invalid CM_BIND: ::1'),
  A12zero: wrongSetting('Invalid CM_PORT: 0'),
  A12large: wrongSetting('Invalid CM_PORT: 70000'),
  A12text: wrongSetting('Invalid CM_PORT: abc'),
  A13: {
    reason: 'better-sqlite3 could not be loaded',
    view: stopped({ next: 'reason and log', schema: 'absent', before: 'full text' }),
  },
  A13b: {
    reason: 'first line of a long error',
    view: stopped({ next: 'reason and log', before: 'cut text' }),
  },
  A13c: {
    reason: 'one long line',
    view: stopped({ next: 'reason and log', before: 'full text' }),
  },
  // The whole line is looked for: it is not cut, so nothing is printed before.
  A13cFits: { reason: ONE_FITTING_LINE, view: stopped({ next: 'reason and log' }) },
  A14: {
    reason: 'Could not locate the bindings file',
    view: stopped({ next: 'reason and log', schema: 'absent', before: 'full text' }),
  },
  A15error: { reason: 'x', view: stopped({ next: 'reason and log' }) },
  A15string: { reason: 'a thrown string', view: stopped({ next: 'reason and log' }) },
  // No text to look for: only that the line is not empty.
  A15undefined: { reason: '', view: stopped({ next: 'reason and log' }) },
  A15control: { reason: 'value', view: stopped({ next: 'reason and log' }) },
  // 'full text' is measured against TWO_LINES_AS_PRINTED.
  A15b: { reason: 'first', view: stopped({ next: 'reason and log', before: 'full text' }) },
  // One try a second from 0 to 60 seconds, both ends included.
  A16: {
    reason: 'simulated lock',
    view: stopped({ next: 'stop others', exitCode: 1, opens: 61, reasonCode: 'SQLITE_BUSY' }),
  },
  // The copy can be made; the first migration is what cannot write.
  A18: {
    reason: 'attempt to write a readonly database',
    view: stopped({ next: 'storage', reasonCode: 'SQLITE_READONLY' }),
    disk: { ...NOTHING_CHANGED, copies: ['+0'] },
  },
} satisfies Record<string, FailureRow>;

/** A start that worked says nothing of its own. */
export const OPENED_ROW = { result: { ok: true }, opens: 1, notices: 0, version: 'latest' };

/** The words of a wrapped or a bare SQLite failure, as the test throws them. */
const WRAPPED_TEXT: Record<string, string> = {
  bare: 'simulated SQLite failure',
  migration: 'Migration 8 (simulated) failed: simulated SQLite failure',
  backup: 'Could not back up the database (simulated): simulated SQLite failure',
};

export interface WrappedView {
  reasonLine: string;
  view: FailureView;
}

/** SQLite code x wrapping: the wrapping never changes the kind. */
export function wrappedFailureOracle(row: Record<string, unknown>): WrappedView {
  const code = String(row.code);
  const wrap = String(row.wrap);
  return {
    reasonLine: `Reason: ${WRAPPED_TEXT[wrap]} (${code})`,
    view: stopped({
      next: code === 'SQLITE_CORRUPT' ? 'restore' : 'storage',
      reasonCode: code,
      skipAdvice: wrap === 'backup' && code === 'SQLITE_FULL',
    }),
  };
}

// ---------------------------------------------------------------------------
// Opening again
// ---------------------------------------------------------------------------

export interface RetryView {
  ok: boolean;
  exitCode: number | null;
  opens: number;
  /** Start of the last try, in milliseconds after the first. */
  lastStart: number;
  /** Waits between tries, and whether every one was a second. */
  waits: number;
  waitsAreOneSecond: boolean;
  next: NextStep | null;
  schema: string | null;
  /** Lines about opening again; 'few' = the first and at most one per 10 seconds. */
  notices: number | 'few';
  problems: string[];
}

function opened(over: Partial<RetryView>): RetryView {
  return {
    ok: true,
    exitCode: null,
    opens: 2,
    lastStart: 0,
    waits: 0,
    waitsAreOneSecond: true,
    next: null,
    schema: null,
    notices: 1,
    problems: [],
    ...over,
  };
}

function gaveUp(over: Partial<RetryView>): RetryView {
  return {
    ok: false,
    exitCode: 78,
    opens: 1,
    lastStart: 0,
    waits: 0,
    waitsAreOneSecond: true,
    next: 'reason and log',
    schema: 'same',
    notices: 0,
    problems: [],
    ...over,
  };
}

const AFTER_ONE_LOCK = opened({ lastStart: 1000, waits: 1 });

export const RETRY_ROWS = {
  B1: AFTER_ONE_LOCK,
  B2: opened({ opens: 61, lastStart: 60_000, waits: 60, notices: 'few' }),
  B3: gaveUp({ exitCode: 1, opens: 61, lastStart: 60_000, waits: 60, next: 'stop others', notices: 'few' }),
  // Tries start every 6 seconds; the first wait-out ends at 5, so 65 is the end
  // and the one that would start at 66 is not made.
  B3b: gaveUp({ exitCode: 1, opens: 11, lastStart: 60_000, waits: 10, next: 'stop others', notices: 'few' }),
  B4one: AFTER_ONE_LOCK,
  B4two: AFTER_ONE_LOCK,
  B5recovery: AFTER_ONE_LOCK,
  B5snapshot: AFTER_ONE_LOCK,
  B5protocol: AFTER_ONE_LOCK,
  B6: gaveUp({}),
  B7busyx: gaveUp({}),
  B7locked: gaveUp({}),
  B8: gaveUp({}),
  B9first: opened({}),
  B9later: opened({}),
  B9copy: opened({}),
  B10: opened({ opens: 3, notices: 2 }),
  B11: gaveUp({ next: 'report' }),
  // Locks at 0, 21 and 42 seconds, a schema that moved in between; then locks
  // each second up to 60, counted from the first one.
  B12: gaveUp({
    exitCode: 1,
    opens: 23,
    lastStart: 60_000,
    waits: 20,
    next: 'stop others',
    schema: 'moved +2',
    notices: 'few',
  }),
  B13: opened({ opens: 3, lastStart: 101_000, waits: 1, notices: 2 }),
  B14opens: opened({}),
  B14fails: gaveUp({ opens: 2, next: 'report', schema: 'absent', notices: 1 }),
  B15: gaveUp({ next: 'report', schema: 'absent' }),
  B16: gaveUp({ opens: 2, next: 'update', schema: 'moved +4', notices: 1 }),
  B17: AFTER_ONE_LOCK,
  B19: gaveUp({ exitCode: 1, opens: 61, lastStart: 60_000, waits: 60, next: 'stop others', notices: 'few' }),
} satisfies Record<string, RetryView>;

/** Waiting for a lock adds no copy and pushes none out; the start that migrates takes one. */
export const COPIES_ROWS = {
  A6b: { lost: [], added: 0, partial: 0 },
  B18: { lost: [], added: 1, partial: 0 },
  B19: { lost: [], added: 0, partial: 0 },
} satisfies Record<string, CopiesView>;

/** Least time between the notice of a lock and the next open: a second, less what a timer may be early. */
export const LEAST_LOCK_WAIT_MS = 900;

/** The real parts together: one lock, released at the notice. */
export const REAL_LOCK_ROW = {
  result: { ok: true },
  notices: 1,
  waited: true,
  version: 'latest',
  copies: COPIES_ROWS.B18,
};

// ---------------------------------------------------------------------------
// The database side
// ---------------------------------------------------------------------------

export const ERROR_CODES = {
  newerSchema: 'CM_DB_NEWER_SCHEMA',
  migrationFailed: 'CM_DB_MIGRATION_FAILED',
  backupFailed: 'CM_DB_BACKUP_FAILED',
  backupDamaged: 'CM_DB_BACKUP_DAMAGED',
  backupChanged: 'CM_DB_BACKUP_CHANGED',
} as const;

export const SKIP_VARIABLE = 'CM_DB_SKIP_MIGRATION_BACKUP';

export function newerSchemaText(found: number, supported: number): string {
  return (
    `This database (schema v${found}) was created by a newer version of CommandMate ` +
    `(this build supports up to v${supported}). Please update: commandmate update`
  );
}

export const MIGRATION_FAILED_TEXT = 'Migration 1 (simulated) failed: simulated failure';

export function backupNotWrittenText(dir: string): string {
  return (
    'Could not back up the database before migrating it (v1 -> v2). No migration was run. ' +
    `Backup directory: ${dir}. Reason: EACCES: permission denied, open. ` +
    'To start without the backup (e.g. when disk space is short), set CM_DB_SKIP_MIGRATION_BACKUP=1.'
  );
}

// ---------------------------------------------------------------------------
// The real server.ts
// ---------------------------------------------------------------------------

export const BOOT_ROWS = {
  D1: {
    settled: true,
    listens: [],
    exits: [78],
    headlinesOnStderr: 1,
    headlinesOnStdout: 0,
    reasonOnStderr: true,
    lastStderrLine: 'Exit code: 78',
  },
  D2: {
    settled: true,
    order: ['port', 'database', 'auto-yes record', 'listen remote', 'listen local'],
    exits: [],
    cleanupStarts: 1,
  },
  D3: {
    settled: true,
    databaseOpens: 0,
    listens: [],
    exits: [1],
    stderr: ['Port <port> is already in use'],
    databaseFile: false,
    databaseFolder: false,
  },
  D4: { settled: true, record: 'same bytes' },
  D5: { settled: true, listens: [], exits: [1], saidWhy: true, unhandled: 0 },
  D6: {
    settled: true,
    whileOpening: { SIGTERM: 0, SIGINT: 0 },
    afterStart: { SIGTERM: 1, SIGINT: 1 },
  },
  D7: { settled: true, injectedFailures: 1, listens: ['local'], exits: [] },
  D8: {
    settled: true,
    exits: [],
    lines: [
      'out: Current schema version: <latest>',
      'out: Schema is up to date',
      '-- listen --',
      'out: > Ready on http://127.0.0.1:<port>',
      'out: > WebSocket server ready',
      'out: Running database migrations...',
      'out: Current schema version: <latest>',
      'out: Schema is up to date',
      'out: tmux session namespace: abcd5002',
      'out: [INFO] [adopt-legacy-sessions] adopt-legacy:complete',
      'err: Warning: No repository paths configured',
      'err: Set WORKTREE_REPOS (comma-separated) or MCBD_ROOT_DIR',
      'out: [INFO] [tmux-read-mode] read-mode:ready',
      'out: Reading mode ready: press prefix+F7 in an attached CommandMate session',
    ],
  },
  D9: { settled: true, looked: true, listensAtLook: 0, realListens: 0, listens: ['local'] },
  D10any: { settled: true, hosts: ['127.0.0.1'], listens: ['local'] },
  D10localhost: { settled: true, hosts: ['first address of localhost'], listens: ['local'] },
  D11: { settled: true, looked: true, databaseOpened: true, listens: ['local'], exits: [] },
  D12: { settled: true, listens: [], databaseOpens: 0, exits: [78], databaseNotResolved: true },
};
