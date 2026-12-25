/**
 * Issue #4962 — a row never forgets that an earlier attempt of its text may have arrived.
 *
 * The invariant: while one attempt of a text to a target may have arrived, its row is never `error` and is never
 * sent (an automatic resend included) without a confirmation; it ends only by an echo in that target's own
 * transcript, past the attempt's baseline, or by the person's discard.
 *
 * What broke it before #4962 (named rows below, R1〜R6):
 * - the composer's confirmed resend (`resendOf`) is a new row: refused, it became `error` (R1・R2), and offline it
 *   was parked and sent on its own when the connection came back (R3);
 * - an echo was matched by text and baseline only: with another seat's transcript on screen, that seat's message
 *   of the same text took the row — unknown (R4) or still on its way (R5);
 * - a resend that was unknown again replaced the first attempt's time and baseline (R6).
 *
 * The table is the direct product of the five axes. Each switch of the seat goes through the three frames
 * `useSplitMessages` commits: the new seat with the OLD seat's transcript, an empty one, then its own.
 * The expectations are `./usePendingMessages-unknown-attempt-invariant-4962.oracle.ts` (no `src/` import there).
 *
 * Not axis values, because no screen has them: a page split or the phone switching its seat is, for the hook, the
 * tile's switch (`seat` changes under one mount) — their own wiring is in `SessionTile-seat-switch-echo-4962`.
 *
 * @vitest-environment jsdom
 */
import { join } from 'node:path';
import { useLayoutEffect } from 'react';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';
import {
  isSendOutcomeUnknown,
  SEND_HELD_BY_GATE,
  usePendingMessages,
  type OptimisticSendOptions,
  type PendingConnectivity,
  type PendingMessage,
  type UsePendingMessagesOptions,
} from '@/hooks/usePendingMessages';
import { readSendRoleRefusal } from '@/components/worktree/role-refusal-notice';
import { readSendTargetChanged } from '@/components/worktree/send-refusal-notice';
import { ApiError } from '@/lib/api-client';
import type { ChatMessage } from '@/types/models';
import { defineTableTest, type TableRow } from '@tests/helpers/table-test';
import {
  SEATS_NAMED,
  unknownAttemptOracle,
  type Result,
  type UnknownAttemptObservation,
  type UnknownAttemptRow,
} from './usePendingMessages-unknown-attempt-invariant-4962.oracle';
import { readSrcFiles } from '../components/send-choke-point-scan-4622';

const TEXT = 'hello';
/** Another text to the same seat: a row that shows the recovery pass ran and does send what it may. */
const OTHER_TEXT = 'another message';
const T0 = new Date('2026-12-23T00:00:00.000Z').getTime();
/** The seat the rows go to (an extra instance), and the other seat of the same screen (the primary). */
const SEAT = 'claude-2';
const OTHER_SEAT = 'claude';
const TO_SEAT: OptimisticSendOptions = { cliToolId: 'claude', instanceId: SEAT };
const ONLINE: PendingConnectivity = { offline: false, reachable: true };
const OFFLINE: PendingConnectivity = { offline: true, reachable: false };
const PAGE_REFUSED = new Error('the page gate refused it');
const CLOCK_MS = 600_000;
/** A real macrotask, taken before the fake clock: React's own scheduler runs on them. */
const realImmediate = setImmediate;

const message = (id: string, content = TEXT): ChatMessage => ({
  id, worktreeId: 'w1', role: 'user', content, timestamp: new Date(Date.now()), messageType: 'normal', archived: false,
});

