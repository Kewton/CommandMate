/**
 * K1-I1 (Issue #4638, k1-send-answer-readers.md §4-1・§4-2): every reader of a `/send` answer reads
 * it to the fact the canonical `classifySendAnswer` (R1) reads — the intended differences are named
 * D rows, nothing else differs.
 *
 * - Rows: §2.2 of the canon (S1–S4, N1–N8, U1–U3) — the shared `WIRE_ROWS` and `TRANSPORT_ROWS`
 *   (#4535's parity table) and `Q1_ROWS` (#4603's 2xx table, D2–D6 among them) from
 *   `send-answer-rows.ts`, plus the §2.2 rows neither has (`EXTRA_ROWS`: N5, D5, N8, the `ask` half
 *   of U1). One test checks every §2.2 row is in.
 * - Columns: the readers R1–R5 come from the `/send` POST allowlist (`send-post-sites-k1.ts`, fixed
 *   by `tests/unit/guards/send-post-sites-k1.test.ts`), not by hand. R6 (the timer) posts nothing:
 *   it reads the send service's result, not an answer, so it is the one column named here.
 * - Cells: what the reader gives, by its shape — the fact (`sent` / `not_sent` / `unknown`), its row
 *   when it gives one, and a reason when it did not say sent — against the canon's `fact` and `row`
 *   (or the D row's fact). Never a single true/false.
 *
 * This unit (S14 #2 t1) makes R1・R2・R5 green. R3・R4 cells that disagree today are `it.todo`,
 * each naming its expected fact and the unit that fixes it (R3: #4638 unit #3, R4: unit #4); a test
 * checks the todo list is exactly today's disagreements. R6 is a todo (its unit is undecided, k1 Q2).
 * #4638's own row (the terminal pane, k1 step 5, S15) is a todo too.
 *
 * Red before the fix (k1 §9 Y5, 8fbe42f45): the R5 cells — `sendAnswerOutcome` read a 2xx as sent
 * whatever its shape, and a 4xx with JSON but no `sendOutcome` as not_sent. Since #4638's second
 * commit it reads by relay-io's JS copy of the canon (form (b)), pinned to the canon row by row in
 * `tests/unit/scripts/flow/relay-io-classify-copy-4638.test.ts`.
 *
 * @vitest-environment node
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  classifySendAnswer,
  type SendAnswerRow,
  type SendFact,
} from '@/lib/send-outcome/classify-send-answer';
import { isSendOutcomeUnknown } from '@/hooks/usePendingMessages';
import { worktreeApi } from '@/lib/api-client';
import { handoffApi } from '@/lib/handoff/screen-client';
import { interpretSendResponse, sendNewTask, type NewTaskSendResult } from '@/lib/new-task/send-new-task';
import { classifySendAnswer as copyClassify, sendNotice } from '../../../../scripts/flow/relay-io.mjs';
import {
  JSON_TYPE,
  K1_EXTRA_ROWS,
  Q1_ROWS,
  TRANSPORT_ROWS,
  WIRE_ROWS,
  toWireResponse,
  type TransportRow,
  type Wire,
} from './send-answer-rows';
import { SEND_POST_SITES, readersOfSites, type AllowedSendPostSite, type SendReaderId } from './send-post-sites-k1';

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

/** One row: an answer off the wire, or a request that threw. */
type Row =
  | { key: string; kind: 'response'; answer: Wire }
  | { key: string; kind: 'error'; transport: TransportRow };

/** §2.2 rows neither shared table has (in `send-answer-rows.ts`, shared with relay-io's copy table, #4638). */
const EXTRA_ROWS = K1_EXTRA_ROWS;

const ROWS: Row[] = [
  ...WIRE_ROWS.map((w): Row => ({
    key: `wire ${w.row} ${w.name}`,
    kind: 'response',
    answer: { status: w.status, contentType: w.contentType, body: w.body, redirectedToLogin: w.redirectedToLogin },
  })),
  ...Q1_ROWS.map((q): Row => ({ key: `2xx ${q.name}`, kind: 'response', answer: q.answer })),
  ...EXTRA_ROWS.map((e): Row => ({ key: `extra ${e.name}`, kind: 'response', answer: e.answer })),
  ...TRANSPORT_ROWS.map((t): Row => ({ key: `transport ${t.row} ${t.name}`, kind: 'error', transport: t })),
];

