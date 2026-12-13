/**
 * Issue #4684 PR2 I6 (design `design-4684-pr2-s16.md` v2 §5, T-G2): every place in `src` and `scripts`
 * that POSTs `/api/worktrees/:id/prompt-response` or `/respond` is on the entry table, read off the
 * syntax with K1's scanner (`tests/unit/lib/send-outcome/send-post-sites-k1.ts`, the routes' last
 * segments as an argument). The screen's rows carry a new `operationKey` per call — the judge
 * (`route-post-site-judge.ts`) holds the body literal to §5's rules 1・2・3:
 *
 *  1. `body: JSON.stringify(x)`, `x` an object literal with its own `operationKey` field;
 *  2. the innermost function around the URL literal calls `newSendOperationKey()` itself;
 *  3. that field's value is the call `newSendOperationKey()` and no spread follows it.
 *
 * The equality is taken over the table's rows marked `scanned: true` only (v2, P3-4): the strict
 * route's row and the builders' row explain what is out of range and are not compared.
 *
 * Red before the fix: the repository's five screen rows carry no key yet (one `it` per row). Green
 * before the fix: the site set (the table's seven scanned rows) and the judge's controls (a)〜(h), on
 * texts held in memory (no file is written).
 *
 * The repository is read once for this file, and only the files whose text names a segment are
 * parsed (the T-G1 slowness, design §8). Out of range, as K1's: a URL built by concatenation or
 * returned by a helper is not seen, nor one whose segment is written with escapes.
 *
 * @vitest-environment node
 */

import { describe, expect, it } from 'vitest';
import {
  routePostSiteNodesIn,
  type RoutePostSite,
  type RoutePostSiteNode,
} from '../lib/send-outcome/send-post-sites-k1';
import {
  judgeKey,
  KEY_SPREAD_AFTER,
  KEY_VALUE_NOT_NEW_CALL,
  scanRouteSitesOnce,
} from '../lib/send-outcome/route-post-site-judge';

const REPO_ROOT = process.cwd();
const ANSWER_ROUTES = ['prompt-response', 'respond'] as const;
type AnswerRoute = (typeof ANSWER_ROUTES)[number];

interface EntryRow {
  file: string;
  fn: string;
  callee: string;
  route: AnswerRoute | 'prompt-response/strict' | '(builders)';
  /** Whether the request carries `operationKey` (§5). */
  carriesKey: boolean;
  /** Whether the scan finds this row (the equality is taken over these only, P3-4). */
  scanned: boolean;
  why: string;
}

/** §5's table (names checked against the scan at c5bff9c6b / aa9f52907). */
const ENTRY_TABLE: readonly EntryRow[] = [
  {
    file: 'src/hooks/useWorktreeDetailController.ts', fn: 'useWorktreeDetailController', callee: 'fetchForHandoffPage',
    route: 'prompt-response', carriesKey: true, scanned: true,
    why: 'PC PromptPanel and the phone MobilePromptSheet with no decision id: one key per handlePromptRespond',
  },
  {
    file: 'src/components/worktree/TerminalSplitPaneContent.tsx', fn: '<module>', callee: 'fetchForHandoffPage',
    route: 'prompt-response', carriesKey: true, scanned: true,
    why: 'the split PromptPanel with no decision id: the one body both routes share',
  },
  {
    file: 'src/components/worktree/TerminalSplitPaneContent.tsx', fn: '<module>', callee: 'fetchForHandoffPage',
    route: 'respond', carriesKey: true, scanned: true,
    why: 'the split PromptPanel with a decision id: the one body both routes share',
  },
  {
    file: 'src/components/worktree/WorktreeDetailRefactored.tsx', fn: '<module>', callee: 'fetchForHandoffPage',
    route: 'respond', carriesKey: true, scanned: true,
    why: 'the phone MobilePromptSheet with a decision id: one key per handleMobilePromptRespond',
  },
  {
    file: 'src/components/worktree/PlanReviewControls.tsx', fn: 'PlanReviewControls', callee: 'fetchForHandoffPage',
    route: 'prompt-response', carriesKey: true, scanned: true,
    why: 'Command Code plan review (SelectionListKeys: split, detail, ChatSurface, SessionTile): one key per post()',
  },
  {
    file: 'src/cli/commands/respond.ts', fn: 'answerSolePendingDecision', callee: 'client.post',
    route: 'respond', carriesKey: false, scanned: true,
    why: 'the CLI: Node\'s fetch does not resend; its key is #4466 PR3\'s (I3)',
  },
  {
    file: 'src/cli/commands/respond.ts', fn: 'createRespondCommand', callee: 'client.post',
    route: 'prompt-response', carriesKey: false, scanned: true,
    why: 'the CLI (the same as above)',
  },
  {
    file: 'src/cli/commands/respond-strict.ts', fn: '(not scanned)', callee: 'client.post',
    route: 'prompt-response/strict', carriesKey: false, scanned: false,
    why: 'the CLI only; its own operationId already answers a duplicate (strict-respond.ts). Q4: out of PR2',
  },
  {
    file: '(builders)', fn: 'buildPromptResponseBody / buildDecisionRespondBody / buildPlanReviewRequestBody', callee: '—',
    route: '(builders)', carriesKey: false, scanned: false,
    why: 'a builder makes no key: the press\'s key is made in the sending function (rule 2)',
  },
];

