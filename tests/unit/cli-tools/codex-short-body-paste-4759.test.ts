/**
 * Issue #4759: a short message to codex is pasted, not typed. The check before Enter stays the one
 * for typed bodies: the whole composer is the body, for up to 5 s.
 *
 * Real: `CodexTool.sendMessage`, the shared sender, the input lock and the screen readers. Fake:
 * the process boundary (`../guards/send-fence-process`), the clock, the log, and the screen, which
 * draws the characters that were delivered, when and how the row says.
 *
 * `[先に赤]` marks a row that fails before the change, `[対照]` one that holds before and after it.
 * The table of the drawings and the table of the failing tmux call say so in the comment above them
 * instead, not in their row names. In `never: the dim hint stays`, that no mark is left is a known
 * limit, not the behaviour to want.
 *
 * @vitest-environment node
 */
import { describe, expect, it, vi } from 'vitest';

const logged = vi.hoisted(() => [] as Array<{ event: string; data: Record<string, unknown> }>);

vi.mock('@/lib/logger', async (importOriginal) => {
  const recorder = {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: (event: string, data?: Record<string, unknown>) => void logged.push({ event, data: data ?? {} }),
    withContext: () => recorder,
  };
  return { ...(await importOriginal<typeof import('@/lib/logger')>()), createLogger: () => recorder };
});
vi.mock('child_process', async () => (await import('../guards/send-fence-process')).fakeChildProcess());

import { CodexTool } from '@/lib/cli-tools/codex';
import { getCarriedPasteMark, observeInputStart, resetInstanceInputLocks } from '@/lib/session/instance-input-lock';
import { classifySendFailure } from '@/lib/session/send-attempt-state';
import { resetFenceForTests, setFenceObserver } from '@/lib/session/terminal-fence';
import { defineTableTest } from '@tests/helpers/table-test';
import { addPane, resetWorld, world, type Out } from '../guards/send-fence-process';
import {
  BEFORE_LATE,
  CARRIED,
  DRAWINGS,
  DRAWN_BODIES,
  FAILING_BODIES,
  FAILURES,
  LATE_BODY,
  LONG_BODY_DRAWINGS,
  carriedOracle,
  drawnOracle,
  failureOracle,
  lateOracle,
  type CarriedBody,
  type CarriedObservation,
  type Drawing,
  type DrawnBody,
  type DrawnObservation,
  type Failure,
  type Observation,
} from './codex-short-body-paste-4759.oracle';

vi.setConfig({ testTimeout: 30_000 });

const WORKTREE_ID = 'wt-4759';
const NOW = 1_800_000_000_000;
const ESC = '\u001b';

// ---------------------------------------------------------------------------
// The screen
// ---------------------------------------------------------------------------

/** A composer that shows none of the body. */
type Blank = 'dim hint' | 'bare prompt' | 'no composer';

interface Draw {
  /** How long after the delivery the composer shows it. */
  afterMs: number;
  /** What it shows for the delivered characters. */
  as: (delivered: string) => string;
  /** What it shows from the delivery until then: none of the body, or this text. */
  until: Blank | ((delivered: string) => string);
}

const whole = (delivered: string): string => delivered;
const beginning = (delivered: string): string => delivered.slice(0, 10);
const earlierMessage = (): string => 'an earlier message';
const draw = (over: Partial<Draw>): Draw => ({ afterMs: 0, as: whole, until: 'dim hint', ...over });

const DRAW: Record<Drawing, Draw> = {
  'at once': draw({}),
  'after 3 s': draw({ afterMs: 3_000 }),
  'after 4.9 s': draw({ afterMs: 4_900 }),
  'its beginning, then the whole after 1 s': draw({ afterMs: 1_000, until: beginning }),
  'the message before it, then the whole after 1 s': draw({ afterMs: 1_000, until: earlierMessage }),
  'only its beginning': draw({ as: beginning }),
  'a placeholder that counts as many characters': draw({ as: (delivered) => `[Pasted Content ${[...delivered].length} chars]` }),
  'the message before it': draw({ as: earlierMessage }),
  'never: the dim hint stays': draw({ afterMs: Infinity }),
  'never: a bare prompt': draw({ afterMs: Infinity, until: 'bare prompt' }),
  'never: no composer': draw({ afterMs: Infinity, until: 'no composer' }),
};

