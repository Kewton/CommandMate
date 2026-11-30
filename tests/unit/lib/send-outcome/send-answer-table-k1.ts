/**
 * The K1 table's rows and the fact each reader is expected to give (Issue #4638, K1 §4-2).
 *
 * Moved here unchanged from `send-answer-readers-k1.test.ts` (its `it` / `describe` are where they
 * were), so the terminal pane's table (`TerminalSplitPaneContent-send-unknown-4638.test.tsx`, #4638
 * S15) reads the very same rows and the same `expected(row, 'R2')` — not a copy, and not the product's
 * own reading.
 */

import { classifySendAnswer, type SendAnswerRow, type SendFact } from '@/lib/send-outcome/classify-send-answer';
import { K1_EXTRA_ROWS, Q1_ROWS, TRANSPORT_ROWS, WIRE_ROWS, type TransportRow, type Wire } from './send-answer-rows';
import type { SendReaderId } from './send-post-sites-k1';

/** One row: an answer off the wire, or a request that threw. */
export type Row =
  | { key: string; kind: 'response'; answer: Wire }
  | { key: string; kind: 'error'; transport: TransportRow };

/** §2.2 rows neither shared table has (in `send-answer-rows.ts`, shared with relay-io's copy table, #4638). */
export const EXTRA_ROWS = K1_EXTRA_ROWS;

export const ROWS: Row[] = [
  ...WIRE_ROWS.map((w): Row => ({
    key: `wire ${w.row} ${w.name}`,
    kind: 'response',
    answer: { status: w.status, contentType: w.contentType, body: w.body, redirectedToLogin: w.redirectedToLogin },
  })),
  ...Q1_ROWS.map((q): Row => ({ key: `2xx ${q.name}`, kind: 'response', answer: q.answer })),
  ...EXTRA_ROWS.map((e): Row => ({ key: `extra ${e.name}`, kind: 'response', answer: e.answer })),
  ...TRANSPORT_ROWS.map((t): Row => ({ key: `transport ${t.row} ${t.name}`, kind: 'error', transport: t })),
];

export function canon(row: Row): { fact: SendFact; row: SendAnswerRow } {
  const classified = row.kind === 'error'
    ? classifySendAnswer({ kind: 'error', error: row.transport.cliError })
    : classifySendAnswer({
      kind: 'response', status: row.answer.status, contentType: row.answer.contentType, bodyText: row.answer.body,
    });
  return { fact: classified.fact, row: classified.row };
}

/** An intended difference, by row key and the readers it applies to. */
export interface DRow {
  id: string;
  readers: readonly SendReaderId[];
  fact: SendFact;
  why: string;
}

export const SCREEN_LIKE: readonly SendReaderId[] = ['R2', 'R3', 'R4'];

export const D_ROWS: Record<string, DRow> = {
  'extra N5 409 PROMPT_WAITING without sendOutcome': {
    id: 'D1', readers: SCREEN_LIKE, fact: 'unknown',
    why: "the screen talks to its own origin's server, which puts sendOutcome on these (N1); C10 reads a 4xx without it as unknown",
  },
  'extra N5 503 ROSTER_CHANGED without sendOutcome': {
    id: 'D1', readers: SCREEN_LIKE, fact: 'unknown',
    why: 'as above; a 5xx without sendOutcome is unknown on the screen (C10)',
  },
  'extra U2 403 AUTH_REQUIRED (code on the wrong status)': {
    id: 'D5', readers: SCREEN_LIKE, fact: 'not_sent',
    why: 'the screen reads the middleware code alone; the middleware never answers this pair',
  },
  "2xx S3 ask only, sendState 'sent'": {
    id: 'D6', readers: SCREEN_LIKE, fact: 'unknown',
    why: 'the screen resolves on a ChatMessage only (human decision a, #4603); the screen never sends an ask',
  },
  "2xx S3 ask only, sendState 'not_sent'": {
    id: 'D6', readers: SCREEN_LIKE, fact: 'unknown',
    why: 'as above; unknown is the safer side of not_sent',
  },
  // #4638 review b P2-1 (disposition 2): U1 by the ask alone. The screen reads the sendOutcome, as it always does.
  "extra U1 409 sendOutcome not_sent, ask.sendState 'sent'": {
    id: 'D6', readers: SCREEN_LIKE, fact: 'not_sent',
    why: 'the screen never sends an ask, so its answers never carry one: it reads the sendOutcome alone (the server answers an ask only to a request with an askId)',
  },
  "extra U1 409 sendOutcome not_sent, ask.sendState 'send_unknown'": {
    id: 'D6', readers: SCREEN_LIKE, fact: 'not_sent',
    why: 'as above',
  },
  "extra N8 409 ask.sendState 'not_sent' without sendOutcome": {
    id: 'D6', readers: SCREEN_LIKE, fact: 'unknown',
    why: 'the screen never sends an ask, so its answers never carry one (the parity table leaves N8 out for this)',
  },
};

export function expected(row: Row, reader: SendReaderId): { fact: SendFact; row?: SendAnswerRow; d?: DRow } {
  const d = D_ROWS[row.key];
  if (d && d.readers.includes(reader)) return { fact: d.fact, d };
  return canon(row);
}
