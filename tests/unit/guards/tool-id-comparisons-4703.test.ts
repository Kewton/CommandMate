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
 * ## Read as SYNTAX, not as a line (review P2-1)
 *
 * The first cut counted a physical line matching
 * `(cliToolId|cliTool|activeCliTab|tool) … '<id>'`. The review measured how a
 * normal implementation walks past it: an alias (`const t = inst.cliTool;
 * t === 'opencode-v2'`), the id on the right (`'opencode-v2' === cliToolId`), a
 * double quote, a comparison wrapped across lines, a `switch` case, and
 * `['opencode', 'opencode-v2'].includes(cliToolId)`. So this counts the parsed
 * TREE instead — `typescript`'s `createSourceFile` — where none of those is
 * special:
 *
 *  - a `===` / `!==` / `==` / `!=` with a `CLI_TOOL_IDS` string literal on EITHER
 *    side, whatever the other side is called;
 *  - a `case '<id>':` label;
 *  - `.includes(…)` / `.has(…)` on an array literal (or `new Set([...])`) whose
 *    every element is a tool id.
 *
 * Comments are not syntax, so an identifier inside prose is never counted.
 *
 * ## Counted per SCOPE, with a reason (review P2-1 / P3-1)
 *
 * A file total cannot tell "one allowed branch" from "the allowed branch removed
 * and a new one added" — the two are the same number. So the count is per
 * enclosing function / declaration (or `<module>` at the top), and the allowlist
 * is `file → [{ scope, count, reason }]`. A reason names the Issue that owns the
 * site (K13 §3-1) OR the separate feature it belongs to; P3-1 corrected the two
 * reasons that named the wrong thing (`slash-commands` also loads command-code /
 * copilot / gemini data, not only v1/v2 skills; `WorktreeDetailSubComponents` is
 * the legacy status fallback, not a wording branch).
 *
 * ## Out of scope
 *
 * This catches "a reference added by accident". A comparison assembled from
 * strings at runtime, or one deliberately hidden in an alias chain, is not
 * chased — the guard says so rather than implying it sees everything.
 *
 * ## Negative controls, run first
 *
 * The literal-source controls below exercise the counter directly (no file is
 * touched): every one of the seven shapes the review named is counted, and a
 * comparison added OUTSIDE an allowlisted function in an allowlisted file is
 * reported even though the file's total is unchanged. The task's manual control
 * (add each shape to the real tree, see red, revert) is recorded in the commit
 * body.
 *
 * @vitest-environment node
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import * as ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { CLI_TOOL_IDS } from '@/lib/cli-tools/types';

const REPO_ROOT = process.cwd();

/** The directories whose display code must not name a tool. */
const SCANNED_DIRS = ['src/components', 'src/hooks', 'src/app'] as const;

/** The scope name used for a comparison at a file's top level. */
const MODULE_SCOPE = '<module>';

const TOOL_IDS = new Set<string>(CLI_TOOL_IDS);

