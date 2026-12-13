/**
 * Issue #4398 (a3) — the OpenCode writes of a worktree page go through the page's gate
 * (`fetchForHandoffPage` with the press's token). Before, OpencodeSessionControls' run (`new`・`list`・
 * `fork`), its share and its unshare, and OpencodeTurnDiffPanel's revert・unrevert sent their writes with a
 * raw `fetch`: once another entry of the page took a 401, opencode's session still moved, the conversation
 * was still published (or taken down), the working tree was still reverted.
 *
 * The table: each of the presses × the gate / the server's answer × inside a page or outside one. Refused,
 * nothing is sent and nothing happens; allowed, the request is the one it was (the init's keys and every
 * header compared); an ordinary failure (500, no response) is told as before (negative control); outside a
 * page it is as before. The gate's answers: `refuse` (at the press), `refuse-in-confirm` (the 401 taken
 * while the confirm is open — share・revert・unrevert), `refuse-in-gate` (allowed at the press, the 401
 * injected right before the request leaves), `recreated-after-press` (the page made again between the press
 * and the request: the press's token decides), `allow`, `500`, `no-response`.
 * Expectations: `./opencode-page-gate-4398.oracle.ts`.
 *
 * Every row is one observation over the whole drawing (a2's PM decision; a3 re-instruction 2 put the rows
 * that are not refused under it too): `document.body.innerHTML` before the press, after every commit of the
 * tree during it (a React Profiler) and once settled, each named by `diffNames` against the one before the
 * press, as a run (`drawings`). A refusal may differ only by the oracle's `ALLOWED_RACE_DIFFS` (the PM's list)
 * and the named, not-allowed clearing of an earlier failure at the gate's entry (known / needs decision);
 * an ordinary press by the items of the drawing before #4398 (the pending, the earlier failure cleared, the
 * new failure, the link). Anything else is `unlisted`. A write's answer comes two tasks later, so the
 * pending is drawn before it, as over a network.
 *
 * The second table (pm-decision-4398-a3.md 3, re-instruction 2): the same presses inside a page with a
 * failure shown before the press — refused by the server (the controls' 500, the panel's 409 busy) or with
 * no response. Every write answers its own words, and the earlier failure's element is marked, so a new
 * failure is told from the earlier one even where the words are the same (the panel's `failed`, the
 * controls' no-response sentence). Positive control: at c8ab500f9 (the earlier failure cleared only once
 * sent) its rows of allow・500・no-response and the injected refusals are red — a no-response after a
 * no-response kept the chip / notice in place instead of taking it off and putting it back, the earlier
 * failure stayed beside the pending.
 *
 * Positive control: before #4398 every refused row is red (the write was sent).
 *
 * The files under `src/components/worktree` matching /fetchForHandoffPage\(/ (the table contract's
 * `writers`) are pinned below against the oracle's `WORKTREE_GATE_WRITERS`: AgentInstancesPane,
 * AgentSettingsPane, ExecutionLogPane, FileTreeView, FileViewer, InstanceCliCommandsModal, InterruptButton,
 * MarkdownEditor, MoveDialog, OpencodeSessionControls, OpencodeTurnDiffPanel, PlanReviewControls,
 * TerminalSplitPane, TerminalSplitPaneContent, TimerPane, UnsentComposerBar, VibeLocalSettings,
 * WorktreeDetailRefactored, schedules/ExecutionLogsView, schedules/ScheduleConfigWarnings,
 * schedules/ScheduleEditDialog, timers/TimerEditDialog.
 *
 * @vitest-environment jsdom
 */
import React, { Profiler } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { installRadixJsdomPolyfills } from '@tests/helpers/radix-jsdom';