function canon(row: Row): { fact: SendFact; row: SendAnswerRow } {
  const classified = row.kind === 'error'
    ? classifySendAnswer({ kind: 'error', error: row.transport.cliError })
    : classifySendAnswer({
      kind: 'response', status: row.answer.status, contentType: row.answer.contentType, bodyText: row.answer.body,
    });
  return { fact: classified.fact, row: classified.row };
}

// ---------------------------------------------------------------------------
// Readers (columns)
// ---------------------------------------------------------------------------

/** What a reader gives for one row: its fact, its row when it has one, why when it did not say sent. */
interface ReaderAnswer {
  fact: SendFact;
  row?: SendAnswerRow;
  why?: string;
}

type Reader = (row: Row) => Promise<ReaderAnswer>;

/** The error a browser's `fetch` throws for each transport row (the screen's `ApiError` is built from it). */
function browserFetchError(row: TransportRow): Error {
  const kind = row.screenError.kind;
  if (kind === 'timeout' || kind === 'aborted') return new DOMException('The operation was aborted.', 'AbortError');
  return new TypeError('Failed to fetch');
}

async function withFetch<T>(answer: () => Response, run: () => Promise<T>): Promise<T> {
  vi.stubGlobal('fetch', vi.fn(async () => answer()));
  try {
    return await run();
  } finally {
    vi.unstubAllGlobals();
  }
}

const readR1: Reader = async (row) => {
  const { fact, row: canonRow } = canon(row);
  return { fact, row: canonRow, why: canonRow };
};

/** R2: the screen's own send (`worktreeApi.sendMessage` → `readSendAnswer`), its failure by `isSendOutcomeUnknown`. */
const readR2: Reader = async (row) => {
  const fromError = (error: unknown): ReaderAnswer => {
    const e = error as { kind?: unknown; status?: unknown };
    return { fact: isSendOutcomeUnknown(error) ? 'unknown' : 'not_sent', why: `${String(e.kind)} ${String(e.status)}` };
  };
  if (row.kind === 'error') return fromError(row.transport.screenError);
  return withFetch(() => toWireResponse(row.answer), async () => {
    try {
      await worktreeApi.sendMessage('wt-1', 'hello', { cliToolId: 'claude' });
      return { fact: 'sent' };
    } catch (error) {
      return fromError(error);
    }
  });
};

function dialogAnswer(result: NewTaskSendResult): ReaderAnswer {
  if (result.ok) return { fact: 'sent' };
  return { fact: result.kind === 'unknown' ? 'unknown' : 'not_sent', why: result.kind };
}

/** R3: the New task dialog (`interpretSendResponse`; a throw through `sendNewTask`). */
const readR3: Reader = async (row) => {
  if (row.kind === 'error') {
    const result = await sendNewTask(
      { target: { worktreeId: 'wt-1', instanceId: 'claude' }, cliToolId: 'claude', content: 'hello', autoYesDuration: null },
      async () => {
        throw row.transport.screenError;
      },
    );
    return dialogAnswer(result);
  }
  return dialogAnswer(await interpretSendResponse(toWireResponse(row.answer), { modelRequested: false }));
};

/** R4: the hand-off dialog's text send (`handoffApi.sendText`). */
const readR4: Reader = async (row) => {
  const answer = row.kind === 'error'
    ? () => {
      throw browserFetchError(row.transport);
    }
    : () => toWireResponse(row.answer);
  return withFetch(answer, async () => {
    const result = await handoffApi.sendText('wt-1', 'hello', { cliToolId: 'claude', instanceId: 'claude' });
    if (result.ok) return { fact: 'sent' };
    return {
      fact: result.outcome === 'unknown' ? 'unknown' : 'not_sent',
      why: `${result.outcome ?? 'failed'} ${result.status}${result.code ? ` ${result.code}` : ''}`,
    };
  });
};

const PM = { worktreeId: 'pm-wt', instanceId: 'claude' };
const ROLES = {
  success: true,
  instances: [{ instanceId: 'claude', cliToolId: 'claude', application: { launched: { sessionGeneration: 'gen-1', injectionFingerprint: 'fp-1' } } }],
};