const SCANNED_ROWS = ENTRY_TABLE.filter((row) => row.scanned);

function keyOf(site: Pick<RoutePostSite, 'file' | 'fn' | 'callee' | 'route'>): string {
  return `${site.file}#${site.fn} ${site.callee}(…/${site.route})`;
}

function compare(found: readonly RoutePostSite[]): { unlisted: string[]; missing: string[] } {
  const allowed = new Set(SCANNED_ROWS.map(keyOf));
  const seen = new Set(found.map(keyOf));
  return {
    unlisted: [...seen].filter((key) => !allowed.has(key)),
    missing: [...allowed].filter((key) => !seen.has(key)),
  };
}

function sitesIn(file: string, text: string): RoutePostSiteNode[] {
  return routePostSiteNodesIn(file, text, ANSWER_ROUTES);
}

/** The repository's sites, read once; only a file whose text names a segment is parsed. */
function repositorySites(): RoutePostSiteNode[] {
  return scanRouteSitesOnce(REPO_ROOT, ANSWER_ROUTES);
}

/** The judge of the only site in a text held in memory. */
function judgeText(file: string, text: string): { carries: boolean; reason: string } {
  const found = sitesIn(file, text);
  expect(found).toHaveLength(1);
  return judgeKey(found[0]);
}

// The shapes the fix gives the four entries (§5), and their broken variants (held in memory).
const CONTROLLER_FIXED = [
  'export function useWorktreeDetailController({ worktreeId }: P) {',
  '  const handlePromptRespond = useCallback(async (answer: string) => {',
  '    const requestBody = buildPromptResponseBody(answer, activeCliTab, data, instanceId);',
  '    const response = await fetchForHandoffPage(owner, `/api/worktrees/${worktreeId}/prompt-response`, {',
  "      method: 'POST',",
  "      headers: { 'Content-Type': 'application/json' },",
  '      body: JSON.stringify({ ...requestBody, operationKey: newSendOperationKey() }),',
  '    }, options);',
  '    return response;',
  '  }, [worktreeId]);',
  '  return { handlePromptRespond };',
  '}',
].join('\n');

const SPLIT_FIXED = [
  'export const TerminalSplitPaneContent = memo(function TerminalSplitPaneContent({ worktreeId }: P) {',
  '  const handlePromptRespond = useCallback(async (answer: string, decisionId?: string | null) => {',
  '    const requestBody = decisionId',
  '      ? buildDecisionRespondBody(decisionId, answer, cliToolId, resolvedInstanceId)',
  '      : buildPromptResponseBody(answer, cliToolId, data, resolvedInstanceId);',
  '    const response = await fetchForHandoffPage(',
  '      owner,',
  '      decisionId',
  '        ? `/api/worktrees/${worktreeId}/respond`',
  '        : `/api/worktrees/${worktreeId}/prompt-response`,',
  "      { method: 'POST', body: JSON.stringify({ ...requestBody, operationKey: newSendOperationKey() }) },",
  '      options,',
  '    );',
  '    return response;',
  '  }, [worktreeId]);',
  '  return null;',
  '});',
].join('\n');

