/**
 * Issue #4535 (INV-S3, design `send-outcome-4535.md` §2.2): the CLI and the screen read one answer
 * of `POST /api/worktrees/:id/send` to the same fact.
 *
 * - CLI: `classifySendAnswer` (`src/lib/send-outcome/classify-send-answer.ts`), wired by
 *   `postMessage` in PR-B — fed the answer as it came off the wire (status, `content-type`, body).
 * - Screen: `isSendOutcomeUnknown` (`src/hooks/usePendingMessages.ts`) — fed the `ApiError` that the
 *   screen's own `worktreeApi.sendMessage` (`fetchApi`) builds from that same answer, with `fetch`
 *   stubbed to return it. So the screen's half also covers how `fetchApi` turns the wire into
 *   `kind` / `status` / `data`.
 *
 * The screen has two answers to the question, not three: `isSendOutcomeUnknown` true ⇔ the CLI's
 * `unknown`, false ⇔ the CLI's `not_sent` (every row below is a failed send; a `sent` from the CLI
 * on one of them is a disagreement too).
 *
 * Rows of §2.2 left out of the table, and why:
 * - S1 / S2 (2xx with a ChatMessage): the screen resolves on them, so there is no rejection for
 *   `isSendOutcomeUnknown` to read (sent on both sides). S3 (an `ask` only): after #4603 the screen
 *   reads it as unknown (D6, an intended difference below: the screen never sends an `ask`). S4's
 *   2xx are in the table where the screen rejects with an `ApiError` (the `/login` page), the rest
 *   are the D2–D4 rows. The whole 2xx table, row by row, is in
 *   `tests/unit/lib/api-client-send-answer-shape-4603.test.ts` (INV-Q1').
 * - N8 and the `ask.sendState` half of U1: the screen never sends an `ask` (only the CLI's `ask`
 *   does), so its answers never carry one.
 * - N7 (a refused connection: `ApiError.cause` → `fetch failed` → `ECONNREFUSED`): a browser's
 *   `fetch` does not expose the socket's `code`, so the screen cannot see it. Its one counterpart —
 *   the screen's `kind: 'offline'` (refused before it was sent), `not_sent` on both sides — is one
 *   row of the transport table below.
 * - U2's redirect (a 3xx from a front proxy): both `fetch`es follow it and read the final answer,
 *   which is one of the other rows (the `/login` page after the auth redirect is one).
 *
 * Rows on which the two readers disagree (the human's decision on #4535, 2026-11-24 21:47):
 * - Intended (D1, D5): each reader's own answer is pinned, with the reason, in the
 *   `intended differences` `describe`. They are not bugs. D6 (#4603, an `ask`-only 2xx) has its own
 *   `describe` next to it.
 * - Fixed in S12 (D2–D4, https://github.com/Kewton/CommandMate/issues/4603): the 2xx that are not
 *   a ChatMessage. The screen's send now reads them as the CLI does (unknown); asserted in the last
 *   `describe` but one. Only the screen's `worktreeApi.sendMessage` changed (#4603); the CLI did not.
 *
 * Issue #4535 r5 (review H3): the New task dialog is a third reader — `interpretSendResponse` on the
 * same `Response`, and `sendNewTask` on the same transport failure. It reads every row as the screen's
 * composer does (the intended differences included), so as the CLI on the table.
 *
 * @vitest-environment node
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { classifySendAnswer, type SendFact } from '@/lib/send-outcome/classify-send-answer';
import { isSendOutcomeUnknown } from '@/hooks/usePendingMessages';
import { ApiError, worktreeApi } from '@/lib/api-client';
import { handoffApi, HANDOFF_SCREEN_TIMEOUT_MS } from '@/lib/handoff/screen-client';
import { interpretSendResponse, sendNewTask, type NewTaskSendResult } from '@/lib/new-task/send-new-task';
import {
  HTML_TYPE, JSON_TYPE, Q1_ROWS, TRANSPORT_ROWS, WIRE_ROWS, json, page, toWireResponse, type Q1Row, type TransportRow, type WireAnswer,
} from './send-answer-rows';

/** A row on which the CLI and the screen are meant to disagree, with each reader's answer. */
interface IntendedDivergence {
  id: string;
  answer: WireAnswer;
  cli: SendFact;
  screen: SendFact;
}