/** What happens right before the page's gate runs (the row's event between the press and the request). */
const gateEvent = vi.hoisted(() => ({ before: null as null | (() => void) }));
vi.mock('@/lib/handoff/page-owner', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/handoff/page-owner')>();
  return {
    ...actual,
    fetchForHandoffPage: (...args: Parameters<typeof actual.fetchForHandoffPage>) => {
      const before = gateEvent.before;
      gateEvent.before = null;
      before?.();
      return actual.fetchForHandoffPage(...args);
    },
  };
});

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { OpencodeSessionControls } from '@/components/worktree/OpencodeSessionControls';
import { OpencodeTurnDiffPanel } from '@/components/worktree/OpencodeTurnDiffPanel';
import { ConfirmProvider } from '@/components/ui/ConfirmDialog';
import { HandoffPageOwnerContext } from '@/hooks/useHandoffPageOwner';
import { resetHandoffStoreForTests } from '@/lib/handoff/close-rule';
import {
  beginHandoffPageRequest,
  registerHandoffPage,
  reportHandoffPageResponse,
  resetHandoffRegistryForTests,
  unregisterHandoffPage,
  type HandoffPageRegistration,
} from '@/lib/handoff/page-registration';
import type { AgentSessionDiffView } from '@/types/agent-session';
import type { OpencodeShareState } from '@/types/opencode-share';
import { defineTableTest, type TableRow } from '@tests/helpers/table-test';
import {
  ALLOWED_RACE_DIFFS,
  CLOSED_MODAL,
  CONFIRM_DIALOG,
  EARLIER_FAILURE,
  GATE_ANSWERS,
  GATE_WORKTREE as W,
  GATED_WRITE_SITES,
  INSTANCE,
  NEW_FAILURE,
  OPENCODE_WRITES,
  PANEL_PENDING,
  PENDING,
  REFUSED_ANSWERS,
  SHARE_LINK,
  SHARE_URL,
  UNLISTED,
  WORKTREE_GATE_WRITERS,
  knownClearedAtGateEntry,
  opencodePageGateOracle,
  opencodeShownFailureOracle,
  type GateAnswer,
  type OpencodeGateObservation,
  type OpencodeWrite,
  type PagePlace,
  type SentWrite,
  type EarlierFailure,
} from './opencode-page-gate-4398.oracle';

const ROOT = join(__dirname, '..', '..', '..', '..');
const WORKTREE_DIR = join(ROOT, 'src/components/worktree');

beforeAll(() => installRadixJsdomPolyfills());

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const settle = () => act(async () => new Promise<void>((done) => setTimeout(done, 0)));

const SHARE_STATE: OpencodeShareState = {
  instanceId: INSTANCE,
  shareMode: 'manual',
  canShare: true,
  sessionId: 'ses_a3',
  lastShareUrl: null,
};

/** A turn that changed one file (offers Revert). */
const TURN: AgentSessionDiffView = {
  sessionId: 'ses_a3',
  turnMessageId: 'msg_a3',
  files: [{ file: 'a.txt', patch: 'Index: a.txt\n@@ -0,0 +1,1 @@\n+a\n', additions: 1, deletions: 0, status: 'added' }],
  filesAt: 1_700_000_000_000,
  revertedFiles: [],
  revertedMessageId: null,
  at: 1_700_000_000_000,
};
/** The same session holding that turn back (offers Restore). */
const HELD: AgentSessionDiffView = { ...TURN, files: [], revertedFiles: TURN.files, revertedMessageId: 'msg_a3' };

/** What the server answers a write: a gate answer of the row, or the panel's 409 busy (an earlier failure). */
type ServerAnswer = GateAnswer | 'busy';

/** The fetch the rows run against: the share state's read answers normally; a write answers as asked. */
function installFetch(initial: ServerAnswer) {
  const state = { answer: initial, sent: [] as SentWrite[], shareReads: 0, writes: 0 };
  global.fetch = vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (method === 'GET') {
      if (url.includes('/opencode/share')) state.shareReads += 1;
      return json(200, SHARE_STATE);
    }
    state.sent.push({
      url,
      initKeys: Object.keys(init ?? {}).sort(),
      method,
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
    });
    // Every write answers its own words (re-instruction 3): a failure told for this press is not the earlier one.
    state.writes += 1;
    const words = `boom (write ${state.writes})`;
    // The answer comes two tasks later, as over a network: the press's pending is drawn before it. A press
    // that continues after its confirm sets its pending outside the click's `act`; the next `settle` draws
    // it, and an answer that came within that one task would be drawn in the same commit.
    for (let i = 0; i < 2; i++) await new Promise<void>((done) => setTimeout(done, 0));
    if (state.answer === 'no-response') throw new TypeError(`Failed to fetch (${words})`);
    if (state.answer === '500') return json(500, { error: words });
    if (state.answer === 'busy') return json(409, { error: words, code: 'SESSION_BUSY' });
    if (url.includes('/opencode/share') && method === 'POST') return json(200, { url: SHARE_URL });
    return json(200, { success: true });
  }) as unknown as typeof fetch;
  return state;
}

