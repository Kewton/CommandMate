/**
 * Display code must not learn a tool by comparing its id (Issue #4703, K13 §3-1).
 *
 * ## The accident this stops
 *
 * K13 §2: how a tool's pane is laid out was written as `cliToolId === 'opencode'`
 * everywhere. That shape has no way to go red when a new tool arrives — it
 * silently takes the "not V1" default — which is exactly how opencode-v2 slipped
 * through every surface (#4703 / #4707). The display decisions now live in one
 * table (`src/config/terminal-surface-spec.ts`) with a column per tool, so the
 * only remaining risk is the accident: someone adds another
 * `cliToolId === 'some-tool'` to a component / hook / route instead of a column.
 *
 * ## What is checked
 *
 * Every tracked `.ts` / `.tsx` under `src/components`, `src/hooks` and `src/app`
 * is read. A line matching
 *
 *     (cliToolId | cliTool | activeCliTab | tool) (=== | !== | == | !=) '<a CLI_TOOL_IDS id>'
 *
 * — a comment line excluded — is counted per file. The count must equal
 * {@link ALLOWLIST}'s entry for that file (an absent entry means zero). A file
 * with no entry and a non-zero count is red too, so a NEW file with a comparison
 * fails as loudly as a count that grew.
 *
 * The allowlist is the sites that are NOT the display policy and are tracked by
 * their own Issues (K13 §3-1 #7-#17 etc.) or are V1-only by measurement. Sites
 * this Issue merged into the table (`disableAutoFollow` ×3, the roster's
 * subscription gate) are absent on purpose: a new one there is the regression.
 *
 * ## Out of scope
 *
 * This catches "a reference added by accident". A comparison assembled from
 * strings, an alias, or a variable named other than the four above is not chased
 * (the four are exactly the spellings K13 seeds). A comparison split across
 * lines is not counted, because the count is per line; that is stated so the
 * green is not read as broader than it is.
 *
 * ## Negative controls, run first
 *
 * The controls below are literal sources, not the repository: a real comparison
 * line is counted, a comment line carrying the same text is not, a non-id string
 * is not, and a synthetic file with a count the allowlist does not hold is
 * reported. The task's manual control (add a line to SessionTile, see red, revert)
 * is recorded in the commit body.
 *
 * @vitest-environment node
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CLI_TOOL_IDS } from '@/lib/cli-tools/types';

const REPO_ROOT = process.cwd();

/** The directories whose display code must not name a tool. */
const SCANNED_DIRS = ['src/components', 'src/hooks', 'src/app'] as const;

/** `<identifier> <op> '<tool id>'` — the shape K13 §2 is about. */
const TOOL_ID = CLI_TOOL_IDS.map((id) => id.replace(/[-]/g, '\\-')).join('|');
const COMPARISON = new RegExp(
  `\\b(?:cliToolId|cliTool|activeCliTab|tool)\\s*(?:===|!==|==|!=)\\s*'(?:${TOOL_ID})'`
);

/** A line that is a `//` or block-comment line (an identifier inside it is prose). */
function isCommentLine(line: string): boolean {
  const trimmed = line.trim();
  return (
    trimmed.startsWith('//') ||
    trimmed.startsWith('/*') ||
    trimmed.startsWith('*') ||
    trimmed.startsWith('*/')
  );
}

/** How many comparison lines a source has, comments excluded. */
export function countComparisons(source: string): number {
  return source
    .split('\n')
    .filter((line) => !isCommentLine(line) && COMPARISON.test(line)).length;
}

/**
 * The allowlist: file → how many comparison lines, and why.
 *
 * Each reason names the Issue that owns the site (K13 §3-1) or the measurement
 * that makes it V1-only. A new comparison in one of these files, or in any file
 * not listed, makes the count wrong and this guard red.
 */
