/**
 * API Route: GET /api/worktrees/:id/current-output
 * Gets the current tmux output for a worktree (even if incomplete)
 *
 * Issue #3755: `?observe=1` adds `promptObservation` — one prompt observation
 * (`lib/prompt-observation`) of the same capture. Opt-in: this is the 5-second
 * polling path of every pane, and an observation mints a token; the callers
 * that need one (`commandmate prompt`, `commandmate wait`) ask for it.
 *
 * Issue #3956: `?fresh=1` reads the pane past the capture cache (TTL 5 s), the
 * way the WS streamer's `captureFreshPayload` does — through `buildCurrentOutput`'s
 * `freshCapture`, since a route may not reach `lib/tmux` itself. Opt-in for the
 * same reason as `observe`: `commandmate wait` re-reads a pane every 500 ms
 * after a `Stop` to see when it has settled, and two answers from one cached
 * capture would always agree.
 */

import { NextRequest, NextResponse } from 'next/server';
import { getDbInstance } from '@/lib/db/db-instance';
import { getWorktreeById } from '@/lib/db';
import { CLI_TOOL_IDS, isValidInstanceId, type CLIToolType } from '@/lib/cli-tools/types';
import { buildCurrentOutput } from '@/lib/session/current-output-builder';
import type { CurrentOutputResponseBody } from '@/lib/session/current-output-types';
import { resolveSessionTarget } from '@/lib/session/resolve-session-target';
import { getDetectorStalenessSnapshot } from '@/lib/detection/version-probes';
import { detectAgentMode } from '@/lib/detection/agent-mode';
import { isValidWorktreeId } from '@/lib/security/path-validator';
import { createLogger } from '@/lib/logger';
import { canonicalWorktreeId } from '@/lib/git/git-route-worktree';
import { resolveSessionName } from '@/lib/cli-tools/session-name';
import { checkSessionOwnership, foreignSessionErrorBody } from '@/lib/cli-tools/session-ownership';
import { observeSession } from '@/lib/prompt-observation/session';
import { getLaunchRoleEvidence } from '@/lib/session/role-launch';
import { isSessionStateUnreadableError, sessionStateUnreadableBody } from '@/lib/session/session-state-unreadable';

const logger = createLogger('api/current-output');

