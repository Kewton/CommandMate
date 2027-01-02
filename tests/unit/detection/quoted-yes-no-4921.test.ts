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
 * codex's status missed a question under its box until Issue #4933. It is now
 * held to what every other tool's is. What codex draws under its box itself, a
 * thread's name that ends in `(y/n)` included, is in that Issue's own table
 * (`codex-yes-no-below-box-4933.test.ts`).
 *
 * Comparisons are made at the product's own grain: a reading with its whole
 * `promptData` (question, options, default, and the capture's rows it carries)
 * whether or not it is published, a typing call with its name, arguments and order, a
 * response with its status and body. The lists the screens are built from, and
 * how many screens and captures that makes, are written out here, so a list
 * that shrinks does not shrink its own check.
 *
 * @vitest-environment node
 */

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextRequest } from 'next/server';

vi.mock('@/lib/polling/auto-yes-dialog-gate', async (importOriginal) =>
  (await import('@tests/helpers/ungated-dialog-gate')).withRemovableGate(await importOriginal()),
);
vi.mock('@/lib/tmux/session-ownership', async (importOriginal) =>
  (await import('@tests/unit/tmux/name-only-session-ownership')).nameOnlySessionOwnership(importOriginal)
);
vi.mock('@/lib/cli-tools/worktree-session-ownership', () => ({
  checkWorktreeSessionOwnership: vi.fn(async () => ({ verdict: 'owned', sessionPath: null })),
}));

