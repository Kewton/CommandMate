/**
 * Issue #4962 (PR A) — what is sent again unasked is decided on the record of the latest attempt's answer.
 *
 * The invariants:
 * - only an attempt answered "not sent" while offline is sent again by the recovery, once;
 * - an attempt is answered once: what goes wrong after a 201 does not turn it into "not sent" (T1);
 * - a row whose connection went and came back still ends: its answer, its echo, or the clock (R4〜R7, T2).
 *
 * "The gap" is the time between the commit of the recovery pass's render and its effect: an answer that lands
 * there is not in the rows that effect sees. Before this change the effect read those rows, and sent the text a
 * second time (R1〜R3). R1〜R7 are red on the hook before this change; T1 is red when an answer may be written
 * twice; T2 is red without `offline` among the triggers of a recovery round.
 *
 * @vitest-environment jsdom
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { useLayoutEffect } from 'react';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';
import {
  answerWhenNotSent,
  isSendOutcomeUnknown,
  mayResend,
  usePendingMessages,
  type AttemptAnswer,
  type OptimisticSendOptions,
  type PendingConnectivity,
  type PendingMessage,
} from '@/hooks/usePendingMessages';
import { ApiError } from '@/lib/api-client';
import type { ChatMessage } from '@/types/models';

const TEXT = 'hello';
/** The row that shows the recovery pass ran and does send what it may. */
const OTHER = 'another message';
const TO: OptimisticSendOptions = { cliToolId: 'claude' };
const ONLINE: PendingConnectivity = { offline: false, reachable: true };
const OFFLINE: PendingConnectivity = { offline: true, reachable: false };
/** The WebSocket is up while an HTTP request fails: `useConnectivity` says both. */
const BOTH: PendingConnectivity = { offline: true, reachable: true };
const PAGE_REFUSED = new Error('the page gate refused it');
const CLOCK_MS = 600_000;
const GRACE_MS = 5;
/** A real macrotask, taken before the fake clock: React's own scheduler runs on them. */
const realImmediate = setImmediate;

type Result = 'created' | 'not_sent' | 'unknown' | 'page-gate';

function answerOf(result: Result): unknown {
  switch (result) {
    case 'not_sent': return new ApiError('refused', 500, { error: 'refused', sendOutcome: 'not_sent' });
    case 'unknown': return new ApiError('refused', 500, { error: 'refused', sendOutcome: 'unknown' });
    case 'page-gate': return PAGE_REFUSED;
    default: return { id: 'srv' };
  }
}

const message = (id: string, content = TEXT): ChatMessage => ({
  id, worktreeId: 'w1', role: 'user', content, timestamp: new Date(Date.now()), messageType: 'normal', archived: false,
});

const tick = (ms = 1) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const oneClock = () => tick(CLOCK_MS + 10);

interface Props { serverMessages: ChatMessage[]; connectivity: PendingConnectivity }

