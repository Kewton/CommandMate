/**
 * Issue #4684 PR2 (design `design-4684-pr2-s16.md` v2 §6 T-G3, P3-2): a route that takes a send
 * operation key always finishes it. A key left in flight makes every resend of the press wait the
 * whole `getSendTimeoutMs()` and then answer 409 unknown.
 *
 * Every `claimSendOperation(` call in `src` (read off the syntax, not a line regex) is a row of the
 * table below, and each row is one of three shapes:
 *
 *  (i)   `wrap` — the call is inside the function handed to `answerWithRouteOperation(…)` (PR2's two
 *        routes: the shared mouth finishes the key in its own `finally`), and that function puts the
 *        claim in the state it handed the mouth (`<first argument>.first = <claim's variable>`;
 *        review b P3-3);
 *  (ii)  `finally` — the chain of functions from the route's `POST` down to the claim: the first one's
 *        `try` calls the next one and its `finally` calls `finishRouteOperation(…)` (PR1's three routes);
 *  (iii) `own-finally` — `/send`'s own `finally` that calls `operation.first.finish(…)` (#4673 E3),
 *        with the chain the same way. The reason is on the row.
 *
 * Red before the fix: the two PR2 rows (no claim there yet), so the site set differs from the table.
 * Green before the fix: the four rows that exist, and the controls on texts held in memory (a
 * `finally` removed, a claim outside the mouth's function, a claim that is on no row).
 *
 * Out of range: a claim reached through an alias of `claimSendOperation`, or a mouth or finisher
 * renamed on import, is not followed (the accident this guards against is a new route that claims
 * and forgets; a hidden call is not it).
 *
 * @vitest-environment node
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { scannedFiles } from '../lib/send-outcome/send-post-sites-k1';

const REPO_ROOT = process.cwd();

type ClaimShape =
  | { kind: 'wrap' }
  | { kind: 'finally'; chain: readonly string[] }
  | { kind: 'own-finally'; chain: readonly string[]; why: string };

interface ClaimRow {
  file: string;
  /** The innermost named function around the call (a nameless arrow handed to a call is not a name). */
  fn: string;
  shape: ClaimShape;
}

const ROUTE = (name: string): string => `src/app/api/worktrees/[id]/${name}/route.ts`;

/** The claims of `src` (design §8: `/send` ＋ PR1's three ＋ PR2's two). */
const CLAIM_TABLE: readonly ClaimRow[] = [
  {
    file: ROUTE('send'), fn: 'handleSend',
    shape: {
      kind: 'own-finally', chain: ['POST', 'answerSend', 'handleSend'],
      why: '#4673 E3: /send finishes its key itself (operation.first.finish), freeing a first that typed nothing',
    },
  },
  { file: ROUTE('direct-input'), fn: 'answerDirectInput', shape: { kind: 'finally', chain: ['POST', 'answerDirectInput'] } },
  { file: ROUTE('special-keys'), fn: 'answerSpecialKeys', shape: { kind: 'finally', chain: ['POST', 'answerSpecialKeys'] } },
  { file: ROUTE('interrupt'), fn: 'answerInterrupt', shape: { kind: 'finally', chain: ['POST', 'answerInterrupt'] } },
  { file: ROUTE('prompt-response'), fn: 'POST', shape: { kind: 'wrap' } },
  { file: ROUTE('respond'), fn: 'POST', shape: { kind: 'wrap' } },
];

interface ClaimSite {
  file: string;
  fn: string;
  call: ts.CallExpression;
  source: ts.SourceFile;
}

function isFunctionLike(node: ts.Node): node is ts.FunctionLikeDeclaration {
  return ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isArrowFunction(node)
    || ts.isFunctionExpression(node) || ts.isConstructorDeclaration(node) || ts.isAccessor(node);
}

function nameOfFunction(node: ts.Node): string | null {
  if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.name && ts.isIdentifier(node.name)) {
    return node.name.text;
  }
  if ((ts.isArrowFunction(node) || ts.isFunctionExpression(node)) && node.parent && ts.isVariableDeclaration(node.parent)
    && ts.isIdentifier(node.parent.name)) {
    return node.parent.name.text;
  }
  return null;
}

