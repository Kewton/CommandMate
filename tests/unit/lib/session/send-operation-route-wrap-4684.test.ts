/**
 * Issue #4684 PR2 (design `design-4684-pr2-s16.md` v2 §2, §6 T-S7・T-S6).
 *
 * T-S7: the shared mouth `answerWithRouteOperation(operation, run)` (in `send-operation-route`) finishes
 * the key the request took with its final answer — `run`'s answer when it returns one, a 500 whose
 * delivery is unknown when `run` throws (and the error goes out as it was: the mouth has no catch).
 * Without it a first that threw stays in flight, and every resend of the press waits
 * `getSendTimeoutMs()` and then answers 409 unknown.
 *
 * T-S6: each of the two routes calls `routeOperationFingerprint` with its own name
 * (`'prompt-response'`, `'respond'`), read off the source's syntax — so the same key on the other
 * route is a conflict, never a replay (with T-P3, which holds the same at the HTTP level).
 *
 * Red before the fix: T-S7's five and T-S6's two route rows (the mouth is not there yet — it is
 * looked up at run time so the file type-checks before the fix — and neither route calls the
 * fingerprint yet). Green before the fix: T-S6's control (`/send` and PR1's three keep their names).
 *
 * @vitest-environment node
 */

import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NextResponse } from 'next/server';
import * as sendOperationRoute from '@/lib/session/send-operation-route';
import type { KeyRouteOperationState } from '@/lib/session/send-operation-route';
import {
  claimSendOperation,
  clearSendOperationKeys,
  type SendOperationClaim,
} from '@/lib/session/send-operation-keys';
import type { SendOperationKey } from '@/types/send-operation-key';

const REPO_ROOT = process.cwd();

type AnswerWithRouteOperation = (
  operation: KeyRouteOperationState,
  run: () => Promise<NextResponse>,
) => Promise<NextResponse>;

/** The mouth, looked up at run time (absent before the fix: the `it` says so, red). */
function mouth(): AnswerWithRouteOperation {
  const found = (sendOperationRoute as unknown as Record<string, unknown>).answerWithRouteOperation;
  expect(typeof found, 'send-operation-route exports answerWithRouteOperation').toBe('function');
  return found as AnswerWithRouteOperation;
}

const newKey = (): SendOperationKey => `op-${randomUUID().replace(/-/g, '')}` as SendOperationKey;
const FINGERPRINT = 'fp-4684-wrap';

/** Take a new key: the request's first. */
function firstOf(key: SendOperationKey): KeyRouteOperationState {
  const claim = claimSendOperation({ worktreeId: 'wt-4684-wrap', operationKey: key }, FINGERPRINT, { keepWhenNotSent: true });
  expect(claim.kind).toBe('first');
  return { first: claim as Extract<SendOperationClaim, { kind: 'first' }> };
}

/** What the same key is now: the kept answer when it settled. */
function lookAgain(key: SendOperationKey): SendOperationClaim {
  return claimSendOperation({ worktreeId: 'wt-4684-wrap', operationKey: key }, FINGERPRINT, { keepWhenNotSent: true });
}

beforeEach(() => clearSendOperationKeys());
afterEach(() => clearSendOperationKeys());

describe('[#4684 PR2] T-S7: answerWithRouteOperation finishes the key with the final answer', () => {
  it('run answers: the mouth returns that very answer, and the key is kept with it', async () => {
    const key = newKey();
    const operation = firstOf(key);
    const answer = NextResponse.json({ success: true, answer: '1' }, { status: 200 });

    const returned = await mouth()(operation, async () => answer);

    expect(returned).toBe(answer);
    expect(lookAgain(key)).toEqual({ kind: 'replay', answer: { status: 200, body: { success: true, answer: '1' } } });
  });

  it('run answers a refusal (not sent): the key is still kept with it (keepWhenNotSent)', async () => {
    const key = newKey();
    const operation = firstOf(key);
    const refusal = { error: 'x', code: 'TOOL_POLICY_DENIED', sendOutcome: 'not_sent' };

    await mouth()(operation, async () => NextResponse.json(refusal, { status: 409 }));

    expect(lookAgain(key)).toEqual({ kind: 'replay', answer: { status: 409, body: refusal } });
  });

  it('run throws: the error goes out as it was, and the key is kept as a 500 whose delivery is unknown', async () => {
    const key = newKey();
    const operation = firstOf(key);
    const thrown = new Error('tmux went away');

    await expect(mouth()(operation, async () => { throw thrown; })).rejects.toBe(thrown);

    expect(lookAgain(key)).toEqual({
      kind: 'replay',
      answer: { status: 500, body: { error: 'The request ended with no answer', sendOutcome: 'unknown' } },
    });
  });

  it('a waiter on the first gets the final answer once run settles (no wait to the limit)', async () => {
    const key = newKey();
    const operation = firstOf(key);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });

    const first = mouth()(operation, async () => {
      await gate;
      return NextResponse.json({ success: true }, { status: 200 });
    });
    const waiting = lookAgain(key);
    expect(waiting.kind).toBe('wait');
    release();
    await first;

    expect(await (waiting as Extract<SendOperationClaim, { kind: 'wait' }>).answer).toEqual({ status: 200, body: { success: true } });
  });

  it('no first (a request with no key): run\'s answer goes out and nothing is kept', async () => {
    const answer = NextResponse.json({ success: true }, { status: 200 });

    expect(await mouth()({ first: null }, async () => answer)).toBe(answer);
    expect((globalThis as { __sendOperationKeys?: Map<string, unknown> }).__sendOperationKeys?.size ?? 0).toBe(0);
  });
});

/** The first argument of every `routeOperationFingerprint(…)` call in a source, as written. */
function fingerprintRouteNames(file: string): string[] {
  const text = readFileSync(join(REPO_ROOT, file), 'utf8');
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const names: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && node.expression.getText(source) === 'routeOperationFingerprint') {
      const [route] = node.arguments;
      names.push(route && ts.isStringLiteral(route) ? route.text : `<${route ? route.getText(source) : 'none'}>`);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return names;
}

describe('[#4684 PR2] T-S6: each route fingerprints with its own name', () => {
  it.each([
    ['src/app/api/worktrees/[id]/prompt-response/route.ts', 'prompt-response'],
    ['src/app/api/worktrees/[id]/respond/route.ts', 'respond'],
  ] as const)('%s calls routeOperationFingerprint(%j, …) once, and with no other name', (file, name) => {
    expect(fingerprintRouteNames(file)).toEqual([name]);
  });

  it('(control) PR1\'s routes and /send keep their names', () => {
    expect(fingerprintRouteNames('src/app/api/worktrees/[id]/send/route.ts')).toEqual(['send']);
    expect(fingerprintRouteNames('src/app/api/worktrees/[id]/direct-input/route.ts')).toEqual(['direct-input']);
    expect(fingerprintRouteNames('src/app/api/worktrees/[id]/special-keys/route.ts')).toEqual(['special-keys']);
    expect(fingerprintRouteNames('src/app/api/worktrees/[id]/interrupt/route.ts')).toEqual(['interrupt']);
  });
});