function open(start: PendingConnectivity, { hold = true, onDelivered }: { hold?: boolean; onDelivered?: () => void } = {}) {
  const answers: Array<{ result: Result; until?: Promise<void> }> = [];
  /** The texts handed to the send, in order. */
  const sent: string[] = [];
  const refetch = vi.fn(() => Promise.resolve());
  const sendFn = async (content: string) => {
    sent.push(content);
    const { result, until } = answers.shift() ?? { result: 'created' as const };
    if (until) await until;
    const answer = answerOf(result);
    if (answer instanceof Error) throw answer;
    return answer;
  };
  let props: Props = { serverMessages: [], connectivity: start };
  const gap: { run: (() => void) | null } = { run: null };
  const hook = renderHook(
    (p: Props) => {
      const result = usePendingMessages({
        worktreeId: 'w1',
        serverMessages: p.serverMessages,
        connectivity: p.connectivity,
        sendFn,
        onSent: refetch,
        resendGraceMs: GRACE_MS,
        timeoutMs: CLOCK_MS,
        isOutcomeUnknown: isSendOutcomeUnknown,
        holdInFlightOnTimeout: hold,
        isNotSent: (error) => error === PAGE_REFUSED,
        onDelivered,
      });
      useLayoutEffect(() => {
        const run = gap.run;
        gap.run = null;
        run?.();
      });
      return result;
    },
    { initialProps: props },
  );
  const rerender = (next: Partial<Props>) => {
    props = { ...props, ...next };
    hook.rerender(props);
  };
  const newRow = async (text: string) => {
    const before = new Set(hook.result.current.pending.map((p) => p.tempId));
    act(() => hook.result.current.sendOptimistic(text, TO));
    const id = hook.result.current.pending.find((p) => !before.has(p.tempId))!.tempId;
    await tick();
    return id;
  };
  /** The next send is not answered until `release`. */
  const hold1 = (result: Result) => {
    let release!: () => void;
    answers.push({ result, until: new Promise<void>((resolve) => { release = resolve; }) });
    return { release, answer: async () => { await act(async () => { release(); }); await tick(); } };
  };
  return {
    sent,
    refetch,
    rerender,
    hold: hold1,
    sentOf: (text: string) => sent.filter((s) => s === text).length,
    render: async (next: Partial<Props>) => { rerender(next); await tick(); },
    row: (id: string) => hook.result.current.pending.find((p) => p.tempId === id),
    send: async (text: string, result?: Result) => {
      if (result) answers.push({ result });
      return newRow(text);
    },
    press: async (id: string, result: Result, confirmedResend = false) => {
      answers.push({ result });
      act(() => hook.result.current.retry(id, confirmedResend ? { confirmedResend } : undefined));
      await tick();
    },
    /** Outside `act`, for the gap. */
    retryNow: (id: string) => hook.result.current.retry(id),
    discardNow: (id: string) => { hook.result.current.discard(id); },
    /** Runs `run` once, after the next commit and before that commit's passive effects. */
    beforeEffects: (run: () => void) => { gap.run = run; },
  };
}
type Screen = ReturnType<typeof open>;

