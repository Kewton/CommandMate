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
 * R1・R2・R5 are green since S14 #2 t1, and R3 since #4638 unit #3 (its 2xx is read by the canon:
 * every R3 cell is a real row, `TODO_R3` is empty). R4's non-2xx and transport cells are real rows
 * since #4638 unit #4 (red until `sendText` reads them by the canon; `TODO_R4` is empty); a test checks
 * the todo list is exactly today's disagreements. R6 is a real row: the three own-ticket states
 * map through the real `ownTicketState` and `fenceSendOutcome` to the failed answer, and the canonical
 * `classifySendAnswer` reads it as the timer oracle does.
 * #4638's own row (the terminal pane, k1 step 5) is a real row since S15: the R2 rows read unknown are the
 * pane table's (`TerminalSplitPaneContent-send-unknown-4638.test.tsx`, every row and Enter's representatives).
 *
 * Red before the fix (k1 §9 Y5, 8fbe42f45): the R5 cells — `sendAnswerOutcome` read a 2xx as sent
 * whatever its shape, and a 4xx with JSON but no `sendOutcome` as not_sent. Since #4638's second
 * commit it reads by relay-io's JS copy of the canon (form (b)), pinned to the canon row by row in
 * `tests/unit/scripts/flow/relay-io-classify-copy-4638.test.ts`.
 *
 * @vitest-environment node
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { classifySendAnswer, type SendAnswerRow, type SendFact } from '@/lib/send-outcome/classify-send-answer';
import { isSendOutcomeUnknown } from '@/hooks/usePendingMessages';
import { fenceSendOutcome, ownTicketState, type SendFenceOutcome } from '@/lib/session/send-fence-outcome';
import { worktreeApi } from '@/lib/api-client';
import { handoffApi } from '@/lib/handoff/screen-client';
import { interpretSendResponse, sendNewTask, type NewTaskSendResult } from '@/lib/new-task/send-new-task';
import { classifySendAnswer as copyClassify, sendNotice } from '../../../../scripts/flow/relay-io.mjs';
import {
  JSON_TYPE,
  Q1_ROWS,
  TRANSPORT_ROWS,
  WIRE_ROWS,
  toWireResponse,
  type TransportRow,
} from './send-answer-rows';
import { SEND_POST_SITES, readersOfSites, type AllowedSendPostSite, type SendReaderId } from './send-post-sites-k1';
import { D_ROWS, EXTRA_ROWS, ROWS, canon, expected, type Row } from './send-answer-table-k1';
import { isDeliveryUnknownTicket, timerTableOracle } from '../timer-send-unknown-4732.oracle';

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

// The rows (`ROWS`, `EXTRA_ROWS`) and `canon` are in `send-answer-table-k1.ts` (shared with #4638 S15's pane table).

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

/**
 * R4: the hand-off dialog's text send (`handoffApi.sendText`). N7 (the screen's `offline`): the device
 * says it is offline (`navigator.onLine === false`), as the composer reads it — undone with the fetch
 * stub (`withFetch`) and by the `afterEach`.
 */