const q = (selector: string) => document.querySelector(selector);

/** The whole drawing (portals included). */
const drawing = (): string => document.body.innerHTML;

/** Takes one named item out of a drawing (both sides are taken the same way). */
type Normalizer = (root: HTMLElement) => void;
const removeAll =
  (selector: string): Normalizer =>
  (root) =>
    root.querySelectorAll(selector).forEach((el) => el.remove());

/** The Modal's portal (a child of `body`) in the given state. */
const modalPortal =
  (state: 'open' | 'closed'): Normalizer =>
  (root) =>
    Array.from(root.children).forEach((child) => {
      if (child.matches('div.fixed.inset-0.overflow-y-auto') && child.querySelector(':scope > [data-state]')?.getAttribute('data-state') === state) {
        child.remove();
      }
    });
/**
 * The controls' buttons as if nothing were pending: no `disabled` and its classes (the Button's disabled
 * look), no content (the icon or the spinner). The buttons themselves, their names and their order stay.
 */
const notPending: Normalizer = (root) =>
  root
    .querySelectorAll('[data-testid="opencode-session-controls"] button[data-testid^="opencode-session-"]')
    .forEach((el) => {
      el.removeAttribute('disabled');
      el.removeAttribute('class');
      el.innerHTML = '';
    });

/** The diff panel as if nothing were pending: no spinner beside its buttons, the buttons not disabled. */
const panelNotPending: Normalizer = (root) =>
  root.querySelectorAll('[data-testid="opencode-turn-diff-panel"] span.ml-auto').forEach((box) => {
    box.querySelectorAll('svg.animate-spin').forEach((el) => el.remove());
    box.querySelectorAll('button').forEach((el) => {
      el.removeAttribute('disabled');
      el.removeAttribute('class');
    });
  });

/** The failure surfaces: the controls' chip, the panel's notice. */
const FAILURE_SELECTOR = '[data-testid="opencode-session-error"], [data-testid="opencode-turn-diff-panel"] [role="status"]';
/**
 * The mark put on the failure element shown before the press (re-instruction 3). React keeps an attribute it
 * does not own on the node it drew, so a failure element of a later drawing carries it only when it is that
 * same node — kept, or rewritten in place — and never when the press took it off and drew a new one. The
 * panel tells a 500 and a no-response with the one `failed` sentence (the server's words are not shown), so
 * the node, not the text, tells the earlier failure from a new one.
 */
const EARLIER_MARK = 'data-a3-earlier-failure';
/** Takes out the failure elements that are (`earlier`) or are not (`!earlier`) the one shown before the press. */
const failuresBy =
  (earlier: boolean): Normalizer =>
  (root) =>
    root.querySelectorAll(FAILURE_SELECTOR).forEach((el) => {
      if (el.hasAttribute(EARLIER_MARK) === earlier) el.remove();
    });

const normalized = (html: string, normalizers: Normalizer[]): string => {
  const root = document.createElement('div');
  root.innerHTML = html;
  for (const normalize of normalizers) normalize(root);
  return root.innerHTML;
};

/**
 * The named items by which `after` differs from `before`: [] when they are the same drawing; [UNLISTED]
 * when taking every listed item out still leaves a difference; else the items without which they differ.
 */
function diffNames(before: string, after: string, items: ReadonlyArray<readonly [string, Normalizer]>): string[] {
  if (before === after) return [];
  const all = items.map(([, n]) => n);
  if (normalized(before, all) !== normalized(after, all)) return [UNLISTED];
  const needed = items
    .filter((_, i) => {
      const rest = items.filter((__, j) => j !== i).map(([, n]) => n);
      return normalized(before, rest) !== normalized(after, rest);
    })
    .map(([name]) => name);
  return needed.length > 0 ? needed.sort() : [UNLISTED];
}

