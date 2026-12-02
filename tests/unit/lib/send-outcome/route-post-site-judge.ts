/**
 * Issue #4684 (PR1 T-G1, PR2 T-G2; design `design-4684-pr2-s16.md` v2 §5): the judge of "does this
 * POST site carry a new `operationKey` per call", read off the syntax of a site K1's scanner
 * (`send-post-sites-k1.ts`, `routePostSiteNodesIn`) found. A site carries a key when:
 *
 *  1. the request's `body: JSON.stringify(x)` — `x` an object literal in the function (or a `const`
 *     holding one) — has its own `operationKey` field (one in a ternary or a conditional spread does
 *     not count: E1, a key in one branch only);
 *  2. the innermost function around the URL literal (`isFunctionLike`, a nameless arrow included —
 *     not the name the site is given by: E3) calls `newSendOperationKey()` itself, so each call of
 *     the sending function (one press) makes a new key;
 *  3. (PR2) that `operationKey` field's value IS the call `newSendOperationKey()`, and no spread
 *     follows it in the literal (review b's E03・E08・E11・E16: a key kept in a ref, `undefined`, a
 *     spread after it that may replace it).
 *
 * 3 is read after 1 and 2, so a site that fails 1 or 2 keeps the reason it had under PR1. The URL may be
 * a branch of a conditional that is the call's argument (the split's one fetch for both routes); PR1's
 * three sites have none, so their judgement is unchanged.
 *
 * The one judge of both guards: T-G1 (`key-route-post-sites-4684`, PR1's three routes) and T-G2
 * (`prompt-answer-post-sites-4684`, PR2's two) — design §5, §8.
 *
 * {@link scanRouteSitesOnce} reads the repository for a set of segments once per test file (the
 * T-G1 slowness, design §8: the scan was read four times, every file parsed), and parses only the
 * files whose text names one of the segments. Out of range, as K1's: a URL built by concatenation
 * or returned by a helper is not seen, nor one whose segment is written with escapes.
 *
 * Read by name: `newSendOperationKey` is the callee's text. A local function of the same name, or another
 * function imported `as newSendOperationKey`, is out of range (review b P3-2; T-E4's rows bind the key
 * per press by behaviour).
 */

import ts from 'typescript';
import {
  isFunctionLike,
  routePostSiteNodesIn,
  scannedFiles,
  type RoutePostSiteNode,
} from './send-post-sites-k1';

const scans = new Map<string, RoutePostSiteNode[]>();

/**
 * The POST sites of the routes `segments` under `base`'s scanned roots, read once per segment set
 * (per test file: vitest gives each file its own module). Only a file whose text names a segment is
 * parsed — a file that does not cannot hold a literal whose last segment is one of them.
 */
export function scanRouteSitesOnce(base: string, segments: readonly string[]): RoutePostSiteNode[] {
  const at = `${base}\0${segments.join('\0')}`;
  let found = scans.get(at);
  if (!found) {
    found = scannedFiles(base)
      .filter(({ text }) => segments.some((segment) => text.includes(segment)))
      .flatMap(({ file, text }) => routePostSiteNodesIn(file, text, segments));
    scans.set(at, found);
  }
  return found;
}

/** The judge's answer: whether the site carries a new key per call, and the reason when it does not. */
export interface KeyJudgement {
  carries: boolean;
  reason: string;
}

export function innermostFunction(node: ts.Node): ts.Node | undefined {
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
export function requestBodyLiteral(found: RoutePostSiteNode): ts.ObjectLiteralExpression | string {
  // PR2: the split's one fetch picks its URL with a conditional (`decisionId ? …/respond :
  // …/prompt-response`), so the argument is the conditional that holds the literal as a branch.
  let url: ts.Node = found.literal;
  while (url.parent && (ts.isParenthesizedExpression(url.parent)
    || (ts.isConditionalExpression(url.parent) && url.parent.condition !== url))) {
    url = url.parent;
  }
  const call = url.parent;
  if (!call || !ts.isCallExpression(call)) return 'the URL is not a call\'s argument';
  const at = call.arguments.findIndex((arg) => arg === url);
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

function isNewKeyCall(node: ts.Node, source: ts.SourceFile): boolean {
  return ts.isCallExpression(node) && node.expression.getText(source) === 'newSendOperationKey' && node.arguments.length === 0;
}

/** §5's 1 and 2 (PR1's T-G1, unchanged). */
function judgeKeyPr1(found: RoutePostSiteNode): KeyJudgement {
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

/** The reasons rule 3 gives. */
export const KEY_VALUE_NOT_NEW_CALL = 'operationKey is not newSendOperationKey() itself';
export const KEY_SPREAD_AFTER = 'a spread after operationKey may replace it';

/** §5's 1, 2 and 3 (PR2): 3 is read only once 1 and 2 hold. */
export function judgeKey(found: RoutePostSiteNode): KeyJudgement {
  const first = judgeKeyPr1(found);
  if (!first.carries) return first;
  const literal = requestBodyLiteral(found) as ts.ObjectLiteralExpression;
  const at = literal.properties.findIndex((property) =>
    (ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property))
    && ts.isIdentifier(property.name) && property.name.text === 'operationKey');
  const field = literal.properties[at];
  if (!ts.isPropertyAssignment(field) || !isNewKeyCall(field.initializer, found.source)) {
    return { carries: false, reason: KEY_VALUE_NOT_NEW_CALL };
  }
  if (literal.properties.slice(at + 1).some((property) => ts.isSpreadAssignment(property))) {
    return { carries: false, reason: KEY_SPREAD_AFTER };
  }
  return { carries: true, reason: '' };
}
