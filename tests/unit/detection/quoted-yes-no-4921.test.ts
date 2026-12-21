/**
 * A `(y/n)` the agent's reply quotes is not a confirmation (Issue #4921).
 *
 * The screens and their answers come from `quoted-yes-no-4921.oracle.ts`. Three
 * readers see each one: the status API, the reading right before an answer, and
 * the reading History and Auto-Yes share. The two routes and the Auto-Yes poller
 * are then driven for real, down to the keys that reach tmux.
 *
 * codex's STATUS reading, and copilot's while it works, were right before the
 * fix: their own chains settle those screens first. Their other readers were not.
 *
 * The captures looked at are the `.txt` / `.ansi` files under a `fixtures/`
 * directory whose path names a tool (`captureTool` in the oracle has the order).
 * At d70fc3361 that is 611 of 1170 fixture files; the 559 left out are 474 that
 * are no screens (.md .json .jsonl .ts .ndjson .toml .body .png and the like),
 * 43 screens saved as .capture / .screen, and 42 .txt with no tool in the path
 * (logs, shell scripts, reconcile output, and a few screens such as
 * `strict-respond-3812/permission-run-command.txt` and vibe-local's). What the
 * suite says of the 611 is only that none holds a yes/no candidate; it does not
 * compare the three readings before and after the fix.
 *
 * Two holes are known and pinned with `it.fails`, both in codex's own files and
 * both older than this fix: Issue #4933 and #4839 PR-3. Each compares the whole
 * outcome (`stillTheKnownSymptom`), so any other failure turns it red as well,
 * and an ordinary test next to it runs the same path to its healthy end.
 *
 * @vitest-environment node
 */

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextRequest } from 'next/server';

vi.mock('@/lib/tmux/session-ownership', async (importOriginal) =>
  (await import('@tests/unit/tmux/name-only-session-ownership')).nameOnlySessionOwnership(importOriginal)
);
vi.mock('@/lib/cli-tools/worktree-session-ownership', () => ({
  checkWorktreeSessionOwnership: vi.fn(async () => ({ verdict: 'owned', sessionPath: null })),
}));

const sendKeys = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => undefined));
const sendSpecialKeys = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => undefined));
vi.mock('@/lib/tmux/tmux', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/tmux/tmux')>()),
  readPaneForeground: async () => 'other' as const,
  hasSession: vi.fn(async () => true),
  listSessions: vi.fn(async () => []),
  createSession: vi.fn(async () => undefined),
  killSession: vi.fn(async () => true),
  capturePane: vi.fn(async () => ''),
  sendKeys,
  sendSpecialKeys,
  sendSpecialKey: sendSpecialKeys,
}));

const capture = vi.hoisted(() => ({ frame: '' }));
vi.mock('@/lib/session/cli-session', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/session/cli-session')>()),
  captureSessionOutput: vi.fn(async () => capture.frame),
  captureSessionOutputFresh: vi.fn(async () => capture.frame),
}));

let db: Database.Database | undefined;
vi.mock('@/lib/db/db-instance', () => ({ getDbInstance: () => db, closeDbInstance: () => undefined }));
vi.mock('@/lib/polling/response-poller', () => ({ startPolling: vi.fn(), stopPolling: vi.fn() }));
vi.mock('@/lib/realtime/terminal-broadcast', () => ({
  broadcastTerminalSnapshotAfterInteraction: vi.fn(async () => undefined),
}));
vi.mock('@/lib/ws-server', () => ({ broadcastMessage: vi.fn(), broadcast: vi.fn() }));