const PASTE_TOKEN = /^\[Pasted Content \d+ chars\]$/;
const isBlank = (shown: Blank | { text: string }): shown is Blank => typeof shown === 'string';

function screen(shown: Blank | { text: string }, working: boolean): string {
  const above = [working ? '• Working (1s • esc to interrupt)' : '• a reply', ''];
  const footer = '  gpt-5.6-sol xhigh · /repo';
  if (shown === 'no composer') return [...above, footer].join('\n');
  const glyph = `${ESC}[1m›${ESC}[0m`;
  if (shown === 'bare prompt') return [...above, glyph, '', footer].join('\n');
  const text = isBlank(shown) ? `${ESC}[2mAsk Codex to do anything${ESC}[0m` : shown.text.replace(/\n/g, '\n  ');
  return [...above, `${glyph} ${text}`, '', footer].join('\n');
}

// ---------------------------------------------------------------------------
// One send
// ---------------------------------------------------------------------------

/** What the agent gets of a text argument: tmux drops a last `;`, and turns a last `\;` into one. */
function typedText(argument: string): string {
  if (argument.endsWith('\\;')) return `${argument.slice(0, -2)};`;
  return argument.endsWith(';') ? argument.slice(0, -1) : argument;
}

/** What the agent gets of `paste-buffer`: without `-r`, tmux turns each LF into a CR. */
function pastedText(line: string): string {
  const name = / -b (\S+)/.exec(line)?.[1] ?? '';
  const text = world.buffers.get(name);
  if (text === undefined) throw new Error(`no buffer ${name}`);
  return / -r /.test(line) ? text : text.replace(/\n/g, '\r');
}

interface Scene {
  body: string;
  draw: Draw;
  failure?: Failure;
  /** The first read of the screen after the body was delivered fails. */
  failFirstRead?: boolean;
  /** How long the pane is watched after the send ended. */
  watchMs?: number;
  /** Told each call that puts the body in, as it is made. */
  onBodyCall?: (command: string) => void;
  /** Runs the send. */
  around?: (send: () => Promise<void>) => Promise<unknown>;
}

/** Move the fake clock until `work` settles. */
async function settle(work: Promise<unknown>): Promise<unknown> {
  let outcome: { error: unknown } | null = null;
  work.then(
    () => (outcome = { error: null }),
    (error: unknown) => (outcome = { error })
  );
  // One step is one poll of the sender's check, so every poll is made on time.
  for (let step = 0; step < 600; step++) {
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
    if (outcome !== null) return (outcome as { error: unknown }).error;
    await vi.advanceTimersByTimeAsync(50);
  }
  throw new Error('not settled within 30 s of the fake clock');
}