/**
 * D1 (N5): an older server's pre-send codes without `sendOutcome`. The CLI reads them as not_sent
 * (Q2: for a CLI talking to a server older than PR-A2). The screen talks only to the server of its
 * own origin, and that server (after PR-A2) puts `sendOutcome: 'not_sent'` on these refusals (N1),
 * so this shape never reaches the screen; its C10 reads any 4xx without `sendOutcome` (but C12's
 * 401/403) and any 5xx without it as unknown.
 *
 * D5 (N6 on the other status): the CLI needs the code on its own status (401 `AUTH_REQUIRED`,
 * 403 `IP_DENIED`); the screen reads the code alone. The middleware never answers this pair.
 */
const INTENDED_DIVERGENCES: IntendedDivergence[] = [
  ...[
    json('N5', '409 PROMPT_WAITING without sendOutcome', 409, { error: 'x', code: 'PROMPT_WAITING' }),
    json('N5', '400 model_refused without sendOutcome', 400, { error: 'x', code: 'model_refused' }),
    json('N5', '409 ROLE_CONDITION_UNMET without sendOutcome', 409, { error: 'x', code: 'ROLE_CONDITION_UNMET' }),
    json('N5', '503 ROSTER_CHANGED without sendOutcome', 503, { error: 'x', code: 'ROSTER_CHANGED' }),
  ].map((answer): IntendedDivergence => ({ id: 'D1', answer, cli: 'not_sent', screen: 'unknown' })),
  {
    id: 'D5',
    answer: json('N6', '403 AUTH_REQUIRED (code on the other status)', 403, { error: 'x', code: 'AUTH_REQUIRED' }),
    cli: 'unknown',
    screen: 'not_sent',
  },
];

/**
 * D6 (S3, #4603): a 2xx that carries an `ask` only, no ChatMessage. The CLI reads its `sendState`
 * (`sent` → sent); the screen resolves on a ChatMessage only (the human's decision a on #4603), so it
 * says unknown — the safer side. The screen never sends an `ask`, so its answers never carry one.
 */
const D6_DIVERGENCE: IntendedDivergence = {
  id: 'D6',
  answer: json('S3', "201 ask only (sendState 'sent'), no ChatMessage", 201, { ask: { sendState: 'sent' } }),
  cli: 'sent',
  screen: 'unknown',
};

/**
 * D2–D4 (S4, the 2xx that are not a ChatMessage): the CLI says unknown. Fixed in S12,
 * https://github.com/Kewton/CommandMate/issues/4603: the screen's send rejects on them with an
 * `ApiError` carrying `sendOutcome: 'unknown'`, so the screen says unknown too. `why` is how the
 * screen read each row before #4603.
 */
const S12_DIVERGENT_ROWS: { id: string; answer: WireAnswer; why: string }[] = [
  {
    id: 'D2',
    answer: page('S4', '200 bare HTML page (not a redirect)', 200, HTML_TYPE, '<html>proxy</html>'),
    why: "`detectNonJsonBody`'s ApiError keeps the 2xx status, read as not unknown",
  },
  {
    id: 'D2',
    answer: page('S4', '201 text/plain', 201, 'text/plain', 'created'),
    why: "`detectNonJsonBody`'s ApiError keeps the 2xx status, read as not unknown",
  },
  {
    id: 'D3',
    answer: page('S4', '201 application/json with an empty body', 201, JSON_TYPE, ''),
    why: '`fetchApi` returns `response.json()` unawaited: a raw SyntaxError, read as not unknown',
  },
  {
    id: 'D4',
    answer: json('S4', '201 JSON that is not a ChatMessage ({})', 201, {}),
    why: "the screen's send resolves on it (taken as sent)",
  },
];

type ScreenRead = (error: unknown) => boolean;
type CliRead = (answer: WireAnswer) => SendFact;

const readCli: CliRead = (answer) =>
  classifySendAnswer({ kind: 'response', status: answer.status, contentType: answer.contentType, bodyText: answer.body }).fact;

