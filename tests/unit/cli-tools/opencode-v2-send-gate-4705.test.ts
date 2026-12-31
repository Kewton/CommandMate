/**
 * Issue #4705, part 1: a send to OpenCode V2 types nothing while a dialog is open,
 * also when the conversation is still drawn left of the dialog's title.
 *
 * A dialog is drawn over a live composer, so "the composer is on screen" never says
 * the pane is free; only the title row does. On a real 2.6.7 pane
 * (`opencode-v2-live-4705/p2-open.ansi`) that row reads `┃  CASE     Search models …
 * esc`, which the title rule does not take for a title, and the body went into the
 * model picker. The three reads before the first key now also look for the painted
 * box a dialog is.
 *
 * Real from the driver down (`OpenCodeV2Tool.sendMessage`, the sender and its input
 * lock, the tmux module). Fake: the process boundary
 * (`tests/unit/guards/send-fence-process`), which draws the screens below by vitest's
 * fake clock. What is asserted is the keys that reached tmux. No opencode, no tmux.
 *
 * Red before the fix: the rows of the first `describe`, and the one that pins where a
 * reply is refused by mistake. The others are green before and after, and red when the
 * fix refuses too much or drops the title rule.
 *
 * @vitest-environment node
 */

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const h = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const fs = require('node:fs') as typeof import('node:fs');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const os = require('node:os') as typeof import('node:os');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const path = require('node:path') as typeof import('node:path');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ocv2-4705-'));
  const saved = process.env.HOME;
  process.env.HOME = home;
  return { home, saved, senderAt: null as number | null };
});

vi.mock('child_process', async () => (await import('../guards/send-fence-process')).fakeChildProcess());
vi.mock('@/lib/hooks/sources/opencode-v2/runtime', () => ({
  opencodeV2Target: (worktreeId: string, instanceId?: string) => ({ worktreeId, cliToolId: 'opencode-v2', instanceId }),
  reserveOpencodeV2Server: vi.fn(async () => 4321),
  attachOpencodeV2EventStream: vi.fn(async () => true),
  resumeOpencodeV2EventStream: vi.fn(async () => true),
  releaseOpencodeV2Server: vi.fn(async () => undefined),
}));
vi.mock('@/lib/hooks/sources/opencode-v2/ports', () => ({ getAssignedOpencodeV2Port: vi.fn(() => null) }));
/** The real sender, watched only for when it is entered: the reads after that are the ones under the input lock. */
vi.mock('@/lib/cli-tools/submit-verified-sender', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/cli-tools/submit-verified-sender')>();
  return {
    ...actual,
    sendMessageWithSubmitVerification: vi.fn((params: Parameters<typeof actual.sendMessageWithSubmitVerification>[0]) => {
      h.senderAt = Date.now();
      return actual.sendMessageWithSubmitVerification(params);
    }),
  };
});

import { addPane, resetWorld, world } from '../guards/send-fence-process';
import { OpenCodeV2Tool } from '@/lib/cli-tools/opencode-v2';
import { resetInstanceInputLocks } from '@/lib/session/instance-input-lock';
import { clearSendAttempts } from '@/lib/session/send-attempt-state';

// ---------------------------------------------------------------------------
// The screens
// ---------------------------------------------------------------------------

const FIXTURES = resolve(__dirname, '../../fixtures');
const saved = (file: string): string => readFileSync(resolve(FIXTURES, file), 'utf8');

/** `text` with its one `from` replaced; throws when the capture does not hold exactly one. */
function swap(text: string, from: string, to: string): string {
  if (text.split(from).length !== 2) throw new Error(`expected one ${JSON.stringify(from)}`);
  return text.replace(from, () => to);
}

const RUNNING_80 = saved('opencode-v2-live-4705/running-w80.ansi');
const PICKER_80 = saved('opencode-v2-live-4705/picker-models.ansi');
/** The real pane: a model picker over a conversation, `CASE` left of its title. */
const P2_OPEN = saved('opencode-v2-live-4705/p2-open.ansi');
/** A finished turn at 80 columns: `idle-bigusage-w80` with a usage short enough for the footer to keep its words. */
const IDLE_80 = swap(saved('opencode-v2-live-4705/idle-bigusage-w80.ansi'), '2001.2M (100062%) · $10,001.26', '17.9K (1%) · $0.02  ctrl+p commands');
/** An uncoloured capture of the model picker (2.0.18). */
const PICKER_PLAIN = saved('opencode-v2-live-2971/select-model.txt');