/** Issue #368: Derive from CLI_TOOL_IDS (DRY) */
function isCliTool(value: string | null): value is CLIToolType {
  return !!value && (CLI_TOOL_IDS as readonly string[]).includes(value);
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    // [SEC-DS4-F006] Validate worktree ID format (Issue #314)
    const { id: requestedWorktreeId } = await params;
    const id = canonicalWorktreeId(requestedWorktreeId);
    if (!isValidWorktreeId(id)) {
      return NextResponse.json(
        { error: 'Invalid worktree ID format' },
        { status: 400 }
      );
    }

    const db = getDbInstance();

    // Check if worktree exists
    const worktree = getWorktreeById(db, id);
    if (!worktree) {
      return NextResponse.json(
        { error: `Worktree '${id}' not found` },
        { status: 404 }
      );
    }

    const url = new URL(request.url);
    // An unknown `?cliTool` is dropped rather than refused, which is what this
    // route has always done. Passing it through would make the shared resolver
    // answer with a tool id no CLIToolManager knows.
    const cliToolParam = url.searchParams.get('cliTool');
    const requestedCliTool = isCliTool(cliToolParam) ? cliToolParam : undefined;

    // Issue #868: optional instance selector. Validate (embedded in session name)
    // and resolve to the primary instance (instanceId === cliToolId) when omitted.
    const instanceParam = url.searchParams.get('instance');
    if (instanceParam !== null && !isValidInstanceId(instanceParam)) {
      return NextResponse.json(
        { error: 'Invalid instance parameter' },
        { status: 400 }
      );
    }

    // Issue #1884: `?instance=` is resolved to a CLI tool here, through the one
    // shared resolver (Issue #1925, design §4 D5 決定 3). This route used to read
    // `?cliTool` and otherwise take the worktree default, ignoring the instance
    // entirely — so on a worktree whose default is claude, `?instance=opencode`
    // asked getTool('claude').isRunning(id, 'opencode') for a session named
    // `mcbd-claude-<id>-opencode` that has never existed. It answered
    // `isRunning: false` while the opencode session was generating, and
    // `commandmate wait --instance opencode` (which has no --agent to correct it
    // with) reported NOT_STARTED / exit 21 on a live agent.
    //
    // Read path, so a `?cliTool` the roster contradicts resolves rather than
    // failing: the roster wins and the contradiction ships in the payload
    // (DR3-015). See CurrentOutputPayload.conflict.
    const target = resolveSessionTarget(db, id, {
      instanceId: instanceParam ?? undefined,
      requestedCliTool,
    });

    if (target.conflict) {
      logger.warn('instance-tool-conflict:', {
        worktreeId: id,
        instanceId: target.conflict.instanceId,
        rosterCliTool: target.conflict.rosterCliTool,
        requestedCliTool: target.conflict.requestedCliTool,
      });
    }

    // Issue #2865: a same-named session another CommandMate server created is
    // not this worktree's — its output is never read back here.
    const sessionName = resolveSessionName(target.cliToolId, id, target.instanceId);
    const ownership = await checkSessionOwnership(sessionName, worktree.path);
    if (ownership.verdict === 'foreign') {
      // Issue #5027: refused for want of an answer, not because it is another
      // server's. `wait` stops on the 409 and keeps asking on this.
      if (ownership.unreadable) {
        return NextResponse.json(sessionStateUnreadableBody(), { status: 503 });
      }
      return NextResponse.json(foreignSessionErrorBody(sessionName, ownership.sessionPath), { status: 409 });
    }

    // Issue #1120: payload assembly is shared with the WS terminal streamer via
    // buildCurrentOutput() so the pull (HTTP) and push (WS) paths stay identical.
    // Issue #3956: past the capture cache only when asked. Every pane polls here
    // every 5 seconds, and the cache is what keeps those polls from each running
    // a capture.
    const resolution = { resolvedBy: target.resolvedBy, conflict: target.conflict };
    const payload =
      url.searchParams.get('fresh') === '1'
        ? await buildCurrentOutput(db, id, target.cliToolId, target.instanceId, resolution, { freshCapture: true })
        : await buildCurrentOutput(db, id, target.cliToolId, target.instanceId, resolution);

    // Issue #1929 (§4 D2 / DR3-013): whether the detector's rules were read off
    // the build that is installed. This is the 5-second polling path, so the
    // SNAPSHOT is used — it answers from a process-level cache or answers
    // `undefined` and probes in the background, and never awaits a child.
    // `detector` is therefore absent until the cache is warm, which the reader
    // must take as "not known yet" rather than "nothing is stale".
    // Issue #4452: the snapshot probes antigravity (`agy --version`) only with the
    // usage declaration or after antigravity was used here — this poll is not a use.
    //
    // Attached here rather than inside buildCurrentOutput on purpose: DR4-008
    // limits this to authenticated surfaces (`capture --json` / `commandmate
    // status`), and the builder is also the WS terminal streamer's payload.
    const staleness = getDetectorStalenessSnapshot();

    // Issue #2592: which permission mode the agent is in right now, read off the
    // frame this payload already carries.
    //
    // Attached HERE rather than inside `buildCurrentOutput`, for the same reason
    // `detector` above is: the builder is also the WebSocket terminal streamer's
    // payload, and a field added there changes a wire event that is emitted from
    // a module this change does not touch. The browser does not need it to,
    // either — `terminal_snapshot` ships `fullOutput` verbatim, so the pane
    // derives the mode from the frame on both delivery paths with the same pure
    // function, which is #1879's arrangement for `composerText` and is what
    // makes push and poll agree by construction rather than by two emitters
    // remembering to publish the same value (#2240's lesson).
    //
    // What this field is for is the paths that have no frame reader: `commandmate
    // capture --json` and anything else reading the HTTP contract. Always
    // present, never absent — `'unknown'` is the answer for a tool with no mode
    // cycle and for a frame that did not say, and a consumer must not read it as
    // "default" (see AGENT_MODE_UNKNOWN).
    const agentMode = detectAgentMode(target.cliToolId, payload.fullOutput);

    // Issue #4115: the process's generation and what it was started with, for
    // `capture --json`'s readers (`launch-worker` pins it). From memory, and absent
    // when this server did not start it, so this costs a poll nothing.
    const roleEvidence = getLaunchRoleEvidence({
      worktreeId: id,
      cliToolId: target.cliToolId,
      instanceId: target.instanceId,
    });
    const roleField = roleEvidence === null ? {} : { roleLaunch: roleEvidence };

    const body =
      staleness === undefined
        ? ({ ...payload, agentMode, ...roleField } satisfies CurrentOutputResponseBody)
        : ({ ...payload, agentMode, detector: { staleness }, ...roleField } satisfies CurrentOutputResponseBody);

    // Issue #3755: read off THIS payload, so the observation and the verdict
    // `wait` decides its exit on are one capture, not two. An observation that
    // fails is left off, never the payload: `wait` polls through here, and a
    // body without the field is what an older server sends.
    if (url.searchParams.get('observe') === '1') {
      try {
        const promptObservation = observeSession(
          id,
          { cliToolId: target.cliToolId, instanceId: target.instanceId, resolvedBy: target.resolvedBy },
          payload,
        );
        return NextResponse.json({ ...body, promptObservation }, { status: 200 });
      } catch (error: unknown) {
        // The message only: the frame is not logged.
        logger.warn('prompt-observation-failed:', {
          worktreeId: id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    return NextResponse.json(body, { status: 200 });
  } catch (error: unknown) {
    // Issue #5027: ahead of the error log, because every pane polls here every
    // 5 seconds and a tmux that is slow for a minute is not a server error.
    if (isSessionStateUnreadableError(error)) {
      return NextResponse.json(sessionStateUnreadableBody(), { status: 503 });
    }
    logger.error('error-getting-current-output:', { error: error instanceof Error ? error.message : String(error) });
    return NextResponse.json(
      { error: 'Failed to get current output' },
      { status: 500 }
    );
  }
}