export const ALLOWLIST: Readonly<Record<string, { count: number; reason: string }>> = {
  // --- routes / data: the branch is about what the TOOL'S API or session model
  //     does, not about how its pane is laid out (K13 §3-1 #7-#10, #16-#17). ---
  'src/app/api/worktrees/[id]/send/route.ts': {
    count: 4,
    reason: '#4709: opencode newConversation/resume + copilot model + command-code stream are per-tool API branches, not display',
  },
  'src/app/api/worktrees/[id]/send/send-request.ts': {
    count: 4,
    reason: '#4709: per-tool model validation and the model-name examples; API input, not the pane',
  },
  'src/app/api/worktrees/[id]/send/send-session-start.ts': {
    count: 4,
    reason: '#4709: per-tool model arg for a session start; API input, not the pane',
  },
  'src/app/api/worktrees/[id]/slash-commands/route.ts': {
    count: 7,
    reason: '#2944/#2945: v1 and v2 skills/commands are read from different places by measurement (K13 §3-1 #16-#17), not display',
  },
  'src/app/api/worktrees/[id]/prompt-response/frame-verification.ts': {
    count: 1,
    reason: '#4187: command-code answer verification reads a tool-specific frame; detection input, not the pane',
  },
  'src/app/api/hooks/permission-request/route.ts': {
    count: 2,
    reason: '#1757: antigravity puts the permission call id / subject in its own place; hook payload shape, not display',
  },
  // --- components: V1-only or feature-owned branches (K13 §3-1), kept for now. ---
  'src/components/new-task/NewTaskDialogParts.tsx': {
    count: 1,
    reason: 'copilot has a switch-model hint and the others launch; a copy decision, tracked separately',
  },
  'src/components/roles/role-display.ts': {
    count: 2,
    reason: 'K13 §3-1 #18: v1 and v2 each return their own role note by measurement (good example: both written)',
  },
  'src/components/worktree/AgentInstancesPane.tsx': {
    count: 1,
    reason: 'hasVibeLocal: vibe-local has a model/context editor only it uses; a roster form, not the terminal surface',
  },
  'src/components/worktree/MessageInput.tsx': {
    count: 2,
    reason: 'antigravity usage notice before launch + codex Enter behaviour; composer behaviour, not the frame surface',
  },
  'src/components/worktree/MobileTerminalTab.tsx': {
    count: 1,
    reason: '#4707-1: the v1 model-picker chord; the v2 chord (MODEL_KEYS_BY_TOOL) is deferred to the leader — a written-down site, not the surface table',
  },
  'src/components/worktree/OpencodeQuickKeys.tsx': {
    count: 1,
    reason: '#2983: v2 model keys need a picker/palette on screen before an Escape-led key; measured keyboard behaviour, not the surface table',
  },
  'src/components/worktree/OpencodeSessionControls.tsx': {
    count: 1,
    reason: '#4710: opencode fork/export controls need the v2 API measured first (feature, K13 §3-1 #12)',
  },
  'src/components/worktree/OpencodeSidebarNotice.tsx': {
    count: 1,
    reason: '#4710/#3296: v2 sidebar warning is switched off on purpose; width measurement first (feature, K13 §3-1 #13)',
  },
  'src/components/worktree/OpencodeTurnDiffPanel.tsx': {
    count: 1,
    reason: '#4710: v2 diff API not measured yet (feature, K13 §3-1 #14)',
  },
  'src/components/worktree/TerminalEscapeHatch.tsx': {
    count: 1,
    reason: 'K13 §3-1 (codex): codex has its own escape sequence; an input key, not the surface table',
  },
  'src/components/worktree/WorktreeDetailSubComponents.tsx': {
    count: 1,
    reason: 'claude-only status label (`formatAgentSourceLabel` family); a wording branch, not the surface table',
  },
  // --- hooks: V1-only or feature-owned (K13 §3-1). ---
  'src/hooks/useAntigravityUsageNotice.ts': {
    count: 1,
    reason: '#4438: the usage notice is antigravity-only; a one-tool notice, not the surface table',
  },
};

/** Every tracked scanned file. */
function scannedFiles(): string[] {
  const out = execFileSync('git', ['ls-files', '-z', '--', ...SCANNED_DIRS], {
    cwd: REPO_ROOT,
    encoding: 'utf-8',
  });
  return out
    .split('\0')
    .filter((f) => /\.(?:ts|tsx)$/.test(f))
    .filter((f) => fs.existsSync(path.join(REPO_ROOT, f)));
}

/**
 * The files whose comparison count disagrees with {@link ALLOWLIST}, as
 * `<file>: allowed <n>, found <m>` — the scan minus the allowlist, and any stale
 * allowlist entry whose file dropped to zero.
 */
