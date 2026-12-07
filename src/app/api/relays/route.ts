/**
 * API Route: GET/POST /api/relays — the relay ledger (Issue #2377).
 *
 * `GET` answers the two questions every reader of a relay has: what does this
 * session owe, and what is it waiting for. `POST` opens one, and is where
 * `commandmate send --reply-to` lands; with `bind: true` (Issue #3957) the
 * relay is answered only from the send that names it (`relayId` on
 * `POST /api/worktrees/:id/send`).
 *
 * The loop guard lives behind `POST` rather than in the CLI because its input is
 * `chat_messages` — "was the last thing this session was told a relayed
 * message?" — which no CLI can read. See `lib/relay/relay-service`.
 *
 * Every refusal carries a stable `code`; the CLI branches on it and exits 2, so
 * a chain that was blocked reads as a decision rather than as an HTTP failure.
 *
 * Issue #4437: a relay with antigravity at either end is refused with 409
 * `RELAY_TOOL_POLICY_DENIED` and a `policy` naming the end (`endpoint`) — no row,
 * no system line. Lifted only by the server's usage declaration.
 *
 * Issue #4496: `to.cliToolId` (optional) is the tool the send asked for; an ad-hoc
 * `to` instance is judged by it rather than by the worktree's default.
 */

import { NextRequest, NextResponse } from 'next/server';
import { getDbInstance } from '@/lib/db/db-instance';
import {
  countHeldRelays,
  countRelays,
  listOpenRelaysForWorktree,
  listRelaysWithDeliveryHold,
} from '@/lib/db/relay-db';
import { openRelay, readSessionRelays } from '@/lib/relay/relay-service';
import { listClosedBlockedRelays, withLastDeliveryBlocks } from '@/lib/relay/relay-delivery-block';
import { resolveRelayTtlMs } from '@/lib/relay/relay-policy';
import { toRelayResponse, toRelayResponses } from '@/lib/relay/relay-response';
import { isCliToolType, isValidInstanceId, type CLIToolType } from '@/lib/cli-tools/types';
import { canonicalWorktreeId } from '@/lib/git/git-route-worktree';
import { WORKTREE_ID_PATTERN } from '@/lib/security/path-validator';
import { createLogger } from '@/lib/logger';
import { readJsonObjectBody } from '@/lib/api/read-json-body';
import { toolPolicyDetail } from '@/app/api/worktrees/[id]/send/send-tool-policy';

const logger = createLogger('api/relays');

/** Longest metrics window a `days` query may ask for. */
const MAX_RELAY_METRICS_DAYS = 90;

/** One endpoint as the request body spells it. */
interface RelayEndpointBody {
  worktreeId?: unknown;
  instanceId?: unknown;
  /**
   * Issue #4496: on `to`, the tool the send asked for (`send --agent`), which rule 0
   * judges an ad-hoc instance by. Absent (an older CLI): the instance's own resolution.
   */
  cliToolId?: unknown;
}

interface CreateRelayBody {
  from?: RelayEndpointBody;
  to?: RelayEndpointBody;
  allowRelayChain?: unknown;
  ttlMs?: unknown;
  /** Issue #3957: `true` from a CLI that will pass the relay id to its send. */
  bind?: unknown;
  /**
   * Issue #4492 PR1: who opened the relay — the CLI sends it on `--reply-to self`
   * only, as the `from` it resolved itself. Written to the `relay-request-parent`
   * observation line only.
   */
  openedBy?: RelayEndpointBody;
}

/** Validate one endpoint, canonicalising the worktree id the way sends do. */
function readEndpoint(
  value: RelayEndpointBody | undefined,
  label: string
): { worktreeId: string; instanceId: string } | string {
  if (!value || typeof value.worktreeId !== 'string' || value.worktreeId.trim() === '') {
    return `${label}.worktreeId is required`;
  }
  if (typeof value.instanceId !== 'string' || !isValidInstanceId(value.instanceId)) {
    return `${label}.instanceId must be an alphanumeric/underscore/hyphen identifier`;
  }
  return {
    worktreeId: canonicalWorktreeId(value.worktreeId.trim()),
    instanceId: value.instanceId,
  };
}

