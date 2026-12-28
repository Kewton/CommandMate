/**
 * Issue #5021: the expected answers of the two tables, written by hand.
 *
 * Nothing here is imported from `src/`, and nothing is worked out from what the
 * product does today. The ports, paths and Provider name are the ones the table
 * hands to the product, repeated here as literals.
 */

// ---------------------------------------------------------------------------
// Table 1: may this server open its port without authentication?
// ---------------------------------------------------------------------------

export const AUTHS = ['なし', '形の壊れたハッシュ', 'all', 'remote-only'] as const;
export type Auth = (typeof AUTHS)[number];

export const RECORDS = ['生きた口', '無し', '読めない', '期限切れ', '途中', 'gone'] as const;
export type RecordState = (typeof RECORDS)[number];

export const EARLIER_AUTHS = ['all', 'remote-only'] as const;
export type EarlierAuth = (typeof EARLIER_AUTHS)[number];

export const PORTS = ['前の元ポート', '前の公開用ポート', '別のポート'] as const;
export type PortChoice = (typeof PORTS)[number];

export const PLACES = ['自分', '他'] as const;
export type Place = (typeof PLACES)[number];

export interface JudgeRow {
  認証: Auth;
  記録: RecordState;
  前の認証: EarlierAuth;
  ポート: PortChoice;
  置き場: Place;
}

export type JudgeAnswer =
  | { kind: 'safe' }
  | { kind: 'exposed'; place: 'own' | 'other'; path: string; provider: string; port: number }
  | { kind: 'unknown'; place: 'own' | 'other'; what: string; path: string }
  /** The function is not there; `found` is what `typeof` says about it. */
  | { kind: 'no-function'; found: string };

const RECORD_PATH: Record<Place, string> = {
  自分: '/fake-own/remote.json',
  他: '/fake-other/remote.json',
};

const PLACE_ID: Record<Place, 'own' | 'other'> = { 自分: 'own', 他: 'other' };

/** The port outsiders reach: the one the earlier session was pointed at. */
const REACHED_PORT: Record<EarlierAuth, { name: PortChoice; port: number }> = {
  all: { name: '前の元ポート', port: 39_601 },
  'remote-only': { name: '前の公開用ポート', port: 39_602 },
};

export function judgeOracle(raw: Record<string, unknown>): JudgeAnswer {
  const row = raw as unknown as JudgeRow;
  // Only a well-formed hash with every port covered protects the main port.
  if (row.認証 === 'all') return { kind: 'safe' };
  if (row.記録 === '無し' || row.記録 === 'gone') return { kind: 'safe' };
  const place = PLACE_ID[row.置き場];
  const path = RECORD_PATH[row.置き場];
  if (row.記録 === '読めない') return { kind: 'unknown', place, what: 'record', path };
  // Live, past its deadline, or still being opened: the door may be open.
  const reached = REACHED_PORT[row.前の認証];
  if (row.ポート !== reached.name) return { kind: 'safe' };
  return { kind: 'exposed', place, path, provider: 'tailscale-serve', port: reached.port };
}

// ---------------------------------------------------------------------------
// Table 2: every way in, against every kind of record, without authentication
// ---------------------------------------------------------------------------

export const ENTRIES = [
  'start --daemon',
  '前面の start',
  '端末の update',
  'サーバー本体',
  'stop',
  'stop --issue',
] as const;
export type Entry = (typeof ENTRIES)[number];

export const LEFTOVERS = [
  '無し',
  '閉じられる',
  '確かめられない',
  '読めない',
  '他の置き場',
  '違うポート',
] as const;
export type Leftover = (typeof LEFTOVERS)[number];

export interface EntryRow {
  入口: Entry;
  記録: Leftover;
}

export interface EntryAnswer {
  /**
   * What happened, in order. `見る` is a look at whether the port is taken;
   * looks at the same address in a row count once.
   */
  order: string[];
  code: number | string;
  /** Which of the agreed messages were shown, by a short name, in order. */
  messages: string[];
  providerCalls: number;
  /** The record after the command, against its bytes before it. */
  record: '無し' | '元の字のまま' | '別の字';
}

const LOOK = '見る 127.0.0.1:39601';

