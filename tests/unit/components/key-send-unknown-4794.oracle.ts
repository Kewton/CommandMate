/**
 * The table of Issue #4794: what each of the seven send readers shows and does for each reply, and
 * the words of the two new notices — the oracle of `key-send-unknown-4794.test.tsx`.
 *
 * Hand-written for Issue #4794, not read off the product:
 *
 *  - 答えの読み: an unanswered 500 (`sendOutcome: 'unknown'`, no `code`), a non-JSON 5xx, a 409
 *    `SEND_OPERATION_IN_PROGRESS`, and a rejected fetch (not the page gate) are all "delivery
 *    unknown". A 500 that carries `code`, a JSON 5xx, another 4xx (also a non-JSON 404) and the gate
 *    refusal stay what they were.
 *  - 入口ごとの見せ方と字: the three approval readers and plan review only become `partial` (their words are today's);
 *    the PC direct-input bar shows the new `keySend.directInputMayHaveArrived`; the phone direct-input
 *    keyboard is unchanged; special keys and interrupt show the one new `keySend.mayHaveArrived`
 *    toast (warning) only when delivery is unknown.
 *  - 不変条件: an unknown reply never asks to send again; one press is one POST; success, ordinary failure
 *    and gate refusal stay as they were; one notice per (worktree, target) replaces the previous one.
 *
 * This file imports nothing — neither the product nor another test.
 * It also holds the hand-written rows of the boundary table for `isUnknownDeliveryReply` (nine rows).
 *
 * Not a test file: vitest collects `*.test.*` only.
 */

// ---------------------------------------------------------------------------------------------
// The words (入口ごとの見せ方と字, ja and en verbatim)

export const NEW_MESSAGES = {
  ja: {
    directInput: '応答がありませんでした。操作が届いた可能性があります。画面を確認してから操作してください。',
    keySend: '{target}: 応答がありませんでした。操作が届いた可能性があります。画面を確認してから操作してください。',
  },
  en: {
    directInput: 'No reply came back. It may have reached the agent. Check the screen before doing anything else.',
    keySend: '{target}: No reply came back. It may have reached the agent. Check the screen before doing anything else.',
  },
} as const;

/** The words an unknown-delivery notice must never contain (表と足す行). */
export const FORBIDDEN_RESEND_WORDS = [
  'もう一度',
  '再試行',
  '送り直',
  'try again',
  'trying again',
  'send again',
] as const;

/** Today's words the four approval/plan-review readers show (the ja dictionary, unchanged). */
const JA_PROMPT_PARTIAL =
  '回答の途中で止まりました。一部のキーが届いた可能性があります。画面を確認してから答え直してください。';
const JA_PROMPT_FAILED = '送信に失敗しました。もう一度お試しください。';
const JA_PLAN_MAY_HAVE_ARRIVED =
  '応答がありませんでした。届いた可能性があります。画面を確認してから操作し直してください。';
const JA_PLAN_GENERIC = '送信できませんでした。';
const JA_DIRECT_INPUT_ERROR = '送信できませんでした。セッションの状態を確認してください。';

/** The `{target}` of the `keySend.mayHaveArrived` notice is `instanceId ?? cliToolId`. */
export function keySendMayHaveArrived(target: string): string {
  return NEW_MESSAGES.ja.keySend.replace('{target}', target);
}

// ---------------------------------------------------------------------------------------------
// The readers (不変条件 J1: 7 つの読み手 承認 3・plan review・直接入力・特殊キー・中断 が同じ答えの読みをする)

export const READERS = [
  { id: 'approval-phone-screen', label: '承認・質問の答え(スマホ画面 /prompt-response)', kind: 'approval' },
  { id: 'approval-phone-respond', label: '承認・質問の答え(スマホの承認 /respond)', kind: 'approval' },
  { id: 'approval-pc-split', label: '承認・質問の答え(PCの分割)', kind: 'approval' },
  { id: 'plan-review', label: 'plan review', kind: 'plan-review' },
  { id: 'direct-input-pc', label: '直接入力(PCの帯)', kind: 'direct-input' },
  { id: 'special-keys', label: '特殊キー', kind: 'special-keys' },
  { id: 'interrupt', label: '中断', kind: 'interrupt' },
] as const;

export type ReaderSpec = (typeof READERS)[number];
export type ReaderId = ReaderSpec['id'];

// ---------------------------------------------------------------------------------------------
// The replies (表と足す行: every reply kind on the axis)

export type ReplyId =
  | 'answered-200'
  | 'unknown-500'
  | 'unknown-500-with-code'
  | 'failed-500'
  | 'in-progress-409'
  | 'key-conflict-409'
  | 'not-found-404'
  | 'no-reply'
  | 'gate-refused'
  | 'non-json-500'
  | 'non-json-502'
  | 'non-json-504'
  | 'non-json-404';