/** Send `scene.body` to an idle codex. Leaves no clock, lock, pane or observer behind. */
async function observe(scene: Scene): Promise<{ observation: Observation; left: string | null; failedReads: number }> {
  const failure = scene.failure ?? 'none';
  let typed = 0;
  let pasted = 0;
  let delivered = '';
  let deliveredAt: number | null = null;
  let enters = 0;
  let beforeEnter: string | null = null;
  let cleared = false;
  let failedReads = 0;

  const shown = (): Blank | { text: string } => {
    if (deliveredAt === null || enters > 0 || cleared) return 'dim hint';
    if (Date.now() - deliveredAt < scene.draw.afterMs) {
      const { until } = scene.draw;
      return typeof until === 'function' ? { text: until(delivered) } : until;
    }
    return { text: scene.draw.as(delivered) };
  };
  const deliver = (text: string): void => {
    delivered += text;
    deliveredAt ??= Date.now();
  };
  const onCall = ({ line }: Out): void => {
    const keys = /^send-keys -t \S+ -l -- ([\s\S]*)$/.exec(line);
    const command = keys !== null ? 'typed' : line.split(' ')[0];
    if (['typed', 'load-buffer', 'paste-buffer'].includes(command)) scene.onBodyCall?.(command);
    if (keys !== null) typed++;
    if (command === 'paste-buffer') pasted++;
    if (command === failure) throw new Error(`Command failed: tmux ${line}`);
    if (scene.failFirstRead && command === 'capture-pane' && deliveredAt !== null && failedReads === 0) {
      failedReads++;
      throw new Error(`Command failed: tmux ${line}`);
    }

    if (keys !== null) deliver(typedText(keys[1]));
    else if (command === 'paste-buffer') deliver(pastedText(line));
    else if (/^send-keys .* Enter$/.test(line)) {
      const now = shown();
      if (enters === 0) beforeEnter = isBlank(now) ? `(${now})` : now.text;
      enters++;
    } else {
      // `C-u` leaves a placeholder in place, and one `BSpace` takes it out.
      const clear = /^send-keys .* C-e (C-u|BSpace)$/.exec(line);
      const now = shown();
      if (clear !== null && !isBlank(now)) cleared = PASTE_TOKEN.test(now.text) === (clear[1] === 'BSpace');
    }
  };

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'], now: NOW });
  try {
    resetWorld();
    resetInstanceInputLocks();
    logged.length = 0;
    const tool = new CodexTool();
    const session = tool.getSessionName(WORKTREE_ID);
    addPane(session, 'codex');
    world.frame = (name) => (name === session ? screen(shown(), enters > 0) : null);
    world.onCall = onCall;

    const send = (): Promise<void> => tool.sendMessage(WORKTREE_ID, scene.body);
    const error = await settle(scene.around ? scene.around(send) : send());
    const { state, reason } = error === null ? { state: 'sent', reason: null } : classifySendFailure(error);
    const failedCheck = logged.find((entry) => entry.event === 'typed-body-not-landed');
    const observation: Observation = {
      typed,
      pasted,
      delivered,
      beforeEnter,
      enters,
      state,
      reason,
      mark: getCarriedPasteMark(session) !== null,
      via: failedCheck === undefined ? null : String(failedCheck.data.via),
    };
    await vi.advanceTimersByTimeAsync(scene.watchMs ?? 0);
    const left = shown();
    return { observation, left: isBlank(left) ? null : left.text, failedReads };
  } finally {
    vi.useRealTimers();
    resetInstanceInputLocks();
    resetFenceForTests();
    resetWorld();
  }
}

// ---------------------------------------------------------------------------
// Tables
// ---------------------------------------------------------------------------

defineTableTest<CarriedObservation>({
  name: 'Issue #4759: how a message to codex goes in',
  axes: {
    body: { values: CARRIED, neutral: CARRIED[0], label: (value) => (value as CarriedBody).name },
  },
  oracle: carriedOracle,
  run: async (row) => {
    const { observation } = await observe({ body: (row.body as CarriedBody).body, draw: DRAW['at once'] });
    const { delivered } = observation;
    return { ...observation, chars: [...delivered].length, bytes: Buffer.byteLength(delivered, 'utf8') };
  },
});

// Before the change: every `512 B` row fails (it is typed), and so do the `/` rows that end without
// Enter (the log has no `via`). The other `/` rows and the `513 B` rows are controls.
defineTableTest<DrawnObservation>({
  name: 'Issue #4759: Enter waits until the composer shows the whole message',
  axes: {
    body: { values: Object.keys(DRAWN_BODIES), neutral: '512 B' },
    drawing: {
      values: DRAWINGS,
      neutral: 'at once',
      alike: [
        { value: 'after 3 s', reason: 'a late drawing is waited for, and changes nothing else' },
        { value: 'after 4.9 s', reason: 'a late drawing is waited for, and changes nothing else' },
        { value: 'its beginning, then the whole after 1 s', reason: 'a part of the message is waited out, and changes nothing else' },
        { value: 'the message before it, then the whole after 1 s', reason: 'another text is waited out, and changes nothing else' },
      ],
    },
  },
  exclude: [
    {
      when: (row) => row.body === '513 B' && !LONG_BODY_DRAWINGS.includes(row.drawing as Drawing),
      reason: 'a longer body has a check of its own, which this Issue does not change',
    },
  ],
  oracle: drawnOracle,
  run: async (row) => {
    const { body } = DRAWN_BODIES[row.body as DrawnBody];
    const { observation, left } = await observe({ body, draw: DRAW[row.drawing as Drawing] });
    return { ...observation, left };
  },
});