export function countViolations(
  files: readonly { path: string; source: string }[],
  allow: Readonly<Record<string, { count: number }>> = ALLOWLIST
): string[] {
  const found = new Map<string, number>();
  for (const { path: file, source } of files) {
    const n = countComparisons(source);
    if (n > 0) found.set(file, n);
  }
  const violations: string[] = [];
  for (const [file, n] of found) {
    const allowed = allow[file]?.count ?? 0;
    if (n !== allowed) violations.push(`${file}: allowed ${allowed}, found ${n}`);
  }
  // A listed file that no longer has any comparison is a stale entry: the site
  // was removed and the allowlist should shrink with it (K13 "may only shrink").
  for (const [file, { count }] of Object.entries(allow)) {
    if (count > 0 && !found.has(file)) violations.push(`${file}: allowed ${count}, found 0 (stale entry)`);
  }
  return violations.sort();
}

describe('the comparison counter (negative controls, literal sources)', () => {
  it('counts one comparison line and ignores a comment that carries the same text', () => {
    expect(countComparisons("const x = cliToolId === 'opencode';")).toBe(1);
    // The exact text, as a line comment and as a JSDoc line: not counted.
    expect(countComparisons("  // was cliToolId === 'opencode' before")).toBe(0);
    expect(countComparisons("   * e.g. cliToolId === 'opencode' in the header")).toBe(0);
  });

  it('does not count a different identifier, a different string, or a non-id', () => {
    expect(countComparisons("const x = other === 'opencode';")).toBe(0);
    expect(countComparisons("const x = cliToolId === 'not-a-tool';")).toBe(0);
    expect(countComparisons("const x = cliToolId === someVar;")).toBe(0);
  });

  it('counts `!=`, `==`, `!==` as well as `===`', () => {
    expect(countComparisons("if (cliTool !== 'copilot') {")).toBe(1);
    expect(countComparisons("if (tool == 'codex') {")).toBe(1);
    expect(countComparisons("if (activeCliTab != 'gemini') {")).toBe(1);
  });

  it('reports a file whose count grew, and an unlisted file that has one', () => {
    const files = [
      { path: 'src/hooks/a.ts', source: "const d = cliToolId === 'opencode';\nconst e = cliToolId === 'copilot';" },
      { path: 'src/new/file.ts', source: "const f = cliToolId === 'opencode-v2';" },
    ];
    const violations = countViolations(files, { 'src/hooks/a.ts': { count: 1 } });
    expect(violations).toEqual([
      'src/hooks/a.ts: allowed 1, found 2',
      'src/new/file.ts: allowed 0, found 1',
    ]);
  });

  it('reports a stale entry whose file no longer compares anything', () => {
    expect(countViolations([{ path: 'src/x.ts', source: 'export const y = 1;' }], { 'src/x.ts': { count: 2 } })).toEqual([
      'src/x.ts: allowed 2, found 0 (stale entry)',
    ]);
  });
});

describe('no display code learns a tool by comparing its id (#4703, K13 §3-1)', () => {
  const files = scannedFiles().map((file) => ({
    path: file,
    source: fs.readFileSync(path.join(REPO_ROOT, file), 'utf-8'),
  }));

  it('reads the scanned directories at all (guards against a broken glob)', () => {
    expect(files.length).toBeGreaterThan(50);
    // Positive control against the real tree: at least one allowlisted file is
    // genuinely found, so a green below is not "the scan read nothing".
    expect(files.some((f) => countComparisons(f.source) > 0)).toBe(true);
  });

  it('every file matches its allowlisted count (a new comparison goes red)', () => {
    expect(countViolations(files)).toEqual([]);
  });

  it('lists exactly the allowlisted files as the ones that compare a tool id', () => {
    const comparing = files.filter((f) => countComparisons(f.source) > 0).map((f) => f.path).sort();
    expect(comparing).toEqual(Object.keys(ALLOWLIST).sort());
  });

  it('the sites merged into the surface table are NOT in the allowlist', () => {
    for (const merged of [
      'src/components/sessions/SessionTile.tsx',
      'src/components/worktree/TerminalSplitPaneContent.tsx',
      'src/hooks/useWorktreeDetailController.ts',
    ]) {
      expect(ALLOWLIST[merged], merged).toBeUndefined();
    }
  });
});
