/**
 * Issue #4345 1c 再指示 2 (K1, T10): every write a worktree page owns goes through the hand-off page's
 * gate — the gateway that refuses a new operation the page may not start before anything is sent
 * (`@/lib/handoff/page-owner`: `fetchForHandoffPage`, `sendMessageForHandoffPage`,
 * `uploadImageFileForHandoffPage`, an `api-client` request carrying `beforeFetch`).
 *
 * Scanned: the page-owned sources — `src/components/worktree/**`, `src/components/mem/**`,
 * `src/hooks/**`, and the two components the page draws in its agents pane
 * (`src/components/settings/AgentUpdatesCard.tsx`, `src/components/roles/InstanceRolesSection.tsx`).
 * A write is a raw `fetch(` or a `fetchApiResponse(` whose options name a method other than GET /
 * HEAD and carry no `beforeFetch`, or a write of an API client (`worktreeApi.sendMessage` …,
 * `memoApi.create` …, `roleApi.setInstanceRole` …) called directly. Each must be 0 outside the named
 * exceptions below, each with its reason (the 1d follow-up: timers, OpenCode's session, the
 * description, memos — PM's disposition (a); or not a page's at all).
 *
 * Issue #4398 (a1): options passed by name are read too. When the call's second argument is not an
 * object literal: R1 — a `const` of the same file bound to an object literal is read for its method
 * (none: a read); R2 — anything else (a parameter, an import, an expression) is a write whose method
 * cannot be read (the safe side: through the gate, or an exception with its reason). Before, a
 * `fetch(url, init)` whose `init` the caller filled (`useStash`'s push / pop / apply / drop) was not
 * counted. The Git hooks (#4398 a1) go through the gate and are no longer exceptions.
 *
 * Controls: a raw POST, a write `fetchApiResponse` without `beforeFetch` and a direct
 * `worktreeApi.sendMessage(` are found; the gateway's calls, a GET and a comment are not.
 * (#4398) A `fetch(url, init)` with `init` a parameter and with `init` a `const` naming DELETE are
 * found; a `const` without a method and the gateway with `init` are not; the Git hooks with their
 * gate taken out again (copies under `os.tmpdir()`) are found.
 * An exception that no longer has its write behind it fails too (the list is kept exact).
 */
import { afterEach, describe, it, expect } from 'vitest';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';

const ROOT = process.cwd();

function files(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return files(full);
    return /\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name) ? [full] : [];
  });
}

const PAGE_OWNED = (): string[] => [
  ...files(path.join(ROOT, 'src/components/worktree')),
  ...files(path.join(ROOT, 'src/components/mem')),
  ...files(path.join(ROOT, 'src/hooks')),
  path.join(ROOT, 'src/components/settings/AgentUpdatesCard.tsx'),
  path.join(ROOT, 'src/components/roles/InstanceRolesSection.tsx'),
];

/** Comments out, strings kept (a URL or a method is in a string). */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' ')).replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
}

/** The text between the call's parentheses (`open` is the index of its `(`). */
function argsOf(code: string, open: number): string {
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    const c = code[i];
    if (c === '(') depth++;
    else if (c === ')') {
      depth--;
      if (depth === 0) return code.slice(open + 1, i);
    }
  }
  return code.slice(open + 1);
}

