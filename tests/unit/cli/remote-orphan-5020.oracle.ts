/**
 * Expected endings of `commandmate remote` for Issue #5020.
 *
 * Written by hand from the required behavior; this module imports nothing and
 * never reads the product. The rule behind every row: whatever the command
 * opened is closed first, then the pairing key, the environment and the server
 * are cleaned up, and only a session that nobody cancelled stays published.
 */

export type Door = 'cloudflare' | 'tailscale';
export type Moment = 'none' | 'before-owned' | 'after-owned' | 'same-turn-as-record';
export type Press = 'ctrl-c' | 'ctrl-c-twice' | 'sigterm' | 'sighup';

export const DOORS: readonly Door[] = ['cloudflare', 'tailscale'];
export const MOMENTS: readonly Moment[] = [
  'none',
  'before-owned',
  'after-owned',
  'same-turn-as-record',
];
export const PRESSES: readonly Press[] = ['ctrl-c', 'ctrl-c-twice', 'sigterm', 'sighup'];

export type RecordKind = '無し' | '途中' | '完成' | '読めない';

/** Everything one run is judged by, compared as a whole. */
export interface RemoteEnd {
  /** Exit code, or a sentence when the run did not end with one. */
  exit: number | string;
  doorOpen: boolean;
  /** How many times a close was attempted (SIGTERM, or `off`). */
  closes: number;
  record: RecordKind;
  keyLeft: boolean;
  serverStops: number;
  /** What was cleaned up, in the order it happened. */
  order: string[];
  /** Lines shown after the routine progress, without level marks, URLs and codes masked. */
  said: string[];
  /** Presses that reached nobody or could not be made. */
  pressProblems: string[];
  /** Listeners the command added and did not remove. */
  listenersLeft: number;
}

export const CLOSED_ORDER: readonly string[] = [
  '口を閉じる',
  '鍵を消す',
  '環境を戻す',
  'サーバーを止める',
];

export function publishedEnd(): RemoteEnd {
  return {
    exit: 0,
    doorOpen: true,
    closes: 0,
    record: '完成',
    keyLeft: true,
    serverStops: 0,
    order: [],
    said: [
      'URL: <URL>',
      'This terminal is too narrow for a scannable QR code. Open this URL instead:',
      '<URL>/login#code=<CODE>',
      'Pairing expires: <TIME>',
    ],
    pressProblems: [],
    listenersLeft: 0,
  };
}

/** Cancelled while nothing had been opened: no door, so nothing to say about one. */
export function cancelledBeforeOpening(): RemoteEnd {
  return {
    exit: 3,
    doorOpen: false,
    closes: 0,
    record: '無し',
    keyLeft: false,
    serverStops: 1,
    order: ['鍵を消す', '環境を戻す', 'サーバーを止める'],
    said: ['Cancelling: nothing will be published.'],
    pressProblems: [],
    listenersLeft: 0,
  };
}

/** Cancelled once the door was being opened: closed once, first, and said so last. */
export function cancelledAndClosed(): RemoteEnd {
  return {
    exit: 3,
    doorOpen: false,
    closes: 1,
    record: '無し',
    keyLeft: false,
    serverStops: 1,
    order: [...CLOSED_ORDER, '終わりの知らせ'],
    said: ['Cancelling: closing the remote session.', 'The remote session was closed.'],
    pressProblems: [],
    listenersLeft: 0,
  };
}

/** Cancelled just as the session was recorded: the URL line was already out. */
export function cancelledWithRecord(): RemoteEnd {
  const end = cancelledAndClosed();
  return { ...end, said: ['URL: <URL>', ...end.said] };
}

/** Neither the door nor the way of pressing changes the answer; the moment does. */
export function remoteOrphanOracle(row: Record<string, unknown>): RemoteEnd {
  switch (row.moment as Moment) {
    case 'none':
      return publishedEnd();
    case 'before-owned':
      return cancelledBeforeOpening();
    case 'after-owned':
      return cancelledAndClosed();
    case 'same-turn-as-record':
      return cancelledWithRecord();
  }
}
