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
 * The judge is the one T-G2 shares (`tests/unit/lib/send-outcome/route-post-site-judge.ts`, PR2): its
 * rule 3 (the field's value is `newSendOperationKey()` itself, no spread after it) is read only once
 * 1 and 2 hold, so the reasons below are the ones they were; the three screen rows satisfy 3 too. The
 * repository is read once for this file, and only files whose text names a segment are parsed
 * (PR2, design §8: it was read four times, every file parsed, near the 5-second limit under load).
 *
 * Out of range, as K1's: a URL built by concatenation or returned by a helper is not seen, nor one
 * whose segment is written with escapes.
 *
 * @vitest-environment node
 */

import { describe, expect, it } from 'vitest';
import {
  routePostSiteNodesIn,
  type RoutePostSite,
  type RoutePostSiteNode,
} from '../lib/send-outcome/send-post-sites-k1';
import { judgeKey, scanRouteSitesOnce } from '../lib/send-outcome/route-post-site-judge';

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

/**
 * Not entries of our three routes: POSTs to another server whose URL ends in the same name, which the
 * scanner reads the same. Named here, not left out of the scan, so a new one is a decision, and one
 * that is gone is red too.
 */
const OTHER_SERVER_SITES: readonly EntryRow[] = [
  {
    file: 'src/lib/hooks/sources/opencode-v2/client.ts', fn: 'interruptOpencodeV2Session', callee: 'requestOpencodeV2', route: 'interrupt', carriesKey: false,
    why: 'OpenCode V2\'s own server, `/api/session/{id}/interrupt` (#4704): it takes no operation key',
  },
];

function keyOf(site: Pick<RoutePostSite, 'file' | 'fn' | 'callee' | 'route'>): string {
  return `${site.file}#${site.fn} ${site.callee}(…/${site.route})`;
}

function compare(found: readonly RoutePostSite[]): { unlisted: string[]; missing: string[] } {
  const allowed = new Set([...ENTRY_TABLE, ...OTHER_SERVER_SITES].map(keyOf));
  const seen = new Set(found.map(keyOf));
  return {
    unlisted: [...seen].filter((key) => !allowed.has(key)),
    missing: [...allowed].filter((key) => !seen.has(key)),
  };
}

function sitesIn(file: string, text: string): RoutePostSiteNode[] {
  return routePostSiteNodesIn(file, text, KEY_ROUTES);
}

/** The repository's sites, read once for this file (only files that name a segment are parsed). */
function repositorySites(): RoutePostSiteNode[] {
  return scanRouteSitesOnce(REPO_ROOT, KEY_ROUTES);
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
