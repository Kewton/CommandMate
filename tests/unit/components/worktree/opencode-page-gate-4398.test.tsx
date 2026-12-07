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
 * page it is as before. The gate's answers are a1's six: `refuse` (at the press), `refuse-in-gate` (allowed
 * at the press, the 401 taken right before the request leaves), `recreated-after-press` (the page made again
 * between the press and the request: the press's token decides), `allow`, `500`, `no-response`.
 * Expectations: `./opencode-page-gate-4398.oracle.ts`.
 *
 * A refusal is one observation over the whole drawing (a2's PM decision, the default here from the start):
 * `document.body.innerHTML` before the press, after every commit of the tree during it (a React Profiler)
 * and once settled, compared by `diffNames`. No difference is allowed by this table (the allowed list is the
 * PM's: the oracle's `ALLOWED_RACE_DIFFS` is empty).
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
  GATE_WORKTREE as W,
  GATED_WRITE_SITES,
  INSTANCE,
  OPENCODE_WRITES,
  REFUSED_ANSWERS,
  SHARE_URL,
  UNLISTED,
  WORKTREE_GATE_WRITERS,
  opencodePageGateOracle,
  type GateAnswer,
  type OpencodeGateObservation,
  type OpencodeWrite,
  type PagePlace,
  type SentWrite,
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

/** The fetch the rows run against: the share state's read answers normally; a write answers as asked. */
function installFetch(initial: GateAnswer) {
  const state = { answer: initial, sent: [] as SentWrite[], shareReads: 0 };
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
    if (state.answer === 'no-response') throw new TypeError('Failed to fetch');
    if (state.answer === '500') return json(500, { error: 'boom' });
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

/** The row's allowed differences: none (the oracle's ALLOWED_RACE_DIFFS; a list is the PM's to decide). */
function allowedItems(write: OpencodeWrite): Array<readonly [string, Normalizer]> {
  expect(ALLOWED_RACE_DIFFS[write]).toEqual([]);
  return [];
}

const isDiff = (write: OpencodeWrite): boolean => write === 'diff-revert' || write === 'diff-unrevert';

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

/** Sets up the row's gate event (none for allow and the ordinary failures). */
function arm(gate: GateAnswer, registration: HandoffPageRegistration | null, owner: { current: HandoffPageRegistration | null } | null) {
  if (!registration || !owner) return;
  if (gate === 'refuse') lapse(registration);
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
  if (confirm) fireEvent.click(confirm);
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

async function pressRow(row: { write: OpencodeWrite; gate: GateAnswer; place: PagePlace }): Promise<RowRun> {
  const { write, gate } = row;
  const fetchState = installFetch('allow');
  const registration = row.place === 'page' ? registerHandoffPage(W) : null;
  const owner: { current: HandoffPageRegistration | null } | null = registration ? { current: registration } : null;
  const drawn = draw(write, owner);
  await settle();
  // Up to the press: the share control drawn (after its read), the link published for the unshare.
  if (!isDiff(write)) await screen.findByTestId('opencode-session-share');
  if (write === 'unshare') await publish();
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
  const items = allowedItems(write);
  const pressDiffs = refused ? [...new Set(pressDrawings.flatMap((d) => diffNames(before, d, items)))].sort() : null;
  const settledDiffs = refused ? diffNames(before, settled, items) : null;

  let completed: boolean | null = null;
  if (write === 'share') completed = q('[data-testid="opencode-share-url"]') !== null;
  else if (write === 'unshare') completed = q('[data-testid="opencode-share-result"]') === null;
  else if (!isDiff(write)) completed = drawn.complete.mock.calls.length > completeBefore;
  const failed = isDiff(write)
    ? q('[data-testid="opencode-turn-diff-panel"] [role="status"]') !== null
    : q('[data-testid="opencode-session-error"]') !== null;
  return {
    sent: [...fetchState.sent],
    failed,
    completed,
    shareReread: isDiff(write) ? null : fetchState.shareReads > readsBefore,
    pressDiffs,
    settledDiffs,
    pressDrawings,
    before,
    settled,
  };
}

async function runRow(row: { write: OpencodeWrite; gate: GateAnswer; place: PagePlace }): Promise<OpencodeGateObservation> {
  const { sent, failed, completed, shareReread, pressDiffs, settledDiffs } = await pressRow(row);
  return { sent, failed, completed, shareReread, pressDiffs, settledDiffs };
}

beforeEach(() => {
  gateEvent.before = null;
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
    gate: { values: ['allow', 'refuse', 'refuse-in-gate', 'recreated-after-press', '500', 'no-response'], neutral: 'allow' },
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
  ],
  oracle: opencodePageGateOracle,
  run: (row: TableRow) => runRow(row as { write: OpencodeWrite; gate: GateAnswer; place: PagePlace }),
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
    expect(screen.getByTestId('opencode-session-error').textContent).toBe('boom');
    fetchState.sent.length = 0;
    lapse(registration);
    const before = drawing();
    fireEvent.click(screen.getByTestId('opencode-session-new'));
    for (let i = 0; i < 4; i++) await settle();
    expect(fetchState.sent).toEqual([]);
    expect(diffNames(before, drawing(), [])).toEqual([]);
  });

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