/** What one call of the send answers. `echo` is a 201 whose message is in the seat's transcript at once. */
function answerOf(result: Result): unknown {
  const refused = (status: number, more: Record<string, unknown>) => new ApiError('refused', status, { error: 'refused', ...more });
  switch (result) {
    case 'not_sent': return refused(500, { sendOutcome: 'not_sent' });
    case 'role-409': return refused(409, { code: 'ROLE_LAUNCH_REFUSED', roleRefusal: 'not-applied', sendOutcome: 'not_sent' });
    case 'target-409': return refused(409, { code: 'SEND_TARGET_CHANGED', reason: 'target-gone', sendOutcome: 'not_sent' });
    case 'page-gate': return PAGE_REFUSED;
    case 'held': return SEND_HELD_BY_GATE;
    case 'offline': return new ApiError('No network connection', 0, undefined, 'offline');
    case 'unknown': return refused(500, { sendOutcome: 'unknown' });
    default: return { id: 'srv' };
  }
}
/** Refused on this side: no `POST /send` left. */
const NEVER_LEFT: ReadonlySet<Result> = new Set<Result>(['page-gate', 'held', 'offline']);

interface Call {
  result: Result;
  /** Row B's: not counted among A's POSTs. */
  ofB?: boolean;
  until?: Promise<void>;
}

interface Props {
  serverMessages: ChatMessage[];
  connectivity: PendingConnectivity;
  seat: string | undefined;
}

/** `seat` is passed through a variable, so this file also compiles against the hook before #4962. */
const withSeat = (options: UsePendingMessagesOptions, seat: string | undefined) => ({ ...options, seat });

const tick = (ms = 1) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const goTo = (ms: number) => tick(T0 + ms - Date.now());

/** The hook wired as the screens wire it, on one mount, with the seat's transcript the screen shows. */
function open(start: PendingConnectivity, seat: string | undefined = SEAT) {
  const calls: Call[] = [];
  const count = { ofA: 0, ofOtherText: 0 };
  const sendFn = async (content: string) => {
    const call = calls.shift() ?? { result: 'created' as const };
    if (content === OTHER_TEXT) count.ofOtherText += 1;
    else if (!call.ofB && !NEVER_LEFT.has(call.result)) count.ofA += 1;
    if (call.until) await call.until;
    const answer = answerOf(call.result);
    if (answer instanceof Error) throw answer;
    return answer;
  };
  let props: Props = { serverMessages: [message('old-1')], connectivity: start, seat };
  const gap: { run: (() => void) | null } = { run: null };
  const hook = renderHook(
    (p: Props) => {
      const result = usePendingMessages(withSeat({
        worktreeId: 'w1',
        serverMessages: p.serverMessages,
        connectivity: p.connectivity,
        sendFn,
        resendGraceMs: 5,
        timeoutMs: CLOCK_MS,
        isOutcomeUnknown: isSendOutcomeUnknown,
        holdInFlightOnTimeout: true,
        isNotSent: (error) => error === PAGE_REFUSED,
        readRoleRefusal: readSendRoleRefusal,
        readTargetChanged: readSendTargetChanged,
      }, p.seat));
      useLayoutEffect(() => {
        const run = gap.run;
        gap.run = null;
        run?.();
      });
      return result;
    },
    { initialProps: props },
  );
  const render = async (next: Partial<Props>) => {
    props = { ...props, ...next };
    hook.rerender(props);
    await tick();
  };
  return {
    calls,
    count,
    render,
    pending: () => hook.result.current.pending,
    row: (id: string) => hook.result.current.pending.find((p) => p.tempId === id),
    /** Runs `run` once, after the next commit and before that commit's passive effects. */
    beforeEffects: (run: () => void) => { gap.run = run; },
    /** [retry] outside `act`, for {@link beforeEffects}. */
    retryNow: (id: string) => hook.result.current.retry(id),
    shown: (id: string) => hook.result.current.messages.find((m) => m.id === id)?.optimisticState ?? null,
    drawn: () => hook.result.current.messages.filter((m) => m.optimisticState !== undefined).map((m) => m.id),
    send: async (options: OptimisticSendOptions = TO_SEAT, text: string = TEXT): Promise<string> => {
      const before = new Set(hook.result.current.pending.map((p) => p.tempId));
      act(() => hook.result.current.sendOptimistic(text, options));
      const id = hook.result.current.pending.find((p) => !before.has(p.tempId))!.tempId;
      await tick();
      return id;
    },
    press: async (id: string, confirmedResend: boolean) => {
      act(() => hook.result.current.retry(id, confirmedResend ? { confirmedResend } : undefined));
      await tick();
    },
    /** The screen shows another seat: the three frames `useSplitMessages` commits. */
    switchTo: async (to: string, transcript: ChatMessage[]) => {
      props = { ...props, seat: to };
      hook.rerender(props);
      await render({ serverMessages: [] });
      await render({ serverMessages: transcript });
    },
    unmount: hook.unmount,
  };
}

