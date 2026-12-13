/**
 * Every place in `src` and `scripts` that POSTs `/api/worktrees/:id/send`, read off the syntax
 * (Issue #4638, K1-I3; k1-send-answer-readers.md §4-1).
 *
 * ## What counts as a site
 *
 * Every string or template literal in the file (#4638 review a P2-2: not only a call's argument)
 * whose text, with each `${…}` read as `${}`, is a path whose last segment is `send` (a trailing `/`
 * and a query after it are allowed, #4714), starting with `/`, `${}` or a `scheme://host[:port]`. So
 * `` `/api/worktrees/${id}/send` ``, `` `${base}/send` `` and
 * `` `http://localhost:${port}/api/worktrees/${id}/send` `` are sites, written as a call's argument
 * (`fetch(url)`, relay-io's `call('POST', url)`, the CLI's `postOnce(client, url)`), inside
 * `new URL(…)`, in an options object (`request({ url: … })`) or in a local const before the call;
 * `createLogger('api/send')`, a comment and a JSDoc are not.
 *
 * A site is named by the innermost named function it sits in (a function or method declaration,
 * or the variable / property an arrow or function expression is given to; `<module>` otherwise),
 * and by the innermost call or `new` whose arguments hold the literal (`fetch`, `new URL`,
 * `request`); `<literal>` when there is none in that function (a local const).
 *
 * ## Out of range (on purpose)
 *
 * This keeps out the call someone *adds by accident*. A URL hidden on purpose — built by string
 * concatenation, returned by a function that makes it, or read from config — is not seen. That is
 * not what this guard is for.
 *
 * The K1 readers' table (`send-answer-readers-k1.test.ts`) takes its columns from
 * {@link SEND_POST_SITES}: a reader added here gets a column there, not by hand.
 */

import ts from 'typescript';
import { readFileSync, type Stats } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { walkTree } from '@tests/helpers/tolerant-walk';

/** A reader of `/send`'s answer (k1 §2.2 (a)). */
export type SendReaderId = 'R1' | 'R2' | 'R3' | 'R4' | 'R5' | 'R6';

export interface SendPostSite {
  /** Repo-relative, `/`-separated. */
  file: string;
  /** The innermost named function (see the module comment). */
  fn: string;
  /** The callee as written (`fetchApi`, `call`, `postOnce`, …). */
  callee: string;
}

export interface AllowedSendPostSite extends SendPostSite {
  reader: SendReaderId;
  /** Who reads the answer of this POST. */
  what: string;
}

/** The allowlist: every `/send` POST of `src` and `scripts` today (origin/develop c634ac97e). */
export const SEND_POST_SITES: readonly AllowedSendPostSite[] = [
  {
    reader: 'R1', file: 'src/cli/commands/message-dispatch.ts', fn: 'postMessage', callee: 'postOnce',
    what: 'the CLI (`send` / `ask`): `classifySendAnswer` itself',
  },
  {
    reader: 'R2', file: 'src/lib/api-client.ts', fn: 'sendMessage', callee: 'fetchApi',
    what: 'the screen (composer, tile, worktree): `readSendAnswer` + `isSendOutcomeUnknown`',
  },
  {
    reader: 'R3', file: 'src/lib/new-task/send-new-task.ts', fn: 'sendNewTask', callee: 'request',
    what: 'the New task dialog: `interpretSendResponse` / `sendTransportFailure`',
  },
  {
    reader: 'R4', file: 'src/lib/handoff/screen-client.ts', fn: 'sendText', callee: 'call',
    what: "the hand-off dialog: `handoffApi.sendText` (2xx by #4632's reader, the rest by `call` as the composer: `isSendOutcomeUnknown`, #4638 R4)",
  },
  {
    reader: 'R5', file: 'scripts/flow/relay-io.mjs', fn: 'sendNotice', callee: 'call',
    what: "the relay watch's notice: `sendAnswerOutcome`",
  },
];

