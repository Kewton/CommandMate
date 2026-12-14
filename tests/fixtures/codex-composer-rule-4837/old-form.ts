/**
 * What the composer readers answer on every frame that is NOT the rule-bounded
 * codex layout (Issue #4837): the codex captures up to 0.167 and claude's.
 *
 * Shared by `generate-golden.ts` (run once, on the code before the fix) and the
 * test that holds today's code to `old-form-golden.json`. Nothing here writes.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';

import { stripAnsi } from '@/lib/detection/cli-patterns';
import {
  codexDialogBelow,
  extractComposerText,
  extractLiveComposerText,
  findCodexInputBox,
  findCodexLiveComposerRow,
  readCodexComposerFrom,
} from '@/lib/detection/composer-text';
import { detectSessionStatus } from '@/lib/detection/status-detector';
import { normalizeFrame } from '@/lib/detection/tools/frame';
import { clearComposer, readClearComposer } from '@/lib/session/composer-clear';
import { resolveComposerSpec } from '@/lib/cli-tools/composer-spec';
import {
  classifyPasteLanded,
  classifySubmitWithRule,
  readSubmitComposer,
  VERIFY_WINDOW_LINES,
  withoutTrailingBlankRows,
} from '@/lib/cli-tools/submit-composer-read';
import { codexComposerShowsWholeBody } from '@/lib/cli-tools/submit-verified-sender-composer';
import { judgeEnterFallback } from '@/lib/polling/auto-yes-enter-fallback';

import { buildCodex1000RowApprovalFrame } from '../codex-1000-row-approval';
import { CODEX_DIALOG_BELOW_FRAME, CODEX_LIVE_COMPOSER_FRAME } from '../codex-dialog-below-3927';
import * as hooksReview from '../codex-hooks-review-0148';

const TESTS_ROOT = path.resolve(__dirname, '../..');
const read = (rel: string): string => readFileSync(path.join(TESTS_ROOT, rel), 'utf8');

export type GoldenTool = 'codex' | 'claude';

/** Frames no file holds as they are, by name. */
function builtFrames(): Record<string, string> {
  const frames: Record<string, string> = {
    'built:codex-1000-row-approval': buildCodex1000RowApprovalFrame(),
    'built:codex-dialog-below-3927/dialog': CODEX_DIALOG_BELOW_FRAME,
    'built:codex-dialog-below-3927/live': CODEX_LIVE_COMPOSER_FRAME,
  };
  for (const [name, value] of Object.entries(hooksReview)) {
    if (typeof value === 'string' && value.includes('\n')) frames[`built:codex-hooks-review-0148/${name}`] = value;
  }
  const variants = JSON.parse(read('fixtures/codex-paste-token-3937/variants.json')) as {
    base: string;
    replaces: string;
    rows: Record<string, string>;
  };
  for (const [name, row] of Object.entries(variants.rows)) {
    const rows = read(`fixtures/${variants.base}`).split('\n');
    rows[rows.findIndex((line) => line.includes(variants.replaces))] = row;
    frames[`built:codex-paste-token-3937/${name}`] = rows.join('\n');
  }
  return frames;
}
export const BUILT_FRAMES = builtFrames();

/** A frame by the name the golden lists it under: `built:…`, or a path under `tests/`. */
export function frameByName(name: string): string {
  return name.startsWith('built:') ? BUILT_FRAMES[name] : read(name);
}

/** Every mouth's whole answer on one frame. JSON-safe: `undefined` members are dropped. */
export async function readEveryMouth(frame: string, tool: GoldenTool): Promise<Record<string, unknown>> {
  const raw = frame.split('\n');
  const spec = resolveComposerSpec(tool);
  const lines = withoutTrailingBlankRows(stripAnsi(frame).split('\n'));
  const extracted = extractComposerText(frame, tool);
  // The composer's own text is the body a send would look for; a fixed body stands in without one.
  const body = extracted.state === 'content' ? extracted.text : 'golden probe body';
  const box = tool === 'codex' ? findCodexInputBox(raw) : null;
  const liveRow = tool === 'codex' ? findCodexLiveComposerRow(raw) : -1;
  const status = detectSessionStatus(frame, tool);
  const region = normalizeFrame(frame, tool).liveRegion;
  const keys: string[] = [];
  const cleared = await clearComposer('golden-4837', tool, {
    capture: async () => frame,
    sendClear: async () => void keys.push('C-u'),
    sendClearPasteToken: async () => void keys.push('BSpace'),
    delay: async () => undefined,
  });
  const answers = {
    extractComposerText: extracted,
    extractLiveComposerText: extractLiveComposerText(frame, tool),
    readClearComposer: readClearComposer(frame, tool),
    findCodexInputBox: box,
    codexDialogBelow: box === null ? null : codexDialogBelow(raw, box.firstRow),
    findCodexLiveComposerRow: liveRow,
    readCodexComposerFrom: liveRow < 0 ? null : readCodexComposerFrom(raw, liveRow),
    clearComposer: { ...cleared, keys: keys.join(',') },
    readSubmitComposer: readSubmitComposer(frame, tool, spec.reader, lines, lines.slice(-VERIFY_WINDOW_LINES), body),
    classifyPasteLanded: classifyPasteLanded(frame, tool, body, spec),
    classifySubmitWithRule: classifySubmitWithRule(frame, tool, body, spec),
    codexComposerShowsWholeBody: tool === 'codex' ? codexComposerShowsWholeBody(frame, body, spec) : null,
    judgeEnterFallback: judgeEnterFallback(tool, frame, { NODE_ENV: 'test' }),
    detectSessionStatus: { status: status.status, reason: status.reason, hasActivePrompt: status.hasActivePrompt },
    composerRows: {
      anchor: region.anchor,
      startRow: region.startRow,
      composerEndRow: region.composerEndRow,
      composerAtBottom: region.composerAtBottom,
    },
  };
  return JSON.parse(JSON.stringify(answers)) as Record<string, unknown>;
}

export interface OldFormGolden {
  /** The develop commit whose `src/` gave these answers. */
  generatedFrom: string;
  script: string;
  frameCount: { codex: number; claude: number };
  mouths: string[];
  frames: Array<{ tool: GoldenTool; frame: string; answers: Record<string, unknown> }>;
}