/** The connection is back, and `run` comes in the gap; then `settled` is waited for. Outside `act`, which leaves no gap. */
async function inTheGap(screen: Screen, run: () => void, settled: () => boolean) {
  await screen.render({ connectivity: ONLINE });
  const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  const before = env.IS_REACT_ACT_ENVIRONMENT;
  let ran = false;
  env.IS_REACT_ACT_ENVIRONMENT = false;
  try {
    screen.beforeEffects(() => { ran = true; run(); });
    vi.advanceTimersByTime(GRACE_MS);
    for (let i = 0; i < 100 && !(ran && settled()); i += 1) {
      await new Promise<void>((resolve) => { realImmediate(() => resolve()); });
    }
  } finally {
    env.IS_REACT_ACT_ENVIRONMENT = before;
  }
  expect({ ran, settled: settled() }).toEqual({ ran: true, settled: true });
  await tick(40);
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('[#4962] an answer in the gap before the recovery pass: never sent again unasked', () => {
  /** A row unanswered as the connection goes, and another one answered "not sent" while offline. */
  async function cutOff(result: Result) {
    const screen = open(ONLINE);
    const { release } = screen.hold(result);
    const id = await screen.send(TEXT);
    await screen.render({ connectivity: OFFLINE });
    expect(screen.row(id)).toMatchObject({ status: 'sending', queued: true });
    const other = await screen.send(OTHER, 'not_sent');
    expect(screen.row(other)).toMatchObject({ status: 'sending', queued: true });
    expect(screen.sent).toEqual([TEXT, OTHER]);
    return { screen, id, release };
  }
  /** The other row went out once more, in the same pass; ours did not. */
  const onlyTheOtherWent = (screen: Screen) => expect(screen.sent).toEqual([TEXT, OTHER, OTHER]);

  it('R1: answered “nobody knows”: it stays unknown', async () => {
    const { screen, id, release } = await cutOff('unknown');
    await inTheGap(screen, release, () => screen.row(id)?.status === 'unknown');
    onlyTheOtherWent(screen);
    expect(screen.row(id)).toMatchObject({ status: 'unknown', queued: false });
  });

  it('R2: answered 201: it waits for its echo, and two clocks later it is unknown', async () => {
    const { screen, id, release } = await cutOff('created');
    await inTheGap(screen, release, () => screen.row(id)?.accepted === true);
    onlyTheOtherWent(screen);
    await oneClock();
    await oneClock();
    expect(screen.row(id)).toMatchObject({ status: 'unknown', queued: false });
    expect(screen.sentOf(TEXT)).toBe(1);
  });

  it('R3: discarded: it is gone, and not sent', async () => {
    const { screen, id } = await cutOff('unknown');
    await inTheGap(screen, () => screen.discardNow(id), () => screen.row(id) === undefined);
    onlyTheOtherWent(screen);
    expect(screen.row(id)).toBeUndefined();
  });

  it('its echo committed with the pass itself: not sent (the pass runs, and sends the other row)', async () => {
    const screen = open(OFFLINE);
    const id = await screen.send(TEXT, 'not_sent');
    await screen.send(OTHER, 'not_sent');
    await screen.render({ connectivity: ONLINE });
    expect(screen.sent).toEqual([TEXT, OTHER]);
    act(() => {
      vi.advanceTimersByTime(GRACE_MS);
      screen.rerender({ serverMessages: [message('echo-1')] });
    });
    expect(screen.sent).toEqual([TEXT, OTHER, OTHER]);
    await tick(40);
    expect(screen.sentOf(TEXT)).toBe(1);
    expect(screen.row(id)).toBeUndefined();
  });
});

describe('[#4962] a row the connection went under still ends', () => {
  async function unansweredOffline(result: Result) {
    const screen = open(ONLINE);
    const call = screen.hold(result);
    const id = await screen.send(TEXT);
    await screen.render({ connectivity: OFFLINE });
    expect(screen.row(id)).toMatchObject({ status: 'sending', queued: true });
    return { screen, id, ...call };
  }
  const endsUnknown = async (screen: Screen, id: string) => {
    await oneClock();
    expect(screen.row(id)).toMatchObject({ status: 'sending', awaitingResponse: true });
    await oneClock();
    expect(screen.row(id)).toMatchObject({ status: 'unknown', queued: false, awaitingResponse: false });
    expect(screen.sent).toEqual([TEXT]);
  };

  it('R4: 201 while offline, back, no echo: unknown after two clocks', async () => {
    const { screen, id, answer } = await unansweredOffline('created');
    await answer();
    await screen.render({ connectivity: ONLINE });
    await tick(40);
    await endsUnknown(screen, id);
  });

  it('R5: back, then 201, no echo: unknown after two clocks', async () => {
    const { screen, id, answer } = await unansweredOffline('created');
    await screen.render({ connectivity: ONLINE });
    await tick(40);
    await answer();
    await endsUnknown(screen, id);
  });

  it('R6: back, the clock runs out, then 201, no echo: unknown after two more clocks', async () => {
    const { screen, id, answer } = await unansweredOffline('created');
    await screen.render({ connectivity: ONLINE });
    await tick(40);
    await oneClock();
    expect(screen.row(id)).toMatchObject({ status: 'sending', awaitingResponse: true });
    await answer();
    expect(screen.row(id)).toMatchObject({ status: 'sending', accepted: true, awaitingResponse: false });
    await endsUnknown(screen, id);
  });

  it('R7: sent again (an earlier attempt unknown) as the connection went: not parked, and its own clock runs', async () => {
    const screen = open(ONLINE);
    const id = await screen.send(TEXT, 'unknown');
    await screen.press(id, 'created', true);
    expect(screen.row(id)).toMatchObject({ status: 'sending', accepted: true });
    screen.hold('not_sent');
    screen.beforeEffects(() => screen.retryNow(id));
    await screen.render({ connectivity: OFFLINE });
    expect(screen.sent).toEqual([TEXT, TEXT, TEXT]);
    expect(screen.row(id)).toMatchObject({ status: 'sending', queued: false, accepted: false });
    await oneClock();
    expect(screen.row(id)).toMatchObject({ status: 'sending', queued: false, awaitingResponse: true });
  });
});

describe('[#4962] an attempt is answered once', () => {
  const throwing = () => { throw new TypeError('a listener failed'); };

  it('T1: 201 while offline and `onDelivered` throws: back online it is not sent again', async () => {
    const screen = open(ONLINE, { onDelivered: throwing });
    const { answer } = screen.hold('created');
    const id = await screen.send(TEXT);
    await screen.render({ connectivity: OFFLINE });
    await answer();
    await screen.render({ connectivity: ONLINE });
    await tick(40);
    expect(screen.sent).toEqual([TEXT]);
    expect(screen.row(id)).toMatchObject({ status: 'sending', accepted: true });
  });

  it('T1, online: `onDelivered` throws after the 201: the row is not failed (no direct [retry])', async () => {
    const screen = open(ONLINE, { onDelivered: throwing });
    const id = await screen.send(TEXT, 'created');
    expect(screen.row(id)).toMatchObject({ status: 'sending', accepted: true });
  });
});

describe('[#4962] as before', () => {
  it('G1: an automatic resend the page’s gate refused is held: the next recovery does not send it', async () => {
    const screen = open(OFFLINE);
    const id = await screen.send(TEXT, 'not_sent');
    screen.hold('page-gate').release();
    await screen.render({ connectivity: ONLINE });
    await tick(40);
    expect(screen.sentOf(TEXT)).toBe(2);
    expect(screen.row(id)).toMatchObject({ status: 'sending', queued: true, heldNotSent: true, autoResendAttempted: false });
    await screen.render({ connectivity: OFFLINE });
    await screen.render({ connectivity: ONLINE });
    await tick(40);
    expect(screen.sentOf(TEXT)).toBe(2);
    expect(screen.row(id)).toMatchObject({ heldNotSent: true });
  });

  it('G2: offline and reachable at once, an unanswered row: one refetch, not one after another', async () => {
    const screen = open(BOTH);
    screen.hold('created');
    const id = await screen.send(TEXT);
    await tick(200);
    expect(screen.refetch).toHaveBeenCalledTimes(1);
    expect(screen.row(id)).toMatchObject({ status: 'sending', queued: true });
    expect(screen.sent).toEqual([TEXT]);
  });

  it('G3: an older attempt still in flight: the newer one, not sent, is not sent again by the recovery', async () => {
    const screen = open(ONLINE, { hold: false });
    screen.hold('created');
    const id = await screen.send(TEXT);
    await oneClock();
    expect(screen.row(id)?.status).toBe('error');
    await screen.render({ connectivity: OFFLINE });
    await screen.press(id, 'not_sent');
    expect(screen.row(id)).toMatchObject({ status: 'sending', queued: true });
    await screen.render({ connectivity: ONLINE });
    await tick(40);
    expect(screen.sent).toEqual([TEXT, TEXT]);
    await oneClock();
    expect(screen.row(id)).toMatchObject({ status: 'error', queued: false });
  });
});

describe('[#4962] the two rules', () => {
  it.each(
    (['waiting', 'unsent', 'unsent-parked', 'held', 'unknown', 'sent'] as const satisfies readonly AttemptAnswer[]).flatMap((answer) =>
      [false, true].map((earlierUnknown) => ({ answer, earlierUnknown, expected: answer === 'unsent-parked' && !earlierUnknown })),
    ),
  )('G4: mayResend($answer, earlier unknown: $earlierUnknown) is $expected', ({ answer, earlierUnknown, expected }) => {
    expect(mayResend(answer, earlierUnknown)).toBe(expected);
  });

  const attempt = (more: Partial<PendingMessage>): PendingMessage => ({
    tempId: 'pending-0', content: TEXT, options: TO, timestamp: new Date(0), status: 'sending', baselineUserIds: new Set(),
    queued: false, accepted: false, autoResendAttempted: false, ...more,
  });
  const EARLIER: Array<[string, Partial<PendingMessage>]> = [
    ['none', {}],
    ['the row’s own', { unknownBefore: { timestamp: new Date(0), baselineUserIds: new Set() } }],
    ['the composer’s mark', { resendOf: { key: 'draft', text: TEXT, target: 'claude' } }],
  ];
  it.each(
    [false, true].flatMap((offline) =>
      [false, true].flatMap((spent) =>
        EARLIER.map(([earlier, more]) => ({
          offline, spent, earlier, more, expected: offline && !spent && earlier === 'none' ? 'unsent-parked' : 'unsent',
        })),
      ),
    ),
  )('G5: answerWhenNotSent, offline: $offline, resend spent: $spent, earlier unknown: $earlier → $expected', ({ offline, spent, more, expected }) => {
    expect(answerWhenNotSent(offline, attempt({ autoResendAttempted: spent, ...more }))).toBe(expected);
  });
});

// ---------------------------------------------------------------------------
// G6: the shape
// ---------------------------------------------------------------------------

const HOOK = readFileSync(join(__dirname, '../../../src/hooks/usePendingMessages.ts'), 'utf8');

/** Where an answer is written, and what leads from the recovery pass to a send. */
function shapeOf(source: string) {
  const file = ts.createSourceFile('hook.ts', source, ts.ScriptTarget.Latest, true);
  const callsTo = (root: ts.Node, name: string) => {
    const found: ts.CallExpression[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && node.expression.getText() === name) found.push(node);
      ts.forEachChild(node, visit);
    };
    visit(root);
    return found;
  };
  const above = <T extends ts.Node>(node: ts.Node, is: (n: ts.Node) => n is T): T | undefined => {
    for (let cur = node.parent; cur; cur = cur.parent) if (is(cur)) return cur;
    return undefined;
  };
  const writers: string[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isPropertyAccessExpression(node.left) && node.left.name.text === 'answer'
    ) writers.push(above(node, ts.isFunctionDeclaration)?.name?.text ?? '(another place)');
    ts.forEachChild(node, visit);
  };
  visit(file);
  const passes = callsTo(file, 'useEffect').filter((call) => call.arguments[1]?.getText().includes('recoveryToken'));
  const pass = passes[0];
  return {
    writers,
    recorded: callsTo(file, 'recordAnswer').length > 0,
    recordedInAnUpdater: callsTo(file, 'setPending').flatMap((call) => callsTo(call, 'recordAnswer')).length,
    passes: passes.length,
    sends: pass ? callsTo(pass, 'dispatchSend').map((call) => {
      const loop = above(call, ts.isCallExpression);
      return loop?.expression.getText() ?? '(no loop)';
    }) : [],
    chosenBy: pass ? callsTo(pass, 'resend.push').map((call) => {
      const branch = above(call, ts.isIfStatement);
      return branch && ts.isCallExpression(branch.expression) ? branch.expression.expression.getText() : '(another condition)';
    }) : [],
  };
}