type Screen = ReturnType<typeof open>;

/** Plays a row up to its last attempt's answer; then the person presses [retry], or the seat's echo comes. */
async function play(row: UnknownAttemptRow, finish: 'press' | 'echo'): Promise<Partial<UnknownAttemptObservation>> {
  vi.setSystemTime(T0);
  const screen: Screen = open(row.entry === 'auto-resend' ? OFFLINE : ONLINE);
  const { calls } = screen;
  let transcript = [message('old-1')];
  /** The clock at `second`, the transcript one message longer than at the second before it. */
  const comeTo = async (second: number) => {
    await goTo(second * 1000 - 100);
    transcript = [...transcript, message(`old-${second}`, `note ${second}`)];
    await screen.render({ serverMessages: transcript });
    await goTo(second * 1000);
  };
  let a = '';
  let b: string | null = null;
  const sendB = async () => {
    if (row.rows !== 2) return;
    calls.push({ result: 'unknown', ofB: true });
    b = await screen.send();
  };
  const options: OptimisticSendOptions =
    row.prior === 'composer-mark' ? { ...TO_SEAT, resendOf: { key: 'draft', text: TEXT, target: SEAT } } : TO_SEAT;

  // Before the attempt under test: second 1, B at 1.5 (0.5 when A has no earlier attempt), second 2.
  let second = 1;
  if (row.entry === 'composer-send') {
    await goTo(500);
    await sendB();
  } else {
    await goTo(1000);
    calls.push({ result: firstAnswer(row) });
    a = await screen.send(options);
    await goTo(1500);
    await sendB();
    second = 2;
    if (row.prior === 'row-unknown-2' || (row.entry === 'retry-after-gate' && row.prior !== 'composer-mark')) {
      await comeTo(2);
      calls.push({ result: row.prior === 'row-unknown-2' ? 'unknown' : 'held' });
      await screen.press(a, row.prior !== 'none');
      second = 3;
    }
  }

  // The attempt under test, in flight.
  let release!: () => void;
  const until = new Promise<void>((resolve) => { release = resolve; });
  calls.push({ result: row.result, until });
  if (second > 1) await comeTo(second);
  else await goTo(1000);
  if (row.entry === 'composer-send') {
    a = await screen.send(options);
  } else if (row.entry === 'auto-resend') {
    await screen.render({ connectivity: ONLINE });
    await tick(20);
  } else {
    await screen.press(a, row.entry === 'row-retry' && row.prior !== 'none');
  }

  // Answered — while another seat is on screen when the seat is switched.
  const away = row.seat === 'switched';
  if (away) await screen.switchTo(OTHER_SEAT, [message('other-1')]);
  if (row.result === 'offline') await screen.render({ connectivity: OFFLINE });
  await act(async () => { release(); });
  await tick();
  if (row.result === 'echo') {
    transcript = [...transcript, message('echo-1')];
    if (!away) await screen.render({ serverMessages: transcript });
  }
  const names = (ids: string[]) => ids.map((id) => (id === a ? 'A' : id === b ? 'B' : id)).sort();
  const left = () => {
    const kept = names(screen.pending().map((p) => p.tempId));
    // What is drawn is what is kept: never hidden by an echo that did not take the row.
    expect(names(screen.drawn())).toEqual(kept);
    return kept;
  };
  const p: PendingMessage | undefined = screen.pending().find((cur) => cur.tempId === a);
  const settled = {
    status: (p?.status ?? 'gone') as UnknownAttemptObservation['status'],
    shown: screen.shown(a) as UnknownAttemptObservation['shown'],
    queued: p?.queued ?? null,
    since: p ? (p.timestamp.getTime() - T0) / 1000 : null,
    baseline: p ? [...p.baselineUserIds].sort() : null,
    posts: screen.count.ofA,
  };

  // The connection is back.
  await screen.render({ connectivity: ONLINE });
  await tick(40);
  const postsAfterRecovery = screen.count.ofA;
  let leftWhileAway: string[] | null = null;
  if (away) {
    await screen.render({ serverMessages: [message('other-1'), message('other-2')] });
    leftWhileAway = left();
    await screen.switchTo(SEAT, transcript);
  }

  if (finish === 'press') {
    const offersRetry = ['error', 'held', 'unknown'].includes(String(screen.shown(a)));
    let asks: boolean | null = null;
    let postsAfterPlainRetry: number | null = null;
    let postsAfterConfirmedRetry: number | null = null;
    if (offersRetry) {
      await screen.press(a, false);
      postsAfterPlainRetry = screen.count.ofA;
      asks = postsAfterPlainRetry === postsAfterRecovery;
      if (asks) {
        await screen.press(a, true);
        postsAfterConfirmedRetry = screen.count.ofA;
      }
    }
    screen.unmount();
    return { ...settled, postsAfterRecovery, leftWhileAway, asks, postsAfterPlainRetry, postsAfterConfirmedRetry };
  }

  if (row.result !== 'echo') {
    transcript = [...transcript, message('echo-1')];
    await screen.render({ serverMessages: transcript });
  }
  const leftAfterEcho = left();
  if (away) {
    // The echo took its one row: seen again after another trip, it takes no second one.
    await screen.switchTo(OTHER_SEAT, [message('other-1')]);
    await screen.switchTo(SEAT, transcript);
    expect(left()).toEqual(leftAfterEcho);
  }
  screen.unmount();
  return { ...settled, postsAfterRecovery, leftWhileAway, leftAfterEcho };
}