const PLAN_REVIEW_FIXED = [
  'export function PlanReviewControls({ worktreeId, cliToolId, instanceId }: P) {',
  '  const post = useCallback(async (action: PlanReviewControlAction) => {',
  '    const response = await fetchForHandoffPage(',
  '      owner,',
  '      `/api/worktrees/${encodeURIComponent(worktreeId)}/prompt-response`,',
  '      {',
  "        method: 'POST',",
  '        body: JSON.stringify({ ...buildPlanReviewRequestBody(action, cliToolId, comment, instanceId), operationKey: newSendOperationKey() }),',
  '      },',
  '      options,',
  '    );',
  '    return response;',
  '  }, [worktreeId, cliToolId, comment, instanceId]);',
  '  return null;',
  '}',
].join('\n');

describe('[#4684 PR2 I6] T-G2: the judge, on texts held in memory (negative controls first)', () => {
  it('(control) the fixed shapes carry a key: the controller, the split (both routes) and PlanReviewControls', () => {
    expect(judgeText('src/hooks/useWorktreeDetailController.ts', CONTROLLER_FIXED)).toEqual({ carries: true, reason: '' });
    const split = sitesIn('src/components/worktree/TerminalSplitPaneContent.tsx', SPLIT_FIXED);
    expect(split.map((found) => found.site.route)).toEqual(['respond', 'prompt-response']);
    // One fetch, one body: neither route's literal is the call's argument on its own, so both are
    // judged by the one request the conditional URL is part of.
    expect(split.map((found) => found.site.fn)).toEqual(['<module>', '<module>']);
    expect(judgeText('src/components/worktree/PlanReviewControls.tsx', PLAN_REVIEW_FIXED)).toEqual({ carries: true, reason: '' });
  });

  it('(a) a new /respond fetch with no key is an unlisted site and carries none', () => {
    const text = "export async function answerIt(id: string) { return fetch(`/api/worktrees/${id}/respond`, { method: 'POST', body: JSON.stringify({ decisionId: 'per_1', answer: '1' }) }); }";
    const found = sitesIn('src/lib/answer-it.ts', text);

    expect(compare(found.map((f) => f.site)).unlisted).toEqual(['src/lib/answer-it.ts#answerIt fetch(…/respond)']);
    expect(judgeKey(found[0])).toEqual({ carries: false, reason: 'the body literal has no operationKey field' });
  });

  it('(b) a new site with a key is still red as a row the table does not have', () => {
    const text = "export function answerIt(id: string) { return fetch(`/api/worktrees/${id}/prompt-response`, { method: 'POST', body: JSON.stringify({ answer: '1', operationKey: newSendOperationKey() }) }); }";
    const found = sitesIn('src/lib/answer-it.ts', text);

    expect(judgeKey(found[0])).toEqual({ carries: true, reason: '' });
    expect(compare(found.map((f) => f.site)).unlisted).toEqual(['src/lib/answer-it.ts#answerIt fetch(…/prompt-response)']);
  });

  it('(b2) #4714 i4 (count G1): a new site whose URL ends in `/` is seen, and is unlisted (red)', () => {
    const text = "export function answerIt(id: string) { return fetch(`/api/worktrees/${id}/prompt-response/`, { method: 'POST', body: JSON.stringify({ answer: '1' }) }); }";
    const found = sitesIn('src/lib/answer-it.ts', text);

    expect(found.map((f) => f.site.route)).toEqual(['prompt-response']);
    expect(compare(found.map((f) => f.site)).unlisted).toEqual(['src/lib/answer-it.ts#answerIt fetch(…/prompt-response)']);
    expect(judgeKey(found[0])).toEqual({ carries: false, reason: 'the body literal has no operationKey field' });
  });

  it('(d) a comment, a log name, a bare \'prompt-response\' and /prompt-response/strict are not sites', () => {
    const text = [
      '/** POST `/api/worktrees/:id/prompt-response` */',
      "// fetch('/api/worktrees/x/respond')",
      "const logger = createLogger('api/respond');",
      "const contract = { route: 'prompt-response' };",
      'export const a = () => fetch(`/api/worktrees/${"x"}/prompt-response/strict`);',
      'export const b = () => fetch(`/api/worktrees/${"x"}/respond-later`);',
    ].join('\n');

    expect(sitesIn('src/lib/quiet.ts', text)).toEqual([]);
  });

  it('(e) the controller making the key in the hook body (outside useCallback) is red', () => {
    const text = CONTROLLER_FIXED
      .replace('  const handlePromptRespond = useCallback(', '  const made = newSendOperationKey();\n  const handlePromptRespond = useCallback(')
      .replace('operationKey: newSendOperationKey()', 'operationKey: made');

    expect(judgeText('src/hooks/useWorktreeDetailController.ts', text)).toEqual({
      carries: false, reason: 'newSendOperationKey() is not called in the sending function',
    });
  });

  it('(f) a builder making the key (not the sending function) is red (rule 2)', () => {
    const text = PLAN_REVIEW_FIXED
      .replace(
        'body: JSON.stringify({ ...buildPlanReviewRequestBody(action, cliToolId, comment, instanceId), operationKey: newSendOperationKey() }),',
        'body: JSON.stringify({ ...buildPlanReviewRequestBody(action, cliToolId, comment, instanceId), operationKey: keyOf(action) }),',
      )
      .concat('\nfunction keyOf(_action: string) { return newSendOperationKey(); }');

    expect(judgeText('src/components/worktree/PlanReviewControls.tsx', text)).toEqual({
      carries: false, reason: 'newSendOperationKey() is not called in the sending function',
    });
  });

  it.each([
    ['operationKey: undefined (a call elsewhere in the function)', 'void newSendOperationKey();\n    ', 'operationKey: undefined', KEY_VALUE_NOT_NEW_CALL],
    ['operationKey: ref.current (a ref the function fills)', 'keyRef.current = newSendOperationKey();\n    ', 'operationKey: keyRef.current', KEY_VALUE_NOT_NEW_CALL],
    ['a key made first and held in a const', 'const made = newSendOperationKey();\n    ', 'operationKey: made', KEY_VALUE_NOT_NEW_CALL],
    ['a spread after the key', '', 'operationKey: newSendOperationKey(), ...overrides', KEY_SPREAD_AFTER],
  ] as const)('(g) %s is red (rule 3)', (_name, before, field, reason) => {
    const text = CONTROLLER_FIXED
      .replace('    const requestBody =', `    ${before}const requestBody =`)
      .replace('operationKey: newSendOperationKey()', field);

    expect(judgeText('src/hooks/useWorktreeDetailController.ts', text)).toEqual({ carries: false, reason });
  });

  it('(h) the split body back as a per-route ternary with the key in one branch only is red', () => {
    const text = SPLIT_FIXED.replace(
      'body: JSON.stringify({ ...requestBody, operationKey: newSendOperationKey() })',
      'body: JSON.stringify(decisionId ? { ...requestBody, operationKey: newSendOperationKey() } : requestBody)',
    );

    expect(text).toContain('decisionId ? { ...requestBody, operationKey');
    const found = sitesIn('src/components/worktree/TerminalSplitPaneContent.tsx', text);
    expect(found.map((site) => judgeKey(site))).toEqual([
      { carries: false, reason: 'body is not an object literal' },
      { carries: false, reason: 'body is not an object literal' },
    ]);
  });
});

describe('[#4684 PR2 I6] T-G2: the repository', () => {
  it('(c) the sites found are exactly the entry table\'s seven scanned rows', () => {
    expect(compare(repositorySites().map((found) => found.site))).toEqual({ unlisted: [], missing: [] });
  });

  it.each(SCANNED_ROWS.filter((row) => row.carriesKey).map((row) => [keyOf(row), row] as const))(
    '%s carries a new operationKey per call (§5 1・2・3)',
    (key) => {
      const found = repositorySites().filter((site) => keyOf(site.site) === key);
      expect(found).toHaveLength(1);
      expect(judgeKey(found[0])).toEqual({ carries: true, reason: '' });
    },
  );

  it.each(SCANNED_ROWS.filter((row) => !row.carriesKey).map((row) => [keyOf(row), row] as const))(
    '%s carries no key (the CLI, I3)',
    (key) => {
      const found = repositorySites().filter((site) => keyOf(site.site) === key);
      expect(found).toHaveLength(1);
      expect(judgeKey(found[0]).carries).toBe(false);
    },
  );
});