const readR4: Reader = async (row) => {
  if (row.kind === 'error' && row.transport.screenError.kind === 'offline') vi.stubGlobal('navigator', { onLine: false });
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

// The D rows and `expected` are in `send-answer-table-k1.ts` (shared with #4638 S15's pane table).

// ---------------------------------------------------------------------------
// Cells left for later units (todo), by reader → row keys
// ---------------------------------------------------------------------------

/**
 * R3 (New task dialog): #4638 unit #3 makes its 2xx cells real rows (red until `interpretSendResponse`
 * reads a 2xx by `classifySendAnswer`, S1/S2 only sent). Every R3 todo was a 2xx (k1 §9 Y3: 20 rows the
 * canon reads unknown — S4, and S1 with an `ask` that is not sent — and the 2 D6 rows), so none is left;
 * the R3 entry stays so the "exactly today's disagreements" check keeps a row for R3 (expected: none).
 * No non-2xx R3 cell differs today (C9・C10 read them as the canon), so no R3 todo is named outside the 2xx.
 */
const TODO_R3: readonly string[] = [];

/**
 * R4 (hand-off): #4638 unit #4 makes its non-2xx and transport cells real rows (red until `sendText`
 * reads them by the canon: a non-2xx the canon or its D row reads unknown — N4, U1, U2, the /login
 * redirect, D1, the N8 of D6 — and the abort / drop / 30 s timeout (U3) are `outcome: 'unknown'`;
 * a typed `not_sent` and N7 stay not sent). Before it, those 30 cells were todo (a plain failure,
 * resent at once: k1 §10-2, #4632 review P3-1). None is left; the R4 entry stays so the
 * "exactly today's disagreements" check keeps a row for R4 (expected: none).
 */
const TODO_R4: readonly string[] = [];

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
  // timer の本物の動きは `timer-send-unknown-4732` が見る。
  // `/send` の route の、relay を結ばない側（`unboundSendOutcome`）は export されていない同じ規則の写しなので、ここでは見ていない。
  it('R6: each ticket state maps to the failed answer by the route rule, and classifySendAnswer reads it as the timer oracle does', () => {
    const cases = [
      {
        ticket: 'untouched',
        ownTicket: { requestId: 'send-r6-untouched', refusal: null, bodyStarted: false, dispatchUnknown: false },
      },
      {
        ticket: 'body-started',
        ownTicket: { requestId: 'send-r6-body-started', refusal: null, bodyStarted: true, dispatchUnknown: false },
      },
      {
        ticket: 'dispatch-unknown',
        ownTicket: { requestId: 'send-r6-dispatch-unknown', refusal: null, bodyStarted: false, dispatchUnknown: true },
      },
    ] as const;
    const observed = cases.map(({ ticket, ownTicket }) => {
      const state = ownTicketState(ownTicket);
      const fenceOutcome: SendFenceOutcome = { kind: 'target-changed', state, order: 1, refusal: null };
      const sendOutcome = fenceSendOutcome(fenceOutcome);
      const classified = classifySendAnswer({
        kind: 'response',
        status: 500,
        contentType: 'application/json',
        bodyText: JSON.stringify({ error: 'Failed to send message', sendOutcome }),
      });
      return {
        ticket,
        state,
        sendOutcome,
        classified: {
          fact: classified.fact,
          row: classified.row,
          relayOwned: classified.relayOwned,
          consultRelay: classified.consultRelay,
        },
        oracle: {
          reading: isDeliveryUnknownTicket(ticket) ? 'unknown' : 'not_sent',
          record: timerTableOracle({ ending: 'result-not-ok', ticket, fence: 'none' }),
        },
      };
    });
    for (const entry of observed) {
      expect(entry.classified.fact, entry.ticket).toBe(entry.oracle.reading);
    }
    expect(observed).toStrictEqual([
      {
        ticket: 'untouched',
        state: 'not-sent',
        sendOutcome: 'not_sent',
        classified: { fact: 'not_sent', row: 'N1', relayOwned: true, consultRelay: false },
        oracle: {
          reading: 'not_sent',
          record: { status: 'failed', error: '[send] send failed', sentAtPresent: false, sends: 1 },
        },
      },
      {
        ticket: 'body-started',
        state: 'indeterminate',
        sendOutcome: 'unknown',
        classified: { fact: 'unknown', row: 'U1', relayOwned: true, consultRelay: false },
        oracle: {
          reading: 'unknown',
          record: {
            status: 'failed',
            error: '[delivery_unknown] [send] send failed',
            sentAtPresent: false,
            sends: 1,
          },
        },
      },
      {
        ticket: 'dispatch-unknown',
        state: 'indeterminate',
        sendOutcome: 'unknown',
        classified: { fact: 'unknown', row: 'U1', relayOwned: true, consultRelay: false },
        oracle: {
          reading: 'unknown',
          record: {
            status: 'failed',
            error: '[delivery_unknown] [send] send failed',
            sentAtPresent: false,
            sends: 1,
          },
        },
      },
    ]);
  });
});

describe('[#4638] the terminal pane: after an unknown answer, the same text is not sent again unasked', () => {
  it(
    'PC [terminal] pane × optimistic send × unknown answer (2xx D2–D6, 500 sendOutcome unknown) × Enter with the same text '
    + '→ 0 POST before a confirmation — k1 §4-5 step 5 (sendMark on the draft value, after #4604)',
    async () => {
      // The pane layer's unknown branch takes what R2 reads: every row whose R2 fact is unknown reads so.
      const unknownRows = ROWS.filter((row) => expected(row, 'R2').fact === 'unknown');
      expect(unknownRows.length).toBeGreaterThan(0);
      for (const row of unknownRows) expect((await readR2(row)).fact, row.key).toBe('unknown');
      // The pane table drives every K1 row through the real pane (T1) and Enter's representatives —
      // U1 500, D4 201 {}, U3 dropped — to a seen question, 0 POST, ［送り直す］ exactly +1 (T2).
      const pane = readFileSync(join(process.cwd(), 'tests/unit/components/worktree/TerminalSplitPaneContent-send-unknown-4638.test.tsx'), 'utf8');
      expect(pane).toMatch(/it\.each\(ROWS\.map\(/);
      for (const named of ["['U1 500 sendOutcome:unknown', u1]", "['D4 201 {}', d4]", "['U3 the connection dropped', dropped]", "('E1 Enter (%s)'"]) {
        expect(pane, named).toContain(named);
      }
      expect(pane).toMatch(/async function expectAskedThenOneMore\(/);
    },
  );
});