/** The `Response` the stubbed `fetch` hands the screen's `fetchApi`. */
function toResponse(answer: WireAnswer): Response {
  const headers = answer.contentType === null ? undefined : { 'content-type': answer.contentType };
  // A null-body status cannot carry a body; none of the rows uses one.
  const response = new Response(answer.body.length > 0 ? answer.body : null, { status: answer.status, headers });
  if (answer.redirectedToLogin) {
    Object.defineProperty(response, 'redirected', { value: true });
    Object.defineProperty(response, 'url', { value: 'http://localhost/login?redirect=%2F' });
  }
  return response;
}

/** What the screen's own send rejects with for this answer (null when it resolved). */
async function screenErrorFor(answer: WireAnswer): Promise<unknown> {
  vi.stubGlobal('fetch', vi.fn(async () => toResponse(answer)));
  try {
    await worktreeApi.sendMessage('wt-1', 'hello', { cliToolId: 'claude' });
    return null;
  } catch (error) {
    return error;
  } finally {
    vi.unstubAllGlobals();
  }
}

/** The screen's fact for a failed send. */
function screenFact(read: ScreenRead, error: unknown): SendFact {
  return read(error) ? 'unknown' : 'not_sent';
}

interface Disagreement {
  name: string;
  cli: SendFact;
  screen: SendFact;
}

async function disagreements(cliRead: CliRead, screenRead: ScreenRead): Promise<Disagreement[]> {
  const found: Disagreement[] = [];
  for (const answer of WIRE_ROWS) {
    const error = await screenErrorFor(answer);
    const cli = cliRead(answer);
    // A send the screen took as done while the CLI did not is a disagreement too.
    const screen: SendFact = error === null ? 'sent' : screenFact(screenRead, error);
    if (cli !== screen) found.push({ name: `${answer.row} ${answer.name}`, cli, screen });
  }
  for (const transport of TRANSPORT_ROWS) {
    const cli = classifySendAnswer({ kind: 'error', error: transport.cliError }).fact;
    const screen = screenFact(screenRead, transport.screenError);
    if (cli !== screen) found.push({ name: `${transport.row} ${transport.name}`, cli, screen });
  }
  return found;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('[#4535 INV-S3] the CLI and the screen read one /send answer to the same fact', () => {
  it.each(WIRE_ROWS.map((answer) => [`${answer.row} ${answer.name}`, answer] as const))(
    '%s',
    async (_name, answer) => {
      const error = await screenErrorFor(answer);
      expect(error, 'the screen rejects on this answer').toBeInstanceOf(ApiError);
      expect(screenFact(isSendOutcomeUnknown, error)).toBe(readCli(answer));
    }
  );

  it.each(TRANSPORT_ROWS.map((row) => [`${row.row} ${row.name}`, row] as const))('%s', (_name, row) => {
    expect(screenFact(isSendOutcomeUnknown, row.screenError)).toBe(
      classifySendAnswer({ kind: 'error', error: row.cliError }).fact
    );
  });

  it('the table has both facts on both sides (a reader stuck on one answer would not pass)', async () => {
    const facts = new Set(WIRE_ROWS.map(readCli));
    expect(facts).toEqual(new Set<SendFact>(['unknown', 'not_sent']));
    expect(await disagreements(readCli, isSendOutcomeUnknown)).toEqual([]);
  });

  it('positive control: the screen back on "a 4xx without sendOutcome is not unknown" disagrees', async () => {
    const before4535: ScreenRead = (error) => {
      const e = error as { kind?: unknown; status?: unknown; data?: { sendOutcome?: unknown } };
      if (e.kind === 'http' && typeof e.status === 'number' && e.status >= 400 && e.status < 500
        && e.data?.sendOutcome === undefined) {
        return false;
      }
      return isSendOutcomeUnknown(error);
    };
    const found = await disagreements(readCli, before4535);
    expect(found.map((d) => d.name)).toEqual(expect.arrayContaining([
      'N4 409 RELAY_BIND_CONFLICT without sendOutcome',
      'U2 404 bare HTML page',
      'U2 400 JSON without code ({ error } only)',
    ]));
  });

  it('positive control: the CLI back on "a 5xx without sendOutcome is not_sent" disagrees', async () => {
    const mutatedCli: CliRead = (answer) => {
      const fact = readCli(answer);
      return answer.status >= 500 && !answer.body.includes('sendOutcome') ? 'not_sent' : fact;
    };
    const found = await disagreements(mutatedCli, isSendOutcomeUnknown);
    expect(found.map((d) => d.name)).toEqual(expect.arrayContaining([
      'U2 502 bare HTML page (a proxy)',
      'U2 503 SESSION_STARTING without sendOutcome',
    ]));
  });

  it('positive control: the screen back on "offline is unknown" disagrees on the N7 row', async () => {
    const offlineUnknown: ScreenRead = (error) =>
      (error as { kind?: unknown }).kind === 'offline' ? true : isSendOutcomeUnknown(error);
    const found = await disagreements(readCli, offlineUnknown);
    expect(found).toEqual([
      { name: 'N7 refused before it was sent (CLI ECONNREFUSED ↔ screen offline)', cli: 'not_sent', screen: 'unknown' },
    ]);
  });
});

describe('[#4535 INV-S3] intended differences (D1, D5): each reader keeps its own answer', () => {
  it.each(INTENDED_DIVERGENCES.map((d) => [`${d.id} ${d.answer.row} ${d.answer.name}`, d] as const))(
    '%s',
    async (_name, d) => {
      expect(readCli(d.answer)).toBe(d.cli);
      const error = await screenErrorFor(d.answer);
      expect(error, 'the screen rejects on this answer').toBeInstanceOf(ApiError);
      expect(screenFact(isSendOutcomeUnknown, error)).toBe(d.screen);
    }
  );
});

describe('[#4603] intended difference (D6): an ask-only 2xx is unknown on the screen, sent on the CLI', () => {
  it(`${D6_DIVERGENCE.id} ${D6_DIVERGENCE.answer.row} ${D6_DIVERGENCE.answer.name}`, async () => {
    const d = D6_DIVERGENCE;
    expect(readCli(d.answer)).toBe(d.cli);
    const error = await screenErrorFor(d.answer);
    expect(error, 'the screen rejects on this answer').toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ message: 'Unexpected send answer', status: 201, kind: 'http', data: { sendOutcome: 'unknown' } });
    expect(screenFact(isSendOutcomeUnknown, error)).toBe(d.screen);
  });
});