/** Issue #4496: the 400 for a `to.cliToolId` that names no CLI tool. */
const TO_CLI_TOOL_INVALID = 'to.cliToolId must be a CLI tool id';

/** Issue #4496: the `to` end's requested tool (absent → undefined); null when malformed. */
function readRequestedCliTool(value: RelayEndpointBody | undefined): CLIToolType | undefined | null {
  const raw = value?.cliToolId;
  if (raw === undefined) return undefined;
  return typeof raw === 'string' && isCliToolType(raw) ? raw : null;
}

/**
 * Issue #4492 PR1: the optional `openedBy`, or undefined.
 *
 * Undefined for anything that is not a well-formed worktree id plus instance id
 * — a missing field, a wrong type, an empty or malformed id (review a P3-4:
 * `WORKTREE_ID_PATTERN` for the worktree id, `isValidInstanceId` for the
 * instance id) — and never a 400: the field is a note in a log, and a caller that
 * cannot fill it in (an older CLI, a script) must go on opening the relay as it
 * always has (I-API, issue #4492 B4). Nothing here is trusted either: it is only
 * written to the observation log — never judged, never stored, never answered.
 */
function readOpenedBy(value: RelayEndpointBody | undefined): { worktreeId: string; instanceId: string } | undefined {
  if (!value || typeof value.worktreeId !== 'string' || typeof value.instanceId !== 'string') return undefined;
  const worktreeId = value.worktreeId.trim();
  // Issue #4492 (review a P3-4): the server's own shapes for a worktree id and an
  // instance id. Unlike `from`/`to`, no worktree lookup and no 400.
  if (!WORKTREE_ID_PATTERN.test(worktreeId) || !isValidInstanceId(value.instanceId)) return undefined;
  return { worktreeId: canonicalWorktreeId(worktreeId), instanceId: value.instanceId };
}

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const rawWorktree = searchParams.get('worktree');
    const instanceId = searchParams.get('instance');
    const daysParam = searchParams.get('days');

    if (instanceId !== null && !isValidInstanceId(instanceId)) {
      return NextResponse.json({ error: 'Invalid instance parameter' }, { status: 400 });
    }

    let since: number | undefined;
    if (daysParam !== null) {
      const days = Number(daysParam);
      if (!Number.isInteger(days) || days < 1 || days > MAX_RELAY_METRICS_DAYS) {
        return NextResponse.json(
          { error: `days must be an integer 1..${MAX_RELAY_METRICS_DAYS}` },
          { status: 400 }
        );
      }
      since = Date.now() - days * 24 * 60 * 60 * 1000;
    }

    const db = getDbInstance();
    const worktreeId = rawWorktree ? canonicalWorktreeId(rawWorktree) : null;

    // The two-sided view is only meaningful for one session; a worktree-wide
    // query answers with everything open at either of its ends instead.
    const sided =
      worktreeId && instanceId
        ? readSessionRelays(db, { worktreeId, instanceId })
        : { owed: [], awaiting: [] };
    const open = worktreeId ? listOpenRelaysForWorktree(db, worktreeId) : [];
    // Issue #4064: payloads whose delivery may have reached the requester,
    // open relays or closed — a cancel or an expiry does not make them moot.
    const held = listRelaysWithDeliveryHold(
      db,
      worktreeId && instanceId
        ? { endpoint: { worktreeId, instanceId } }
        : { worktreeId: worktreeId ?? undefined }
    );

    // Issue #4105: each relay carries what the last delivery attempt of its
    // current payload stopped for (`lastDeliveryBlock`, null = no
    // observation). Read-only, never throws, and not one of the counts.
    return NextResponse.json(
      {
        // Issue #4538: no relay answers with `requesterTool` (`toRelayResponse`).
        owed: toRelayResponses(withLastDeliveryBlocks(db, sided.owed)),
        awaiting: toRelayResponses(withLastDeliveryBlocks(db, sided.awaiting)),
        open: toRelayResponses(withLastDeliveryBlocks(db, open)),
        held: toRelayResponses(withLastDeliveryBlocks(db, held)),
        // Issue #4193: closed relays (an expiry notice, in practice) whose
        // payload to the requester is still undelivered and whose last attempt
        // stopped. Kept out of `owed` / `awaiting` / `open` and the counts;
        // scoped by the requester, the end the payload is going to.
        closedBlocked: toRelayResponses(
          listClosedBlockedRelays(
            db,
            worktreeId && instanceId
              ? { requester: { worktreeId, instanceId } }
              : { worktreeId: worktreeId ?? undefined }
          )
        ),
        counts: countRelays(db, {
          worktreeId: worktreeId ?? undefined,
          instanceId: worktreeId && instanceId ? instanceId : undefined,
          since,
        }),
        // Issue #4082: the held axis — every payload held as `uncertain` now,
        // open relays or closed, once each. Apart from `counts` (not one of
        // its states, never added to them) and not narrowed by `days`.
        heldCount: countHeldRelays(db, {
          worktreeId: worktreeId ?? undefined,
          instanceId: worktreeId && instanceId ? instanceId : undefined,
        }),
      },
      { status: 200 }
    );
  } catch (error: unknown) {
    logger.error('error-listing-relays:', {
      error: error instanceof Error ? error.message : String(error),
    });
    return NextResponse.json({ error: 'Failed to list relays' }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  try {
    const parsed = await readJsonObjectBody<CreateRelayBody>(request);
    if (!parsed.ok) return parsed.response;
    const body = parsed.body;

    const from = readEndpoint(body.from, 'from');
    if (typeof from === 'string') {
      return NextResponse.json({ error: from }, { status: 400 });
    }
    const to = readEndpoint(body.to, 'to');
    if (typeof to === 'string') {
      return NextResponse.json({ error: to }, { status: 400 });
    }

    const toCliToolId = readRequestedCliTool(body.to);
    if (toCliToolId === null) {
      return NextResponse.json({ error: TO_CLI_TOOL_INVALID }, { status: 400 });
    }

    const ttlMs =
      typeof body.ttlMs === 'number' ? resolveRelayTtlMs(body.ttlMs) : undefined;

    const result = openRelay(getDbInstance(), {
      from,
      to,
      allowRelayChain: body.allowRelayChain === true,
      ttlMs,
      bind: body.bind === true,
      toCliToolId,
      // Issue #4492 PR1: the observation line's only extra input, and the ledger's
      // and the answer's none at all (a malformed one reads as absent).
      openedBy: readOpenedBy(body.openedBy),
    });

    if (!result.ok) {
      const { code, message } = result.refusal;
      // 404 for "that worktree does not exist", 409 for the policy refusals
      // (the four loop rules and #4437's tool policy): the request was well formed and the server is healthy, the
      // arrangement it asks for is simply one the ledger will not hold.
      const status = code === 'RELAY_WORKTREE_NOT_FOUND' ? 404 : 409;
      // Issue #4437: the tool policy's refusal says which end and why.
      const toolPolicy = 'toolPolicy' in result.refusal ? result.refusal.toolPolicy : undefined;
      return NextResponse.json(
        toolPolicy
          ? { error: message, code, policy: { ...toolPolicyDetail(toolPolicy.decision), endpoint: toolPolicy.endpoint } }
          : { error: message, code },
        { status }
      );
    }

    // Issue #3957: `bindMode` at the top level too, so a CLI can confirm the
    // server understood `bind` (an older server answers without the key).
    return NextResponse.json({ relay: toRelayResponse(result.relay), bindMode: result.relay.bindMode }, { status: 201 });
  } catch (error: unknown) {
    logger.error('error-creating-relay:', {
      error: error instanceof Error ? error.message : String(error),
    });
    return NextResponse.json({ error: 'Failed to create relay' }, { status: 500 });
  }
}