import { POST as promptResponse } from '@/app/api/worktrees/[id]/prompt-response/route';
import { POST as send } from '@/app/api/worktrees/[id]/send/route';
import { detectAndRespondToPrompt, type AutoYesPollerState } from '@/lib/auto-yes-poller';
import { CLIToolManager } from '@/lib/cli-tools/manager';
import type { CLIToolType } from '@/lib/cli-tools/types';
import { upsertWorktree } from '@/lib/db';
import { runMigrations } from '@/lib/db/db-migrations';
import {
  buildDetectPromptOptions,
  stripAnsi,
  stripBoxDrawing,
  usesFullFramePrompt,
} from '@/lib/detection/cli-patterns';
import { detectPrompt } from '@/lib/detection/prompt-detector';
import { detectSessionStatus } from '@/lib/detection/status-detector';
import { normalizeFrame } from '@/lib/detection/tools/frame';
import { isQuotedPrompt } from '@/lib/detection/tools/live-region';
import {
  recordAntigravityPermissionReceipt,
  resetAntigravityPermissionReceiptsForTests,
} from '@/lib/polling/antigravity-permission-receipts';
import { assessPromptAnswerability } from '@/lib/polling/auto-yes-dialog-gate';
import { clearAutoYesPolicyCache } from '@/lib/polling/auto-yes-policy';
import { clearPolicySuppressions } from '@/lib/polling/auto-yes-suppression-state';
import { detectPromptWithOptions } from '@/lib/polling/response-checker';
import { PROMPT_WAITING_CODE } from '@/lib/session/prompt-waiting-guard';
import {
  bare,
  BASES,
  captureTool,
  distancesOf,
  FORMS,
  GATE_ROWS,
  leftOut,
  liveInShell,
  liveUnderBox,
  quotedInReply,
  quotedWithoutBoxRule,
  TOOLS,
  typedInBox,
  UNDER_LIVE,
  type Base,
  type GateRow,
} from './quoted-yes-no-4921.oracle';

const clean = (raw: string): string => stripBoxDrawing(stripAnsi(raw));

const READERS = ['status', 'answer', 'history'] as const;
type Reader = (typeof READERS)[number];

/** The question a reader publishes as a yes/no confirmation, or null. */
const READ: Record<Reader, (raw: string, tool: CLIToolType) => string | null> = {
  status: (raw, tool) => {
    const verdict = detectSessionStatus(raw, tool);
    return verdict.hasActivePrompt && verdict.promptDetection.promptData?.type === 'yes_no'
      ? verdict.promptDetection.promptData.question
      : null;
  },
  answer: (raw, tool) => {
    const { promptCheck } = assessPromptAnswerability(tool, raw);
    return promptCheck.isPrompt && promptCheck.promptData?.type === 'yes_no'
      ? promptCheck.promptData.question
      : null;
  },
  history: (raw, tool) => {
    const reading = detectPromptWithOptions(raw, tool);
    return reading.isPrompt && reading.promptData?.type === 'yes_no' ? reading.promptData.question : null;
  },
};

/** Does the generic parser, before any quotation rule, take the screen for a yes/no? */
function isCandidate(reader: Reader, raw: string, tool: CLIToolType): boolean {
  const frame = normalizeFrame(raw, tool);
  const text = reader === 'status'
    ? stripBoxDrawing(usesFullFramePrompt(tool) ? frame.clean : frame.lastLines)
    : clean(raw);
  return detectPrompt(text, buildDetectPromptOptions(tool)).promptData?.type === 'yes_no';
}

/**
 * The body of an `it.fails`: fails only while the outcome is exactly the known
 * symptom. Fixed, or broken in some other way, it does not fail — and the
 * `it.fails` around it turns red. `observe` throwing is another way.
 */
async function stillTheKnownSymptom<T>(observe: () => T | Promise<T>, symptom: T, wanted: T): Promise<void> {
  let outcome: T;
  try {
    outcome = await observe();
  } catch {
    return;
  }
  if (isDeepStrictEqual(outcome, symptom)) expect(outcome).toEqual(wanted);
}

const SUBJECT = 'Delete the notes';
const LIVE = 'Overwrite the config';

describe('[#4921] the screens are what the oracle says', () => {
  it.each(BASES.map(b => [b.name, b] as const))('%s: untouched, it is the state it was captured in', (_n, base) => {
    const verdict = detectSessionStatus(bare(base), base.tool);
    expect(verdict.status).toBe(base.state === 'idle' ? 'ready' : 'running');
    expect(verdict.hasActivePrompt).toBe(false);
  });

  it('holds both states of all seven tools', () => {
    for (const tool of TOOLS) {
      expect(new Set(BASES.filter(b => b.tool === tool).map(b => b.state))).toEqual(new Set(['idle', 'working']));
    }
  });
});

