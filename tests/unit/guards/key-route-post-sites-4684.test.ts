/**
 * Issue #4684 PR1 I6 (design v2 §5, T-G1): every place in `src` and `scripts` that POSTs
 * `/api/worktrees/:id/direct-input`, `/special-keys` or `/interrupt` is on the entry table, read off
 * the syntax with K1's scanner (`tests/unit/lib/send-outcome/send-post-sites-k1.ts`, the route's
 * name as an argument, Q6). A row that carries the key satisfies both:
 *
 *  1. the request's `body: JSON.stringify(x)` — `x` an object literal in the function (or a `const`
 *     holding one) — has its own `operationKey` field (one in a ternary or a conditional spread does
 *     not count: E1, a key in one branch only);
 *  2. the innermost function around the URL literal (`isFunctionLike`, a nameless arrow included —
 *     not the name the site is given by: E3) calls `newSendOperationKey()` itself, so each call of
 *     the sending function (one press) makes a new key.
 *
 * Red before the fix: the repository's three screen rows carry no key yet. Green before the fix:
 * the site set (the table's four rows) and the judge's controls (a)〜(g), on texts held in memory
 * (no file is written). A table for the B1 port (#4664 PR-1) to take over once it lands.
 *
 * Out of range, as K1's: a URL built by concatenation or returned by a helper is not seen.
 *
 * @vitest-environment node
 */

import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import {
  isFunctionLike,
  routePostSiteNodesIn,
  scannedFiles,
  type RoutePostSite,
  type RoutePostSiteNode,
} from '../lib/send-outcome/send-post-sites-k1';

const REPO_ROOT = process.cwd();
const KEY_ROUTES = ['direct-input', 'special-keys', 'interrupt'] as const;

interface EntryRow {
  file: string;
  fn: string;
  callee: string;
  route: (typeof KEY_ROUTES)[number];
  /** Whether the request carries `operationKey` (§5). */
  carriesKey: boolean;
  why: string;
}

/** §5's table: the POST sites of the three routes (the CLI's carries none, I3). */
const ENTRY_TABLE: readonly EntryRow[] = [
  {
    file: 'src/hooks/useDirectInput.ts', fn: 'run', callee: 'fetchForHandoffPage', route: 'direct-input', carriesKey: true,
    why: 'DirectInputBar (PC) and MobileDirectInputKeyboard (phone): one key per run()',
  },
  {
    file: 'src/hooks/useSpecialKeys.ts', fn: 'useSpecialKeys', callee: 'fetchForHandoffPage', route: 'special-keys', carriesKey: true,
    why: 'the 11 button sites (PromptAnswerKeys, NavigationButtons, …): one key per call of the returned function',
  },
  {
    file: 'src/components/worktree/InterruptButton.tsx', fn: '<module>', callee: 'fetchForHandoffPage', route: 'interrupt', carriesKey: true,
    why: 'MessageInput\'s stop button: one key per handleInterrupt',
  },
  {
    file: 'src/cli/commands/interrupt.ts', fn: 'createInterruptCommand', callee: 'client.post', route: 'interrupt', carriesKey: false,
    why: 'the CLI: Node\'s fetch does not resend; its key is #4466 PR3\'s (I3)',
  },
];

function keyOf(site: Pick<RoutePostSite, 'file' | 'fn' | 'callee' | 'route'>): string {
  return `${site.file}#${site.fn} ${site.callee}(…/${site.route})`;
}

function compare(found: readonly RoutePostSite[]): { unlisted: string[]; missing: string[] } {
  const allowed = new Set(ENTRY_TABLE.map(keyOf));
  const seen = new Set(found.map(keyOf));
  return {
    unlisted: [...seen].filter((key) => !allowed.has(key)),
    missing: [...allowed].filter((key) => !seen.has(key)),
  };
}

function innermostFunction(node: ts.Node): ts.Node | undefined {
  for (let current = node.parent; current; current = current.parent) {
    if (isFunctionLike(current)) return current;
  }
  return undefined;
}

function propertyNamed(literal: ts.ObjectLiteralExpression, name: string): ts.ObjectLiteralElementLike | undefined {
  return literal.properties.find((property) =>
    (ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property))
    && ts.isIdentifier(property.name) && property.name.text === name);
}

