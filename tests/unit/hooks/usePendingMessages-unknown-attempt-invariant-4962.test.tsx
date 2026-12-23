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
  unreadTranscriptOracle,
  type Result,
  type UnknownAttemptObservation,
  type UnknownAttemptRow,
  type UnreadTranscriptObservation,
  type UnreadTranscriptRow,
} from './usePendingMessages-unknown-attempt-invariant-4962.oracle';
import { readSrcFiles } from '../components/send-choke-point-scan-4622';

const TEXT = 'hello';
const T0 = new Date('2026-12-23T00:00:00.000Z').getTime();
/** The seat the rows go to (an extra instance), and the other seat of the same screen (the primary). */
const SEAT = 'claude-2';
const OTHER_SEAT = 'claude';
const TO_SEAT: OptimisticSendOptions = { cliToolId: 'claude', instanceId: SEAT };
const ONLINE: PendingConnectivity = { offline: false, reachable: true };
const OFFLINE: PendingConnectivity = { offline: true, reachable: false };
const PAGE_REFUSED = new Error('the page gate refused it');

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
function open(start: PendingConnectivity, seat: string | undefined = SEAT, first: ChatMessage[] = [message('old-1')]) {
  const calls: Call[] = [];
  const count = { ofA: 0 };
  const sendFn = async () => {
    const call = calls.shift() ?? { result: 'created' as const };
    if (!call.ofB && !NEVER_LEFT.has(call.result)) count.ofA += 1;
    if (call.until) await call.until;
    const answer = answerOf(call.result);
    if (answer instanceof Error) throw answer;
    return answer;
  };
  let props: Props = { serverMessages: first, connectivity: start, seat };
  const hook = renderHook(
    (p: Props) =>
      usePendingMessages(withSeat({
        worktreeId: 'w1',
        serverMessages: p.serverMessages,
        connectivity: p.connectivity,
        sendFn,
        resendGraceMs: 5,
        timeoutMs: 600_000,
        isOutcomeUnknown: isSendOutcomeUnknown,
        holdInFlightOnTimeout: true,
        isNotSent: (error) => error === PAGE_REFUSED,
        readRoleRefusal: readSendRoleRefusal,
        readTargetChanged: readSendTargetChanged,
      }, p.seat)),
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
    shown: (id: string) => hook.result.current.messages.find((m) => m.id === id)?.optimisticState ?? null,
    drawn: () => hook.result.current.messages.filter((m) => m.optimisticState !== undefined).map((m) => m.id),
    send: async (options: OptimisticSendOptions = TO_SEAT): Promise<string> => {
      const before = new Set(hook.result.current.pending.map((p) => p.tempId));
      act(() => hook.result.current.sendOptimistic(TEXT, options));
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
      reason: '未確定の試みがある行は駐車されないので、自動の再送の入口に来ない（result=offline の行の postsAfterRecovery が縛る）',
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

/** The attempt leaves while the seat's transcript is (or is not) read; then it is read; then the echo comes. */
async function runUnread(tableRow: TableRow): Promise<UnreadTranscriptObservation> {
  const row = tableRow as unknown as UnreadTranscriptRow;
  vi.setSystemTime(T0);
  const old = message('old-1');
  const screen = open(ONLINE, SEAT, row.transcript === 'first-open' ? [] : [old]);
  let a = '';
  await goTo(1000);
  if (row.entry === 'row-retry') {
    screen.calls.push({ result: 'unknown' });
    a = await screen.send();
  }
  if (row.transcript === 'switched') {
    await screen.switchTo(OTHER_SEAT, [message('other-note', 'a note')]);
    await screen.switchTo(SEAT, []);
  }
  await goTo(2000);
  screen.calls.push({ result: row.result });
  if (row.entry === 'row-retry') await screen.press(a, true);
  else a = await screen.send();
  const left = () => screen.pending().map((p) => (p.tempId === a ? 'A' : p.tempId));
  const status = (screen.pending().find((p) => p.tempId === a)?.status ?? 'gone') as UnreadTranscriptObservation['status'];
  const posts = screen.count.ofA;
  await screen.render({ serverMessages: [old] });
  const leftAfterLoad = left();
  await screen.render({ serverMessages: [old, message('echo-1')] });
  const leftAfterEcho = left();
  screen.unmount();
  return { status, posts, leftAfterLoad, leftAfterEcho };
}

const unread = defineTableTest<UnreadTranscriptObservation>({
  name: '[#4962] a message from before the attempt is not its echo, even when the transcript is read after it left',
  axes: {
    entry: { values: ['composer-send', 'row-retry'], neutral: 'composer-send', label: String },
    transcript: {
      values: ['loaded', 'first-open', 'switched'],
      neutral: 'loaded',
      label: String,
      alike: [
        { value: 'first-open', reason: '履歴をまだ読んでいないことは、行の決まりを変えない（これがこの表の約束）' },
        { value: 'switched', reason: '席の往復で履歴が空の間も、行の決まりを変えない（これがこの表の約束）' },
      ],
    },
    result: { values: ['not_sent', 'unknown', 'created'], neutral: 'not_sent', label: String },
  },
  oracle: unreadTranscriptOracle,
  run: runUnread,
});

describe('[#4962] around the table', () => {
  it('the second table has every pair: 2 x 3 x 3, nothing excluded', () => {
    expect({ total: unread.total, kept: unread.rows.length }).toEqual({ total: 18, kept: 18 });
  });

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