function enclosingName(node: ts.Node): string {
  for (let current = node.parent; current; current = current.parent) {
    if (isFunctionLike(current)) {
      const name = nameOfFunction(current);
      if (name) return name;
    }
  }
  return '<module>';
}

function calleeText(call: ts.CallExpression, source: ts.SourceFile): string {
  return call.expression.getText(source);
}

function parse(file: string, text: string): ts.SourceFile {
  return ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
}

function claimSitesIn(file: string, text: string): ClaimSite[] {
  if (!text.includes('claimSendOperation(')) return [];
  const source = parse(file, text);
  const sites: ClaimSite[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && calleeText(node, source) === 'claimSendOperation') {
      sites.push({ file, fn: enclosingName(node), call: node, source });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return sites;
}

/** The named function `name` declared at the file's top level (a declaration or a `const` arrow). */
function functionNamed(source: ts.SourceFile, name: string): ts.Node | undefined {
  let found: ts.Node | undefined;
  const visit = (node: ts.Node): void => {
    if (found) return;
    if (isFunctionLike(node) && nameOfFunction(node) === name) {
      found = node;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

function containsCall(node: ts.Node, source: ts.SourceFile, test: (callee: string, call: ts.CallExpression) => boolean): boolean {
  let hit = false;
  const visit = (current: ts.Node): void => {
    if (hit) return;
    if (ts.isCallExpression(current) && test(calleeText(current, source), current)) {
      hit = true;
      return;
    }
    ts.forEachChild(current, visit);
  };
  visit(node);
  return hit;
}

/** (i): the function around the call that is itself an argument of `answerWithRouteOperation(…)`, and that call. */
function wrapAround(site: ClaimSite): { fn: ts.Node; mouth: ts.CallExpression } | null {
  for (let current = site.call.parent; current; current = current.parent) {
    if (isFunctionLike(current) && current.parent && ts.isCallExpression(current.parent)
      && current.parent.arguments.some((arg) => arg === current)
      && calleeText(current.parent, site.source) === 'answerWithRouteOperation') {
      return { fn: current, mouth: current.parent };
    }
  }
  return null;
}

/**
 * (i), review b P3-3: the same function puts the claim in the state the mouth finishes —
 * `<the mouth's first argument>.first = <the claim's variable>` (an assignment, read off the syntax).
 * Without it the mouth's `finally` has nothing to finish and the key stays in flight.
 */
function claimHandedToMouth(site: ClaimSite, wrap: { fn: ts.Node; mouth: ts.CallExpression }): boolean {
  const state = wrap.mouth.arguments[0];
  const holder = site.call.parent;
  if (!state || !ts.isIdentifier(state) || !ts.isVariableDeclaration(holder) || !ts.isIdentifier(holder.name)) return false;
  const claimName = holder.name.text;
  let hit = false;
  const visit = (node: ts.Node): void => {
    if (hit) return;
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
      && ts.isPropertyAccessExpression(node.left) && ts.isIdentifier(node.left.expression)
      && node.left.expression.text === state.text && node.left.name.text === 'first'
      && ts.isIdentifier(node.right) && node.right.text === claimName) {
      hit = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(wrap.fn);
  return hit;
}

/** (ii)・(iii): chain[0] has a `try` calling chain[1] whose `finally` finishes; each link calls the next. */
function finishedByChain(site: ClaimSite, chain: readonly string[], finisher: (callee: string) => boolean): string {
  const nodes = chain.map((name) => functionNamed(site.source, name));
  const missing = chain.find((_name, at) => !nodes[at]);
  if (missing) return `no function ${missing}`;
  const last = nodes[nodes.length - 1] as ts.Node;
  let inLast = false;
  for (let current = site.call.parent; current; current = current.parent) if (current === last) inLast = true;
  if (!inLast) return `the claim is not in ${chain[chain.length - 1]}`;
  for (let at = 1; at < chain.length - 1; at += 1) {
    if (!containsCall(nodes[at] as ts.Node, site.source, (callee) => callee === chain[at + 1])) {
      return `${chain[at]} does not call ${chain[at + 1]}`;
    }
  }
  const head = nodes[0] as ts.Node;
  let finished = false;
  const visit = (node: ts.Node): void => {
    if (finished) return;
    if (ts.isTryStatement(node) && node.finallyBlock
      && containsCall(node.finallyBlock, site.source, (callee) => finisher(callee))
      && (chain.length === 1
        ? (() => { for (let c = site.call.parent; c; c = c.parent) if (c === node.tryBlock) return true; return false; })()
        : containsCall(node.tryBlock, site.source, (callee) => callee === chain[1]))) {
      finished = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(head);
  return finished ? '' : `${chain[0]} has no try calling ${chain[1] ?? 'the claim'} whose finally finishes the key`;
}

/** Why a claim site does not finish its key ('' when it does), by the row's shape. */
function judgeClaim(site: ClaimSite, shape: ClaimShape): string {
  if (shape.kind === 'wrap') {
    const wrap = wrapAround(site);
    if (!wrap) return 'the claim is not inside answerWithRouteOperation\'s function';
    return claimHandedToMouth(site, wrap) ? '' : 'the claim is not put in the mouth\'s <state>.first';
  }
  if (shape.kind === 'finally') return finishedByChain(site, shape.chain, (callee) => callee === 'finishRouteOperation');
  return finishedByChain(site, shape.chain, (callee) => callee.endsWith('.finish'));
}

function rowKey(row: Pick<ClaimRow, 'file' | 'fn'>): string {
  return `${row.file}#${row.fn}`;
}

let repositoryRead: ClaimSite[] | null = null;

function repositoryClaims(): ClaimSite[] {
  repositoryRead ??= scannedFiles(REPO_ROOT, ['src']).flatMap(({ file, text }) => claimSitesIn(file, text));
  return repositoryRead;
}

// Shapes held in memory (no file is written).
const WRAPPED = [
  'export async function POST(req: NextRequest, ctx: Ctx): Promise<NextResponse> {',
  '  const operation: KeyRouteOperationState = { first: null };',
  '  return answerWithRouteOperation(operation, async () => {',
  '    const body = await read(req);',
  '    if (key) {',
  "      const claim = claimSendOperation(scope, routeOperationFingerprint('respond', withoutOperationKey(body)), { keepWhenNotSent: true });",
  "      if (claim.kind === 'first') operation.first = claim;",
  '    }',
  '    return NextResponse.json({ success: true });',
  '  });',
  '}',
].join('\n');

const FINALLY = [
  'export async function POST(req: NextRequest) {',
  '  const operation: KeyRouteOperationState = { first: null };',
  '  let response: NextResponse | undefined;',
  '  try {',
  '    response = await answerThing(req, operation);',
  '    return response;',
  '  } finally {',
  '    await finishRouteOperation(operation, response);',
  '  }',
  '}',
  'async function answerThing(req: NextRequest, operation: KeyRouteOperationState) {',
  "  const claim = claimSendOperation(scope, routeOperationFingerprint('direct-input', body), { keepWhenNotSent: true });",
  "  if (claim.kind === 'first') operation.first = claim;",
  '  return NextResponse.json({ success: true });',
  '}',
].join('\n');

describe('[#4684 PR2] T-G3: the judge, on texts held in memory (negative controls first)', () => {
  it('(control) a claim inside answerWithRouteOperation\'s function finishes its key', () => {
    const [site] = claimSitesIn('src/app/api/x/route.ts', WRAPPED);
    expect(site.fn).toBe('POST');
    expect(judgeClaim(site, { kind: 'wrap' })).toBe('');
  });

  it('(control) a claim in a function a POST calls inside try … finally { finishRouteOperation } finishes its key', () => {
    const [site] = claimSitesIn('src/app/api/x/route.ts', FINALLY);
    expect(site.fn).toBe('answerThing');
    expect(judgeClaim(site, { kind: 'finally', chain: ['POST', 'answerThing'] })).toBe('');
  });

  it('(red) the finally removed: the key is never finished', () => {
    const text = FINALLY.replace('  } finally {\n    await finishRouteOperation(operation, response);\n  }', '  } catch {\n    return undefined;\n  }');
    expect(text).not.toContain('finishRouteOperation');
    const [site] = claimSitesIn('src/app/api/x/route.ts', text);
    expect(judgeClaim(site, { kind: 'finally', chain: ['POST', 'answerThing'] }))
      .toBe('POST has no try calling answerThing whose finally finishes the key');
  });

  it('(red) the claim taken before the mouth, outside its function', () => {
    const text = WRAPPED
      .replace('  return answerWithRouteOperation(operation, async () => {',
        "  const claim0 = claimSendOperation(scope, fp, { keepWhenNotSent: true });\n  return answerWithRouteOperation(operation, async () => {")
      .replace("      const claim = claimSendOperation(scope, routeOperationFingerprint('respond', withoutOperationKey(body)), { keepWhenNotSent: true });\n", '      const claim = claim0;\n');
    const sites = claimSitesIn('src/app/api/x/route.ts', text);
    expect(sites).toHaveLength(1);
    expect(judgeClaim(sites[0], { kind: 'wrap' })).toBe('the claim is not inside answerWithRouteOperation\'s function');
  });

  it('(red) a claim handed to another mouth (not answerWithRouteOperation) does not count', () => {
    const text = WRAPPED.replace('answerWithRouteOperation(operation,', 'runWithoutFinish(operation,');
    const [site] = claimSitesIn('src/app/api/x/route.ts', text);
    expect(judgeClaim(site, { kind: 'wrap' })).toBe('the claim is not inside answerWithRouteOperation\'s function');
  });

  it('(red) the claim not put in the mouth\'s state (`operation.first = claim` removed; review b P3-3)', () => {
    const text = WRAPPED.replace("      if (claim.kind === 'first') operation.first = claim;\n", '');
    expect(text).not.toContain('operation.first');
    const [site] = claimSitesIn('src/app/api/x/route.ts', text);
    expect(judgeClaim(site, { kind: 'wrap' })).toBe('the claim is not put in the mouth\'s <state>.first');
  });

  it('(red) the claim put in another state than the one handed to the mouth', () => {
    const text = WRAPPED.replace('operation.first = claim;', 'other.first = claim;');
    const [site] = claimSitesIn('src/app/api/x/route.ts', text);
    expect(judgeClaim(site, { kind: 'wrap' })).toBe('the claim is not put in the mouth\'s <state>.first');
  });

  it('(red) a new route\'s claim is a site the table does not have', () => {
    const found = claimSitesIn('src/app/api/worktrees/[id]/clear-composer/route.ts', WRAPPED).map((site) => rowKey(site));
    const allowed = new Set(CLAIM_TABLE.map(rowKey));
    expect(found.filter((key) => !allowed.has(key))).toEqual(['src/app/api/worktrees/[id]/clear-composer/route.ts#POST']);
  });

  it('(control) the send-operation-keys module itself is not a claim site (only calls are)', () => {
    const text = readFileSync(join(REPO_ROOT, 'src/lib/session/send-operation-keys.ts'), 'utf8');
    expect(claimSitesIn('src/lib/session/send-operation-keys.ts', text)).toEqual([]);
  });
});

describe('[#4684 PR2] T-G3: the repository', () => {
  it('the claim sites of src are exactly the table\'s six rows', () => {
    const found = repositoryClaims().map((site) => rowKey(site)).sort();
    expect(found).toEqual(CLAIM_TABLE.map(rowKey).sort());
  });

  it.each(CLAIM_TABLE.map((row) => [rowKey(row), row] as const))('%s finishes the key it takes', (key, row) => {
    const sites = repositoryClaims().filter((site) => rowKey(site) === key);
    expect(sites).toHaveLength(1);
    expect(judgeClaim(sites[0], row.shape)).toBe('');
  });
});