/** What A's first attempt was answered, when it has one before the attempt under test. */
function firstAnswer(row: UnknownAttemptRow): Result {
  if (row.entry === 'auto-resend') return 'offline';
  if (row.prior === 'composer-mark') return row.entry === 'retry-after-gate' ? 'held' : 'not_sent';
  return row.prior === 'none' ? 'not_sent' : 'unknown';
}

async function runRow(table: TableRow): Promise<UnknownAttemptObservation> {
  const row = table as unknown as UnknownAttemptRow;
  const pressed = await play(row, 'press');
  const { leftAfterEcho, ...same } = await play(row, 'echo');
  // The two plays are one story up to the answer; they part after it (a press, or an echo).
  expect(pressed).toMatchObject(same);
  return { ...pressed, leftAfterEcho } as UnknownAttemptObservation;
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const is = (row: TableRow, axis: keyof UnknownAttemptRow, ...values: unknown[]) => values.includes(row[axis]);

const table = defineTableTest<UnknownAttemptObservation>({
  name: '[#4962] a row whose text may have arrived is never `error`, never sent unasked, and only its own seat’s echo ends it',
  axes: {
    prior: { values: ['none', 'row-unknown-1', 'row-unknown-2', 'composer-mark', 'gate-held-unknown'], neutral: 'none', label: String },
    entry: { values: ['row-retry', 'composer-send', 'auto-resend', 'retry-after-gate'], neutral: 'row-retry', label: String },
    result: {
      values: ['not_sent', 'role-409', 'target-409', 'page-gate', 'held', 'offline', 'unknown', 'created', 'echo'],
      neutral: 'not_sent',
      label: String,
      alike: [
        { value: 'role-409', reason: '送っていないと答える別の道（ロールの 409）。行の決まりは not_sent と同じ' },
        { value: 'target-409', reason: '送っていないと答える別の道（宛先の 409）。行の決まりは not_sent と同じ' },
      ],
    },
    seat: { values: ['same', 'switched'], neutral: 'same', label: String },
    rows: { values: [1, 2], neutral: 1 },
  },
  exclude: [
    {
      when: (row) => is(row, 'prior', 'row-unknown-1', 'row-unknown-2', 'gate-held-unknown') && is(row, 'entry', 'composer-send'),
      reason: '入力欄の送信は新しい行を作る。前の行の unknown は印（resendOf）で渡り、それは prior=composer-mark の行',
    },
    {
      when: (row) => !is(row, 'prior', 'none') && is(row, 'entry', 'auto-resend'),
      reason: '未確定の試みがある行は、答えが来るまで駐車されず、201 の後は送り直されないので、自動の再送の入口に来ない（result=offline の行の postsAfterRecovery と、表の外の G1・G2 が縛る）',
    },
    {
      when: (row) => is(row, 'prior', 'row-unknown-1', 'row-unknown-2') && is(row, 'entry', 'retry-after-gate'),
      reason: 'unknown の行が門で止まり、開いた後に押す形は prior=gate-held-unknown の行',
    },
    {
      when: (row) => is(row, 'prior', 'gate-held-unknown') && is(row, 'entry', 'row-retry'),
      reason: '門で止まった行の［再試行］は、門が開いた後の entry=retry-after-gate の行',
    },
  ],
  oracle: unknownAttemptOracle,
  run: runRow,
});

describe('[#4962] around the table', () => {
  it('the table has every pair: 5 x 4 x 9 x 2 x 2, less the four named exclusions', () => {
    expect({ total: table.total, kept: table.rows.length, excluded: table.excluded }).toEqual({ total: 720, kept: 360, excluded: 360 });
    expect(new Set(table.names).size).toBe(360);
  });

  it.each([
    ['R1', 'prior=composer-mark, entry=composer-send, result=not_sent, seat=same, rows=1'],
    ['R2 role', 'prior=composer-mark, entry=composer-send, result=role-409, seat=same, rows=1'],
    ['R2 target', 'prior=composer-mark, entry=composer-send, result=target-409, seat=same, rows=1'],
    ['R3', 'prior=composer-mark, entry=composer-send, result=offline, seat=same, rows=1'],
    ['R4', 'prior=row-unknown-1, entry=row-retry, result=unknown, seat=switched, rows=1'],
    ['R4 never resent', 'prior=none, entry=composer-send, result=unknown, seat=switched, rows=1'],
    ['R5', 'prior=none, entry=composer-send, result=not_sent, seat=switched, rows=1'],
    ['R6', 'prior=row-unknown-2, entry=row-retry, result=not_sent, seat=same, rows=2'],
    ['control: refused on its only attempt', 'prior=none, entry=composer-send, result=not_sent, seat=same, rows=1'],
    ['control: the page gate hands the composer’s resend back', 'prior=composer-mark, entry=composer-send, result=page-gate, seat=same, rows=1'],
    ['control: held by the gate', 'prior=row-unknown-1, entry=row-retry, result=held, seat=same, rows=1'],
  ])('%s is a row of it: %s', (_name, rowName) => {
    expect(table.names).toContain(rowName);
  });

  /** One `unknown` row to `to`, then one message of the same text in the transcript shown as `seat`'s. */
  async function takenBy(seat: string | undefined, to: OptimisticSendOptions): Promise<boolean> {
    vi.setSystemTime(T0);
    const screen = open(ONLINE, seat);
    screen.calls.push({ result: 'unknown' });
    const id = await screen.send(to);
    expect(screen.shown(id)).toBe('unknown');
    await screen.render({ serverMessages: [message('old-1'), message('echo-1')] });
    const taken = screen.pending().length === 0;
    screen.unmount();
    return taken;
  }

  it.each([
    ['no seat named: matched as before #4962', undefined, TO_SEAT, true],
    ['the row’s own seat', SEAT, TO_SEAT, true],
    ['another seat', OTHER_SEAT, TO_SEAT, false],
    ['an empty seat is a seat, not “none named”', '', TO_SEAT, false],
    ['a row to the primary is named by its tool', 'claude', { cliToolId: 'claude' }, true],
    ['a row to the primary, another tool’s seat', 'codex', { cliToolId: 'claude' }, false],
  ] as const)('the echo and the seat: %s', async (_name, seat, to, taken) => {
    expect(await takenBy(seat, to)).toBe(taken);
  });

  it('every caller of the pending layer names the seat its transcript is of', () => {
    const found: Record<string, string> = {};
    for (const { file, source } of readSrcFiles(join(__dirname, '..', '..', '..'))) {
      if (!/use(Pending|OptimisticPane)Messages\(/.test(source)) continue;
      const visit = (node: ts.Node): void => {
        if (ts.isCallExpression(node) && /^use(Pending|OptimisticPane)Messages$/.test(node.expression.getText())) {
          const arg = node.arguments[0];
          const seat = arg && ts.isObjectLiteralExpression(arg) ? arg.properties.find((prop) => prop.name?.getText() === 'seat') : undefined;
          found[`${file} ${node.expression.getText()}`] = seat?.getText() ?? 'no seat';
        }
        ts.forEachChild(node, visit);
      };
      visit(ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS));
    }
    expect(found).toEqual(SEATS_NAMED);
  });
});

/** One call of the send, unanswered until `answer`. */
function heldCall(screen: Screen, result: Result): { release: () => void; answer: () => Promise<void> } {
  let release!: () => void;
  const until = new Promise<void>((resolve) => { release = resolve; });
  screen.calls.push({ result, until });
  return {
    release,
    answer: async () => {
      await act(async () => { release(); });
      await tick();
    },
  };
}

/**
 * A's first send may have arrived (second 0); its confirmed resend is in flight (second 2, the transcript one
 * message longer): the row's own [retry], or the composer's new row. `first`: what a not-sent answer goes back to.
 */
async function confirmedResend(screen: Screen, kind: 'row' | 'composer', result: Result) {
  screen.calls.push({ result: 'unknown' });
  let id = await screen.send();
  await goTo(1000);
  await screen.render({ serverMessages: [message('old-1'), message('old-2', 'note')] });
  await goTo(2000);
  const call = heldCall(screen, result);
  if (kind === 'row') await screen.press(id, true);
  else id = await screen.send({ ...TO_SEAT, resendOf: { key: 'draft', text: TEXT, target: SEAT } });
  expect(screen.row(id)).toMatchObject({ status: 'sending', queued: false, accepted: false });
  expect(screen.count.ofA).toBe(2);
  const latest = { timestamp: new Date(T0 + 2000), baselineUserIds: new Set(['old-1', 'old-2']) };
  const first = kind === 'row' ? { timestamp: new Date(T0), baselineUserIds: new Set(['old-1']) } : latest;
  return { ...call, id, first, latest };
}

/**
 * The connection is back, and the answer comes after React committed the recovery pass's render and before its
 * effect ran: that effect still reads the row as it was. Outside `act`, which leaves no such gap; React's
 * scheduler yields one macrotask there. `settled`: the status the answer leaves.
 */
async function answeredBeforeTheRecoveryPass(screen: Screen, id: string, release: () => void, settled: PendingMessage['status']) {
  await screen.render({ connectivity: ONLINE });
  const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  const before = env.IS_REACT_ACT_ENVIRONMENT;
  let ran = false;
  env.IS_REACT_ACT_ENVIRONMENT = false;
  try {
    screen.beforeEffects(() => {
      ran = true;
      release();
    });
    vi.advanceTimersByTime(5);
    for (let i = 0; i < 100 && !(ran && screen.row(id)?.status === settled); i += 1) {
      await new Promise<void>((resolve) => { realImmediate(() => resolve()); });
    }
  } finally {
    env.IS_REACT_ACT_ENVIRONMENT = before;
  }
  expect({ ran, status: screen.row(id)?.status }).toEqual({ ran: true, status: settled });
  await tick(40);
}

const oneClock = () => tick(CLOCK_MS + 10);

describe('[#4962] the connection and the clock, around a row with an earlier attempt that may have arrived', () => {
  beforeEach(() => { vi.setSystemTime(T0); });

  describe.each([
    ['the row’s own [retry] (unknownBefore)', 'row'],
    ['the composer’s new row (resendOf)', 'composer'],
  ] as const)('its confirmed resend: %s', (_name, kind) => {
    it('G1: in flight when the connection goes, it is not parked; answered not sent it is unknown, and the recovery sends nothing', async () => {
      const screen = open(ONLINE);
      const { id, answer, first } = await confirmedResend(screen, kind, 'not_sent');
      await screen.render({ connectivity: OFFLINE });
      expect(screen.row(id)).toMatchObject({ status: 'sending', queued: false });
      await answer();
      expect(screen.row(id)).toMatchObject({ status: 'unknown', queued: false, ...first });
      await screen.render({ connectivity: ONLINE });
      await tick(40);
      expect(screen.row(id)?.status).toBe('unknown');
      expect(screen.count.ofA).toBe(2);
    });

    it('G1: its clock runs on while offline: it waits for the answer, which then decides', async () => {
      const screen = open(ONLINE);
      const { id, answer, first } = await confirmedResend(screen, kind, 'not_sent');
      await screen.render({ connectivity: OFFLINE });
      await oneClock();
      expect(screen.row(id)).toMatchObject({ status: 'sending', queued: false, awaitingResponse: true });
      await answer();
      expect(screen.row(id)).toMatchObject({ status: 'unknown', awaitingResponse: false, ...first });
      expect(screen.count.ofA).toBe(2);
    });

    it('G2: answered not sent between the recovery pass’s render and its effect, it is not sent again', async () => {
      const screen = open(ONLINE);
      const { id, release } = await confirmedResend(screen, kind, 'not_sent');
      await screen.render({ connectivity: OFFLINE });
      await answeredBeforeTheRecoveryPass(screen, id, release, 'unknown');
      expect(screen.count.ofA).toBe(2);
    });

    // The effect that parks sees the 201 row it was rendered with, and the row was sent again since: it reads the
    // latest attempt, and leaves the row (and its clock) alone. No screen offers [retry] on such a row; the hook's
    // API takes it. The recovery pass's own gate is `mayResend` (`usePendingMessages-answer-record-4962`, G4).
    it('G2: sent again as the connection went, it is not parked, and the recovery pass does not send it', async () => {
      const screen = open(ONLINE);
      const { id, answer } = await confirmedResend(screen, kind, 'created');
      await answer();
      expect(screen.row(id)).toMatchObject({ status: 'sending', accepted: true });
      const again = heldCall(screen, 'not_sent');
      screen.beforeEffects(() => screen.retryNow(id));
      await screen.render({ connectivity: OFFLINE });
      expect(screen.row(id)).toMatchObject({ status: 'sending', queued: false, accepted: false });
      expect(screen.count.ofA).toBe(3);
      await answeredBeforeTheRecoveryPass(screen, id, again.release, 'unknown');
      expect(screen.count.ofA).toBe(3);
    });

    it('answered 201, no echo: one clock leaves it waiting, a second one makes it unknown with its own time', async () => {
      const screen = open(ONLINE);
      const { id, answer, latest } = await confirmedResend(screen, kind, 'created');
      await answer();
      await oneClock();
      expect(screen.row(id)).toMatchObject({ status: 'sending', awaitingResponse: true });
      await oneClock();
      expect(screen.row(id)).toMatchObject({ status: 'unknown', awaitingResponse: false, ...latest });
      expect(screen.count.ofA).toBe(2);
    });

    it('its clock ran out in flight, then answered not sent: unknown, with the first attempt’s time and baseline', async () => {
      const screen = open(ONLINE);
      const { id, answer, first } = await confirmedResend(screen, kind, 'not_sent');
      await oneClock();
      expect(screen.row(id)).toMatchObject({ status: 'sending', awaitingResponse: true });
      await answer();
      expect(screen.row(id)).toMatchObject({ status: 'unknown', awaitingResponse: false, ...first });
      expect(screen.count.ofA).toBe(2);
    });

    it('answered 201, then the connection goes and comes back: it is not sent again', async () => {
      const screen = open(ONLINE);
      const { id, answer } = await confirmedResend(screen, kind, 'created');
      await answer();
      await screen.render({ connectivity: OFFLINE });
      expect(screen.row(id)).toMatchObject({ status: 'sending', queued: true, accepted: true });
      await screen.render({ connectivity: ONLINE });
      await tick(40);
      expect(screen.row(id)).toMatchObject({ status: 'sending', accepted: true });
      expect(screen.count.ofA).toBe(2);
    });
  });

  it('control, G1’s order with one attempt only: parked, and sent once on its own when the connection is back', async () => {
    const screen = open(ONLINE);
    const { answer } = heldCall(screen, 'not_sent');
    const id = await screen.send();
    await screen.render({ connectivity: OFFLINE });
    expect(screen.row(id)).toMatchObject({ status: 'sending', queued: true });
    await answer();
    expect(screen.row(id)).toMatchObject({ status: 'sending', queued: true });
    expect(screen.count.ofA).toBe(1);
    await screen.render({ connectivity: ONLINE });
    await tick(40);
    expect(screen.row(id)).toMatchObject({ status: 'sending', queued: false, autoResendAttempted: true });
    expect(screen.count.ofA).toBe(2);
  });

  it('G2’s order with one attempt only: failed, not sent again unasked; a row parked as not sent is, once, in the same pass', async () => {
    const screen = open(ONLINE);
    const { release } = heldCall(screen, 'not_sent');
    const id = await screen.send();
    await screen.render({ connectivity: OFFLINE });
    expect(screen.row(id)).toMatchObject({ status: 'sending', queued: true });
    screen.calls.push({ result: 'not_sent' });
    const other = await screen.send(TO_SEAT, OTHER_TEXT);
    expect(screen.row(other)).toMatchObject({ status: 'sending', queued: true });
    expect(screen.count).toEqual({ ofA: 1, ofOtherText: 1 });
    await answeredBeforeTheRecoveryPass(screen, id, release, 'error');
    expect(screen.count).toEqual({ ofA: 1, ofOtherText: 2 });
    expect(screen.row(id)).toMatchObject({ status: 'error', queued: false });
    expect(screen.row(other)).toMatchObject({ status: 'sending', queued: false, autoResendAttempted: true });
  });

  it('one attempt only, parked, another seat with the same text on screen when the connection is back: sent once', async () => {
    const screen = open(OFFLINE);
    screen.calls.push({ result: 'offline' });
    const id = await screen.send();
    expect(screen.row(id)).toMatchObject({ status: 'sending', queued: true });
    expect(screen.count.ofA).toBe(0);
    await screen.switchTo(OTHER_SEAT, [message('other-1')]);
    await screen.render({ connectivity: ONLINE });
    await tick(40);
    expect(screen.row(id)).toMatchObject({ status: 'sending', queued: false, autoResendAttempted: true });
    expect(screen.count.ofA).toBe(1);
  });
});