/** How each allowed item of the PM's list is taken out of a drawing. */
const ITEM_NORMALIZERS: Readonly<Record<string, Normalizer>> = {
  [PENDING]: notPending,
  [CONFIRM_DIALOG]: modalPortal('open'),
  [CLOSED_MODAL]: modalPortal('closed'),
};

/** The row's allowed differences: the oracle's ALLOWED_RACE_DIFFS (the PM's list; the reasons are there). */
function allowedItems(write: OpencodeWrite): Array<readonly [string, Normalizer]> {
  return ALLOWED_RACE_DIFFS[write].map((name) => [name, ITEM_NORMALIZERS[name]] as const);
}

/**
 * The names a row's drawings are read with. A refused row: the PM's list and, not allowed, the known clearing
 * of the earlier failure at the gate's entry. Any other row: the items of an ordinary press (as before #4398).
 */
function rowItems(write: OpencodeWrite, refused: boolean): Array<readonly [string, Normalizer]> {
  if (refused) return [...allowedItems(write), [knownClearedAtGateEntry(write), failuresBy(true)]];
  return [
    [PENDING, notPending],
    [PANEL_PENDING, panelNotPending],
    [CONFIRM_DIALOG, modalPortal('open')],
    [CLOSED_MODAL, modalPortal('closed')],
    [EARLIER_FAILURE, failuresBy(true)],
    [NEW_FAILURE, failuresBy(false)],
    [SHARE_LINK, removeAll('[data-testid="opencode-share-result"]')],
  ];
}

/** The run of named differences (consecutive equal entries merged), as the oracle reads `drawings`. */
function drawingRun(before: string, all: string[], items: ReadonlyArray<readonly [string, Normalizer]>): string[][] {
  const out: string[][] = [];
  for (const html of [before, ...all]) {
    const step = diffNames(before, html, items);
    const last = out[out.length - 1];
    if (!last || last.join('\n') !== step.join('\n')) out.push(step);
  }
  return out;
}

const isDiff = (write: OpencodeWrite): boolean => write === 'diff-revert' || write === 'diff-unrevert';
const CONFIRMED_WRITES: readonly OpencodeWrite[] = ['share', 'diff-revert', 'diff-unrevert'];

interface Drawn {
  history: string[];
  complete: ReturnType<typeof vi.fn>;
}

/** Draws the row's surface (under the page's holder, or outside any page), watching every commit. */
function draw(write: OpencodeWrite, owner: { current: HandoffPageRegistration | null } | null): Drawn {
  const history: string[] = [];
  const complete = vi.fn();
  const surface = isDiff(write) ? (
    <OpencodeTurnDiffPanel worktreeId={W} cliToolId="opencode" instanceId={INSTANCE} diff={write === 'diff-revert' ? TURN : HELD} />
  ) : (
    <OpencodeSessionControls worktreeId={W} cliToolId="opencode" instanceId={INSTANCE} onActionComplete={complete} />
  );
  const watched = (
    <Profiler id="a3" onRender={() => history.push(drawing())}>
      <ConfirmProvider>{surface}</ConfirmProvider>
    </Profiler>
  );
  render(owner ? <HandoffPageOwnerContext.Provider value={owner}>{watched}</HandoffPageOwnerContext.Provider> : watched);
  return { history, complete };
}

/** Another entry of the page takes a 401: the page may not start anything new. */
function lapse(registration: HandoffPageRegistration): void {
  act(() => {
    reportHandoffPageResponse(beginHandoffPageRequest(registration), { status: 401 });
  });
}

/** What happens while the confirm is open, before it is answered (the row `refuse-in-confirm`). */
let whileConfirming: null | (() => void) = null;

