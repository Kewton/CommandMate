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
 * both older than this fix: Issue #4933 and #4839 PR-3.
 *
 * @vitest-environment node
 */

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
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

let db: Database.Database;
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
import {
  bare,
  BASES,
  captureTool,
  distancesOf,
  FORMS,
  GATE_ROWS,
  GATE_SCREENS,
  GATE_SETTINGS,
  GATE_TOOLS,
  leftOut,
  liveInShell,
  liveUnderBox,
  quotedInReply,
  quotedWithoutBoxRule,
  TOOLS,
  typedInBox,
  UNDER_LIVE,
  type Base,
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
    name: `${base.name}, ${under.name} below it`, raw: liveUnderBox(base, [FORMS[0].row(LIVE)], under.rows),
  })));

  it.fails.each(screens.map(s => [s.name, s.raw] as const))('%s: the status is a confirmation', (_n, raw) => {
    expect(READ.status(raw, 'codex')).toContain(LIVE);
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

/** A two-row draft in the box of a 24-column codex whose footer takes four rows. */
const foldedCodexDraft = (): string =>
  typedInBox(BASES.find(b => b.name === 'codex 0.179 idle, four rows below')!, 'human draft\n  continued (y/n)');

const IDLE_BASES = TOOLS.map(tool => BASES.find(b => b.tool === tool && b.state === 'idle')!);

describe('[#4921] the routes', () => {
  beforeEach(() => { vi.clearAllMocks(); });
  afterEach(() => { vi.restoreAllMocks(); db.close(); });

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
      const typed = vi.spyOn(CLIToolManager.getInstance().getTool(tool), 'sendMessage').mockResolvedValue(undefined);
      capture.frame = quotedInReply(base, FORMS[0].row(SUBJECT), 1);
      expect((await post(send, 'send', { content: 'go on', cliToolId: tool })).status).toBe(201);
      expect(typed).toHaveBeenCalledTimes(1);
    });

    // Known hole, Issue #4933: codex's status misses the question, so the send goes in.
    (tool === 'codex' ? it.fails : it)('send is refused by a question under the box', async () => {
      const typed = vi.spyOn(CLIToolManager.getInstance().getTool(tool), 'sendMessage').mockResolvedValue(undefined);
      capture.frame = liveUnderBox(base, [FORMS[0].row(LIVE)], []);
      expect((await post(send, 'send', { content: 'go on', cliToolId: tool })).status).toBe(409);
      expect(typed).not.toHaveBeenCalled();
    });
  });

  // Known hole, closed by #4839 PR-3: with four rows or more under codex's box
  // `findCodexComposerEndRow` cannot measure where it ends and answers its first
  // row, so the draft's second row reads as drawn under the box.
  it.fails('codex, footer folded to four rows: nothing is typed at a draft\'s second row', async () => {
    openDbFor('codex');
    vi.spyOn(CLIToolManager.getInstance().getTool('codex'), 'isRunning').mockResolvedValue(true);
    capture.frame = foldedCodexDraft();
    await post(promptResponse, 'prompt-response', { answer: 'yes', cliTool: 'codex' });
    expect(keysSent()).toBe(0);
  });
});

describe('[#4921] Auto-Yes, through the real poller', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetAntigravityPermissionReceiptsForTests();
    clearPolicySuppressions();
    clearAutoYesPolicyCache();
  });
  afterEach(() => { vi.unstubAllEnvs(); db.close(); });

  let ticks = 0;

  /** One tick over `raw`, on a worktree no earlier answer is held for; the text it typed. */
  async function tick(tool: CLIToolType, raw: string): Promise<string[]> {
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
    await detectAndRespondToPrompt(id, state, tool, clean(raw), clean(raw).split('\n'), tool, raw);
    return sendKeys.mock.calls.map(call => String(call[1])).filter(text => text !== '');
  }

  const idle = (tool: CLIToolType) => IDLE_BASES.find(b => b.tool === tool)!;
  const LEGACY = ['command-code', 'antigravity', 'claude'] as const;

  it.each(LEGACY)('%s (gate off): nothing is typed at a quotation', async tool => {
    if (tool === 'claude') vi.stubEnv('CM_AUTOYES_DIALOG_GATE', 'claude=legacy');
    for (const form of FORMS) {
      expect(await tick(tool, quotedInReply(idle(tool), form.row(SUBJECT), 1)), form.name).toEqual([]);
      expect(keysSent()).toBe(0);
    }
  });

  it.each(LEGACY)('%s (gate off): a live question gets the answer it got', async tool => {
    if (tool === 'claude') vi.stubEnv('CM_AUTOYES_DIALOG_GATE', 'claude=legacy');
    const y = await tick(tool, liveInShell(FORMS[0].row(LIVE)));
    expect(y).toEqual(['y']);
    expect(await tick(tool, liveUnderBox(idle(tool), [FORMS[0].row(LIVE)], []))).toEqual(y);
    expect(await tick(tool, liveUnderBox(idle(tool), [FORMS[0].row(LIVE)], ['━'.repeat(40)], FORMS[0].row(SUBJECT)))).toEqual(y);
  });

  it.each(['gemini', 'vibe-local'] as const)('%s: as before, on both', async tool => {
    expect(await tick(tool, liveInShell(FORMS[0].row(LIVE)))).toEqual(['y']);
    expect(await tick(tool, quotedWithoutBoxRule(FORMS[0].row(SUBJECT)))).toEqual(['y']);
  });

  it.each(['claude', 'codex', 'copilot', 'opencode', 'opencode-v2'] as const)('%s (gate on): a yes/no is left alone, as before', async tool => {
    for (const raw of [liveInShell(FORMS[0].row(LIVE)), quotedInReply(idle(tool), FORMS[0].row(SUBJECT), 1)]) {
      await tick(tool, raw);
      expect(keysSent()).toBe(0);
    }
  });

  describe('by setting', () => {
    const screens = {
      quoted: (tool: CLIToolType) => quotedInReply(idle(tool), FORMS[0].row(SUBJECT), 1),
      'live in a shell': () => liveInShell(FORMS[0].row(LIVE)),
      'live under the box': (tool: CLIToolType) => liveUnderBox(idle(tool), [FORMS[0].row(LIVE)], []),
    };

    it('covers every tool, setting and screen once', () => {
      expect(GATE_ROWS).toHaveLength(GATE_TOOLS.length * GATE_SETTINGS.length * GATE_SCREENS.length);
      expect(GATE_ROWS.filter(row => row.before.length > 0 && row.after.length === 0).length).toBe(11);
    });

    it.each(GATE_ROWS.map(row => [row.tool, row.setting, row.screen, row] as const))('%s, %s: %s', async (tool, setting, screen, row) => {
      vi.stubEnv('CM_AUTOYES_DIALOG_GATE', setting === 'unset' ? undefined : setting.replace('tool', tool));
      await tick(tool, screens[screen](tool));
      expect(sendKeys.mock.calls.map(call => String(call[1]))).toEqual(row.after);
      expect(keysSent()).toBe(row.after.length);
    });

    // The same hole as in the routes above, closed by #4839 PR-3.
    it.fails('codex=legacy, footer folded to four rows: nothing is typed at a draft\'s second row', async () => {
      vi.stubEnv('CM_AUTOYES_DIALOG_GATE', 'codex=legacy');
      await tick('codex', foldedCodexDraft());
      expect(keysSent()).toBe(0);
    });
  });
});