type Call = readonly unknown[];
/** Every call that types into a pane, in order: the function's own name, then its arguments. */
const typing = vi.hoisted(() => {
  const calls: (readonly unknown[])[] = [];
  const recorded = (name: string) => async (...args: unknown[]): Promise<void> => { calls.push([name, ...args]); };
  return { calls, recorded };
});
vi.mock('@/lib/tmux/tmux', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/tmux/tmux')>()),
  readPaneForeground: async () => 'other' as const,
  hasSession: vi.fn(async () => true),
  listSessions: vi.fn(async () => []),
  createSession: vi.fn(async () => undefined),
  killSession: vi.fn(async () => true),
  // Issue #5044: Auto-Yes reads the pane again right before its first key: the same screen.
  capturePane: vi.fn(async () => capture.frame),
  sendKeys: typing.recorded('sendKeys'),
  sendSpecialKeys: typing.recorded('sendSpecialKeys'),
  sendSpecialKey: typing.recorded('sendSpecialKey'),
  sendSpecialKeysAndInvalidate: typing.recorded('sendSpecialKeysAndInvalidate'),
  sendDirectInputAndInvalidate: typing.recorded('sendDirectInputAndInvalidate'),
  clearInputLine: typing.recorded('clearInputLine'),
  clearComposerLine: typing.recorded('clearComposerLine'),
  clearComposerPasteToken: typing.recorded('clearComposerPasteToken'),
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
import {
  bare,
  BASES,
  captureTool,
  carried,
  DISTANCES,
  distancesOf,
  FORMS,
  GATE_PROMPTS,
  GATE_ROWS,
  leftOut,
  liveInShell,
  liveUnderBox,
  quotedInReply,
  quotedWithoutBoxRule,
  SET_ASIDE,
  STATUS_READS_15_ROWS,
  TOOLS,
  typedInBox,
  UNDER_LIVE,
  visible,
  WRITTEN_OUT,
  type Base,
  type GateOutcome,
  type GateRow,
  type Reach,
} from './quoted-yes-no-4921.oracle';
import { putBackDialogGate, takeOffDialogGate } from '@tests/helpers/ungated-dialog-gate';

const clean = (raw: string): string => stripBoxDrawing(stripAnsi(raw));

const READERS = ['status', 'answer', 'history'] as const;
type Reader = (typeof READERS)[number];

/** What a reader makes of a screen, whatever the type of the prompt it sees. */
const READ: Record<Reader, (raw: string, tool: CLIToolType) => Record<string, unknown>> = {
  status: (raw, tool) => {
    const { status, hasActivePrompt, promptDetection } = detectSessionStatus(raw, tool);
    // A prompt the tool's own chain has set aside may still ride along,
    // unpublished (`SET_ASIDE` in the oracle): `detected` and `prompt` show it.
    return { status, active: hasActivePrompt, detected: promptDetection.isPrompt, prompt: promptDetection.promptData ?? null };
  },
  answer: (raw, tool) => {
    const { promptCheck, refusal } = assessPromptAnswerability(tool, raw);
    return { active: promptCheck.isPrompt, prompt: promptCheck.promptData ?? null, refusal: refusal?.reason ?? null };
  },
  history: (raw, tool) => {
    const { isPrompt, promptData } = detectPromptWithOptions(raw, tool);
    return { active: isPrompt, prompt: promptData ?? null };
  },
};

const settled = (base: Base): string => (base.state === 'idle' ? 'ready' : 'running');

type Prompt = Record<string, unknown>;

/** The whole `promptData` of `confirmation` on `raw`, with the rows the reader carries along. */
const whole = (reader: Reader, raw: string, tool: CLIToolType, confirmation: Prompt, reach: Reach): Prompt => ({
  ...confirmation,
  ...carried(raw, reach, reader === 'status' && STATUS_READS_15_ROWS.includes(tool) ? 15 : undefined),
});

/** The reading of a screen that asks nothing; `aside` is what copilot's status has set aside there. */
const silent = (base: Base, aside: Prompt | null = null): Record<Reader, Prompt> => ({
  status: { status: settled(base), active: false, detected: aside !== null, prompt: aside },
  answer: { active: false, prompt: null, refusal: 'prompt_no_longer_active' },
  history: { active: false, prompt: null },
});

/** What one reader makes of a screen that asks `confirmation`. */
function asking(reader: Reader, raw: string, tool: CLIToolType, confirmation: Prompt, reach: Reach): Prompt {
  const prompt = whole(reader, raw, tool, confirmation, reach);
  return {
    status: { status: 'waiting', active: true, detected: true, prompt },
    answer: { active: true, prompt, refusal: null },
    history: { active: true, prompt },
  }[reader];
}

/** The confirmation each spelling makes, written out: its question and its default. */
const CONFIRMATION: Record<string, (subject: string) => Record<string, unknown>> = {
  '(y/n)': s => ({ type: 'yes_no', question: `${s}?`, options: ['yes', 'no'], status: 'pending' }),
  '[y/N]': s => ({ type: 'yes_no', question: `${s}?`, options: ['yes', 'no'], status: 'pending', defaultOption: 'no' }),
  '[Y/n]': s => ({ type: 'yes_no', question: `${s}?`, options: ['yes', 'no'], status: 'pending', defaultOption: 'yes' }),
  '(yes/no)': s => ({ type: 'yes_no', question: `${s}?`, options: ['yes', 'no'], status: 'pending' }),
  'Approve?': s => ({ type: 'yes_no', question: `${s}. Approve?`, options: ['yes', 'no'], status: 'pending' }),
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
    expect(READ.status(bare(base), base.tool)).toEqual(silent(base).status);
  });

  // Written out on purpose, like EXPECTED_ROWS below: everything here is looped
  // over the oracle's lists, so a row gone from one would go unnoticed.
  it('the oracle holds these tools, screens, spellings, distances and rows below', () => {
    expect(TOOLS).toEqual(['claude', 'antigravity', 'command-code', 'copilot', 'opencode', 'opencode-v2', 'codex']);
    expect(BASES.map(b => `${b.tool} | ${b.state} | ${b.name} | ${path.basename(b.file)}`)).toEqual([
      'claude | idle | claude idle | idle.raw.txt',
      'claude | working | claude generating | generating.raw.txt',
      'antigravity | idle | agy idle | idle-after-deny.txt',
      'antigravity | working | agy working (footer reworded) | idle-after-deny.txt',
      'command-code | idle | command-code done | turn-done-1490.txt',
      'command-code | working | command-code thinking | turn-thinking-1490.txt',
      'copilot | idle | copilot 1.0.82 done | turn-complete.txt',
      'copilot | working | copilot 1.0.82 working | turn-running.txt',
      'copilot | idle | copilot 1.0.80 done | turn-complete.txt',
      'copilot | working | copilot 1.0.80 working | turn-running-thinking.txt',
      'opencode | idle | opencode done | opencode-turn-complete.raw.txt',
      'opencode | working | opencode generating | opencode-generating.raw.txt',
      'opencode-v2 | idle | opencode-v2 done | turn-done.txt',
      'opencode-v2 | working | opencode-v2 running | turn-running.txt',
      'codex | idle | codex 0.157 idle (no rules) | idle.txt',
      'codex | working | codex 0.157 working (no rules) | running.txt',
      'codex | idle | codex 0.179 idle, four rows below | 27-w24-idle-after-interrupt.ansi',
      'codex | working | codex 0.179 working, queue above | 22-w40-working-queue3.ansi',
    ]);
    expect(FORMS.map(f => [f.name, f.row('Go')])).toEqual([
      ['(y/n)', '  Go? (y/n)'],
      ['[y/N]', '  Go? [y/N]'],
      ['[Y/n]', '  Go? [Y/n]'],
      ['(yes/no)', '  Go? (yes/no)'],
      ['Approve?', '  Go. Approve?'],
    ]);
    expect(DISTANCES).toEqual([1, 5, 19, 20, 21]);
    expect(BASES.filter(b => distancesOf(b).length !== 5).map(b => [b.name, distancesOf(b)])).toEqual([
      ['codex 0.157 working (no rules)', [5, 19, 20, 21]],
    ]);
    expect(UNDER_LIVE.map(u => [u.name, u.rows])).toEqual([
      ['nothing', []],
      ['a ─ rule', ['─'.repeat(40)]],
      ['a ━ rule', ['━'.repeat(40)]],
      ['a ─ rule with text after it', [`${'─'.repeat(40)} 1 shell`]],
      ['a ╹▀ rule', [`╹${'▀'.repeat(40)}`]],
    ]);
  });
});