describe('[#4535 INV-S3] 2xx that are not a ChatMessage (D2–D4) — to fix in S12, #4603', () => {
  it.each(S12_DIVERGENT_ROWS.map((d) => [`${d.id} ${d.answer.row} ${d.answer.name}`, d] as const))(
    '%s: the screen reads unknown, as the CLI (#4603)',
    async (_name, d) => {
      expect(readCli(d.answer)).toBe('unknown');
      const error = await screenErrorFor(d.answer);
      expect(error, `the screen rejects on this answer (before #4603: ${d.why})`).toBeInstanceOf(ApiError);
      expect(screenFact(isSendOutcomeUnknown, error)).toBe('unknown');
    }
  );
});

/** The dialog's fact: `unknown` ⇔ kind `unknown`; any other failure is "not sent"; ok is sent. */
function dialogFact(result: NewTaskSendResult): SendFact {
  if (result.ok) return 'sent';
  return result.kind === 'unknown' ? 'unknown' : 'not_sent';
}

type DialogRead = (response: Response) => Promise<NewTaskSendResult>;

const readDialog: DialogRead = (response) => interpretSendResponse(response, { modelRequested: false });

async function dialogTransportFact(error: unknown): Promise<SendFact> {
  const result = await sendNewTask(
    { target: { worktreeId: 'wt-1', instanceId: 'claude' }, cliToolId: 'claude', content: 'hello', autoYesDuration: null },
    async () => {
      throw error;
    },
  );
  return dialogFact(result);
}

async function dialogDisagreements(read: DialogRead): Promise<string[]> {
  const found: string[] = [];
  for (const answer of WIRE_ROWS) {
    if (dialogFact(await read(toResponse(answer))) !== readCli(answer)) found.push(`${answer.row} ${answer.name}`);
  }
  return found;
}