/** Sets up the row's gate event (none for allow and the ordinary failures). */
function arm(gate: GateAnswer, registration: HandoffPageRegistration | null, owner: { current: HandoffPageRegistration | null } | null) {
  if (!registration || !owner) return;
  if (gate === 'refuse') lapse(registration);
  if (gate === 'refuse-in-confirm') whileConfirming = () => lapse(registration);
  if (gate === 'refuse-in-gate') {
    gateEvent.before = () => reportHandoffPageResponse(beginHandoffPageRequest(registration), { status: 401 });
  }
  if (gate === 'recreated-after-press') {
    gateEvent.before = () => {
      unregisterHandoffPage(registration);
      owner.current = registerHandoffPage(W);
    };
  }
}

/** Answers the confirm when one is asked (a refused press asks none). */
async function answerConfirm(): Promise<void> {
  await settle();
  const confirm = screen.queryByTestId('confirm-dialog-confirm');
  if (!confirm) return;
  const event = whileConfirming;
  whileConfirming = null;
  event?.();
  fireEvent.click(confirm);
}

/** Publishes the session (allowed) so that the unshare has a link to take down. */
async function publish(): Promise<void> {
  fireEvent.click(await screen.findByTestId('opencode-session-share'));
  await answerConfirm();
  for (let i = 0; i < 4; i++) await settle();
  await screen.findByTestId('opencode-share-url');
}

/** The press itself. */
async function press(write: OpencodeWrite): Promise<void> {
  if (write === 'session-new' || write === 'session-list' || write === 'session-fork') {
    fireEvent.click(screen.getByTestId(`opencode-session-${write.slice('session-'.length)}`));
  } else if (write === 'share') {
    fireEvent.click(screen.getByTestId('opencode-session-share'));
    await answerConfirm();
  } else if (write === 'unshare') {
    fireEvent.click(screen.getByTestId('opencode-session-unshare'));
  } else {
    fireEvent.click(screen.getByText(write === 'diff-revert' ? 'worktree.opencodeDiff.revert' : 'worktree.opencodeDiff.unrevert'));
    await answerConfirm();
  }
  for (let i = 0; i < 4; i++) await settle();
}

interface RowRun extends OpencodeGateObservation {
  pressDrawings: string[];
  before: string;
  settled: string;
}

/**
 * Shows a failure before the press: the controls' chip (a fork that failed), the panel's notice (its own
 * button failed) — refused by the server (`server`: the controls' 500, the panel's 409 busy) or with no
 * response. Its element is marked ({@link EARLIER_MARK}).
 */
async function showFailure(
  write: OpencodeWrite,
  earlier: Exclude<EarlierFailure, 'none'>,
  fetchState: { answer: ServerAnswer },
): Promise<void> {
  if (earlier === 'no-response') fetchState.answer = 'no-response';
  else fetchState.answer = isDiff(write) ? 'busy' : '500';
  await press(isDiff(write) ? write : 'session-fork');
  const shown = document.querySelectorAll(FAILURE_SELECTOR);
  expect(shown).toHaveLength(1);
  shown.forEach((el) => el.setAttribute(EARLIER_MARK, ''));
}

async function pressRow(
  row: { write: OpencodeWrite; gate: GateAnswer; place: PagePlace },
  earlier: EarlierFailure = 'none',
): Promise<RowRun> {
  const { write, gate } = row;
  const fetchState = installFetch('allow');
  const registration = row.place === 'page' ? registerHandoffPage(W) : null;
  const owner: { current: HandoffPageRegistration | null } | null = registration ? { current: registration } : null;
  const drawn = draw(write, owner);
  await settle();
  // Up to the press: the share control drawn (after its read), the link published for the unshare.
  if (!isDiff(write)) await screen.findByTestId('opencode-session-share');
  if (write === 'unshare') await publish();
  if (earlier !== 'none') await showFailure(write, earlier, fetchState);
  await settle();
  fetchState.answer = gate;
  fetchState.sent.length = 0;
  arm(gate, registration, owner);

  const readsBefore = fetchState.shareReads;
  const completeBefore = drawn.complete.mock.calls.length;
  const before = drawing();
  const rendersBefore = drawn.history.length;
  await press(write);

  const settled = drawing();
  const pressDrawings = drawn.history.slice(rendersBefore);
  const refused = REFUSED_ANSWERS.includes(gate);
  const items = rowItems(write, refused);

  let completed: boolean | null = null;
  if (write === 'share') completed = q('[data-testid="opencode-share-url"]') !== null;
  else if (write === 'unshare') completed = q('[data-testid="opencode-share-result"]') === null;
  else if (!isDiff(write)) completed = drawn.complete.mock.calls.length > completeBefore;
  return {
    sent: [...fetchState.sent],
    failed: q(FAILURE_SELECTOR) !== null,
    completed,
    shareReread: isDiff(write) ? null : fetchState.shareReads > readsBefore,
    drawings: drawingRun(before, [...pressDrawings, settled], items),
    pressDrawings,
    before,
    settled,
  };
}