/** `P2_OPEN` with other text, four columns wide, left of the title. */
const p2Left = (text: string): string => swap(P2_OPEN, 'CASE\x1b[38;2;255;255;255m \x1b[48;2;20;20;20m', `${text}\x1b[38;2;255;255;255m \x1b[48;2;20;20;20m`);

/** 21 characters, 42 columns: seven spaces are left before `esc`, one too few for the title rule. */
const LONG_JAPANESE = '日本語の絞り込み日本語の絞り込み日本語の絞';
/** The 80-column picker whose title row holds `LONG_JAPANESE` in place of `Search models`. */
const PICKER_JAPANESE = swap(
  PICKER_80,
  `Search models\x1b[38;2;255;255;255m${' '.repeat(36)}`,
  `${LONG_JAPANESE}\x1b[38;2;255;255;255m${' '.repeat(36 + 13 - 42)}`
);

/** `IDLE_80` with `rows` painted into the reply: `width` columns from column 5, then what follows on the row. */
function painted(rows: readonly string[], width: number, beside: Record<number, string> = {}): string {
  const all = IDLE_80.split('\n');
  rows.forEach((row, i) => {
    all[60 + i] = `     \x1b[48;2;20;20;20m${row.padEnd(width)}\x1b[0m${beside[i] ?? ''}`;
  });
  return all.join('\n');
}
const CODE = ['quit    esc', 'open    enter', 'find    ctrl+p'] as const;
const PAINTED_CODE = painted(CODE, 66);
const PAINTED_DIFF = painted(['3 - quit    q', '3 + quit    esc', '4 + open    enter'], 66);
/** Eight painted rows with a title-shaped one on the sixth: a dialog's is on its first three. */
const PAINTED_LOW = painted(['', 'a', 'b', 'c', 'd', 'Close dialog            esc', 'e', ''], 40, { 5: '  beside' });

// ---------------------------------------------------------------------------
// One send
// ---------------------------------------------------------------------------

const WORKTREE = 'wt4705';
const BODY = 'body-4705';
const tool = new OpenCodeV2Tool();
const SESSION = tool.getSessionName(WORKTREE);
const START = 1_000_000_000;

interface Sent {
  /** Every `send-keys` / `paste-buffer` that reached tmux, in order. */
  keys: string[];
  error: string | null;
}

/**
 * Send once to a pane that shows `screen()`; `fresh` puts this process's launch mark
 * on it, so the send also waits for the model row and reads the pane under the lock.
 */
async function send(screen: () => string, fresh = false): Promise<Sent> {
  addPane(SESSION, 'opencode');
  world.frame = screen;
  if (fresh) marks().set(SESSION, 1);
  const outcome = tool.sendMessage(WORKTREE, BODY).then(
    () => null,
    (error: unknown) => (error instanceof Error ? error.message : String(error))
  );
  let error: string | null | undefined;
  void outcome.then((value) => (error = value));
  for (let i = 0; error === undefined && i < 600; i++) await vi.advanceTimersByTimeAsync(100);
  if (error === undefined) throw new Error('the send did not settle within 60 s of fake time');
  return {
    keys: world.out.filter((o) => /^(?:send-keys|paste-buffer)\b/.test(o.line)).map((o) => o.line.replace(/^\S+ -t \S+ /, '')),
    error,
  };
}

/** The process-wide slot that says which panes this process launched (Issue #4775). */
function marks(): Map<string, number> {
  const g = globalThis as Record<string, unknown>;
  return (g.__opencodeV2FreshPanes as { marks: Map<string, number> }).marks;
}