describe('[#4535 INV-S3 r5] the New task dialog reads the same answers to the same fact', () => {
  it.each(WIRE_ROWS.map((answer) => [`${answer.row} ${answer.name}`, answer] as const))('%s', async (_name, answer) => {
    expect(dialogFact(await readDialog(toResponse(answer)))).toBe(readCli(answer));
  });

  it.each(TRANSPORT_ROWS.map((row) => [`${row.row} ${row.name}`, row] as const))('%s', async (_name, row) => {
    expect(await dialogTransportFact(row.screenError)).toBe(screenFact(isSendOutcomeUnknown, row.screenError));
  });

  it.each(INTENDED_DIVERGENCES.map((d) => [`${d.id} ${d.answer.row} ${d.answer.name}`, d] as const))(
    '%s: as the composer',
    async (_name, d) => {
      expect(dialogFact(await readDialog(toResponse(d.answer)))).toBe(d.screen);
    },
  );

  it('positive control: the dialog back on "a 4xx without sendOutcome keeps its kind" disagrees', async () => {
    const before: DialogRead = async (response) => {
      const status = response.status;
      const text = await response.clone().text();
      const result = await readDialog(response);
      if (status >= 400 && status < 500 && !text.includes('sendOutcome') && !result.ok) {
        return { ...result, kind: 'failed' };
      }
      return result;
    };
    expect(await dialogDisagreements(before)).toEqual(expect.arrayContaining([
      'U2 404 bare HTML page',
      'U2 400 JSON without code ({ error } only)',
      'U2 409 JSON with an unknown code',
    ]));
  });
});

/**
 * Issue #4638 R3 (k1-send-answer-readers.md §10-2, K1-I1): the dialog's 2xx, row by row — the shared
 * 2xx table (`Q1_ROWS`, D2–D6 among them) read as the screen's composer reads it (#4603): `sent` only
 * for the CLI's S1 / S2, every other 2xx `unknown` (D6, an `ask`-only 2xx, the one intended difference,
 * as on the composer and the hand-off). Red before the fix: every 2xx is `{ ok: true }` (k1 §9 Y3).
 */
function dialogExpected2xx(row: Q1Row): SendFact {
  if (row.mark) return row.screen!;
  return row.cli === 'sent' ? 'sent' : 'unknown';
}

describe('[#4638 R3] the New task dialog reads the send’s 2xx (Q1_ROWS) as the composer does: sent only on S1 / S2', () => {
  it.each(Q1_ROWS.map((row) => [`${row.cliRow} ${row.name}`, row] as const))('%s', async (_name, row) => {
    const want = dialogExpected2xx(row);
    if (want === 'sent') expect(['S1', 'S2'], 'sent only on a ChatMessage row').toContain(row.cliRow);
    expect(dialogFact(await readDialog(toWireResponse(row.answer)))).toBe(want);
  });

  // Through the product: the dialog before #4638 R3 is today's `interpretSendResponse` with its 2xx
  // read put back to "every 2xx not redirected is sent". The two disagree on D2–D4 only while the
  // product reads the 2xx by the canon — a revert of the fix makes them agree, and this goes red.
  it('positive control: the dialog before #4638 R3 (every 2xx sent) disagrees with the dialog now on D2–D4', async () => {
    const before: DialogRead = async (response) => (response.ok && !response.redirected ? { ok: true } : readDialog(response));
    const disagree: string[] = [];
    for (const row of Q1_ROWS) {
      const now = dialogFact(await readDialog(toWireResponse(row.answer)));
      if (dialogFact(await before(toWireResponse(row.answer))) !== now) disagree.push(row.name);
    }
    expect(disagree).toEqual(expect.arrayContaining(['D2 text/plain 201', 'D3 empty application/json', 'D4 {}']));
    expect(disagree).not.toContain('S1 ChatMessage');
  });
});

/**
 * Issue #4632: the hand-off dialog's own text send (`handoffApi.sendText`) reads a 2xx with the same
 * table. `sent` only for the CLI's S1 / S2; every other 2xx is `unknown`. The one intended difference
 * is D6 (an `ask`-only 2xx: the screen never sends an `ask`), as on the composer and the New task dialog.
 */