/** The entry's own steps when nothing is in the way. */
const STEPS: Record<Entry, { before: string[]; go: string[] }> = {
  'start --daemon': { before: [LOOK], go: ['起動'] },
  '前面の start': { before: [], go: ['起動'] },
  '端末の update': { before: [], go: ['停止', LOOK, '導入', LOOK, '起動'] },
  サーバー本体: { before: [], go: ['listen'] },
  stop: { before: [], go: ['停止', LOOK] },
  'stop --issue': { before: [], go: ['停止', LOOK] },
};

function unhindered(entry: Entry, record: EntryAnswer['record']): EntryAnswer {
  const { before, go } = STEPS[entry];
  return { order: [...before, ...go], code: 0, messages: [], providerCalls: 0, record };
}

/** Closed first, then the entry's own steps. */
function closedFirst(entry: Entry): EntryAnswer {
  const { before, go } = STEPS[entry];
  // The foreground start looks at the published port just before closing.
  const look = entry === '前面の start' ? [LOOK] : before;
  return {
    order: [...look, '閉じる', ...go],
    code: 0,
    messages: ['もう開いていない'],
    providerCalls: 1,
    record: '無し',
  };
}

const REFUSED_CODE: Partial<Record<Entry, number>> = {
  'start --daemon': 3,
  '前面の start': 3,
  '端末の update': 4,
  サーバー本体: 78,
};

/** Refused without touching the door. */
function refused(entry: Entry, message: string): EntryAnswer {
  const tail = entry === '端末の update' ? ['更新の中止'] : [];
  return {
    order: [...STEPS[entry].before],
    code: REFUSED_CODE[entry] ?? 'この入口は断らない',
    messages: [message, ...tail],
    providerCalls: 0,
    record: '元の字のまま',
  };
}

/** `stop`: the server is always stopped, whatever became of the door. */
function stopOracle(entry: 'stop' | 'stop --issue', leftover: Leftover): EntryAnswer {
  const plain = STEPS[entry].go;
  switch (leftover) {
    case '無し':
      return unhindered(entry, '無し');
    case '閉じられる':
      return closedFirst(entry);
    case '確かめられない':
      return {
        order: ['閉じる', ...plain],
        code: 4,
        messages: ['止めたが閉じたと確かめられない'],
        providerCalls: 1,
        record: '元の字のまま',
      };
    case '読めない':
      return entry === 'stop'
        ? {
            order: [...plain],
            code: 4,
            messages: ['記録を読めず公開が無いと確かめられない'],
            providerCalls: 0,
            record: '元の字のまま',
          }
        : {
            order: [...plain],
            code: 0,
            messages: ['記録を読めず何も閉じていない'],
            providerCalls: 0,
            record: '元の字のまま',
          };
    case '他の置き場':
      return unhindered(entry, '元の字のまま');
    case '違うポート':
      // Without --issue the session goes with the server, whatever its port.
      return entry === 'stop' ? closedFirst(entry) : unhindered(entry, '元の字のまま');
  }
}

export function entryOracle(raw: Record<string, unknown>): EntryAnswer {
  const { 入口: entry, 記録: leftover } = raw as unknown as EntryRow;
  if (entry === 'stop' || entry === 'stop --issue') return stopOracle(entry, leftover);

  switch (leftover) {
    case '無し':
      return unhindered(entry, '無し');
    case '違うポート':
      return unhindered(entry, '元の字のまま');
    case '読めない':
      return refused(entry, '記録を読めない');
    case '他の置き場':
      return refused(entry, '公開されているかもしれない');
    case '閉じられる':
      // The server itself never closes a door; it only refuses to open its own.
      return entry === 'サーバー本体'
        ? refused(entry, '公開されているかもしれない')
        : closedFirst(entry);
    case '確かめられない': {
      if (entry === 'サーバー本体') return refused(entry, '公開されているかもしれない');
      const look = entry === '前面の start' ? [LOOK] : STEPS[entry].before;
      return {
        ...refused(entry, '前の公開を閉じたと確かめられない'),
        order: [...look, '閉じる'],
        providerCalls: 1,
      };
    }
  }
}