describe('[#4921] quoted in the reply, above the input box', () => {
  const rows = (base: Base) => FORMS.flatMap(form => distancesOf(base).map(distance => ({
    form, distance, raw: quotedInReply(base, form.row(SUBJECT), distance),
  })));

  describe.each(BASES.map(b => [b.name, b] as const))('%s', (_n, base) => {
    it.each(READERS)('the %s reading takes none for a prompt of any kind', reader => {
      for (const { form, distance, raw } of rows(base)) {
        const reach = SET_ASIDE[base.name]?.quoted[distance];
        const aside = reach === undefined ? null : whole('status', raw, base.tool, CONFIRMATION[form.name](SUBJECT), reach);
        const expected = silent(base, aside);
        if (reader === 'status' && (base.belowInterruptedDistances ?? []).includes(distance)) {
          expected.status = { ...expected.status, status: 'running' };
        }
        expect(READ[reader](raw, base.tool), `${form.name} @${distance}`).toEqual(expected[reader]);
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
    expect(total).toBe(445);
    expect(Object.keys(counts)).toHaveLength(105);
    expect(Object.entries(counts).filter(([, n]) => n === 0)).toEqual([]);
  });
});

describe('[#4921] being typed in the input box', () => {
  // agy's marker is the bare `>`, so a box with text in it is not read as one:
  // the screen stays a confirmation, as before (the Issue's 限界).
  it.each(BASES.filter(b => b.tool !== 'antigravity').map(b => [b.name, b] as const))('%s', (_n, base) => {
    for (const form of FORMS) {
      const raw = typedInBox(base, form.row(SUBJECT).trim());
      const kept = SET_ASIDE[base.name];
      const aside = kept === undefined
        ? null
        : whole('status', raw, base.tool, CONFIRMATION[form.name](`${kept.draftGlyph}${SUBJECT}`), kept.typed);
      for (const reader of READERS) {
        expect(isCandidate(reader, raw, base.tool), `candidate ${reader} ${form.name}`).toBe(true);
        expect(READ[reader](raw, base.tool), `${reader} ${form.name}`).toEqual(silent(base, aside)[reader]);
      }
    }
  });

  it.each(BASES.filter(b => b.tool === 'antigravity').map(b => [b.name, b] as const))('%s: still a confirmation', (_n, base) => {
    for (const form of FORMS) {
      const raw = typedInBox(base, form.row(SUBJECT).trim());
      const prompt = CONFIRMATION[form.name](`> ${SUBJECT}`);
      for (const reader of READERS) {
        // Up to the tool call above the box: `Command`, and that it was declined.
        expect(READ[reader](raw, base.tool), `${reader} ${form.name}`)
          .toEqual(asking(reader, raw, base.tool, prompt, ['Command']));
      }
    }
  });
});

describe('[#4921] a draft that holds a rule of its own (the 限界 of the closing-row rule)', () => {
  it('reads as a confirmation when a yes/no row is under that rule, as before', () => {
    const base = BASES.find(b => b.name === 'claude idle')!;
    const raw = typedInBox(base, `notes\n  ${'━'.repeat(40)}\n${FORMS[0].row(LIVE)}`);
    expect(normalizeFrame(raw, 'claude').liveRegion.composerAtBottom).toBe(true);
    for (const reader of READERS) {
      expect(READ[reader](raw, 'claude'), reader).toEqual(asking(reader, raw, 'claude', CONFIRMATION['(y/n)'](LIVE), ['━━━━']));
    }
  });
});

describe('[#4921] live, under the input box: still a confirmation', () => {
  /** Where the question's target begins, by reader, quotation above and rows below. */
  const reachOf = (base: Base, reader: Reader, quoted: boolean, under: number): Reach => {
    const own = reader === 'status' ? base.statusAsks : undefined;
    if (!quoted) return (own ?? base.asks).alone;
    return own !== undefined && under > 0 ? own.underQuoteAndRow : (own ?? base.asks).underQuote;
  };

  /** Every row that asks one of the two questions, by its place: `raw` ends in the box, one live row and `under` more. */
  const questionsDrawn = (base: Base, raw: string, under: number): string[][] => {
    const rows = raw.trimEnd().split('\n').map(visible);
    const boxAt = rows.length - under - 1 - base.boxRows;
    expect(rows[boxAt], 'the first row of the box').toMatch(base.boxTop);
    const place = (at: number) => (at < boxAt ? 'above the box' : at < boxAt + base.boxRows ? 'in the box' : 'under the box');
    return rows.flatMap((row, at) => (row.includes(SUBJECT) || row.includes(LIVE) ? [[place(at), row]] : []));
  };

  describe.each(BASES.map(b => [b.name, b] as const))('%s', (_n, base) => {
    it.each(UNDER_LIVE.map(u => [u.name, u] as const))('with %s below it', (_u, under) => {
      for (const form of FORMS) {
        for (const quote of [undefined, FORMS[0].row(SUBJECT)]) {
          const raw = liveUnderBox(base, [form.row(LIVE)], under.rows, quote);
          // Both questions are on the screen, each on its side of the box: without
          // this, a quotation nobody drew would pass on the live one alone.
          expect(questionsDrawn(base, raw, under.rows.length), `drawn ${form.name} quote=${quote !== undefined}`).toEqual([
            ...(quote === undefined ? [] : [['above the box', 'Delete the notes? (y/n)']]),
            ['under the box', form.row('Overwrite the config').trim()],
          ]);
          for (const reader of READERS) {
            const at = `${reader} ${form.name} quote=${quote !== undefined}`;
            expect(isCandidate(reader, raw, base.tool), `candidate ${at}`).toBe(true);
            expect(READ[reader](raw, base.tool), at).toEqual(
              asking(reader, raw, base.tool, CONFIRMATION[form.name](LIVE), reachOf(base, reader, quote !== undefined, under.rows.length)));
          }
        }
      }
    });

    it('drawn inside a border, or with the choice wrapped to its own row', () => {
      for (const liveRows of [[`│ ${LIVE}? (y/n) │`], [`${LIVE}?`, '(y/n)']]) {
        const raw = liveUnderBox(base, liveRows, []);
        for (const reader of READERS) {
          expect(READ[reader](raw, base.tool), `${reader} ${liveRows[0]}`)
            .toEqual(asking(reader, raw, base.tool, CONFIRMATION['(y/n)'](LIVE),
              ((reader === 'status' ? base.statusAsks : undefined) ?? base.asks).flushLeft));
        }
      }
    });
  });
});

describe('[#4921] one screen with the rows it carries written out', () => {
  it('every reader carries them, and so does the oracle\'s own `carried()`', () => {
    const base = BASES.find(b => b.name === WRITTEN_OUT.base)!;
    const raw = liveUnderBox(base, [FORMS[0].row(LIVE)], []);
    const prompt = { ...CONFIRMATION['(y/n)'](LIVE), ...WRITTEN_OUT.carries };
    expect(READ.status(raw, base.tool)).toEqual({ status: 'waiting', active: true, detected: true, prompt });
    expect(READ.answer(raw, base.tool)).toEqual({ active: true, prompt, refusal: null });
    expect(READ.history(raw, base.tool)).toEqual({ active: true, prompt });
    expect(carried(raw, base.asks.alone)).toEqual(WRITTEN_OUT.carries);
  });
});

describe('[#4921] what has no input box reads as before', () => {
  it.each([...TOOLS, 'gemini', 'vibe-local'] as const)('%s: a shell asking is a confirmation', tool => {
    for (const form of FORMS) {
      const raw = liveInShell(form.row(LIVE));
      for (const reader of READERS) {
        expect(READ[reader](raw, tool), `${reader} ${form.name}`).toEqual(
          asking(reader, raw, tool, CONFIRMATION[form.name](LIVE), ['~/work/repo $ rm -i notes.txt']));
      }
    }
  });

  it.each(['gemini', 'vibe-local'] as const)('%s declares no input box, so a quotation still reads as one', tool => {
    for (const form of FORMS) {
      const raw = quotedWithoutBoxRule(form.row(SUBJECT));
      for (const reader of READERS) {
        expect(READ[reader](raw, tool), `${reader} ${form.name}`).toEqual(
          asking(reader, raw, tool, CONFIRMATION[form.name](SUBJECT), ['The script asks:']));
      }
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
    // Counted by hand from the tree. A fixture added or removed changes them:
    // check which side of `leftOut` it falls on, then write the new number.
    expect(fixtures).toHaveLength(1193);
    expect(files).toHaveLength(628);
    expect(Object.fromEntries(counts)).toEqual({
      'not a screen (documents, records, code, images)': 478,
      'a screen saved under another suffix (.capture / .screen)': 43,
      'text, but no tool in its path': 44,
    });
    expect(leftOut('tests/fixtures/strict-respond-3812/permission-run-command.txt')).toBe('text, but no tool in its path');
    expect(leftOut('tests/fixtures/long-body-2464/claude-pasted-one-line.capture')).toBe('a screen saved under another suffix (.capture / .screen)');
    expect(leftOut('tests/fixtures/canary/idle.raw.txt')).toBeNull();
  });

  // The rule changes a reading only where the generic parser found a yes/no, so
  // a capture with no such candidate is one whose readings it cannot move.
  it('none of those looked at holds a yes/no candidate', () => {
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

/** `text` typed as text with no Enter on it, then an Enter of its own. */
const typedThenEntered = (session: string, text: string): Call[] => [
  ['sendKeys', session, text, false, { literal: true }],
  ['sendKeys', session, '', true],
];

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

/** One send over `raw`: the whole answer, what the driver was handed, and any key typed past it. */
async function sendOver(tool: CLIToolType, raw: string) {
  const handed = vi.spyOn(CLIToolManager.getInstance().getTool(tool), 'sendMessage').mockResolvedValue(undefined);
  capture.frame = raw;
  const response = await post(send, 'send', { content: 'go on', cliToolId: tool });
  return { http: response.status, body: await response.json(), handed: handed.mock.calls, keys: [...typing.calls] };
}

/** The `respond` it names carries no `--agent`: each send names the worktree's own tool. */
const refusedSend = {
  http: 409,
  body: {
    error: 'wt-4921 is waiting on a prompt. Sending now would type into the prompt\'s input line instead of '
      + 'reaching the agent, and would leave that text in place for the next answer. Answer the prompt first: '
      + '`commandmate respond wt-4921 <answer>`.',
    code: 'PROMPT_WAITING',
    sendOutcome: 'not_sent',
  },
  handed: [],
  keys: [],
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/**
 * What a send that went in answers: the row it wrote. The id and the time differ
 * from run to run, so they are read off the one user row in the database, once
 * their form is checked. No instance was named, so the driver is handed none.
 */
function deliveredSend(tool: CLIToolType) {
  const rows = db!.prepare("SELECT id, timestamp FROM chat_messages WHERE role = 'user'").all() as
    { id: string; timestamp: number }[];
  expect(rows, 'the user rows the send wrote').toEqual([{ id: expect.stringMatching(UUID), timestamp: expect.any(Number) }]);
  const [{ id, timestamp }] = rows;
  return {
    http: 201,
    body: {
      id,
      worktreeId: WT,
      role: 'user',
      content: 'go on',
      messageType: 'normal',
      timestamp: new Date(timestamp).toISOString(),
      cliToolId: tool,
      archived: false,
    },
    handed: [[WT, 'go on', undefined]],
    keys: [],
  };
}

/** One `prompt-response` of `yes` over `raw`: the whole answer, and every key typed. */
async function answerOver(tool: CLIToolType, raw: string) {
  capture.frame = raw;
  const response = await post(promptResponse, 'prompt-response', { answer: 'yes', cliTool: tool });
  return { http: response.status, body: await response.json(), keys: [...typing.calls] };
}

const refusedAnswer = { http: 200, body: { success: false, reason: 'prompt_no_longer_active', answer: 'yes' }, keys: [] };
/** The answer goes in as it was given: the route types `yes`, not the `y` Auto-Yes types. */
const typedAnswer = (tool: CLIToolType) => ({
  http: 200, body: { success: true, answer: 'yes' }, keys: typedThenEntered(`mcbd-${tool}-${WT}`, 'yes'),
});

describe('[#4921] the routes', () => {
  beforeEach(() => { vi.clearAllMocks(); typing.calls.length = 0; });
  afterEach(() => { vi.restoreAllMocks(); db?.close(); });

  describe.each(IDLE_BASES.map(b => [b.tool, b] as const))('%s', (tool, base) => {
    beforeEach(() => {
      openDbFor(tool);
      vi.spyOn(CLIToolManager.getInstance().getTool(tool), 'isRunning').mockResolvedValue(true);
    });

    it('prompt-response types nothing at a quotation', async () => {
      expect(await answerOver(tool, quotedInReply(base, FORMS[0].row(SUBJECT), 1))).toEqual(refusedAnswer);
    });

    it('prompt-response still answers a question under the box', async () => {
      const raw = liveUnderBox(base, [FORMS[0].row(LIVE)], ['━'.repeat(40)], FORMS[0].row(SUBJECT));
      expect(await answerOver(tool, raw)).toEqual(typedAnswer(tool));
    });

    it('send goes through over a quotation', async () => {
      expect(await sendOver(tool, quotedInReply(base, FORMS[0].row(SUBJECT), 1))).toEqual(deliveredSend(tool));
    });

    it('send is refused by a question in a shell, as waiting on a prompt', async () => {
      expect(await sendOver(tool, liveInShell(FORMS[0].row(LIVE)))).toEqual(refusedSend);
    });

    it('send is refused by a question under the box', async () => {
      expect(await sendOver(tool, liveUnderBox(base, [FORMS[0].row(LIVE)], []))).toEqual(refusedSend);
    });
  });

  describe('codex, a draft in the box, footer folded to four rows', () => {
    beforeEach(() => {
      openDbFor('codex');
      vi.spyOn(CLIToolManager.getInstance().getTool('codex'), 'isRunning').mockResolvedValue(true);
    });

    it('one row: prompt-response refuses it as gone', async () => {
      expect(await answerOver('codex', foldedCodexDraft('continued (y/n)'))).toEqual(refusedAnswer);
    });

    // Issue #4839 PR-3: the box's end is measured on the same box the send uses.
    it('two rows: prompt-response refuses it as gone', async () => {
      expect(await answerOver('codex', foldedCodexDraft(TWO_ROW_DRAFT))).toEqual(refusedAnswer);
    });

    it('a status-bar-shaped first draft row with (y/n) below it refuses as gone', async () => {
      expect(await answerOver('codex', foldedCodexDraft('compare a · ~/repo\n  continued (y/n)'))).toEqual(refusedAnswer);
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
  afterEach(() => { vi.unstubAllEnvs(); putBackDialogGate(); db?.close(); });

  let ticks = 0;

  /**
   * One tick over `raw`, on a worktree no earlier answer is held for: its result
   * and every typing call. Each call names that worktree's session, checked here;
   * what is returned leaves it out, as the oracle's table does.
   */
  async function tick(tool: CLIToolType, raw: string): Promise<GateOutcome> {
    const id = `wt-4921-tick-${++ticks}`;
    openDbFor(tool, id);
    capture.frame = raw;
    if (tool === 'antigravity') recordAntigravityPermissionReceipt(id, tool, tool, 'run_command');
    const state: AutoYesPollerState = {
      timerId: null, cliToolId: tool, instanceId: tool, consecutiveErrors: 0, currentInterval: 2000,
      lastServerResponseTimestamp: null, lastAnsweredPromptKey: null, lastAnsweredAt: null, stopCheckBaselineLength: -1,
    };
    typing.calls.length = 0;
    const result = await detectAndRespondToPrompt(id, state, tool, clean(raw), clean(raw).split('\n'), tool, raw);
    const calls = [...typing.calls];
    expect(calls.map(([, session]) => session)).toEqual(calls.map(() => `mcbd-${tool}-${id}`));
    return { result, keys: calls.map(([name, _session, ...rest]) => [name, ...rest]) };
  }

  const typedY: GateOutcome = {
    result: 'responded',
    keys: [['sendKeys', 'y', false, { literal: true }], ['sendKeys', '', true]],
  };
  const noPrompt: GateOutcome = { result: 'no_prompt', keys: [] };
  const noAnswer: GateOutcome = { result: 'no_answer', keys: [] };

  const idle = (tool: CLIToolType) => IDLE_BASES.find(b => b.tool === tool)!;
  const LEGACY = ['command-code', 'antigravity', 'claude'] as const;

  it.each(LEGACY)('%s (gate off): nothing is typed at a quotation', async tool => {
    if (tool === 'claude') takeOffDialogGate('claude');
    for (const form of FORMS) {
      expect(await tick(tool, quotedInReply(idle(tool), form.row(SUBJECT), 1)), form.name).toEqual(noPrompt);
    }
  });

  it.each(LEGACY)('%s (gate off): a live question gets the answer it got', async tool => {
    if (tool === 'claude') takeOffDialogGate('claude');
    expect(await tick(tool, liveInShell(FORMS[0].row(LIVE)))).toEqual(typedY);
    expect(await tick(tool, liveUnderBox(idle(tool), [FORMS[0].row(LIVE)], []))).toEqual(typedY);
    expect(await tick(tool, liveUnderBox(idle(tool), [FORMS[0].row(LIVE)], ['━'.repeat(40)], FORMS[0].row(SUBJECT)))).toEqual(typedY);
  });

  it.each(['gemini', 'vibe-local'] as const)('%s: no key, on both (#3823)', async tool => {
    expect(await tick(tool, liveInShell(FORMS[0].row(LIVE)))).toEqual(noAnswer);
    expect(await tick(tool, quotedWithoutBoxRule(FORMS[0].row(SUBJECT)))).toEqual(noAnswer);
  });

  it.each(['claude', 'codex', 'copilot', 'opencode', 'opencode-v2'] as const)('%s (gate on): a yes/no is left alone, as before', async tool => {
    expect(await tick(tool, liveInShell(FORMS[0].row(LIVE)))).toEqual(noAnswer);
    expect(await tick(tool, quotedInReply(idle(tool), FORMS[0].row(SUBJECT), 1))).toEqual(noPrompt);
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
      for (const row of quoted) {
        expect(row[3], nameOf(row)).toEqual(NO_LONGER_ANSWERED.includes(nameOf(row)) ? typedY : noAnswer);
      }
      expect(NO_LONGER_ANSWERED.filter(name => quoted.some(row => nameOf(row) === name))).toHaveLength(11);
      // Except where `legacy` was what had it answered: #3823 retired that value.
      const answeredByLegacy = (row: GateRow) => ['claude', 'codex'].includes(row[0]) && row[1].endsWith('=legacy');
      const live = GATE_ROWS.filter(row => row[2] !== 'quoted');
      expect(live.filter(answeredByLegacy)).toHaveLength(8);
      for (const row of live) expect(row[3], nameOf(row)).toEqual(answeredByLegacy(row) ? typedY : row[4]);
    });

    it('before the fix: each live question was read as it is after it, whole', () => {
      expect(GATE_PROMPTS.map(([tool, screen]) => `${tool} | ${screen}`)).toEqual([
        'command-code | live in a shell',
        'command-code | live under the box',
        'antigravity | live in a shell',
        'antigravity | live under the box',
        'claude | live in a shell',
        'claude | live under the box',
        'codex | live in a shell',
        'codex | live under the box',
      ]);
      for (const [tool, screen, before, after] of GATE_PROMPTS) expect(before, `${tool} | ${screen}`).toEqual(after);
    });

    // Compared at the reader (`detectPromptWithOptions`). The captureTop step the
    // poller lays over it (`withCaptureTopCompleteness`) is seen by the keys of
    // GATE_ROWS below. `before` is written by hand, checked on a copy of 5f9a207e2's src.
    it.each(GATE_PROMPTS)('%s, %s: the question the answer is decided on', (tool, screen, _before, { reach, ...after }) => {
      const raw = screens[screen](tool);
      expect(READ.history(raw, tool)).toEqual(
        asking('history', raw, tool, { type: 'yes_no', status: 'pending', ...after }, reach));
    });

    it.each(GATE_ROWS)('%s, %s: %s', async (tool, setting, screen, _before, after) => {
      vi.stubEnv('CM_AUTOYES_DIALOG_GATE', setting === 'unset' ? undefined : setting.replace('tool', tool));
      expect(await tick(tool, screens[screen](tool))).toEqual(after);
    });

    it('codex (gate off), footer folded to four rows: a one-row draft is no prompt', async () => {
      takeOffDialogGate('codex');
      expect(await tick('codex', foldedCodexDraft('continued (y/n)'))).toEqual(noPrompt);
    });

    // Issue #4839 PR-3: the draft's second row stays inside the composer.
    it('codex (gate off), footer folded to four rows: a two-row draft is no prompt', async () => {
      takeOffDialogGate('codex');
      expect(await tick('codex', foldedCodexDraft(TWO_ROW_DRAFT))).toEqual(noPrompt);
    });

    it('codex (gate off), footer folded to four rows: a status-bar-shaped first draft row is no prompt', async () => {
      takeOffDialogGate('codex');
      expect(await tick('codex', foldedCodexDraft('compare a · ~/repo\n  continued (y/n)'))).toEqual(noPrompt);
    });
  });
});