describe('[#4921] quoted in the reply, above the input box', () => {
  const rows = (base: Base) => FORMS.flatMap(form => distancesOf(base).map(distance => ({
    form, distance, raw: quotedInReply(base, form.row(SUBJECT), distance),
  })));

  describe.each(BASES.map(b => [b.name, b] as const))('%s', (_n, base) => {
    it.each(READERS)('the %s reading takes none for a confirmation', reader => {
      const wrong = rows(base)
        .filter(({ raw }) => READ[reader](raw, base.tool) !== null)
        .map(({ form, distance }) => `${form.name} @${distance}`);
      expect(wrong).toEqual([]);
    });

    it('the status stays what it was without the quotation', () => {
      const wrong = rows(base)
        .map(({ form, distance, raw }) => ({ at: `${form.name} @${distance}`, status: detectSessionStatus(raw, base.tool).status }))
        .filter(({ status }) => status !== (base.state === 'idle' ? 'ready' : 'running'));
      expect(wrong).toEqual([]);
    });

    it('the answer is refused as gone, not as a layout nobody can read', () => {
      for (const { raw } of rows(base)) {
        expect(assessPromptAnswerability(base.tool, raw).refusal?.reason).toBe('prompt_no_longer_active');
      }
    });
  });

  it('is not vacuous: every tool, reader and spelling has screens the generic parser falls for', () => {
    const counts: Record<string, number> = {};
    let total = 0;
    for (const base of BASES) {
      for (const { form, raw } of rows(base)) {
        total++;
        for (const reader of READERS) {
          const key = `${base.tool}/${reader}/${form.name}`;
          counts[key] = (counts[key] ?? 0) + (isCandidate(reader, raw, base.tool) ? 1 : 0);
        }
      }
    }
    expect(total).toBe((BASES.length * 5 - 1) * FORMS.length);
    expect(Object.keys(counts)).toHaveLength(TOOLS.length * READERS.length * FORMS.length);
    expect(Object.entries(counts).filter(([, n]) => n === 0)).toEqual([]);
  });
});

describe('[#4921] being typed in the input box', () => {
  // agy's marker is the bare `>`, so a box with text in it is not read as one:
  // the screen stays a confirmation, as before (the Issue's 限界).
  it.each(BASES.filter(b => b.tool !== 'antigravity').map(b => [b.name, b] as const))('%s', (_n, base) => {
    for (const form of FORMS) {
      const raw = typedInBox(base, form.row(SUBJECT).trim());
      expect(isCandidate('answer', raw, base.tool), form.name).toBe(true);
      for (const reader of READERS) expect(READ[reader](raw, base.tool), `${reader} ${form.name}`).toBeNull();
    }
  });
});

describe('[#4921] a draft that holds a rule of its own (the 限界 of the closing-row rule)', () => {
  it('reads as a confirmation when a yes/no row is under that rule, as before', () => {
    const base = BASES.find(b => b.name === 'claude idle')!;
    const raw = typedInBox(base, `notes\n  ${'━'.repeat(40)}\n${FORMS[0].row(LIVE)}`);
    expect(normalizeFrame(raw, 'claude').liveRegion.composerAtBottom).toBe(true);
    for (const reader of READERS) expect(READ[reader](raw, 'claude'), reader).toContain(LIVE);
  });
});

describe('[#4921] live, under the input box: still a confirmation', () => {
  // codex's status misses it; that hole has its own `it.fails` below.
  const readersOf = (tool: CLIToolType) => READERS.filter(reader => !(tool === 'codex' && reader === 'status'));
  const shows = (reader: Reader, raw: string, tool: CLIToolType, at: string): void => {
    expect(READ[reader](raw, tool) ?? '(no confirmation)', at).toContain(LIVE);
  };

  describe.each(BASES.map(b => [b.name, b] as const))('%s', (_n, base) => {
    it.each(UNDER_LIVE.map(u => [u.name, u] as const))('with %s below it', (_u, under) => {
      for (const form of FORMS) {
        for (const quote of [undefined, FORMS[0].row(SUBJECT)]) {
          const raw = liveUnderBox(base, [form.row(LIVE)], under.rows, quote);
          for (const reader of READERS) {
            expect(isCandidate(reader, raw, base.tool), `candidate ${reader} ${form.name}`).toBe(true);
          }
          for (const reader of readersOf(base.tool)) {
            shows(reader, raw, base.tool, `${reader} ${form.name} quote=${quote !== undefined}`);
          }
        }
      }
    });

    it('drawn inside a border, or with the choice wrapped to its own row', () => {
      for (const liveRows of [[`│ ${LIVE}? (y/n) │`], [`${LIVE}?`, '(y/n)']]) {
        const raw = liveUnderBox(base, liveRows, []);
        for (const reader of readersOf(base.tool)) shows(reader, raw, base.tool, `${reader} ${liveRows[0]}`);
      }
    });
  });
});