/** The trees scanned. */
export const SEND_POST_SCAN_ROOTS: readonly string[] = ['src', 'scripts'];

/**
 * Named, not missed: POST sites outside {@link SEND_POST_SCAN_ROOTS} that are left out on purpose.
 * The guard checks the scanner still finds them, so the exclusion stays a decision.
 */
export const SEND_POST_EXCLUDED: readonly { file: string; sites: number; why: string }[] = [
  {
    file: '.claude/skills/demo-video/scripts/record-scenes.ts',
    sites: 2,
    why: 'the demo video recording: an isolated server it starts for itself, the answer is not read for a fact',
  },
];

const SCANNED = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const SKIPPED_DIRS = new Set(['node_modules', '.next', 'dist', 'build', 'coverage']);

function scriptKind(file: string): ts.ScriptKind {
  if (file.endsWith('.tsx')) return ts.ScriptKind.TSX;
  if (file.endsWith('.jsx')) return ts.ScriptKind.JSX;
  if (/\.(js|mjs|cjs)$/.test(file)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

/** A literal's text, each substitution read as `${}`; null for anything that is not a literal. */
function literalText(node: ts.Node): string | null {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isTemplateExpression(node)) {
    return node.head.text + node.templateSpans.map((span) => `\${}${span.literal.text}`).join('');
  }
  return null;
}

const routeUrlPatterns = new Map<string, RegExp>();

/**
 * Issue #4684 (design v2 §5, Q6): the URL rule with the route's last segment as an argument, so the
 * key routes' guard (`tests/unit/guards/key-route-post-sites-4684.test.ts`) reads the same syntax.
 * `/send` is `segment = 'send'`: K1's rule, widened by #4714 below (for every segment, `/send` too).
 *
 * Issue #4714 i4 (count G1): one `/` after the segment is allowed (`…/prompt-response/`, `…/send/`),
 * so a mouth written with a trailing slash is a site of its route (unlisted, red), not unseen. The
 * change only widens what is seen: every URL that was a site still is, and the repository's tables
 * (K1's `/send` rows and the two #4684 guards') are unchanged. A longer segment
 * (`…/prompt-response-x/`, `…/sender/`) is still not one.
 */
function routeUrlPattern(segment: string): RegExp {
  // Issue #4684 PR2 (design §8): compiled once per segment, not once per literal.
  let pattern = routeUrlPatterns.get(segment);
  if (!pattern) {
    const escaped = segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    pattern = new RegExp(`^(?:[a-zA-Z][a-zA-Z0-9+.-]*:\\/\\/[^/]*|\\$\\{\\})?(?:\\/.*)?\\/${escaped}\\/?(?:\\?.*)?$`);
    routeUrlPatterns.set(segment, pattern);
  }
  return pattern;
}

/** Whether a literal's text is a URL whose last segment is `segment` (see the module comment). */
export function isRouteUrlText(text: string, segment: string): boolean {
  return routeUrlPattern(segment).test(text);
}

/** Whether a literal's text is a `/send` URL (see the module comment). */
export function isSendUrlText(text: string): boolean {
  return isRouteUrlText(text, 'send');
}

function nameOf(node: ts.Node | undefined): string | null {
  if (!node) return null;
  if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) return node.text;
  if (ts.isStringLiteral(node)) return node.text;
  return null;
}

function enclosingName(node: ts.Node): string {
  for (let current: ts.Node | undefined = node.parent; current; current = current.parent) {
    if (ts.isFunctionDeclaration(current) || ts.isMethodDeclaration(current)) {
      const name = nameOf(current.name);
      if (name) return name;
    }
    if (ts.isArrowFunction(current) || ts.isFunctionExpression(current)) {
      const holder = current.parent;
      if (holder && (ts.isVariableDeclaration(holder) || ts.isPropertyAssignment(holder))) {
        const name = nameOf(holder.name);
        if (name) return name;
      }
    }
  }
  return '<module>';
}