const WRITE_METHOD = /method\s*:\s*['"`](POST|PUT|PATCH|DELETE)['"`]/i;

/** Issue #4398: the call's arguments, split at its top-level commas (brackets and strings kept whole). */
function splitArgs(args: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < args.length; i++) {
    const c = args[i];
    if (c === "'" || c === '"' || c === '`') {
      for (i++; i < args.length && args[i] !== c; i++) if (args[i] === '\\') i++;
    } else if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') depth--;
    else if (c === ',' && depth === 0) {
      parts.push(args.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(args.slice(start));
  return parts.map((part) => part.trim());
}

/**
 * Issue #4398 (R1): the object literal the one `const <name>` of the same file is bound to, or `null`
 * (none, bound to something else, or more than one `const` of that name — a shadow may be the one the
 * call reads: R2).
 */
function constObjectOf(code: string, name: string): string | null {
  const id = name.replace(/\$/g, '\\$');
  const declarations = code.match(new RegExp(`\\bconst\\s+${id}(?![\\w$])\\s*[:=]`, 'g')) ?? [];
  if (declarations.length !== 1) return null;
  const bound = new RegExp(`\\bconst\\s+${id}\\s*(?::[^=;]+)?=\\s*\\{`).exec(code);
  if (!bound) return null;
  const open = bound.index + bound[0].length - 1;
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    if (code[i] === '{') depth++;
    else if (code[i] === '}') {
      depth--;
      if (depth === 0) return code.slice(open, i + 1);
    }
  }
  return null;
}
/**
 * Issue #4398 再指示 1: the object literal spreads something at its own level (`{ ...init, signal }`) and
 * names no method of its own — the spread may carry the method, so it is not readable (R2).
 */
function spreadsWithoutMethod(object: string): boolean {
  let depth = 0;
  let spread = false;
  let method = false;
  for (let i = 0; i < object.length; i++) {
    const c = object[i];
    if (c === "'" || c === '"' || c === '`') {
      for (i++; i < object.length && object[i] !== c; i++) if (object[i] === '\\') i++;
    } else if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') depth--;
    else if (depth === 1 && object.startsWith('...', i)) spread = true;
    else if (depth === 1 && /^method\s*:/.test(object.slice(i)) && !/[\w$]/.test(object[i - 1] ?? '')) method = true;
  }
  return spread && !method;
}

const CLIENT_WRITES =
  /\b(?:worktreeApi\.(?:sendMessage|uploadImageFile|updateDescription|updateLink|toggleFavorite|updateStatus|updateCliTool|markAsViewed|killSession)|memoApi\.(?:create|update|delete|reorder)|roleApi\.(?:setInstanceRole|create|update|delete|saveRoster|addInstance|removeInstance|createInstance))\s*\(/g;

export interface WriteFinding {
  readonly line: number;
  readonly what: string;
}

/** The writes in `source` that do not go through the page's gate. */
export function pageWriteFindings(source: string): WriteFinding[] {
  const code = stripComments(source);
  const lineOf = (index: number) => code.slice(0, index).split('\n').length;
  const found: WriteFinding[] = [];
  const call = /(?<![\w.$])(fetch|fetchApiResponse)\s*\(/g;
  for (let m = call.exec(code); m; m = call.exec(code)) {
    const args = argsOf(code, m.index + m[0].length - 1);
    if (WRITE_METHOD.test(args)) {
      if (m[1] === 'fetchApiResponse' && /\bbeforeFetch\s*:/.test(args)) continue;
      found.push({ line: lineOf(m.index), what: `${m[1]} ${WRITE_METHOD.exec(args)![1].toUpperCase()}` });
      continue;
    }
    // Issue #4398: options passed by name (an object literal without a write method is a read, as before).
    const options = splitArgs(args)[1];
    if (!options) continue;
    if (options.startsWith('{')) {
      // 再指示 1: a literal that spreads something and names no method is not readable (R2).
      if (spreadsWithoutMethod(options)) found.push({ line: lineOf(m.index), what: `${m[1]} ? ({ ... })` });
      continue;
    }
    const bound = /^[A-Za-z_$][\w$]*$/.test(options) ? constObjectOf(code, options) : null;
    if (bound !== null && !spreadsWithoutMethod(bound)) {
      // R1: the same file's one `const`, read for its method (none: a read).
      const method = WRITE_METHOD.exec(bound);
      if (!method) continue;
      if (m[1] === 'fetchApiResponse' && /\bbeforeFetch\s*:/.test(bound)) continue;
      found.push({ line: lineOf(m.index), what: `${m[1]} ${method[1].toUpperCase()} (${options})` });
      continue;
    }
    // R2: not readable here (a parameter, an import, an expression, a shadowed name, a spread) — a write.
    found.push({ line: lineOf(m.index), what: `${m[1]} ? (${options})` });
  }
  for (let m = CLIENT_WRITES.exec(code); m; m = CLIENT_WRITES.exec(code)) {
    found.push({ line: lineOf(m.index), what: m[0].replace(/\s*\($/, '') });
  }
  return found;
}

/**
 * The writes left outside the gate on purpose: file → how many, and why. PM's disposition (a): the
 * gate covers 1c's entries (sends, prompt answers, file operations, the three panes, the settings /
 * roles kill and what was added since); the rest is the 1d follow-up or is not a page's.
 */
const EXCEPTIONS: Record<string, { count: number; reason: string }> = {
  // Not a write: a POST that only renders, reported as a read (`beginHandoffPageResponseReport` kind read).
  'src/components/worktree/FilePanelContent.tsx': { count: 1, reason: 'MARP の描画（副作用の無い POST＝read）' },
  // 1d (PM's disposition (a)): timers, OpenCode's session, the description and notes, memos. Git went
  // through the gate in #4398 a1 (useBranches・useChanges・useDangerZone・useGitPaneNetworkOps・useStash).
  'src/components/worktree/OpencodeSessionControls.tsx': { count: 3, reason: '1d: OpenCode のセッション（share・session）' },
  'src/components/worktree/OpencodeTurnDiffPanel.tsx': { count: 1, reason: '1d: OpenCode のセッション（diff）' },
  'src/components/worktree/TerminalSplitPane.tsx': { count: 1, reason: '1d: インスタンスのメモ（notes の PUT。説明の編集の系統）' },
  'src/components/worktree/TimerPane.tsx': { count: 2, reason: '1d: タイマー' },
  'src/components/worktree/timers/TimerEditDialog.tsx': { count: 1, reason: '1d: タイマー' },
  'src/components/worktree/MemoPane.tsx': { count: 4, reason: '1d: メモ（memoApi）' },
  'src/components/worktree/WorktreeDetailSubComponents.tsx': { count: 1, reason: '1d: 説明の編集（worktreeApi.updateDescription）' },
  'src/components/roles/InstanceRolesSection.tsx': { count: 1, reason: '1d: ロールの保存（roleApi は scope 外の api-client-agent-roles。口を受ける形が要る）' },
  // Not a page's operation: the app's, whatever screen draws it.
  'src/hooks/useAgentDefaults.ts': { count: 2, reason: 'アプリ全体の既定のエージェント（保存・未変更の作業木への適用）' },
  'src/hooks/useAgentUpdates.ts': { count: 1, reason: 'アプリ全体の CLI の更新（npm の更新）' },
  'src/hooks/useFragmentLogin.ts': { count: 1, reason: 'ログイン（認証の流れ。ページの外）' },
  'src/hooks/useSessionTileAutoYes.ts': { count: 1, reason: 'セッション一覧のタイル（ページの外）' },
};

describe('[#4345 1c 再指示 2] (T10) a page-owned write goes through the gate', () => {
  it('(positive control) finds a raw POST, a write fetchApiResponse without beforeFetch and a direct client write', () => {
    expect(pageWriteFindings("await fetch(`/api/x`, { method: 'POST', body });")).toHaveLength(1);
    expect(pageWriteFindings("await fetchApiResponse(url, { method: 'DELETE' });")).toHaveLength(1);
    expect(pageWriteFindings('await worktreeApi.sendMessage(id, text, options);')).toHaveLength(1);
    expect(pageWriteFindings('void memoApi.update(id, memo, patch);')).toHaveLength(1);
  });

  it('(negative control) the gateway, a read, a gated request and a comment are not writes', () => {
    expect(pageWriteFindings("await fetchForHandoffPage(owner, url, { method: 'POST' });")).toEqual([]);
    expect(pageWriteFindings('await fetch(url);')).toEqual([]);
    expect(pageWriteFindings("await fetch(url, { signal });")).toEqual([]);
    expect(pageWriteFindings("await fetchApiResponse(url, { method: 'POST', beforeFetch: () => gate() });")).toEqual([]);
    expect(pageWriteFindings("// await fetch(url, { method: 'POST' })")).toEqual([]);
    expect(pageWriteFindings('/* worktreeApi.sendMessage(id, text) */')).toEqual([]);
  });

  it('(#4398 positive control) options passed by name: a parameter (R2) and a const naming a write (R1) are found', () => {
    expect(pageWriteFindings('async function run(url: string, init: RequestInit) { await fetch(url, init); }')).toEqual([
      { line: 1, what: 'fetch ? (init)' },
    ]);
    expect(pageWriteFindings("const init = { method: 'DELETE' };\nawait fetch(url, init);")).toEqual([
      { line: 2, what: 'fetch DELETE (init)' },
    ]);
    expect(pageWriteFindings('await fetchApiResponse(url, makeOptions());')).toHaveLength(1);
  });

  it('(#4398 再指示 1 positive control) a spread without a method of its own and a shadowed const are R2 writes', () => {
    // A literal spreading the caller's options (the method may come with them).
    expect(pageWriteFindings('await fetch(url, {\n  ...init,\n}, init);')).toEqual([{ line: 1, what: 'fetch ? ({ ... })' }]);
    expect(pageWriteFindings('await fetch(url, { ...init, signal: controller.signal });')).toHaveLength(1);
    // R1 reaching a const that spreads.
    expect(pageWriteFindings('const base = { ...shared, retries: 0 };\nawait fetchApiResponse(url, base);')).toEqual([
      { line: 2, what: 'fetchApiResponse ? (base)' },
    ]);
    // Two `const init` in the file: the one the call reads may be the shadow (here a write).
    expect(
      pageWriteFindings(
        "const init = { retries: 0 };\nfunction send(method: string) {\n  const init = { method };\n  return fetch(url, init);\n}",
      ),
    ).toEqual([{ line: 4, what: 'fetch ? (init)' }]);
  });

  it('(#4398 再指示 1 negative control) a spread below the top level, a spread with its own method, one const', () => {
    expect(pageWriteFindings('await fetch(url, { headers: { ...headers }, signal });')).toEqual([]);
    expect(pageWriteFindings("await fetch(url, { ...init, method: 'GET' });")).toEqual([]);
    expect(pageWriteFindings("const init = { retries: 0 };\nconst initial = { method: 'POST' };\nawait fetchApiResponse(url, init);")).toEqual([]);
  });

  it('(#4398 negative control) a const without a method, a literal read, a gated const and the gateway with init are not writes', () => {
    expect(pageWriteFindings('const POLL = { timeoutMs: 5000, retries: 0 } as const;\nawait fetchApiResponse(url, POLL);')).toEqual([]);
    expect(pageWriteFindings("const W = { method: 'POST', beforeFetch: () => gate() };\nawait fetchApiResponse(url, W);")).toEqual([]);
    expect(pageWriteFindings('await fetchForHandoffPage(owner, url, init, handoffPageOperationOptions(pressed));')).toEqual([]);
    expect(pageWriteFindings('await fetch(`/api/${a}`, { signal: controller.signal });')).toEqual([]);
    expect(pageWriteFindings('// await fetch(url, init)')).toEqual([]);
  });

  describe('(#4398) the Git hooks with their gate taken out again are found (copies under os.tmpdir())', () => {
    const GIT_HOOKS: Record<string, number> = {
      'useBranches.ts': 3,
      'useChanges.ts': 3,
      'useDangerZone.ts': 2,
      'useGitPaneNetworkOps.ts': 1,
      'useStash.ts': 1,
    };
    let dir: string | null = null;
    afterEach(() => {
      if (dir) rmSync(dir, { recursive: true, force: true });
      dir = null;
    });

    it('each copy, its gateway turned back into a raw fetch, counts its writes; the real file counts none', () => {
      dir = mkdtempSync(path.join(os.tmpdir(), 'handoff-page-write-gate-4398-'));
      const counted: Record<string, [number, number]> = {};
      for (const name of Object.keys(GIT_HOOKS)) {
        const real = readFileSync(path.join(ROOT, 'src/hooks', name), 'utf8');
        const copy = path.join(dir, name);
        writeFileSync(copy, real.replace(/fetchForHandoffPage\(\s*handoffOwner,\s*/g, 'fetch('));
        counted[name] = [pageWriteFindings(readFileSync(copy, 'utf8')).length, pageWriteFindings(real).length];
      }
      expect(counted).toEqual(Object.fromEntries(Object.entries(GIT_HOOKS).map(([name, n]) => [name, [n, 0]])));
    });
  });

  it('every page-owned write outside the named exceptions goes through the gate', () => {
    const counts: Record<string, WriteFinding[]> = {};
    for (const file of PAGE_OWNED()) {
      if (!existsSync(file)) continue;
      const findings = pageWriteFindings(readFileSync(file, 'utf8'));
      if (findings.length > 0) counts[path.relative(ROOT, file)] = findings;
    }
    const outside = Object.entries(counts)
      .filter(([file, findings]) => EXCEPTIONS[file]?.count !== findings.length)
      .map(([file, findings]) => [file, findings.map((f) => `${f.line}: ${f.what}`)]);
    expect(outside).toEqual([]);
    // The list is exact: an exception with nothing behind it any more is taken out.
    const stale = Object.keys(EXCEPTIONS).filter((file) => !counts[file]);
    expect(stale).toEqual([]);
  });
});