describe('[#4921] known hole, Issue #4933: codex\'s status misses a live question under the box', () => {
  // codex's own `isStalePrompt` drops any prompt on a frame with its composer at
  // the bottom. When #4933 closes it, these turn red: make them plain `it`s.
  const screens = BASES.filter(b => b.tool === 'codex').flatMap(base => UNDER_LIVE.map(under => ({
    name: `${base.name}, ${under.name} below it`,
    raw: liveUnderBox(base, [FORMS[0].row(LIVE)], under.rows),
    symptom: { status: base.state === 'idle' ? 'ready' : 'running', active: false, question: null as string | null },
  })));
  const statusOf = (raw: string) => {
    const { status, hasActivePrompt } = detectSessionStatus(raw, 'codex');
    return { status: status as string, active: hasActivePrompt, question: READ.status(raw, 'codex') };
  };
  const confirmation = { status: 'waiting', active: true, question: `${LIVE}?` };

  it('the same reading is a confirmation where codex has no box', () => {
    expect(statusOf(liveInShell(FORMS[0].row(LIVE)))).toEqual(confirmation);
  });

  it.fails.each(screens.map(s => [s.name, s] as const))('%s: the status is a confirmation', async (_n, { raw, symptom }) => {
    await stillTheKnownSymptom(() => statusOf(raw), symptom, confirmation);
  });
});

describe('[#4921] what has no input box reads as before', () => {
  it.each([...TOOLS, 'gemini', 'vibe-local'] as const)('%s: a shell asking is a confirmation', tool => {
    for (const form of FORMS) {
      const raw = liveInShell(form.row(LIVE));
      for (const reader of READERS) expect(READ[reader](raw, tool), `${reader} ${form.name}`).toContain(LIVE);
      expect(detectSessionStatus(raw, tool).status).toBe('waiting');
    }
  });

  it.each(['gemini', 'vibe-local'] as const)('%s declares no input box, so a quotation still reads as one', tool => {
    for (const form of FORMS) {
      for (const reader of READERS) expect(READ[reader](quotedWithoutBoxRule(form.row(SUBJECT)), tool)).toContain(SUBJECT);
    }
  });
});