describe('[#4962] G6: the shape of the hook', () => {
  const SHAPE = {
    writers: ['recordAnswer'],
    recorded: true,
    recordedInAnUpdater: 0,
    passes: 1,
    sends: ['resend.forEach'],
    chosenBy: ['mayResend'],
  };

  it('one place writes an answer, never inside an updater; the recovery pass sends only what `mayResend` lets through', () => {
    expect(shapeOf(HOOK)).toEqual(SHAPE);
  });

  it.each([
    ['an answer written elsewhere', (s: string) => `${s}\nfunction other(r: AttemptRecord) { r.answer = 'sent'; }`],
    ['an answer recorded in an updater', (s: string) => `${s}\nsetPending((prev) => { recordAnswer(r, 'sent'); return prev; });`],
    ['a second send in the pass', (s: string) => s.replace('restart.forEach(startTimer);', 'restart.forEach(startTimer); void dispatchSend(live[0]);')],
    ['another condition for the send', (s: string) => s.replace('} else if (mayResend(', '} else if (p.queued || mayResend(')],
  ])('control, %s: seen', (_name, change) => {
    const changed = change(HOOK);
    expect(changed).not.toBe(HOOK);
    expect(shapeOf(changed)).not.toEqual(SHAPE);
  });
});

describe('[#4962] offline goes away while the server was reachable all along (the WebSocket stayed up)', () => {
  it('T2: a row parked meanwhile gets its clock: 201, no echo, unknown after two clocks', async () => {
    const screen = open(BOTH);
    const { answer } = screen.hold('created');
    const id = await screen.send(TEXT);
    await tick(40);
    expect(screen.row(id)).toMatchObject({ status: 'sending', queued: true });
    await screen.render({ connectivity: ONLINE });
    await tick(40);
    await answer();
    await oneClock();
    await oneClock();
    expect(screen.row(id)).toMatchObject({ status: 'unknown', queued: false });
    expect(screen.sent).toEqual([TEXT]);
  });

  /** `offline` back and forth, inside the settle window and past it. */
  async function flap(screen: Screen) {
    for (const ms of [1, 40, 1, 1, 40]) {
      await screen.render({ connectivity: ONLINE });
      await tick(ms);
      await screen.render({ connectivity: BOTH });
      await tick(ms);
    }
    await screen.render({ connectivity: ONLINE });
    await tick(40);
  }

  it('T3: `offline` back and forth: an unanswered row is sent once', async () => {
    const screen = open(BOTH);
    screen.hold('created');
    await screen.send(TEXT);
    await flap(screen);
    expect(screen.sent).toEqual([TEXT]);
  });

  it('T3: `offline` back and forth: a row answered “not sent” gets its one automatic resend, and no more', async () => {
    const screen = open(BOTH);
    await screen.send(TEXT, 'not_sent');
    await flap(screen);
    expect(screen.sent).toEqual([TEXT, TEXT]);
  });
});