/** Function-like nodes, a name or not (an arrow given to `useCallback` included). */
export function isFunctionLike(node: ts.Node): boolean {
  return ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isArrowFunction(node)
    || ts.isFunctionExpression(node) || ts.isConstructorDeclaration(node) || ts.isAccessor(node);
}

/** The innermost call or `new` whose arguments hold `node`, within its function; `<literal>` without one. */
function holdingCall(node: ts.Node, source: ts.SourceFile): string {
  let child: ts.Node = node;
  for (let current: ts.Node | undefined = node.parent; current && !isFunctionLike(current); current = current.parent) {
    if ((ts.isCallExpression(current) || ts.isNewExpression(current)) && (current.arguments ?? []).some((arg) => arg === child)) {
      const callee = current.expression.getText(source);
      return ts.isNewExpression(current) ? `new ${callee}` : callee;
    }
    child = current;
  }
  return '<literal>';
}

/** A POST site of one of the routes scanned for (Issue #4684): the route's last segment too. */
export interface RoutePostSite extends SendPostSite {
  route: string;
}

/** A site with the literal it was read off and its source (the key routes' guard reads the syntax around it). */
export interface RoutePostSiteNode {
  site: RoutePostSite;
  literal: ts.Node;
  source: ts.SourceFile;
}

/** The POST sites of the routes `segments` in one source text, with their literal nodes. */
export function routePostSiteNodesIn(file: string, text: string, segments: readonly string[]): RoutePostSiteNode[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, scriptKind(file));
  const found: RoutePostSiteNode[] = [];
  const visit = (node: ts.Node): void => {
    const literal = literalText(node);
    const route = literal === null ? undefined : segments.find((segment) => isRouteUrlText(literal, segment));
    if (route !== undefined) {
      found.push({ site: { file, fn: enclosingName(node), callee: holdingCall(node, source), route }, literal: node, source });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** The POST sites of the routes `segments` in one source text. */
export function routePostSitesIn(file: string, text: string, segments: readonly string[]): RoutePostSite[] {
  return routePostSiteNodesIn(file, text, segments).map((found) => found.site);
}

/** The `/send` POST sites in one source text. */
export function sendPostSitesIn(file: string, text: string): SendPostSite[] {
  return routePostSitesIn(file, text, ['send']).map(({ file: at, fn, callee }) => ({ file: at, fn, callee }));
}

function toPosix(path: string): string {
  return path.split(sep).join('/');
}

/** The scanned files under `roots` (relative to `base`): repo-relative path and text, sorted. */
export function scannedFiles(base: string, roots: readonly string[] = SEND_POST_SCAN_ROOTS): Array<{ file: string; text: string }> {
  const files: string[] = [];
  for (const root of roots) {
    walkTree(join(base, root), (full: string, name: string, stat: Stats) => {
      if (stat.isDirectory()) return !SKIPPED_DIRS.has(name);
      if (SCANNED.test(name) && !name.endsWith('.d.ts')) files.push(full);
      return undefined;
    }, { followSymlinks: false });
  }
  return files.sort().map((full) => ({ file: toPosix(relative(base, full)), text: readFileSync(full, 'utf8') }));
}

/** The `/send` POST sites under `roots` (relative to `base`), files sorted. */
export function scanSendPostSites(base: string, roots: readonly string[] = SEND_POST_SCAN_ROOTS): SendPostSite[] {
  return scannedFiles(base, roots).flatMap(({ file, text }) => sendPostSitesIn(file, text));
}

/** The one key a site is compared by. */
export function siteKey(site: SendPostSite): string {
  return `${site.file}#${site.fn} ${site.callee}(…/send)`;
}

/** The readers the table has a column for, from the allowlist (in its order, once each). */
export function readersOfSites(sites: readonly AllowedSendPostSite[] = SEND_POST_SITES): SendReaderId[] {
  return [...new Set(sites.map((site) => site.reader))];
}