/** What the POST gets: a JSON reply, a non-JSON reply, a rejected fetch, or the page's gate refusal. */
export type ReplySpec =
  | { readonly kind: 'json'; readonly status: number; readonly body: Record<string, unknown> }
  | { readonly kind: 'text'; readonly status: number; readonly text: string }
  | { readonly kind: 'reject' }
  | { readonly kind: 'gate' };

/** The order of the reply axis (表と足す行). */
export const REPLY_IDS: readonly ReplyId[] = [
  'answered-200',
  'unknown-500',
  'unknown-500-with-code',
  'failed-500',
  'in-progress-409',
  'key-conflict-409',
  'not-found-404',
  'no-reply',
  'gate-refused',
  'non-json-500',
  'non-json-502',
  'non-json-504',
  'non-json-404',
];

export const REPLIES: Readonly<Record<ReplyId, ReplySpec>> = {
  'answered-200': { kind: 'json', status: 200, body: { success: true } },
  // The shape the key routes finish an unanswered operation with (`UNANSWERED_ROUTE_OPERATION`):
  // 500, `sendOutcome: 'unknown'`, and NO `code`.
  'unknown-500': {
    kind: 'json',
    status: 500,
    body: { error: 'The request ended with no answer', sendOutcome: 'unknown' },
  },
  // A 500 that carries `code` is NOT read as unknown (#4684 pins its 409 sibling; 答えの読み "今のまま").
  'unknown-500-with-code': {
    kind: 'json',
    status: 500,
    body: { error: 'x', code: 'SEND_OPERATION_IN_PROGRESS', sendOutcome: 'unknown' },
  },
  'failed-500': { kind: 'json', status: 500, body: { error: 'Failed to send' } },
  'in-progress-409': {
    kind: 'json',
    status: 409,
    body: { error: 'x', code: 'SEND_OPERATION_IN_PROGRESS', sendOutcome: 'unknown' },
  },
  'key-conflict-409': {
    kind: 'json',
    status: 409,
    body: { error: 'x', code: 'SEND_OPERATION_KEY_CONFLICT', sendOutcome: 'not_sent' },
  },
  'not-found-404': { kind: 'json', status: 404, body: { error: 'Worktree not found' } },
  'no-reply': { kind: 'reject' },
  'gate-refused': { kind: 'gate' },
  'non-json-500': { kind: 'text', status: 500, text: 'Internal Server Error' },
  'non-json-502': { kind: 'text', status: 502, text: '<html><body>Bad Gateway</body></html>' },
  'non-json-504': { kind: 'text', status: 504, text: 'Gateway Timeout' },
  'non-json-404': { kind: 'text', status: 404, text: 'Not Found' },
};

/** Replies read as "delivery unknown" (答えの読み). */
const UNKNOWN_REPLIES: readonly ReplyId[] = [
  'unknown-500',
  'in-progress-409',
  'no-reply',
  'non-json-500',
  'non-json-502',
  'non-json-504',
];

/**
 * The hand-written boundary rows of `isUnknownDeliveryReply(status, body)`: the status, the parsed
 * body (null when it could not be read) and the expected reading.
 */
export interface DeliveryBoundaryRow {
  readonly name: string;
  readonly status: number;
  readonly body: unknown;
  readonly expected: boolean;
}

export const DELIVERY_BOUNDARY_ROWS: readonly DeliveryBoundaryRow[] = [
  { name: '境目: 503・読めない本文 → 不明', status: 503, body: null, expected: true },
  { name: '境目: 500・JSON の配列 → 不明', status: 500, body: [], expected: true },
  { name: '境目: 500・JSON の文字列 → 不明', status: 500, body: 'x', expected: true },
  { name: '境目: 500・JSON の数 → 不明', status: 500, body: 1, expected: true },
  { name: '境目: 502・object で sendOutcome unknown → 今のまま', status: 502, body: { error: 'x', sendOutcome: 'unknown' }, expected: false },
  { name: '境目: 503・object で sendOutcome unknown → 今のまま', status: 503, body: { error: 'x', sendOutcome: 'unknown' }, expected: false },
  { name: '境目: 503・object → 今のまま', status: 503, body: { error: 'x' }, expected: false },
  { name: '境目: 404・JSON の配列 → 今のまま', status: 404, body: [], expected: false },
  { name: '境目: 200・読めない本文 → 今のまま', status: 200, body: null, expected: false },
];

