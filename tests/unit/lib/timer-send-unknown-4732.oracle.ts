/**
 * The tables of Issue #4732: what the timer stores for a send whose delivery is
 * unknown, and what the list and the detail show for each recorded row.
 *
 * Hand-written for Issue #4732, not read off the product: the words of the two
 * new messages, the marker at the head of the reason, the old recovery sentence
 * shown as unknown, and the rows where the old behaviour stays.
 *
 * This file imports nothing — neither the product nor another test.
 * Not a test file: vitest collects `*.test.*` only.
 */

export const DELIVERY_UNKNOWN_MARK = '[delivery_unknown] ';

export const OLD_STUCK_SENDING_RECOVERY_ERROR =
  "Recovered from a stuck 'sending' state after a server restart.";

export const STUCK_SENDING_RECOVERY_ERROR = `${DELIVERY_UNKNOWN_MARK}${OLD_STUCK_SENDING_RECOVERY_ERROR}`;

export const NEW_MESSAGES = {
  ja: {
    status: '失敗（届いたか不明）',
    notice:
      '届いたかどうか分かりません。タイマーを作り直すと、同じメッセージが 2 回届くことがあります。先に送り先の画面で、届いていないことを確かめてください。',
  },
  en: {
    status: 'Failed (delivery unknown)',
    notice:
      "It is not known whether this message arrived. If you create the timer again, the same message may arrive twice. First check the target's screen to confirm it did not arrive.",
  },
} as const;

// ---------------------------------------------------------------------------
// The recorded result of one timer: the send ending × the send ticket × the fence
// ---------------------------------------------------------------------------

export type EndingId = 'result-not-ok' | 'throws';

export type TicketId =
  | 'untouched'
  | 'body-started'
  | 'dispatch-unknown'
  | 'dispatch-not-sent'
  | 'earlier-dispatch-unknown'
  | 'not-sent-then-body';

export type FenceId = 'none' | 'target-changed';

export const ENDINGS: readonly EndingId[] = ['result-not-ok', 'throws'];

export const TICKETS: readonly TicketId[] = [
  'untouched',
  'body-started',
  'dispatch-unknown',
  'dispatch-not-sent',
  'earlier-dispatch-unknown',
  'not-sent-then-body',
];

export const FENCES: readonly FenceId[] = ['none', 'target-changed'];

export const ENDING_LABELS: Readonly<Record<EndingId, string>> = {
  'result-not-ok': '終わり方: !result.ok',
  throws: '終わり方: 投げる',
};

export const TICKET_LABELS: Readonly<Record<TicketId, string>> = {
  untouched: '対照: 札は手付かず',
  'body-started': '札: 本文を始めた',
  'dispatch-unknown': '札: dispatch が不明',
  'dispatch-not-sent': '対照: dispatch が not_sent で片付いた',
  'earlier-dispatch-unknown': '札: 前の dispatch が不明のまま次が not_sent',
  'not-sent-then-body': '札: dispatch が not_sent で片付いた後に本文を始めた',
};

export const FENCE_LABELS: Readonly<Record<FenceId, string>> = {
  none: '柵の分類: 無し',
  'target-changed': '柵の分類: target-changed',
};

export const SEND_FAILED_ERROR = 'send failed';
export const THROWN_ERROR = 'send threw';
export const TARGET_CHANGED_ERROR = 'send target changed: tool-changed';

export interface TimerObservation {
  status: string | null;
  error: string | null;
  sentAtPresent: boolean;
  sends: number;
}

export function isDeliveryUnknownTicket(ticket: TicketId): boolean {
  return (
    ticket === 'body-started' ||
    ticket === 'dispatch-unknown' ||
    ticket === 'earlier-dispatch-unknown' ||
    ticket === 'not-sent-then-body'
  );
}

export function baseFailureReason(ending: EndingId, fence: FenceId): string {
  if (ending === 'result-not-ok') {
    return fence === 'target-changed'
      ? `[target_changed] ${TARGET_CHANGED_ERROR}`
      : `[send] ${SEND_FAILED_ERROR}`;
  }
  return fence === 'target-changed' ? `[target_changed] ${TARGET_CHANGED_ERROR}` : THROWN_ERROR;
}

export function timerTableOracle(row: Record<string, unknown>): TimerObservation {
  const ending = row.ending as EndingId;
  const ticket = row.ticket as TicketId;
  const fence = row.fence as FenceId;
  if (!ENDINGS.includes(ending) || !TICKETS.includes(ticket) || !FENCES.includes(fence)) {
    throw new Error(`timerTableOracle: unknown row ${JSON.stringify(row)}`);
  }
  const base = baseFailureReason(ending, fence);
  return {
    status: 'failed',
    error: isDeliveryUnknownTicket(ticket) ? `${DELIVERY_UNKNOWN_MARK}${base}` : base,
    sentAtPresent: false,
    sends: 1,
  };
}

