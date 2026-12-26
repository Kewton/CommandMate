/**
 * Issue #4863: the send route's extra-session refusal.
 *
 * Reads the request's mark header, judges the early check (a role send, before
 * the role is saved), judges the last check (right before the start), and
 * builds the 409 body. The decision itself lives in
 * `lib/verification/extra-session-refusal`.
 *
 * @module app/api/worktrees/[id]/send/send-extra-session
 */

import { NextResponse } from 'next/server';
import type Database from 'better-sqlite3';
import type { ICLITool } from '@/lib/cli-tools/types';
import type { SendAttemptReason } from '@/lib/session/send-attempt-types';
import { isSessionLaunchInFlight, settleSessionLaunch } from '@/lib/session/session-launch-flight';
import { isSessionStartTimeoutError } from '@/lib/session/session-start-error';
import { rethrowFenceRefusal } from '@/lib/session/terminal-fence';
import type { AskSendAnswer } from '@/types/ask-correlation';
import {
  findExtraSessionRefusal,
  type ExtraSessionRefusal,
} from '@/lib/verification/extra-session-refusal';
import { answerSessionStartTimeout } from './send-session-start';

/** The request header the CLI puts on a `/send` it wants judged. */
export const EXTRA_SESSION_REFUSAL_HEADER = 'x-commandmate-refuse-extra-session';

/** The code in the refusal body. */
export const EXTRA_SESSION_REFUSED_CODE = 'EXTRA_SESSION_REFUSED';

/** What the refusal needs from the route's request state. */
export interface ExtraSessionRefusalContext {
  db: Database.Database;
  worktreeId: string;
  sessionName: string;
  cliTool: ICLITool;
  instanceId: string | undefined;
  recordNotSent: (reason: SendAttemptReason) => void;
  relay: { withdraw?: boolean };
  ask: { askId: string | null; answer: AskSendAnswer | null };
}

/** Whether this request carries the extra-session mark (`: 1`). */
export function hasExtraSessionRefusalMark(request: { headers: { get(name: string): string | null } }): boolean {
  return request.headers.get(EXTRA_SESSION_REFUSAL_HEADER) === '1';
}

function isoStarted(task: ExtraSessionRefusal['task']): string {
  return (task.startedAt ?? task.createdAt).toISOString();
}

/** The 409 body, matching the extra-session refusal table's refusal body. */
function extraSessionRefusalBody(refusal: ExtraSessionRefusal): Record<string, unknown> {
  const { task, sessionName } = refusal;
  const startedAt = isoStarted(task);
  const instanceId = task.instanceId ?? task.cliToolId;
  return {
    error:
      `Task ${task.id} is ${task.status} since ${startedAt} in session ${sessionName}. `
      + `Send to that session with --agent ${task.cliToolId} --instance ${instanceId}, or pass --allow-extra-session to start a different session.`,
    code: EXTRA_SESSION_REFUSED_CODE,
    sendOutcome: 'not_sent',
    refusal: {
      taskId: task.id,
      status: task.status,
      startedAt,
      sessionName,
      cliToolId: task.cliToolId,
      instanceId,
      allowFlag: '--allow-extra-session',
    },
  };
}

/** Record the refusal as this request's attempt and answer it. */
function refuseExtraSession(ctx: ExtraSessionRefusalContext, refusal: ExtraSessionRefusal): NextResponse {
  ctx.recordNotSent('extra-session-refused');
  ctx.relay.withdraw = true;
  if (ctx.ask.answer && !ctx.ask.askId) {
    ctx.ask.answer = { ...ctx.ask.answer, sendState: 'not_sent' };
  }
  return NextResponse.json(extraSessionRefusalBody(refusal), { status: 409 });
}

/**
 * Early check for a send naming a role: only when a refusal prospect exists
 * (open task, baseline, not the destination session, mark present) wait out a
 * launch in flight and read `isRunning`. A running destination passes; a
 * stopped one is refused. A wait timeout answers as the route's own slow start.
 */
export async function refuseEarlyExtraSession(ctx: ExtraSessionRefusalContext): Promise<NextResponse | null> {
  const refusal = findExtraSessionRefusal(ctx.db, ctx.worktreeId, ctx.sessionName);
  if (!refusal) return null;
  let running: boolean;
  try {
    await settleSessionLaunch(ctx.sessionName, ctx.cliTool.name);
    running = await ctx.cliTool.isRunning(ctx.worktreeId, ctx.instanceId);
  } catch (error: unknown) {
    rethrowFenceRefusal(error);
    if (!isSessionStartTimeoutError(error)) throw error;
    ctx.recordNotSent('session-starting');
    return answerSessionStartTimeout(error.message, ctx.cliTool, ctx.worktreeId, ctx.instanceId);
  }
  if (running) return null;
  return refuseExtraSession(ctx, refusal);
}

/**
 * Whether the last check has to wait out a launch in flight before deciding:
 * only when the destination is stopped, a refusal prospect exists, and its
 * session is being started right now.
 */
export function extraSessionNeedsLaunchWait(ctx: ExtraSessionRefusalContext, running: boolean): boolean {
  if (running) return false;
  if (!isSessionLaunchInFlight(ctx.sessionName)) return false;
  return findExtraSessionRefusal(ctx.db, ctx.worktreeId, ctx.sessionName) !== null;
}

/**
 * Wait once for the launch in flight and read `isRunning` again. It waits only once
 * (the spec's decision); another launch that starts while the answer is read is not
 * waited for, and the pre-typing check (`requireSession`) handles it. The caller
 * decides synchronously in {@link judgeExtraSessionBeforeSend} before the start,
 * and does not await anything in between.
 *
 * A wait timeout is thrown on for the route's existing running try/catch to
 * answer as `SESSION_STARTING` with nothing typed.
 */
export async function rereadRunningAfterExtraSessionLaunch(ctx: ExtraSessionRefusalContext): Promise<boolean> {
  await settleSessionLaunch(ctx.sessionName, ctx.cliTool.name);
  return ctx.cliTool.isRunning(ctx.worktreeId, ctx.instanceId);
}

/**
 * The last check, synchronous: a running destination is allowed at once; a
 * stopped one with a refusal prospect is refused, otherwise null. The task read
 * is here, so after waiting out a launch it is the read right before the start,
 * and nothing awaits between this read and the start.
 */
export function judgeExtraSessionBeforeSend(
  ctx: ExtraSessionRefusalContext,
  running: boolean
): NextResponse | null {
  if (running) return null;
  const refusal = findExtraSessionRefusal(ctx.db, ctx.worktreeId, ctx.sessionName);
  if (!refusal) return null;
  return refuseExtraSession(ctx, refusal);
}