/**
 * R5: the relay watch's notice (`sendNotice` → `sendAnswerOutcome`), the server a fake `fetch`.
 * Its row (#4638 review b P3, disposition 5): `sendAnswerOutcome` gives no row, so the row is the one
 * relay-io's copy of the canon gives for the answer as the fake server served it (status, content-type,
 * text off the `Response`), and the copy's fact must be the notice's — so the R5 cell compares a row.
 */
const readR5: Reader = async (row) => {
  let posts = 0;
  const served: { answer?: { status: number; contentType: string | null; bodyText: string } } = {};
  const fakeFetch = async (url: string, init: RequestInit): Promise<Response> => {
    if (url.endsWith('/instances/roles')) return new Response(JSON.stringify(ROLES), { status: 200, headers: { 'content-type': JSON_TYPE } });
    if (init.method === 'POST' && url.endsWith(`/api/worktrees/${PM.worktreeId}/send`)) {
      posts += 1;
      if (row.kind === 'error') throw row.transport.cliError;
      const response = toWireResponse(row.answer);
      served.answer = { status: response.status, contentType: response.headers.get('content-type'), bodyText: await response.clone().text() };
      return response;
    }
    return new Response(JSON.stringify({ error: 'nf' }), { status: 404 });
  };
  const result = (await sendNotice({ pm: PM, text: 'x' }, { fetch: fakeFetch as never, env: {} })) as { outcome?: string; why?: string };
  expect(posts, 'one POST per notice').toBe(1);
  const fact = result.outcome;
  if (fact !== 'sent' && fact !== 'not_sent' && fact !== 'unknown') throw new Error(`no outcome: ${JSON.stringify(result)}`);
  const copied = (row.kind === 'error'
    ? copyClassify({ kind: 'error', error: row.transport.cliError })
    : copyClassify({ kind: 'response', ...served.answer! })) as { fact: SendFact; row: SendAnswerRow };
  expect(copied.fact, "the copy's fact is the notice's").toBe(fact);
  return { fact, row: copied.row, ...(result.why !== undefined ? { why: result.why } : {}) };
};

/** The columns that read an answer of a `/send` POST, by the allowlist's reader id. */
const POST_READERS: Partial<Record<SendReaderId, Reader>> = { R1: readR1, R2: readR2, R3: readR3, R4: readR4, R5: readR5 };

/**
 * R6, the one reader with no `/send` POST: the timer (`src/lib/timer-manager.ts`) calls the send
 * service (`sendUserMessage`) and reads its result, not an answer. So no wire row reaches it.
 */
const NON_POST_READERS: readonly SendReaderId[] = ['R6'];

const COLUMNS: SendReaderId[] = readersOfSites();

// ---------------------------------------------------------------------------
// The expected fact per cell: the canon's, or a named D row
// ---------------------------------------------------------------------------

/** An intended difference, by row key and the readers it applies to. */
interface DRow {
  id: string;
  readers: readonly SendReaderId[];
  fact: SendFact;
  why: string;
}

const SCREEN_LIKE: readonly SendReaderId[] = ['R2', 'R3', 'R4'];