/** The object literal `x` of `body: JSON.stringify(x)` in the request's options, or why there is none. */
function requestBodyLiteral(found: RoutePostSiteNode): ts.ObjectLiteralExpression | string {
  const call = found.literal.parent;
  if (!call || !ts.isCallExpression(call)) return 'the URL is not a call\'s argument';
  const at = call.arguments.findIndex((arg) => arg === found.literal);
  const options = call.arguments[at + 1];
  if (!options || !ts.isObjectLiteralExpression(options)) return 'no options object after the URL';
  const body = propertyNamed(options, 'body');
  if (!body || !ts.isPropertyAssignment(body)) return 'no body field';
  const stringify = body.initializer;
  if (!ts.isCallExpression(stringify) || stringify.expression.getText(found.source) !== 'JSON.stringify') {
    return 'body is not JSON.stringify(…)';
  }
  const arg = stringify.arguments[0];
  if (arg && ts.isObjectLiteralExpression(arg)) return arg;
  if (arg && ts.isIdentifier(arg)) {
    const range = innermostFunction(found.literal);
    let held: ts.Expression | undefined;
    const visit = (node: ts.Node): void => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === arg.text) held = node.initializer;
      ts.forEachChild(node, visit);
    };
    if (range) visit(range);
    if (held && ts.isObjectLiteralExpression(held)) return held;
    return `${arg.text} is not an object literal`;
  }
  return 'body is not an object literal';
}

/** Whether the site's request carries a new key per call (§5's 1 and 2); the reason when it does not. */
function judgeKey(found: RoutePostSiteNode): { carries: boolean; reason: string } {
  const literal = requestBodyLiteral(found);
  if (typeof literal === 'string') return { carries: false, reason: literal };
  if (!propertyNamed(literal, 'operationKey')) return { carries: false, reason: 'the body literal has no operationKey field' };
  const range = innermostFunction(found.literal);
  if (!range) return { carries: false, reason: 'the URL is in no function' };
  let made = false;
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && node.expression.getText(found.source) === 'newSendOperationKey'
      && innermostFunction(node) === range) made = true;
    ts.forEachChild(node, visit);
  };
  visit(range);
  if (!made) return { carries: false, reason: 'newSendOperationKey() is not called in the sending function' };
  return { carries: true, reason: '' };
}

function sitesIn(file: string, text: string): RoutePostSiteNode[] {
  return routePostSiteNodesIn(file, text, KEY_ROUTES);
}

function repositorySites(): RoutePostSiteNode[] {
  return scannedFiles(REPO_ROOT).flatMap(({ file, text }) => sitesIn(file, text));
}

/** The judge of the only site in a text held in memory. */
function judgeText(file: string, text: string): { carries: boolean; reason: string } {
  const found = sitesIn(file, text);
  expect(found).toHaveLength(1);
  return judgeKey(found[0]);
}

// The shapes the fix gives the three entries (§5, E1), and their broken variants (held in memory).
const SK_FIXED = [
  'export function useSpecialKeys(worktreeId: string, cliToolId: string, instanceId?: string) {',
  '  return useCallback((keys: string[]) => {',
  '    const body = {',
  '      cliToolId, keys,',
  '      ...(instanceId && instanceId !== cliToolId ? { instanceId } : {}),',
  '      operationKey: newSendOperationKey(),',
  '    };',
  '    fetchForHandoffPage(owner, `/api/worktrees/${encodeURIComponent(worktreeId)}/special-keys`, {',
  "      method: 'POST', body: JSON.stringify(body),",
  '    });',
  '  }, [worktreeId, cliToolId, instanceId]);',
  '}',
].join('\n');

const IR_FIXED = [
  'export const InterruptButton = memo(function InterruptButton({ worktreeId, cliToolId, instanceId }: P) {',
  '  const handleInterrupt = useCallback(async () => {',
  '    const body = {',
  '      cliToolId,',
  '      ...(instanceId && instanceId !== cliToolId ? { instanceId } : {}),',
  '      operationKey: newSendOperationKey(),',
  '    };',
  "    await fetchForHandoffPage(owner, `/api/worktrees/${worktreeId}/interrupt`, { method: 'POST', body: JSON.stringify(body) });",
  '  }, [worktreeId, cliToolId, instanceId]);',
  '  return null;',
  '});',
].join('\n');