// ---------------------------------------------------------------------------
// The screen: the recorded row × where it is shown × the language
// ---------------------------------------------------------------------------

export type ScreenRowId =
  | 'delivery-unknown'
  | 'plain-failure'
  | 'legacy-recovery'
  | 'sent-with-mark'
  | 'failed-no-reason'
  | 'mark-in-the-middle'
  | 'legacy-recovery-with-suffix';

export interface ScreenTimerFixture {
  status: 'failed' | 'sent';
  error: string | null;
}

export interface ScreenRowSpec {
  label: string;
  timer: ScreenTimerFixture;
  deliveryUnknown: boolean;
}

export const SCREEN_ROWS: Readonly<Record<ScreenRowId, ScreenRowSpec>> = {
  'delivery-unknown': {
    label: '届いたか不明（印が先頭）',
    timer: { status: 'failed', error: `${DELIVERY_UNKNOWN_MARK}[send] tmux session not found` },
    deliveryUnknown: true,
  },
  'plain-failure': {
    label: '対照: ふつうの失敗',
    timer: { status: 'failed', error: '[send] tmux session not found' },
    deliveryUnknown: false,
  },
  'legacy-recovery': {
    label: '前の版の復旧の行（印の無い文の全体）',
    timer: { status: 'failed', error: OLD_STUCK_SENDING_RECOVERY_ERROR },
    deliveryUnknown: true,
  },
  'sent-with-mark': {
    label: '対照: sent に印が残った行',
    timer: { status: 'sent', error: `${DELIVERY_UNKNOWN_MARK}[send] tmux session not found` },
    deliveryUnknown: false,
  },
  'failed-no-reason': {
    label: '対照: 理由が null の失敗',
    timer: { status: 'failed', error: null },
    deliveryUnknown: false,
  },
  'mark-in-the-middle': {
    label: '対照: 印が途中に在る理由の失敗',
    timer: { status: 'failed', error: `[send] ${DELIVERY_UNKNOWN_MARK}tmux session not found` },
    deliveryUnknown: false,
  },
  'legacy-recovery-with-suffix': {
    label: '対照: 前の版の復旧の文に続きの字が付いた行',
    timer: { status: 'failed', error: `${OLD_STUCK_SENDING_RECOVERY_ERROR} (again)` },
    deliveryUnknown: false,
  },
};

export const SCREEN_TABLE_ROW_IDS: readonly ScreenRowId[] = [
  'delivery-unknown',
  'plain-failure',
  'legacy-recovery',
  'sent-with-mark',
  'failed-no-reason',
  'mark-in-the-middle',
];

export type ScreenPlace = 'list' | 'detail';
export type ScreenLang = 'ja' | 'en';

export const SCREEN_PLACES: readonly ScreenPlace[] = ['list', 'detail'];
export const SCREEN_LANGS: readonly ScreenLang[] = ['ja', 'en'];

export const SCREEN_PLACE_LABELS: Readonly<Record<ScreenPlace, string>> = {
  list: '一覧の行',
  detail: '詳細',
};

export const SCREEN_LANG_LABELS: Readonly<Record<ScreenLang, string>> = {
  ja: 'ja',
  en: 'en',
};

export interface ScreenObservation {
  status: string | null;
  notice: string | null;
  reason: string | null;
  noticeAboveReason: boolean | null;
}

const FAILED_LABEL: Readonly<Record<ScreenLang, string>> = { ja: '失敗', en: 'Failed' };
const SENT_LABEL: Readonly<Record<ScreenLang, string>> = { ja: '送信済み', en: 'Sent' };

export function screenTableOracle(row: Record<string, unknown>): ScreenObservation {
  const id = row.row as ScreenRowId;
  const place = row.place as ScreenPlace;
  const lang = row.lang as ScreenLang;
  if (
    !Object.prototype.hasOwnProperty.call(SCREEN_ROWS, id) ||
    !SCREEN_PLACES.includes(place) ||
    !SCREEN_LANGS.includes(lang)
  ) {
    throw new Error(`screenTableOracle: unknown row ${JSON.stringify(row)}`);
  }
  const spec = SCREEN_ROWS[id];
  const failed = spec.timer.status === 'failed';
  let status: string;
  if (!failed) status = SENT_LABEL[lang];
  else if (spec.deliveryUnknown) status = NEW_MESSAGES[lang].status;
  else status = FAILED_LABEL[lang];

  if (place === 'list') return { status, notice: null, reason: null, noticeAboveReason: null };
  return {
    status,
    notice: spec.deliveryUnknown ? NEW_MESSAGES[lang].notice : null,
    reason: failed ? spec.timer.error : null,
    noticeAboveReason: spec.deliveryUnknown ? true : null,
  };
}