const HANDOFF_2XX: Array<{ answer: WireAnswer; cli: SendFact; handoff: SendFact; d6?: boolean }> = [
  { answer: json('S1', '201 ChatMessage', 201, { id: 'm', role: 'user', content: 'x' }), cli: 'sent', handoff: 'sent' },
  { answer: json('S2', "201 ChatMessage, sendOutcome 'unknown'", 201, { id: 'm', role: 'user', content: 'x', sendOutcome: 'unknown' }), cli: 'sent', handoff: 'sent' },
  { answer: json('S4', "201 ChatMessage, sendOutcome 'not_sent'", 201, { id: 'm', role: 'user', content: 'x', sendOutcome: 'not_sent' }), cli: 'unknown', handoff: 'unknown' },
  { answer: json('S1', "201 ChatMessage + ask.sendState 'not_sent'", 201, { id: 'm', role: 'user', content: 'x', ask: { sendState: 'not_sent' } }), cli: 'unknown', handoff: 'unknown' },
  { answer: page('S4', '200 bare HTML page', 200, HTML_TYPE, '<html>proxy</html>'), cli: 'unknown', handoff: 'unknown' },
  { answer: page('S4', '201 application/json with an empty body', 201, JSON_TYPE, ''), cli: 'unknown', handoff: 'unknown' },
  { answer: json('S4', '201 JSON that is not a ChatMessage ({})', 201, {}), cli: 'unknown', handoff: 'unknown' },
  { answer: json('S3', "201 ask only (sendState 'sent'), no ChatMessage", 201, { ask: { sendState: 'sent' } }), cli: 'sent', handoff: 'unknown', d6: true },
];

/** The hand-off text send's fact for one 2xx (its own fetch stub). */
async function handoffFact(answer: WireAnswer): Promise<SendFact> {
  vi.stubGlobal('fetch', vi.fn(async () => toResponse(answer)));
  try {
    const result = await handoffApi.sendText('wt-1', 'hello', { cliToolId: 'claude', instanceId: 'claude' });
    if (result.ok) return 'sent';
    return result.outcome === 'unknown' ? 'unknown' : 'not_sent';
  } finally {
    vi.unstubAllGlobals();
  }
}

describe('[#4632] the hand-off text send reads a 2xx to the CLI’s fact (D6 an intended difference)', () => {
  it.each(HANDOFF_2XX.map((row) => [`${row.answer.row} ${row.answer.name}`, row] as const))('%s', async (_name, row) => {
    expect(readCli(row.answer)).toBe(row.cli);
    expect(await handoffFact(row.answer)).toBe(row.handoff);
  });

  it('the column is whole: 8 rows, and D6 is the only intended difference', () => {
    expect(HANDOFF_2XX).toHaveLength(8);
    expect(HANDOFF_2XX.filter((row) => row.d6).map((row) => row.answer.name)).toEqual([
      "201 ask only (sendState 'sent'), no ChatMessage",
    ]);
  });
});

/**
 * Issue #4638 R4 (k1-send-answer-readers.md §10-2, K1-I1・K1-I2): the hand-off text send reads the
 * non-2xx and the transport failures as the screen's composer does (so as the CLI on the table, D1 and
 * D5 the composer's intended differences). A 5xx that does not say `not_sent` (U2), a 4xx without a
 * `sendOutcome` (C10), N4 / U1, the `/login` redirect, an abort, a dropped connection and the 30 s
 * timeout are `outcome: 'unknown'`; a typed `not_sent` 4xx / 5xx and the device being offline (the
 * screen's one N7) stay not sent — resent at once, as before.
 * Review s14 (a P3-1, disposition 4): the hand-off carries the composer's intended differences too,
 * D5 included — a middleware code on the other status (403 `AUTH_REQUIRED`) is not sent for the
 * hand-off as for the composer, where the CLI reads U2 (the `INTENDED_DIVERGENCES` rows below). Our
 * middleware never answers that pair; the reading is not changed.
 * Red before the fix: every non-2xx and `{ ok: false, status: 0 }` is a plain failure (not_sent).
 */

/** The last `fetch` stub {@link handoffTransportFact} put in place (its calls outlive the unstub). */
let transportFetch: ReturnType<typeof vi.fn> | undefined;