/** A string literal or a template literal with no substitution. */
function literalText(node: ts.Node): string | null {
  if (ts.isStringLiteral(node)) return node.text;
  if (ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  return null;
}

/** True when `node` is a string literal naming one of the declared tools. */
function isToolIdLiteral(node: ts.Node): boolean {
  const text = literalText(node);
  return text !== null && TOOL_IDS.has(text);
}

/** `===`, `!==`, `==`, `!=`. */
function isComparisonOperator(kind: ts.SyntaxKind): boolean {
  return (
    kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
    kind === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
    kind === ts.SyntaxKind.EqualsEqualsToken ||
    kind === ts.SyntaxKind.ExclamationEqualsToken
  );
}

/** True for an array literal (or `new Set([...])`) whose every element is a tool id. */
function isToolIdCollection(node: ts.Node): boolean {
  let array: ts.ArrayLiteralExpression | null = null;
  if (ts.isArrayLiteralExpression(node)) {
    array = node;
  } else if (
    ts.isNewExpression(node) &&
    node.expression.getText() === 'Set' &&
    node.arguments?.length === 1 &&
    ts.isArrayLiteralExpression(node.arguments[0])
  ) {
    array = node.arguments[0];
  }
  if (array === null || array.elements.length === 0) return false;
  return array.elements.every((element) => isToolIdLiteral(element));
}

/** True when `fn` is an arrow / function expression. */
function isFunctionExpression(node: ts.Node | undefined): node is ts.ArrowFunction | ts.FunctionExpression {
  return node !== undefined && (ts.isArrowFunction(node) || ts.isFunctionExpression(node));
}

/**
 * The name of the function / declaration enclosing `node`, or {@link MODULE_SCOPE}.
 *
 * Climbing past the wrappers an implementation actually uses — `memo(...)`,
 * `useCallback(...)`, `someFn(function () {…})` — so a comparison inside a
 * memoised component is counted to that component, not to the wrapper.
 */
function enclosingScope(node: ts.Node): string {
  let current: ts.Node | undefined = node;
  while (current !== undefined) {
    if (ts.isFunctionDeclaration(current) && current.name) return current.name.text;
    if (ts.isFunctionExpression(current) && current.name) return current.name.text;
    if (ts.isVariableDeclaration(current) && ts.isIdentifier(current.name) && current.initializer) {
      if (isFunctionExpression(current.initializer)) return current.name.text;
      if (
        ts.isCallExpression(current.initializer) &&
        current.initializer.arguments.some((argument) => isFunctionExpression(argument))
      ) {
        return current.name.text;
      }
    }
    if (ts.isMethodDeclaration(current) && current.name && ts.isIdentifier(current.name)) {
      return current.name.text;
    }
    if (ts.isPropertyAssignment(current)) {
      const name = current.name;
      if ((ts.isIdentifier(name) || ts.isStringLiteral(name)) && isFunctionExpression(current.initializer)) {
        return name.text;
      }
    }
    if (ts.isClassDeclaration(current) && current.name) return current.name.text;
    current = current.parent;
  }
  return MODULE_SCOPE;
}

/** The scope of every comparison / case / collection membership in `source`. */
export function countByScope(source: string, fileName = 'source.ts'): Map<string, number> {
  const scriptKind = fileName.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, scriptKind);
  const counts = new Map<string, number>();
  const bump = (scope: string): void => {
    counts.set(scope, (counts.get(scope) ?? 0) + 1);
  };

  const visit = (node: ts.Node): void => {
    if (ts.isBinaryExpression(node) && isComparisonOperator(node.operatorToken.kind)) {
      if (isToolIdLiteral(node.left) || isToolIdLiteral(node.right)) bump(enclosingScope(node));
    }
    if (ts.isCaseClause(node) && isToolIdLiteral(node.expression)) {
      bump(enclosingScope(node));
    }
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const method = node.expression.name.text;
      if ((method === 'includes' || method === 'has') && isToolIdCollection(node.expression.expression)) {
        bump(enclosingScope(node));
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(file);
  return counts;
}

/** How many tool-id comparisons a source has in total, comments excluded. */
export function countComparisons(source: string, fileName = 'source.ts'): number {
  let total = 0;
  for (const count of countByScope(source, fileName).values()) total += count;
  return total;
}

/** One allowlisted site: which function, how many, and why. */
export interface AllowedScope {
  scope: string;
  count: number;
  reason: string;
}

/**
 * The allowlist: file → the functions that name a tool, and why.
 *
 * Each `reason` names the Issue that owns the site (K13 §3-1) or the separate,
 * non-display feature it belongs to. A new comparison in one of these scopes, a
 * new scope in one of these files, or a new file, makes the count wrong and this
 * guard red. The display-policy sites this Issue merged into the surface table
 * (`disableAutoFollow` ×3, the roster's subscription gate) and #4707-1's phone
 * model button are absent on purpose: a new one there is the regression.
 */
export const ALLOWLIST: Readonly<Record<string, readonly AllowedScope[]>> = {
  // --- routes / data: the branch is about what the TOOL'S API or session model
  //     does, not about how its pane is laid out (K13 §3-1). ---
  'src/app/api/hooks/permission-request/route.ts': [
    { scope: 'POST', count: 2, reason: '#1757: antigravity puts the permission call id / subject in its own place; hook payload shape, not display' },
  ],
  'src/app/api/worktrees/[id]/prompt-response/frame-verification.ts': [
    { scope: 'captureFrame', count: 1, reason: '#4187: command-code answer verification reads a tool-specific frame; detection input, not the pane' },
  ],
  'src/app/api/worktrees/[id]/prompt-response/request-validation.ts': [
    { scope: 'planReviewActionError', count: 1, reason: '#4063: the plan-review respond agent is command-code only; API input validation, not display' },
  ],
  'src/app/api/worktrees/[id]/send/route.ts': [
    { scope: 'handleSend', count: 4, reason: '#4709: opencode newConversation/resume + copilot model + command-code stream are per-tool API branches, not display' },
  ],
  'src/app/api/worktrees/[id]/send/send-request.ts': [
    { scope: 'validateSendModel', count: 6, reason: '#4709: per-tool model validation and the model-name examples; API input, not the pane' },
  ],
  'src/app/api/worktrees/[id]/send/send-session-start.ts': [
    { scope: 'refuseModelOnRunningSession', count: 2, reason: '#4709: per-tool model refusal for a running session; API input, not the pane' },
    { scope: 'startSessionForSend', count: 2, reason: '#4709: per-tool model arg for a session start; API input, not the pane' },
  ],
  'src/app/api/worktrees/[id]/slash-commands/route.ts': [
    { scope: 'GET', count: 7, reason: '#2944/#2945/#2322: per-tool skill roots (v1, v2, command-code) and builtin groups (copilot, gemini) read from different places by measurement; data, not display' },
  ],
  // --- components: V1-only or feature-owned branches (K13 §3-1), kept for now. ---
  'src/components/new-task/NewTaskDialogParts.tsx': [
    { scope: 'ModelField', count: 1, reason: 'copilot has a switch-model hint and the others launch; a copy decision, tracked separately' },
  ],
  'src/components/review/ReportTab.tsx': [
    { scope: 'ReportTab', count: 1, reason: '#4712: the review report selects a tool-specific transcript; feature branch, not the terminal surface (K13 §3-1 #11)' },
  ],
  'src/components/roles/role-display.ts': [
    { scope: 'roleToolNoteKeys', count: 2, reason: 'K13 §3-1 #18: v1 and v2 each return their own role note by measurement (good example: both written)' },
  ],
  'src/components/worktree/AgentInstancesPane.tsx': [
    { scope: 'hasVibeLocal', count: 1, reason: 'vibe-local has a model/context editor only it uses; a roster form, not the terminal surface' },
  ],
  'src/components/worktree/LogViewer.tsx': [
    { scope: 'LogViewer', count: 4, reason: 'the log viewer names each tool to label its log source; a viewer label, not the terminal surface' },
  ],
  'src/components/worktree/MessageInput.tsx': [
    { scope: 'MessageInput', count: 1, reason: '#4438: the antigravity usage notice before launch; a composer notice, not the frame surface' },
    { scope: 'handleMessageChange', count: 1, reason: '#799: codex surfaces skills with a `$` trigger; composer input behaviour, not the frame surface' },
  ],
  'src/components/worktree/OpencodeQuickKeys.tsx': [
    { scope: 'offersModelKeys', count: 1, reason: '#2983/#4707-1: v2 draws the card\'s model keys only while a picker/palette is on screen; measured keyboard behaviour, not the surface table' },
  ],
  'src/components/worktree/OpencodeSessionControls.tsx': [
    { scope: 'OpencodeSessionControls', count: 1, reason: '#4710: opencode fork/export controls need the v2 API measured first (feature, K13 §3-1 #12)' },
  ],
  'src/components/worktree/OpencodeSidebarNotice.tsx': [
    { scope: 'hasOpenCodeSidebarObstruction', count: 1, reason: '#4710/#3296: v2 sidebar warning is switched off on purpose; width measurement first (feature, K13 §3-1 #13)' },
  ],
  'src/components/worktree/OpencodeTurnDiffPanel.tsx': [
    { scope: 'OpencodeTurnDiffPanel', count: 1, reason: '#4710: v2 diff API not measured yet (feature, K13 §3-1 #14)' },
  ],
  'src/components/worktree/SlashCommandList.tsx': [
    { scope: 'SlashCommandList', count: 1, reason: '#799: the palette gates codex-only skill rows; a command-list filter, not the terminal surface' },
  ],
  'src/components/worktree/TerminalEscapeHatch.tsx': [
    { scope: 'TerminalEscapeHatch', count: 1, reason: 'K13 §3-1 (codex): codex has its own escape sequence; an input key, not the surface table' },
  ],
  'src/components/worktree/WorktreeDetailSubComponents.tsx': [
    { scope: 'deriveWorktreeStatus', count: 1, reason: 'the legacy worktree status fallback is claude-only; a status read, not a wording or surface branch' },
  ],
  // --- hooks: V1-only or feature-owned (K13 §3-1). ---
  'src/hooks/useAntigravityUsageNotice.ts': [
    { scope: 'shouldShow', count: 1, reason: '#4438: the usage notice is antigravity-only; a one-tool notice, not the surface table' },
  ],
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
 * The (file, scope) cells whose count disagrees with {@link ALLOWLIST}, as
 * `<file> [<scope>]: allowed <n>, found <m>` — the scan minus the allowlist, and
 * any stale allowlist entry whose scope dropped to zero.
 */
export function countViolations(
  files: readonly { path: string; source: string }[],
  allow: Readonly<Record<string, readonly AllowedScope[]>> = ALLOWLIST
): string[] {
  const violations: string[] = [];
  const allowedByFile = new Map<string, Map<string, number>>();
  for (const [file, scopes] of Object.entries(allow)) {
    allowedByFile.set(file, new Map(scopes.map((entry) => [entry.scope, entry.count])));
  }

  for (const { path: file, source } of files) {
    const actual = countByScope(source, file);
    const allowed = allowedByFile.get(file) ?? new Map<string, number>();
    // Every scope that actually has a comparison.
    for (const [scope, found] of actual) {
      const want = allowed.get(scope) ?? 0;
      if (found !== want) violations.push(`${file} [${scope}]: allowed ${want}, found ${found}`);
    }
    // Every allowed scope the source no longer holds (or holds less).
    for (const [scope, want] of allowed) {
      if (!actual.has(scope)) violations.push(`${file} [${scope}]: allowed ${want}, found 0 (stale entry)`);
    }
  }
  return violations.sort();
}

describe('the comparison counter (negative controls, literal sources)', () => {
  it('counts one comparison line and ignores a comment that carries the same text', () => {
    expect(countComparisons("const x = cliToolId === 'opencode';")).toBe(1);
    // The exact text, as a line comment and as a JSDoc line: not counted.
    expect(countComparisons("// was cliToolId === 'opencode' before")).toBe(0);
    expect(countComparisons("   * e.g. cliToolId === 'opencode' in the header")).toBe(0);
  });

  it('does not count a different string, or a non-id', () => {
    // Review P2-1: the identifier's NAME is no longer restricted — an alias
    // (`const t = inst.cliTool; t === 'opencode'`) must be caught, so a
    // differently named identifier holding a tool id IS counted. What stays
    // uncounted is a non-id string or a non-literal.
    expect(countComparisons("const x = cliToolId === 'not-a-tool';")).toBe(0);
    expect(countComparisons('const x = cliToolId === someVar;')).toBe(0);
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
    const violations = countViolations(files, {
      'src/hooks/a.ts': [{ scope: MODULE_SCOPE, count: 1, reason: 'test' }],
    });
    expect(violations).toEqual([
      `src/hooks/a.ts [${MODULE_SCOPE}]: allowed 1, found 2`,
      `src/new/file.ts [${MODULE_SCOPE}]: allowed 0, found 1`,
    ]);
  });

  it('reports a stale entry whose file no longer compares anything', () => {
    expect(
      countViolations([{ path: 'src/x.ts', source: 'export const y = 1;' }], {
        'src/x.ts': [{ scope: MODULE_SCOPE, count: 2, reason: 'test' }],
      })
    ).toEqual([`src/x.ts [${MODULE_SCOPE}]: allowed 2, found 0 (stale entry)`]);
  });
});

/**
 * The seven shapes the review measured walking past the first cut (review
 * P2-1). Each is asserted counted, so a future hand-written comparison in a
 * normal spelling goes red.
 */
describe('the AST counter reads the shapes a hand-written comparison takes (P2-1)', () => {
  it('counts an aliased comparison by its id side (`const t = inst.cliTool; t === …`)', () => {
    expect(countComparisons("const t = inst.cliTool;\nconst on = t === 'opencode-v2';")).toBe(1);
  });

  it('counts a comparison with the tool id on the RIGHT', () => {
    expect(countComparisons("const on = 'opencode-v2' === cliToolId;")).toBe(1);
  });

  it('counts a double-quoted tool id', () => {
    expect(countComparisons('const on = cliToolId === "opencode-v2";')).toBe(1);
  });

  it('counts a comparison wrapped across lines', () => {
    expect(countComparisons("const on =\n  cliToolId\n  ===\n  'opencode-v2';")).toBe(1);
  });

  it('counts a `switch` case tool id', () => {
    expect(countComparisons("switch (cliToolId) {\n  case 'opencode-v2':\n    return 1;\n}")).toBe(1);
  });

  it('counts an array-literal `.includes(…)` and a Set `.has(…)`', () => {
    expect(countComparisons("const on = ['opencode', 'opencode-v2'].includes(cliToolId);")).toBe(1);
    expect(countComparisons("const on = new Set(['opencode', 'opencode-v2']).has(cliToolId);")).toBe(1);
  });

  it('flags one comparison added OUTSIDE the allowed function in an allowlisted file', () => {
    const source = [
      'function allowed() {',
      "  return cliToolId === 'opencode';",
      '}',
      "const outside = cliToolId === 'opencode';",
    ].join('\n');
    const violations = countViolations([{ path: 'src/x.ts', source }], {
      'src/x.ts': [{ scope: 'allowed', count: 1, reason: 'test' }],
    });
    // The file's total is unchanged (2), but the new scope is reported.
    expect(countComparisons(source)).toBe(2);
    expect(violations).toEqual([`src/x.ts [${MODULE_SCOPE}]: allowed 0, found 1`]);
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
    expect(files.some((f) => countComparisons(f.source, f.path) > 0)).toBe(true);
  });

  it('every file matches its allowlisted count (a new comparison goes red)', () => {
    expect(countViolations(files)).toEqual([]);
  });

  it('lists exactly the allowlisted files as the ones that compare a tool id', () => {
    const comparing = files
      .filter((f) => countComparisons(f.source, f.path) > 0)
      .map((f) => f.path)
      .sort();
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