const TYPED: Sent = { keys: [`-l -- ${BODY}`, 'Enter'], error: null };
const refused = (title: string): Sent => ({
  keys: [],
  error: expect.stringContaining(`the "${title}" dialog is open`) as unknown as string,
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  vi.setSystemTime(START);
  resetWorld();
  world.display = (_session, format) =>
    format.replace(/#\{(\w+)\}/g, (_m, key: string) => {
      if (key === 'session_id') return '$1';
      if (key === 'pane_current_command') return 'node';
      if (key === 'window_width') return '80';
      if (key === 'window_height') return '200';
      if (key === 'pane_dead') return '0';
      return key === 'pid' || key === 'pane_pid' ? '4242' : world.path;
    });
  resetInstanceInputLocks();
  clearSendAttempts();
  marks().clear();
  h.senderAt = null;
});
afterEach(() => {
  vi.useRealTimers();
});
afterAll(() => {
  process.env.HOME = h.saved;
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  (require('node:fs') as typeof import('node:fs')).rmSync(h.home, { recursive: true, force: true });
});

describe('Issue #4705: no key while a dialog the title rule misses is open', () => {
  it('open before the send (the real 2.6.7 pane)', async () => {
    expect(await send(() => P2_OPEN)).toEqual(refused('Search models'));
  });

  // The picker opens 1 s into the wait for the model row and is gone when the sender
  // reads the pane under the lock: only the wait's own read can refuse it.
  it('open during the wait of a freshly launched pane, closed before the lock', async () => {
    const screen = (): string => (Date.now() - START >= 1000 && h.senderAt === null ? P2_OPEN : IDLE_80);
    expect(await send(screen, true)).toEqual(refused('Search models'));
  });

  // Both screens show the same model row, so only the dialog can stop this one.
  it('open first when a freshly launched pane is read under the input lock', async () => {
    const { keys, error } = await send(() => (h.senderAt === null ? IDLE_80 : P2_OPEN), true);
    expect(h.senderAt).not.toBeNull();
    expect({ keys, notReady: /not ready/.test(error ?? '') }).toEqual({ keys: [], notReady: true });
  });

  it.each([
    ['日本', p2Left('日本')],
    ['✅ab', p2Left('✅ab')],
  ])('open with %s left of the title', async (_text, frame) => {
    expect(await send(() => frame)).toEqual(refused('Search models'));
  });

  it('open with 42 columns of Japanese as its title, which the refusal spells as they are', async () => {
    const result = await send(() => PICKER_JAPANESE);
    expect(result).toEqual(refused(LONG_JAPANESE));
    expect(result.error).not.toContain('\u{e000}');
  });
});

describe('Issue #4705: dialogs refused before stay refused', () => {
  it.each([
    ['uncoloured', PICKER_PLAIN, 'Select model'],
    ['at 80 columns, coloured', PICKER_80, 'Search models'],
  ])('%s', async (_name, frame, title) => {
    expect(await send(() => frame)).toEqual(refused(title));
  });
});

describe('Issue #4705: panes with no dialog are typed into as before', () => {
  it.each([
    ['a finished turn', IDLE_80],
    ['a running turn', RUNNING_80],
    ['a reply with painted code, `quit    esc` on its first row', PAINTED_CODE],
    ['the same code painted 28 columns wide, 17 more than `quit    esc`', painted(CODE, 28)],
    ['a reply with a painted diff, `quit    esc` on its second row', PAINTED_DIFF],
    ['a reply with a painted block, `Close dialog … esc` on its sixth row', PAINTED_LOW],
  ])('%s', async (_name, frame) => {
    expect(await send(() => frame)).toEqual(TYPED);
  });

  it('a freshly launched pane whose model row stays the same', async () => {
    expect(await send(() => IDLE_80, true)).toEqual(TYPED);
  });
});

describe('Issue #4705: where a reply is taken for a dialog', () => {
  // Not a dialog, and refused all the same: 16 columns more than `quit    esc` is as wide
  // as a dialog's box may be. The row pins that edge of a known limit; it does not say the
  // refusal is right.
  it('the same code painted 27 columns wide, 16 more than `quit    esc`', async () => {
    expect(await send(() => painted(CODE, 27))).toEqual(refused('quit'));
  });
});