describe('[#4921] the captures', () => {
  const ROOT = path.resolve(__dirname, '../../..');
  const fixtures = execFileSync('git', ['ls-files', 'tests'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 26 })
    .split('\n')
    .filter(file => file.includes('/fixtures/'));
  const files = fixtures.filter(file => leftOut(file) === null);
  const counts = new Map<string, number>();
  for (const file of fixtures) {
    const reason = leftOut(file);
    if (reason !== null) counts.set(reason, (counts.get(reason) ?? 0) + 1);
  }

  it(`${files.length} of ${fixtures.length} fixtures are looked at; left out: ${[...counts].map(([reason, n]) => `${n} ${reason}`).join('; ')}`, () => {
    expect(files.length + [...counts.values()].reduce((sum, n) => sum + n, 0)).toBe(fixtures.length);
    expect(leftOut('tests/fixtures/strict-respond-3812/permission-run-command.txt')).toBe('text, but no tool in its path');
    expect(leftOut('tests/fixtures/long-body-2464/claude-pasted-one-line.capture')).toContain('another suffix');
    expect(leftOut('tests/fixtures/canary/idle.raw.txt')).toBeNull();
  });

  // The rule changes a reading only where the generic parser found a yes/no, so
  // a capture with no such candidate is one whose readings it cannot move.
  it('none of those looked at holds a yes/no candidate', () => {
    expect(files.length).toBeGreaterThan(500);
    const candidates = files.filter(file => {
      const raw = readFileSync(path.join(ROOT, file), 'utf8');
      return READERS.some(reader => isCandidate(reader, raw, captureTool(file)!));
    });
    expect(candidates).toEqual([]);
  }, 60_000);

  it('a numbered list above opencode-v2\'s input box stays a candidate for its own rules', () => {
    const file = 'tests/fixtures/opencode-v2-body-numbered-list-2991/uat-tc04-pane.txt';
    const raw = readFileSync(path.join(ROOT, file), 'utf8');
    expect(normalizeFrame(raw, 'opencode-v2').liveRegion.composerAtBottom).toBe(true);
    expect(detectPromptWithOptions(raw, 'opencode-v2').promptData?.type).toBe('multiple_choice');
  });

  it('so does one above copilot\'s input box', () => {
    const base = BASES.find(b => b.name === 'copilot 1.0.82 done')!;
    const raw = quotedInReply(base, 'Do you want to proceed?\n❯ 1. Yes\n  2. No', 1);
    expect(detectPromptWithOptions(raw, 'copilot').promptData?.type).toBe('multiple_choice');
  });

  // On these two captures the parser reads no numbered list (copilot's `❯`
  // search row stops it, opencode v1 has no numbered dialogs), so the rule is
  // asked directly, about the region of the real capture.
  it.each([
    ['copilot', 'copilot-live-1885/model-picker.txt'],
    ['opencode', 'opencode-live-1896/numbered-answer.txt'],
  ] as const)('%s (%s): the shared rule leaves a numbered list to the tool', (tool, file) => {
    const raw = readFileSync(path.join(ROOT, 'tests/unit/lib/detection/fixtures', file), 'utf8');
    const region = normalizeFrame(raw, tool).liveRegion;
    expect(region.composerAtBottom).toBe(true);
    const numbered = detectPrompt('Do you want to proceed?\n❯ 1. Yes\n  2. No');
    expect(numbered.promptData?.type).toBe('multiple_choice');
    expect(isQuotedPrompt(region, numbered)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// The product, down to the keys.
// ---------------------------------------------------------------------------

const WT = 'wt-4921';

function keysSent(): number {
  return sendKeys.mock.calls.length + sendSpecialKeys.mock.calls.length;
}

function openDbFor(tool: CLIToolType, id: string = WT): void {
  db = new Database(':memory:');
  runMigrations(db);
  upsertWorktree(db, {
    id, name: 'w', path: '/path/to/w', repositoryPath: '/path/to/repo', repositoryName: 'repo', cliToolId: tool,
  });
}

const post = (route: typeof send | typeof promptResponse, name: string, body: unknown) =>
  route(new Request(`http://localhost/api/worktrees/${WT}/${name}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }) as unknown as NextRequest, { params: Promise.resolve({ id: WT }) });

/** A draft in the box of a 24-column codex whose footer takes four rows. */
const foldedCodexDraft = (draft: string): string =>
  typedInBox(BASES.find(b => b.name === 'codex 0.179 idle, four rows below')!, draft);
const TWO_ROW_DRAFT = 'human draft\n  continued (y/n)';

const IDLE_BASES = TOOLS.map(tool => BASES.find(b => b.tool === tool && b.state === 'idle')!);

/** One send over `raw`: the answer, and how many messages the driver was handed. */
async function sendOver(tool: CLIToolType, raw: string): Promise<{ http: number; code: string | undefined; sent: number }> {
  const typed = vi.spyOn(CLIToolManager.getInstance().getTool(tool), 'sendMessage').mockResolvedValue(undefined);
  capture.frame = raw;
  const response = await post(send, 'send', { content: 'go on', cliToolId: tool });
  const { code } = await response.json();
  return { http: response.status, code, sent: typed.mock.calls.length };
}

const REFUSED = { http: 409, code: PROMPT_WAITING_CODE as string | undefined, sent: 0 };
const WENT_IN = { http: 201, code: undefined as string | undefined, sent: 1 };

describe('[#4921] the routes', () => {
  beforeEach(() => { vi.clearAllMocks(); });
  afterEach(() => { vi.restoreAllMocks(); db?.close(); });

  describe.each(IDLE_BASES.map(b => [b.tool, b] as const))('%s', (tool, base) => {
    beforeEach(() => {
      openDbFor(tool);
      vi.spyOn(CLIToolManager.getInstance().getTool(tool), 'isRunning').mockResolvedValue(true);
    });

    it('prompt-response types nothing at a quotation', async () => {
      capture.frame = quotedInReply(base, FORMS[0].row(SUBJECT), 1);
      const response = await post(promptResponse, 'prompt-response', { answer: 'yes', cliTool: tool });
      expect(await response.json()).toMatchObject({ success: false, reason: 'prompt_no_longer_active' });
      expect(keysSent()).toBe(0);
    });

    it('prompt-response still answers a question under the box', async () => {
      capture.frame = liveUnderBox(base, [FORMS[0].row(LIVE)], ['━'.repeat(40)], FORMS[0].row(SUBJECT));
      const response = await post(promptResponse, 'prompt-response', { answer: 'yes', cliTool: tool });
      expect(await response.json()).toMatchObject({ success: true });
      expect(keysSent()).toBeGreaterThan(0);
    });

    it('send goes through over a quotation', async () => {
      expect(await sendOver(tool, quotedInReply(base, FORMS[0].row(SUBJECT), 1))).toEqual(WENT_IN);
    });

    it('send is refused by a question in a shell, as waiting on a prompt', async () => {
      expect(await sendOver(tool, liveInShell(FORMS[0].row(LIVE)))).toEqual(REFUSED);
    });

    const underBox = () => sendOver(tool, liveUnderBox(base, [FORMS[0].row(LIVE)], []));
    if (tool === 'codex') {
      // Known hole, Issue #4933: codex's status misses the question, so the send goes in.
      it.fails('send is refused by a question under the box', async () => {
        await stillTheKnownSymptom(underBox, WENT_IN, REFUSED);
      });
    } else {
      it('send is refused by a question under the box', async () => {
        expect(await underBox()).toEqual(REFUSED);
      });
    }
  });

  describe('codex, a draft in the box, footer folded to four rows', () => {
    beforeEach(() => {
      openDbFor('codex');
      vi.spyOn(CLIToolManager.getInstance().getTool('codex'), 'isRunning').mockResolvedValue(true);
    });

    const answerOver = async (raw: string) => {
      capture.frame = raw;
      const response = await post(promptResponse, 'prompt-response', { answer: 'yes', cliTool: 'codex' });
      const { success, reason } = await response.json();
      return { http: response.status, success, reason, keys: keysSent() };
    };
    const refused = { http: 200, success: false, reason: 'prompt_no_longer_active' as string | undefined, keys: 0 };

    it('one row: prompt-response refuses it as gone', async () => {
      expect(await answerOver(foldedCodexDraft('continued (y/n)'))).toEqual(refused);
    });

    // Known hole, closed by #4839 PR-3: with four rows or more under codex's box
    // `findCodexComposerEndRow` cannot measure where it ends and answers its first
    // row, so the draft's second row reads as drawn under the box.
    it.fails('two rows: prompt-response refuses it as gone', async () => {
      await stillTheKnownSymptom(
        () => answerOver(foldedCodexDraft(TWO_ROW_DRAFT)),
        { http: 200, success: true, reason: undefined, keys: 2 },
        refused,
      );
    });
  });
});

describe('[#4921] Auto-Yes, through the real poller', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetAntigravityPermissionReceiptsForTests();
    clearPolicySuppressions();
    clearAutoYesPolicyCache();
  });
  // The two tests of the table itself open no database.
  afterEach(() => { vi.unstubAllEnvs(); db?.close(); });

  let ticks = 0;

  /** One tick over `raw`, on a worktree no earlier answer is held for: its result, then every key it sent. */
  async function tick(tool: CLIToolType, raw: string): Promise<string> {
    const id = `wt-4921-tick-${++ticks}`;
    openDbFor(tool, id);
    capture.frame = raw;
    if (tool === 'antigravity') recordAntigravityPermissionReceipt(id, tool, tool, 'run_command');
    const state: AutoYesPollerState = {
      timerId: null, cliToolId: tool, instanceId: tool, consecutiveErrors: 0, currentInterval: 2000,
      lastServerResponseTimestamp: null, lastAnsweredPromptKey: null, lastAnsweredAt: null, stopCheckBaselineLength: -1,
    };
    sendKeys.mockClear();
    sendSpecialKeys.mockClear();
    const result = await detectAndRespondToPrompt(id, state, tool, clean(raw), clean(raw).split('\n'), tool, raw);
    return [
      result,
      ...sendKeys.mock.calls.map(call => String(call[1]) || 'Enter'),
      ...sendSpecialKeys.mock.calls.map(call => `special:${JSON.stringify(call[1])}`),
    ].join(' ');
  }

  const idle = (tool: CLIToolType) => IDLE_BASES.find(b => b.tool === tool)!;
  const LEGACY = ['command-code', 'antigravity', 'claude'] as const;

  it.each(LEGACY)('%s (gate off): nothing is typed at a quotation', async tool => {
    if (tool === 'claude') vi.stubEnv('CM_AUTOYES_DIALOG_GATE', 'claude=legacy');
    for (const form of FORMS) {
      expect(await tick(tool, quotedInReply(idle(tool), form.row(SUBJECT), 1)), form.name).toBe('no_prompt');
    }
  });

  it.each(LEGACY)('%s (gate off): a live question gets the answer it got', async tool => {
    if (tool === 'claude') vi.stubEnv('CM_AUTOYES_DIALOG_GATE', 'claude=legacy');
    const y = await tick(tool, liveInShell(FORMS[0].row(LIVE)));
    expect(y).toBe('responded y Enter');
    expect(await tick(tool, liveUnderBox(idle(tool), [FORMS[0].row(LIVE)], []))).toBe(y);
    expect(await tick(tool, liveUnderBox(idle(tool), [FORMS[0].row(LIVE)], ['━'.repeat(40)], FORMS[0].row(SUBJECT)))).toBe(y);
  });

  it.each(['gemini', 'vibe-local'] as const)('%s: as before, on both', async tool => {
    expect(await tick(tool, liveInShell(FORMS[0].row(LIVE)))).toBe('responded y Enter');
    expect(await tick(tool, quotedWithoutBoxRule(FORMS[0].row(SUBJECT)))).toBe('responded y Enter');
  });

  it.each(['claude', 'codex', 'copilot', 'opencode', 'opencode-v2'] as const)('%s (gate on): a yes/no is left alone, as before', async tool => {
    expect(await tick(tool, liveInShell(FORMS[0].row(LIVE)))).toBe('no_answer');
    expect(await tick(tool, quotedInReply(idle(tool), FORMS[0].row(SUBJECT), 1))).toBe('no_prompt');
  });

  describe('by setting', () => {
    const screens = {
      quoted: (tool: CLIToolType) => quotedInReply(idle(tool), FORMS[0].row(SUBJECT), 1),
      'live in a shell': () => liveInShell(FORMS[0].row(LIVE)),
      'live under the box': (tool: CLIToolType) => liveUnderBox(idle(tool), [FORMS[0].row(LIVE)], []),
    };

    // Written out here on purpose: a list built from the oracle's own arrays
    // would shrink together with the table it is there to hold.
    const EXPECTED_ROWS = [
      'command-code | unset | quoted',
      'command-code | unset | live in a shell',
      'command-code | unset | live under the box',
      'command-code | tool=legacy | quoted',
      'command-code | tool=legacy | live in a shell',
      'command-code | tool=legacy | live under the box',
      'command-code | tool=enforce | quoted',
      'command-code | tool=enforce | live in a shell',
      'command-code | tool=enforce | live under the box',
      'command-code | *=legacy | quoted',
      'command-code | *=legacy | live in a shell',
      'command-code | *=legacy | live under the box',
      'antigravity | unset | quoted',
      'antigravity | unset | live in a shell',
      'antigravity | unset | live under the box',
      'antigravity | tool=legacy | quoted',
      'antigravity | tool=legacy | live in a shell',
      'antigravity | tool=legacy | live under the box',
      'antigravity | tool=enforce | quoted',
      'antigravity | tool=enforce | live in a shell',
      'antigravity | tool=enforce | live under the box',
      'antigravity | *=legacy | quoted',
      'antigravity | *=legacy | live in a shell',
      'antigravity | *=legacy | live under the box',
      'claude | unset | quoted',
      'claude | unset | live in a shell',
      'claude | unset | live under the box',
      'claude | tool=legacy | quoted',
      'claude | tool=legacy | live in a shell',
      'claude | tool=legacy | live under the box',
      'claude | tool=enforce | quoted',
      'claude | tool=enforce | live in a shell',
      'claude | tool=enforce | live under the box',
      'claude | *=legacy | quoted',
      'claude | *=legacy | live in a shell',
      'claude | *=legacy | live under the box',
      'codex | unset | quoted',
      'codex | unset | live in a shell',
      'codex | unset | live under the box',
      'codex | tool=legacy | quoted',
      'codex | tool=legacy | live in a shell',
      'codex | tool=legacy | live under the box',
      'codex | tool=enforce | quoted',
      'codex | tool=enforce | live in a shell',
      'codex | tool=enforce | live under the box',
      'codex | *=legacy | quoted',
      'codex | *=legacy | live in a shell',
      'codex | *=legacy | live under the box',
    ];
    /** The rows the fix takes keys away from. */
    const NO_LONGER_ANSWERED = [
      'command-code | unset | quoted',
      'command-code | tool=legacy | quoted',
      'command-code | *=legacy | quoted',
      'antigravity | unset | quoted',
      'antigravity | tool=legacy | quoted',
      'antigravity | tool=enforce | quoted',
      'antigravity | *=legacy | quoted',
      'claude | tool=legacy | quoted',
      'claude | *=legacy | quoted',
      'codex | tool=legacy | quoted',
      'codex | *=legacy | quoted',
    ];
    const nameOf = ([tool, setting, screen]: GateRow) => `${tool} | ${setting} | ${screen}`;

    it('the table holds these 48 rows, each once, 16 for each screen', () => {
      expect(GATE_ROWS.map(nameOf)).toEqual(EXPECTED_ROWS);
      expect(new Set(EXPECTED_ROWS).size).toBe(48);
      for (const screen of ['quoted', 'live in a shell', 'live under the box']) {
        expect(GATE_ROWS.filter(row => row[2] === screen), screen).toHaveLength(16);
      }
    });

    it('before the fix: these quotations were answered, no other was, and a live question got what it gets', () => {
      const quoted = GATE_ROWS.filter(row => row[2] === 'quoted');
      expect(quoted.filter(row => row[3] === 'responded y Enter').map(nameOf)).toEqual(NO_LONGER_ANSWERED);
      expect(quoted.filter(row => row[3] === 'no_answer')).toHaveLength(16 - NO_LONGER_ANSWERED.length);
      for (const row of GATE_ROWS.filter(r => r[2] !== 'quoted')) expect(row[3], nameOf(row)).toBe(row[4]);
    });

    it.each(GATE_ROWS)('%s, %s: %s', async (tool, setting, screen, _before, after) => {
      vi.stubEnv('CM_AUTOYES_DIALOG_GATE', setting === 'unset' ? undefined : setting.replace('tool', tool));
      expect(await tick(tool, screens[screen](tool))).toBe(after);
    });

    it('codex=legacy, footer folded to four rows: a one-row draft is no prompt', async () => {
      vi.stubEnv('CM_AUTOYES_DIALOG_GATE', 'codex=legacy');
      expect(await tick('codex', foldedCodexDraft('continued (y/n)'))).toBe('no_prompt');
    });

    // The same hole as in the routes above, closed by #4839 PR-3.
    it.fails('codex=legacy, footer folded to four rows: a two-row draft is no prompt', async () => {
      vi.stubEnv('CM_AUTOYES_DIALOG_GATE', 'codex=legacy');
      await stillTheKnownSymptom(() => tick('codex', foldedCodexDraft(TWO_ROW_DRAFT)), 'responded y Enter', 'no_prompt');
    });
  });
});