async function runRow(
  row: { write: OpencodeWrite; gate: GateAnswer; place: PagePlace },
  earlier: EarlierFailure = 'none',
): Promise<OpencodeGateObservation> {
  const { sent, failed, completed, shareReread, drawings } = await pressRow(row, earlier);
  return { sent, failed, completed, shareReread, drawings };
}

beforeEach(() => {
  gateEvent.before = null;
  whileConfirming = null;
  resetHandoffRegistryForTests();
  resetHandoffStoreForTests();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  resetHandoffStoreForTests();
  resetHandoffRegistryForTests();
});

defineTableTest<OpencodeGateObservation>({
  name: '[#4398 a3] an OpenCode write of the page goes through its gate',
  axes: {
    write: { values: OPENCODE_WRITES, neutral: 'share' },
    gate: { values: GATE_ANSWERS, neutral: 'allow' },
    place: {
      values: ['page', 'outside'],
      neutral: 'page',
      alike: [{ value: 'outside', reason: '陰性対照: ページの外（owner なし）は口が無く、今までどおり（許された行と同じ答え）' }],
    },
  },
  exclude: [
    {
      when: (row) => row.place === 'outside' && REFUSED_ANSWERS.includes(row.gate as GateAnswer),
      reason: 'ページの外には口も登録も無く、拒否・作り直しが起きない',
    },
    {
      when: (row) => row.gate === 'refuse-in-confirm' && !CONFIRMED_WRITES.includes(row.write as OpencodeWrite),
      reason: '確認の無い押下（セッションの run・取り下げ）には確認の間が無い',
    },
  ],
  oracle: opencodePageGateOracle,
  run: (row: TableRow) => runRow(row as { write: OpencodeWrite; gate: GateAnswer; place: PagePlace }),
});

defineTableTest<OpencodeGateObservation>({
  name: '[#4398 a3] a failure shown before the press is kept by a refusal',
  axes: {
    write: { values: OPENCODE_WRITES, neutral: 'share' },
    gate: { values: GATE_ANSWERS, neutral: 'allow' },
    earlier: {
      values: ['server', 'no-response'],
      neutral: 'server',
      alike: [
        {
          value: 'no-response',
          reason:
            '前の失敗は要素で観る（再指示 3）ので答えは server と同じ。応答なしの 2 回目（同じ文）でも新しい要素で付き直すことをこの行で確かめる',
        },
      ],
    },
  },
  exclude: [
    {
      when: (row) => row.gate === 'refuse-in-confirm' && !CONFIRMED_WRITES.includes(row.write as OpencodeWrite),
      reason: '確認の無い押下（セッションの run・取り下げ）には確認の間が無い',
    },
  ],
  oracle: opencodeShownFailureOracle,
  run: (row: TableRow) => {
    const { write, gate, earlier } = row as { write: OpencodeWrite; gate: GateAnswer; earlier: Exclude<EarlierFailure, 'none'> };
    return runRow({ write, gate, place: 'page' }, earlier);
  },
});