/** The hand-off text send's fact for a failure with no answer (its own `fetch` / `navigator` stubs). */
async function handoffTransportFact(row: TransportRow): Promise<SendFact> {
  const kind = row.screenError.kind;
  const read = async (): Promise<SendFact> => {
    const result = await handoffApi.sendText('wt-1', 'hello', { cliToolId: 'claude', instanceId: 'claude' });
    if (result.ok) return 'sent';
    return result.outcome === 'unknown' ? 'unknown' : 'not_sent';
  };
  try {
    if (kind === 'timeout') {
      // The send's own 30 s deadline: `fetch` hangs until the send's signal aborts it.
      vi.useFakeTimers();
      vi.stubGlobal('fetch', vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')));
      })));
      const pending = read();
      await vi.advanceTimersByTimeAsync(HANDOFF_SCREEN_TIMEOUT_MS);
      return await pending;
    }
    // The device says it is offline (the screen's `kind: 'offline'`): a browser's `fetch` rejects as on a drop.
    if (kind === 'offline') vi.stubGlobal('navigator', { onLine: false });
    transportFetch = vi.fn(async () => {
      if (kind === 'aborted') throw new DOMException('The operation was aborted.', 'AbortError');
      throw new TypeError('Failed to fetch');
    });
    vi.stubGlobal('fetch', transportFetch);
    return await read();
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
}

/** The composer's fact for one failed answer (the screen's own send, `isSendOutcomeUnknown`). */
async function composerFact(answer: WireAnswer): Promise<SendFact> {
  const error = await screenErrorFor(answer);
  return error === null ? 'sent' : screenFact(isSendOutcomeUnknown, error);
}

describe('[#4638 R4] the hand-off text send reads the non-2xx (WIRE_ROWS) as the composer does', () => {
  it.each(WIRE_ROWS.map((answer) => [`${answer.row} ${answer.name}`, answer] as const))('%s', async (_name, answer) => {
    const want = await composerFact(answer);
    expect(want, 'the composer reads it as the CLI').toBe(readCli(answer));
    expect(await handoffFact(answer)).toBe(want);
  });

  it.each(INTENDED_DIVERGENCES.map((d) => [`${d.id} ${d.answer.row} ${d.answer.name}`, d] as const))(
    '%s: as the composer',
    async (_name, d) => {
      expect(await handoffFact(d.answer)).toBe(d.screen);
    },
  );
});

describe('[#4638 R4] the hand-off text send reads a transport failure (TRANSPORT_ROWS) as the composer does', () => {
  it.each(TRANSPORT_ROWS.map((row) => [`${row.row} ${row.name}`, row] as const))('%s', async (_name, row) => {
    const want = screenFact(isSendOutcomeUnknown, row.screenError);
    expect(want, "the composer's fact is the CLI's").toBe(classifySendAnswer({ kind: 'error', error: row.cliError }).fact);
    expect(await handoffTransportFact(row)).toBe(want);
  });
});

describe('[#4638 R4] (negative controls) what was not sent stays not sent, what was sent stays sent', () => {
  const NOT_SENT = WIRE_ROWS.filter((answer) => ['N1', 'N2', 'N3', 'N6'].includes(answer.row));

  it('the table has typed not_sent 4xx and 5xx and the middleware refusals among the rows', () => {
    expect(NOT_SENT.map((answer) => answer.status).sort()).toEqual([400, 401, 403, 404, 409, 409, 503]);
  });

  it.each(NOT_SENT.map((answer) => [`${answer.row} ${answer.name}`, answer] as const))('%s: not_sent', async (_name, answer) => {
    expect(await handoffFact(answer)).toBe('not_sent');
  });

  it('N7 (the device offline): not_sent', async () => {
    const offline = TRANSPORT_ROWS.find((row) => row.row === 'N7')!;
    transportFetch = undefined;
    expect(await handoffTransportFact(offline)).toBe('not_sent');
    // Review s14 (disposition 2): not sent only because the request never left — no `fetch` at all.
    expect(transportFetch).toBeDefined();
    expect(transportFetch!).not.toHaveBeenCalled();
  });

  it('S1 201 ChatMessage: sent', async () => {
    expect(await handoffFact(json('S1', '201 ChatMessage', 201, { id: 'm', role: 'user', content: 'x' }))).toBe('sent');
  });
});