// Before the change: the `short` rows fail, and the `513 B` rows are controls.
defineTableTest<Observation>({
  name: 'Issue #4759: a tmux call of the paste fails',
  axes: {
    body: { values: Object.keys(FAILING_BODIES), neutral: 'short' },
    failure: { values: FAILURES, neutral: 'none' },
  },
  oracle: failureOracle,
  run: async (row) =>
    (
      await observe({
        body: FAILING_BODIES[row.body as keyof typeof FAILING_BODIES],
        draw: DRAW['at once'],
        failure: row.failure as Failure,
      })
    ).observation,
});

/** Not drawn yet at the 100th read of the check (5.00 s), and drawn at a 101st, if there were one. */
const LATE_MS = 5_050;

defineTableTest<Observation & { left: string | null }>({
  name: 'Issue #4759: known limit — a message drawn after the send gave up stays in the composer',
  axes: {
    before: { values: BEFORE_LATE, neutral: 'the dim hint', label: (value) => `[先に赤] ${String(value)}` },
  },
  oracle: lateOracle,
  run: async (row) => {
    const until: Blank = row.before === 'a bare prompt' ? 'bare prompt' : 'dim hint';
    const { observation, left } = await observe({ body: LATE_BODY, draw: draw({ afterMs: LATE_MS, until }), watchMs: LATE_MS });
    return { ...observation, left };
  },
});

// ---------------------------------------------------------------------------
// Single rows
// ---------------------------------------------------------------------------

describe('Issue #4759: single rows', () => {
  // The table above also counts how the body went in, which is what changes.
  it.each(['after 3 s', 'after 4.9 s'] as const)('[対照] a short message drawn %s is sent, however it went in', async (drawing) => {
    const { body } = DRAWN_BODIES['512 B'];
    const { observation } = await observe({ body, draw: DRAW[drawing] });
    const { delivered, beforeEnter, enters, state, reason, mark } = observation;
    expect({ delivered, beforeEnter, enters, state, reason, mark }).toEqual({
      delivered: body,
      beforeEnter: body,
      enters: 1,
      state: 'sent',
      reason: null,
      mark: false,
    });
  });

  // The next read works, so the message is taken out; the mark stays, because the check saw nothing.
  it('[対照] a failed read of the screen is not taken for the message, however it went in', async () => {
    const body = FAILING_BODIES.short;
    const { observation, left, failedReads } = await observe({ body, draw: DRAW['at once'], failFirstRead: true });
    const { delivered, beforeEnter, enters, state, reason, mark } = observation;
    expect({ failedReads, delivered, beforeEnter, enters, state, reason, mark, left }).toEqual({
      failedReads: 1,
      delivered: body,
      beforeEnter: null,
      enters: 0,
      state: 'indeterminate',
      reason: 'body-not-landed',
      mark: true,
      left: null,
    });
  });

  it.each([
    ['[先に赤] a short message', FAILING_BODIES.short],
    ['[対照] 513 B', FAILING_BODIES['513 B']],
  ])('%s: the stamp and the fence come right before `paste-buffer`, in one step', async (_name, body) => {
    const STEP_ENDED = 'the step ended';
    const events: string[] = [];
    await observe({
      body,
      draw: DRAW['at once'],
      onBodyCall: (command) => void events.push(command),
      around: (send) => {
        setFenceObserver(({ kind }) => void events.push(`fence: ${kind}`));
        return observeInputStart(send, () => {
          events.push('stamp');
          queueMicrotask(() => void events.push(STEP_ENDED));
        });
      },
    });
    expect(events.slice(0, events.indexOf(STEP_ENDED) + 1)).toEqual(['load-buffer', 'stamp', 'fence: paste', 'paste-buffer', STEP_ENDED]);
  });
});