/** Row-name labels; the replies that were green before the fix carry 対照 in their name. */
export const REPLY_LABELS: Readonly<Record<ReplyId, string>> = {
  'answered-200': '対照: 200 success',
  'unknown-500': '500 unknown（sendOutcome unknown・code なし）',
  'unknown-500-with-code': '対照: 500 unknown + code（code つきの 500 は不明と読まない）',
  'failed-500': '対照: 500 ふつう（JSON の object）',
  'in-progress-409': '409 進行中（SEND_OPERATION_IN_PROGRESS）',
  'key-conflict-409': '対照: 409 鍵の食い違い（SEND_OPERATION_KEY_CONFLICT）',
  'not-found-404': '対照: 404（JSON）',
  'no-reply': '答えなし（fetch が投げた）',
  'gate-refused': '対照: 門の断り',
  'non-json-500': 'JSON でない 500',
  'non-json-502': 'JSON でない 502',
  'non-json-504': 'JSON でない 504',
  'non-json-404': '対照: JSON でない 404',
};

// ---------------------------------------------------------------------------------------------
// What one press leaves behind

export type ToastLevel = 'success' | 'error' | 'warning' | 'info';

export interface ToastShown {
  readonly type: ToastLevel;
  readonly text: string;
}

export interface Observed {
  /** Every toast on screen, in order: its number and type, and its full text. */
  readonly toasts: readonly ToastShown[];
  /** The reader's own inline sentence (plan review / direct input), full text, or null. */
  readonly inline: string | null;
  /** How many POSTs one press sent (gate refusal sends none). */
  readonly posts: number;
  /** How many screen refreshes the reader asked for (refresh / fetchCurrentOutput / onKeysSent / onInterrupt). */
  readonly refreshes: number;
}

const TOAST_PARTIAL: ToastShown = { type: 'warning', text: JA_PROMPT_PARTIAL };
const TOAST_FAILED: ToastShown = { type: 'error', text: JA_PROMPT_FAILED };

function isUnknown(reply: ReplyId): boolean {
  return UNKNOWN_REPLIES.includes(reply);
}

function shownOf(reader: ReaderSpec, reply: ReplyId): { toasts: readonly ToastShown[]; inline: string | null } {
  if (reply === 'gate-refused') return { toasts: [], inline: null };
  switch (reader.kind) {
    case 'approval':
      if (reply === 'answered-200') return { toasts: [], inline: null };
      return isUnknown(reply)
        ? { toasts: [TOAST_PARTIAL], inline: null }
        : { toasts: [TOAST_FAILED], inline: null };
    case 'plan-review':
      if (reply === 'answered-200') return { toasts: [], inline: null };
      return { toasts: [], inline: isUnknown(reply) ? JA_PLAN_MAY_HAVE_ARRIVED : JA_PLAN_GENERIC };
    case 'direct-input':
      if (reply === 'answered-200') return { toasts: [], inline: null };
      return {
        toasts: [],
        inline: isUnknown(reply) ? NEW_MESSAGES.ja.directInput : JA_DIRECT_INPUT_ERROR,
      };
    case 'special-keys':
    case 'interrupt':
      if (isUnknown(reply)) {
        return {
          toasts: [{ type: 'warning', text: keySendMayHaveArrived('claude') }],
          inline: null,
        };
      }
      return { toasts: [], inline: null };
    default:
      throw new Error(`oracle: unknown reader ${JSON.stringify(reader)}`);
  }
}

/**
 * How many refreshes the press asks for:
 *  - the approval readers refresh on every reply except the gate refusal (today's try/finally);
 *  - plan review only on success (`onKeysSent`);
 *  - direct input only on success (`onSent` after the settle delay);
 *  - special keys refresh for every HTTP answer (even an error one), not for a rejected fetch
 *    (不変条件 J6 = 返す関数は同じ物のまま・読み直しは本文を待たない: "今と同じ時", the body is not awaited for it);
 *  - interrupt only calls `onInterrupt` on success.
 */
function refreshesOf(reader: ReaderSpec, reply: ReplyId): number {
  if (reply === 'gate-refused') return 0;
  switch (reader.kind) {
    case 'approval':
      return 1;
    case 'plan-review':
    case 'direct-input':
    case 'interrupt':
      return reply === 'answered-200' ? 1 : 0;
    case 'special-keys':
      return reply === 'no-reply' ? 0 : 1;
    default:
      throw new Error(`oracle: unknown reader ${JSON.stringify(reader)}`);
  }
}

/** The expected observation of one (reader, reply) pair. */
function expectedOf(reader: ReaderSpec, reply: ReplyId): Observed {
  return {
    ...shownOf(reader, reply),
    posts: reply === 'gate-refused' ? 0 : 1,
    refreshes: refreshesOf(reader, reply),
  };
}

/** The `oracle` of `defineTableTest`: one (reader, reply) row to its expected observation. */
export function tableOracle(row: Record<string, unknown>): Observed {
  const reader = row.reader as ReaderSpec | undefined;
  const reply = row.reply as ReplyId | undefined;
  if (!reader || !reply || !Object.prototype.hasOwnProperty.call(REPLIES, reply)) {
    throw new Error(`oracle: unknown row ${JSON.stringify(row)}`);
  }
  return expectedOf(reader, reply);
}