const D_ROWS: Record<string, DRow> = {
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

function expected(row: Row, reader: SendReaderId): { fact: SendFact; row?: SendAnswerRow; d?: DRow } {
  const d = D_ROWS[row.key];
  if (d && d.readers.includes(reader)) return { fact: d.fact, d };
  return canon(row);
}

// ---------------------------------------------------------------------------
// Cells left for later units (todo), by reader → row keys
// ---------------------------------------------------------------------------

/**
 * R3 (New task dialog): every 2xx is `{ ok: true }` today (k1 §9 Y3) — 20 rows the canon reads unknown (S4, and S1 with
 * an `ask` that is not sent) and the 2 D6 rows. Expected: unknown. Fixed by #4638 unit #3.
 */
const TODO_R3: readonly string[] = [
  "2xx { id } only",
  "2xx 204 with no body",
  "2xx an array of ChatMessages",
  "2xx ChatMessage + ask.sendState 'not_sent'",
  "2xx ChatMessage + ask.sendState 'send_unknown'",
  "2xx ChatMessage, sendOutcome 'not_sent'",
  "2xx ChatMessage, sendOutcome not one of the three",
  "2xx CT application/json-seq",
  "2xx CT application/jsonx",
  "2xx CT none",
  "2xx CT text/plain; profile=\"application/json\"",
  "2xx D2 a ChatMessage served as text/plain",
  "2xx D2 HTML 200",
  "2xx D2 text/plain 201",
  "2xx D3 application/json that does not parse",
  "2xx D3 empty application/json",
  "2xx D4 {}",
  "2xx id ''",
  "2xx null",
  "2xx role 'assistant'",
  "2xx S3 ask only, sendState 'not_sent'",
  "2xx S3 ask only, sendState 'sent'",
];

/**
 * R4 (hand-off): a non-2xx and a transport failure are a plain failure (`not_sent`), resent at once (k1 §10-2, #4632
 * review P3-1) — every row the canon or its D row reads unknown (N4, U1, U2, the /login redirect, D1, the N8 of D6,
 * U3). Expected: unknown. Fixed by #4638 unit #4.
 */
const TODO_R4: readonly string[] = [
  "extra N5 409 PROMPT_WAITING without sendOutcome",
  "extra N5 503 ROSTER_CHANGED without sendOutcome",
  "extra N8 409 ask.sendState 'not_sent' without sendOutcome",
  "extra U1 500 ask.sendState 'sent' without sendOutcome",
  "transport U3 aborted in flight (CLI AbortError ↔ screen aborted)",
  "transport U3 connection dropped (CLI ECONNRESET ↔ screen network)",
  "transport U3 timed out (CLI deadline ↔ screen timeout)",
  "wire N4 409 RELAY_BIND_CONFLICT sendOutcome unknown (after A2)",
  "wire N4 409 RELAY_BIND_CONFLICT without sendOutcome",
  "wire S4 200 /login page after the auth redirect",
  "wire U1 409 sendOutcome unknown (the fence, #4534)",
  "wire U1 500 sendOutcome sent (a failed answer that typed)",
  "wire U1 500 sendOutcome unknown",
  "wire U2 400 JSON without code ({ error } only)",
  "wire U2 400 not_sent JSON served as text/plain",
  "wire U2 400 sendOutcome that is not one of the three",
  "wire U2 401 AUTH_REQUIRED served as HTML",
  "wire U2 404 bare HTML page",
  "wire U2 405 empty body, no content-type",
  "wire U2 408 bare HTML page",
  "wire U2 409 JSON with an unknown code",
  "wire U2 500 AUTH_REQUIRED on the wrong status",
  "wire U2 500 JSON without sendOutcome",
  "wire U2 500 sendOutcome that is not one of the three",
  "wire U2 502 bare HTML page (a proxy)",
  "wire U2 502 JSON without sendOutcome",
  "wire U2 503 SESSION_START_FAILED without sendOutcome",
  "wire U2 503 SESSION_START_UNAVAILABLE without sendOutcome",
  "wire U2 503 SESSION_STARTING without sendOutcome",
  "wire U2 504 bare text page (a tunnel)",
];

const TODO: Partial<Record<SendReaderId, { cells: readonly string[]; unit: string }>> = {
  R3: { cells: TODO_R3, unit: '#4638 unit #3 (R3: the 2xx read by classifySendAnswer, S1/S2 only sent)' },
  R4: { cells: TODO_R4, unit: '#4638 unit #4 (R4: the non-2xx and transport failures read by the canon; changes #4632 :147・:185, Q4)' },
};

function isTodo(reader: SendReaderId, key: string): boolean {
  return TODO[reader]?.cells.includes(key) ?? false;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('[#4638 K1] the table is whole', () => {
  it('every §2.2 row of the canon is a row of the table', () => {
    const rows = new Set(ROWS.map((row) => canon(row).row));
    const all: SendAnswerRow[] = ['S1', 'S2', 'S3', 'S4', 'N1', 'N2', 'N3', 'N4', 'N5', 'N6', 'N7', 'N8', 'U1', 'U2', 'U3'];
    expect([...all].filter((r) => !rows.has(r))).toEqual([]);
  });

  it('the rows are the shared tables whole (WIRE_ROWS, Q1_ROWS, TRANSPORT_ROWS) plus the extra §2.2 rows', () => {
    expect(ROWS).toHaveLength(WIRE_ROWS.length + Q1_ROWS.length + TRANSPORT_ROWS.length + EXTRA_ROWS.length);
    expect(new Set(ROWS.map((row) => row.key)).size).toBe(ROWS.length);
  });

  it('the columns are the /send POST allowlist’s readers, plus R6 (no POST); each has a reader here', () => {
    expect(COLUMNS).toEqual([...new Set(SEND_POST_SITES.map((site) => site.reader))]);
    expect(Object.keys(POST_READERS).sort()).toEqual([...COLUMNS].sort());
    expect([...COLUMNS, ...NON_POST_READERS]).toEqual(['R1', 'R2', 'R3', 'R4', 'R5', 'R6']);
  });

  it('one column per allowlisted site: a second /send POST of a reader that has a column is red (#4638 review b P3)', () => {
    const oneReaderPerSite = (sites: readonly AllowedSendPostSite[]): boolean => new Set(sites.map((site) => site.reader)).size === sites.length;
    expect(oneReaderPerSite(SEND_POST_SITES), 'each site its own reader id (its own column)').toBe(true);
    expect(COLUMNS).toHaveLength(SEND_POST_SITES.length);
    // Positive control: a new R2 site (another function of the screen) adds no column, so it is red here.
    expect(oneReaderPerSite([...SEND_POST_SITES, { ...SEND_POST_SITES[1]!, fn: 'sendAgain' }])).toBe(false);
  });

  it('each extra row is named by the canon row it falls into (#4638 review a P3-5)', () => {
    const misnamed = EXTRA_ROWS
      .filter((e) => !e.name.startsWith(`${canon({ key: e.name, kind: 'response', answer: e.answer }).row} `))
      .map((e) => e.name);
    expect(misnamed).toEqual([]);
  });

  it('every D row names a row of the table and readers that are columns', () => {
    const keys = new Set(ROWS.map((row) => row.key));
    for (const [key, d] of Object.entries(D_ROWS)) {
      expect(keys.has(key), key).toBe(true);
      expect(d.readers.every((r) => COLUMNS.includes(r)), key).toBe(true);
      expect(d.fact, `${d.id} differs from the canon`).not.toBe(canon(ROWS.find((row) => row.key === key)!).fact);
    }
  });
});

for (const reader of COLUMNS) {
  const read = POST_READERS[reader]!;
  describe(`[#4638 K1-I1] ${reader}: each row read to the canon's fact (or its D row)`, () => {
    for (const row of ROWS) {
      const want = expected(row, reader);
      const label = `${row.key} → ${want.fact}${want.row ? ` (${want.row})` : ''}${want.d ? ` [${want.d.id}: ${want.d.why}]` : ''}`;
      if (isTodo(reader, row.key)) {
        it.todo(`${label} — today differs; ${TODO[reader]!.unit}`);
        continue;
      }
      it(label, async () => {
        const got = await read(row);
        const shape: ReaderAnswer = { fact: got.fact, ...(got.row !== undefined ? { row: got.row } : {}) };
        const wantShape: ReaderAnswer = { fact: want.fact, ...(got.row !== undefined && want.row ? { row: want.row } : {}) };
        expect(shape, `${reader} gave ${JSON.stringify(got)}`).toEqual(wantShape);
        if (got.fact !== 'sent') expect(typeof got.why === 'string' && got.why !== '', `${reader} says why`).toBe(true);
      });
    }
  });
}

describe('[#4638 K1] the todo cells are exactly today’s disagreements (move a cell out when its unit lands)', () => {
  it.each(Object.keys(TODO) as SendReaderId[])('%s', async (reader) => {
    const read = POST_READERS[reader]!;
    const disagree: string[] = [];
    for (const row of ROWS) {
      if ((await read(row)).fact !== expected(row, reader).fact) disagree.push(row.key);
    }
    expect(disagree.sort()).toEqual([...TODO[reader]!.cells].sort());
  });
});

describe('[#4638 K1] R6, the timer (no /send POST: it reads the send service’s result)', () => {
  it.todo(
    'R6: an `indeterminate` result of sendUserMessage (timer-manager.ts `!result.ok`) is stored as failed today; '
    + 'expected: told apart as "may have arrived" (unknown) and asked before the timer is made again — unit undecided (k1 Q2)',
  );
});

describe('[#4638] the terminal pane: after an unknown answer, the same text is not sent again unasked', () => {
  it.todo(
    'PC [terminal] pane × optimistic send × unknown answer (2xx D2–D6, 500 sendOutcome unknown) × Enter with the same text '
    + '→ 0 POST before a confirmation (today 1, no confirmation) — k1 §4-5 step 5 (sendMark on the draft value, after #4604), S15',
  );
});