describe('[#4398 a3] around the table', () => {
  describe('diffNames (the comparison of the whole drawing)', () => {
    const base = '<div data-testid="a" class="x">text</div><span title="t">1</span>';
    const items: Array<readonly [string, Normalizer]> = [['the a', removeAll('[data-testid="a"]')]];

    it('(negative control) a drawing changed in one place only does not compare equal', () => {
      expect(diffNames(base, base.replace('class="x"', 'class="y"'), [])).toEqual([UNLISTED]);
      expect(diffNames(base, base.replace('>1<', '>2<'), [])).toEqual([UNLISTED]);
      expect(diffNames(base, base.replace('title="t"', 'title="t" disabled=""'), [])).toEqual([UNLISTED]);
      // A listed item does not cover a difference outside it.
      expect(diffNames(base, base.replace('>1<', '>2<'), items)).toEqual([UNLISTED]);
    });

    it('the same drawing is no difference; a difference inside a listed item is named', () => {
      expect(diffNames(base, base, items)).toEqual([]);
      expect(diffNames(base, base.replace('text', 'other'), items)).toEqual(['the a']);
    });
  });

  it('the share state’s read is not gated: after a 401 the controls still read it and draw the share control', async () => {
    const fetchState = installFetch('allow');
    const registration = registerHandoffPage(W);
    lapse(registration);
    render(
      <HandoffPageOwnerContext.Provider value={{ current: registration }}>
        <ConfirmProvider>
          <OpencodeSessionControls worktreeId={W} cliToolId="opencode" instanceId={INSTANCE} />
        </ConfirmProvider>
      </HandoffPageOwnerContext.Provider>,
    );
    expect(await screen.findByTestId('opencode-session-share')).toBeTruthy();
    expect(fetchState.shareReads).toBe(1);
    expect(fetchState.sent).toEqual([]);
  });

  it('a failure shown before a press refused at the press is kept (nothing moves)', async () => {
    const fetchState = installFetch('500');
    const registration = registerHandoffPage(W);
    render(
      <HandoffPageOwnerContext.Provider value={{ current: registration }}>
        <ConfirmProvider>
          <OpencodeSessionControls worktreeId={W} cliToolId="opencode" instanceId={INSTANCE} />
        </ConfirmProvider>
      </HandoffPageOwnerContext.Provider>,
    );
    await screen.findByTestId('opencode-session-share');
    fireEvent.click(screen.getByTestId('opencode-session-fork'));
    for (let i = 0; i < 4; i++) await settle();
    expect(screen.getByTestId('opencode-session-error').textContent).toBe('boom (write 1)');
    fetchState.sent.length = 0;
    lapse(registration);
    const before = drawing();
    fireEvent.click(screen.getByTestId('opencode-session-new'));
    for (let i = 0; i < 4; i++) await settle();
    expect(fetchState.sent).toEqual([]);
    expect(diffNames(before, drawing(), [])).toEqual([]);
  });

  it.each(OPENCODE_WRITES)(
    'known/needs decision: an earlier failure is cleared by a refusal injected at the gate entry (%s)',
    async (write) => {
      const { sent, failed, drawings } = await pressRow({ write, gate: 'refuse-in-gate', place: 'page' }, 'server');
      expect(sent).toEqual([]);
      expect(failed).toBe(false);
      expect(drawings[drawings.length - 1]).toContain(knownClearedAtGateEntry(write));
    },
  );

  it('writers: the files under src/components/worktree matching /fetchForHandoffPage\\(/ are the oracle’s list', () => {
    const walk = (dir: string): string[] =>
      readdirSync(dir).flatMap((name) => {
        const full = join(dir, name);
        if (statSync(full).isDirectory()) return walk(full);
        return /\.(ts|tsx)$/.test(name) ? [full] : [];
      });
    const found = walk(WORKTREE_DIR)
      .filter((file) => /fetchForHandoffPage\(/.test(readFileSync(file, 'utf8')))
      .map((file) => relative(WORKTREE_DIR, file).split('\\').join('/'))
      .sort();
    expect(found).toEqual([...WORKTREE_GATE_WRITERS].sort());
  });

  it('the a3 write call sites through the gate are the oracle’s count (no raw fetch write left)', () => {
    const counts: Record<string, number> = {};
    for (const name of Object.keys(GATED_WRITE_SITES)) {
      const code = readFileSync(join(WORKTREE_DIR, name), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
      counts[name] = (code.match(/\bfetchForHandoffPage\s*\(/g) ?? []).length;
    }
    expect(counts).toEqual(GATED_WRITE_SITES);
  });
});