describe('[#4684 I6] T-G1: the judge, on texts held in memory (negative controls first)', () => {
  it('(control) the fixed shapes carry a key: useSpecialKeys and InterruptButton', () => {
    expect(judgeText('src/hooks/useSpecialKeys.ts', SK_FIXED)).toEqual({ carries: true, reason: '' });
    expect(judgeText('src/components/worktree/InterruptButton.tsx', IR_FIXED)).toEqual({ carries: true, reason: '' });
  });

  it('(a) a new /special-keys fetch with no key is an unlisted site and carries none', () => {
    const text = "export async function poke(id: string) { return fetch(`/api/worktrees/${id}/special-keys`, { method: 'POST', body: JSON.stringify({ cliToolId: 'claude', keys: ['Enter'] }) }); }";
    const found = sitesIn('src/lib/poke.ts', text);

    expect(compare(found.map((f) => f.site)).unlisted).toEqual(['src/lib/poke.ts#poke fetch(…/special-keys)']);
    expect(judgeKey(found[0])).toEqual({ carries: false, reason: 'the body literal has no operationKey field' });
  });

  it('(b) a new site with a key is still red as a row the table does not have', () => {
    const text = "export function poke(id: string) { return fetch(`/api/worktrees/${id}/interrupt`, { method: 'POST', body: JSON.stringify({ cliToolId: 'claude', operationKey: newSendOperationKey() }) }); }";
    const found = sitesIn('src/lib/poke.ts', text);

    expect(judgeKey(found[0])).toEqual({ carries: true, reason: '' });
    expect(compare(found.map((f) => f.site)).unlisted).toEqual(['src/lib/poke.ts#poke fetch(…/interrupt)']);
  });

  it('(d) a comment, a JSDoc and a log name are not sites; another route is not either', () => {
    const text = [
      '/** POST `/api/worktrees/:id/interrupt` */',
      "// fetch('/api/worktrees/x/special-keys')",
      "const logger = createLogger('api/interrupt');",
      "const other = createLogger('api/direct-input');",
      'export const a = () => fetch(`/api/worktrees/${"x"}/clear-composer`);',
      'export const b = () => fetch(`/api/worktrees/${"x"}/special-keys-later`);',
    ].join('\n');

    expect(sitesIn('src/lib/quiet.ts', text)).toEqual([]);
  });

  it('(e) useSpecialKeys making the key in the hook body (outside useCallback) is red', () => {
    const text = SK_FIXED
      .replace('  return useCallback((keys: string[]) => {', '  const made = newSendOperationKey();\n  return useCallback((keys: string[]) => {')
      .replace('operationKey: newSendOperationKey(),', 'operationKey: made,');

    expect(judgeText('src/hooks/useSpecialKeys.ts', text)).toEqual({
      carries: false, reason: 'newSendOperationKey() is not called in the sending function',
    });
  });

  it('(f) InterruptButton making the key outside handleInterrupt is red', () => {
    const text = IR_FIXED
      .replace('  const handleInterrupt = useCallback(async () => {', '  const made = newSendOperationKey();\n  const handleInterrupt = useCallback(async () => {')
      .replace('operationKey: newSendOperationKey(),', 'operationKey: made,');

    expect(judgeText('src/components/worktree/InterruptButton.tsx', text)).toEqual({
      carries: false, reason: 'newSendOperationKey() is not called in the sending function',
    });
  });

  it('(g) the body as today\'s two-form ternary, with the key in one branch only, is red', () => {
    const text = SK_FIXED.replace(
      /const body = \{[\s\S]*?\n {4}\};/,
      'const body = instanceId && instanceId !== cliToolId\n      ? { cliToolId, keys, instanceId, operationKey: newSendOperationKey() }\n      : { cliToolId, keys };',
    );

    expect(text).toContain('? { cliToolId, keys, instanceId, operationKey');
    expect(judgeText('src/hooks/useSpecialKeys.ts', text)).toEqual({ carries: false, reason: 'body is not an object literal' });
  });

  it('(g) a key only in a conditional spread is red too', () => {
    const text = SK_FIXED.replace(
      'operationKey: newSendOperationKey(),',
      '...(instanceId ? { operationKey: newSendOperationKey() } : {}),',
    );

    expect(judgeText('src/hooks/useSpecialKeys.ts', text)).toEqual({ carries: false, reason: 'the body literal has no operationKey field' });
  });
});

describe('[#4684 I6] T-G1: the repository', () => {
  it('(c) the sites found are exactly the entry table\'s four rows', () => {
    expect(compare(repositorySites().map((found) => found.site))).toEqual({ unlisted: [], missing: [] });
  });

  it.each(ENTRY_TABLE.filter((row) => row.carriesKey).map((row) => [keyOf(row), row] as const))(
    '%s carries a new operationKey per call (§5 1・2)',
    (key) => {
      const found = repositorySites().filter((site) => keyOf(site.site) === key);
      expect(found).toHaveLength(1);
      expect(judgeKey(found[0])).toEqual({ carries: true, reason: '' });
    },
  );
});
