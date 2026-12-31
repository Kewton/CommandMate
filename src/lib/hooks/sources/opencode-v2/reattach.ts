/**
 * CommandMate startup sweep for OpenCode V2 instances (Issue #2934).
 *
 * The role v1's `../opencode/reattach` plays, plus the password files:
 *
 *  - an instance whose tmux session is still alive gets its subscription back,
 *    from the persisted port and the password file on disk (D5, last row);
 *  - an instance of ours that nothing uses any more has its port assignment
 *    dropped and its password file deleted (D3);
 *  - everything else is left alone (Issue #5062).
 *
 * The state directory is shared by every CommandMate of the OS user, and a
 * server can only ask tmux about sessions of its own namespace: another
 * server's live instance answers "no such session" as well. So an instance is
 * deleted only when all of these hold ({@link settleInstance} asks,
 * {@link deleteIfUnchanged} is the one place that deletes):
 *
 *  - the password file carries this server's mark (`./secrets`);
 *  - tmux said the session is absent — not that it could not be asked;
 *  - nothing on the persisted port accepts the password. tmux also says
 *    "absent" of a live session whose socket it cannot find;
 *  - the file and the port entry are still the ones that were judged. The sweep
 *    is not awaited, so an instance can be started while it asks.
 *
 * What is looked at is the union of the password files and the persisted ports,
 * so a password left behind by a crash is swept even when its port entry is not.
 *
 * Fail-open and never rejects.
 *
 * @module lib/hooks/sources/opencode-v2/reattach
 */

import { extractCliToolId, extractInstanceId, extractWorktreeId } from '@/lib/auto-yes-state';
import type { SessionPresence } from '@/lib/cli-tools/session-presence';
import { createLogger } from '@/lib/logger';
import type { AgentInstanceRef } from '../types';
import {
  forgetOpencodeV2PortByKey,
  readPersistedOpencodeV2Ports,
  type OpencodeV2PortAssignment,
} from './ports';
import { isOpencodeV2ServerOurs, resumeOpencodeV2EventStream } from './runtime';
import {
  listOpencodeV2PasswordKeys,
  readOpencodeV2PasswordOwnership,
  removeOpencodeV2PasswordByKey,
} from './secrets';
import { OPENCODE_V2_CLI_TOOL_ID } from './tool-id';

const logger = createLogger('lib/hooks/sources/opencode-v2/reattach');

/** What one sweep did. */
export interface OpencodeV2ReattachReport {
  /** Instances with a password file or a persisted port. */
  known: number;
  /** Of those, instances whose tmux session is alive and which are not another server's. */
  candidates: number;
  /** Of the candidates, instances whose subscription is open again. */
  reattached: number;
  /** Instances of ours whose leftovers were deleted because nothing uses them. */
  swept: number;
}

/**
 * Instances whose files were left alone, by reason (Issue #5062). For the log:
 * `known` is always `candidates + swept` plus these three.
 */
interface OpencodeV2KeptCounts {
  /** Another CommandMate's. */
  keptOther: number;
  /** The files do not say whose they are, and there is no live session. */
  keptUnmarked: number;
  /** Ours, but not known to be dead, changed while asking, or not deletable. */
  keptUnknown: number;
}

/** How the sweep left one instance. */
type SweepOutcome = 'reattached' | 'not-reattached' | 'swept' | keyof OpencodeV2KeptCounts;

/** Collaborators, replaceable in tests. */
export interface OpencodeV2ReattachDeps {
  /** What tmux says about the instance's session. */
  probePane: (target: AgentInstanceRef) => Promise<SessionPresence>;
  /** Whether the server on `port` accepts the instance's password. */
  isServerOurs: (target: AgentInstanceRef, port: number) => Promise<boolean>;
  resolveWorktreePath: (worktreeId: string) => string | null;
  resume: (target: AgentInstanceRef, worktreePath: string) => Promise<boolean>;
}

/** The instance a composite key names, when it is an OpenCode V2 key. */
export function opencodeV2TargetOfKey(key: string): AgentInstanceRef | null {
  if (extractCliToolId(key) !== OPENCODE_V2_CLI_TOOL_ID) return null;
  const worktreeId = extractWorktreeId(key);
  const instanceId = extractInstanceId(key);
  if (worktreeId.length === 0 || instanceId === null || instanceId.length === 0) return null;
  return { worktreeId, cliToolId: OPENCODE_V2_CLI_TOOL_ID, instanceId };
}

async function defaultDeps(): Promise<OpencodeV2ReattachDeps> {
  const { probeInstanceSession } = await import('@/lib/cli-tools/session-presence');
  let resolveWorktreePath: (worktreeId: string) => string | null = () => null;
  try {
    const [{ getDbInstance }, { getWorktreeById }] = await Promise.all([
      import('@/lib/db/db-instance'),
      import('@/lib/db'),
    ]);
    const db = getDbInstance();
    resolveWorktreePath = (worktreeId) => getWorktreeById(db, worktreeId)?.path ?? null;
  } catch (error) {
    logger.warn('opencode-v2-reattach-worktree-lookup-unavailable', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return {
    probePane: (target) =>
      probeInstanceSession(OPENCODE_V2_CLI_TOOL_ID, target.worktreeId, target.instanceId),
    isServerOurs: isOpencodeV2ServerOurs,
    resolveWorktreePath,
    resume: resumeOpencodeV2EventStream,
  };
}

/**
 * The code only: the message of an `fs` error names the file, and with it the
 * worktree.
 */
function logInstanceFailure(error: unknown): void {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  logger.warn('opencode-v2-reattach-instance-failed', {
    code: typeof code === 'string' ? code : 'unknown',
  });
}

/** Subscribe to a live instance again. A failure leaves it to the lazy resume. */
async function rejoinInstance(target: AgentInstanceRef, deps: OpencodeV2ReattachDeps): Promise<boolean> {
  try {
    const worktreePath = deps.resolveWorktreePath(target.worktreeId);
    return worktreePath !== null && (await deps.resume(target, worktreePath));
  } catch (error) {
    logInstanceFailure(error);
    return false;
  }
}

/**
 * Delete an instance's port entry and password file, if both are still the ones
 * that were judged. No `await` in here: nothing in this process can write
 * between the comparison and the deletion.
 *
 * The port first. The mark is in the password file, so a deletion that breaks
 * off half way leaves what the next startup needs to finish it.
 *
 * @returns Whether both are gone
 */
function deleteIfUnchanged(
  key: string,
  stamp: string | null,
  port: OpencodeV2PortAssignment | undefined
): boolean {
  const isSameFile = (): boolean => {
    const now = readOpencodeV2PasswordOwnership(key);
    return now.owner === 'own' && now.stamp !== null && now.stamp === stamp;
  };
  const portNow = readPersistedOpencodeV2Ports()[key];
  if (portNow?.port !== port?.port || portNow?.updatedAt !== port?.updatedAt) return false;
  if (!isSameFile()) return false;
  forgetOpencodeV2PortByKey(key);
  // Again: another process may have written its own since.
  if (!isSameFile()) return false;
  removeOpencodeV2PasswordByKey(key);
  return true;
}

/** Decide about one instance, and do it. */
async function settleInstance(
  key: string,
  target: AgentInstanceRef,
  deps: OpencodeV2ReattachDeps
): Promise<SweepOutcome> {
  const { owner, stamp } = readOpencodeV2PasswordOwnership(key);
  const port = readPersistedOpencodeV2Ports()[key];
  if (owner === 'other') return 'keptOther';

  let pane: SessionPresence;
  try {
    pane = await deps.probePane(target);
  } catch {
    pane = 'unknown';
  }
  if (pane === 'present') {
    return (await rejoinInstance(target, deps)) ? 'reattached' : 'not-reattached';
  }

  const isDead =
    owner === 'own' &&
    pane === 'absent' &&
    (port === undefined || !(await deps.isServerOurs(target, port.port)));
  if (isDead && deleteIfUnchanged(key, stamp, port)) return 'swept';
  return owner === 'none' ? 'keptUnmarked' : 'keptUnknown';
}

/**
 * Re-subscribe live instances and sweep our dead ones.
 *
 * @param deps - Collaborators; production passes none
 */
export async function reattachOpencodeV2EventStreams(
  deps?: OpencodeV2ReattachDeps
): Promise<OpencodeV2ReattachReport> {
  const report: OpencodeV2ReattachReport = { known: 0, candidates: 0, reattached: 0, swept: 0 };
  try {
    const keys = new Set<string>([
      ...listOpencodeV2PasswordKeys(),
      ...Object.keys(readPersistedOpencodeV2Ports()),
    ]);
    const entries: { key: string; target: AgentInstanceRef }[] = [];
    for (const key of keys) {
      const target = opencodeV2TargetOfKey(key);
      if (target !== null) entries.push({ key, target });
    }
    report.known = entries.length;
    if (entries.length === 0) return report;

    const resolved = deps ?? (await defaultDeps());
    const outcomes = await Promise.all(
      entries.map(async ({ key, target }): Promise<SweepOutcome> => {
        try {
          return await settleInstance(key, target, resolved);
        } catch (error) {
          logInstanceFailure(error);
          return 'keptUnknown';
        }
      })
    );
    const count = (outcome: SweepOutcome): number => outcomes.filter((each) => each === outcome).length;
    report.reattached = count('reattached');
    report.candidates = report.reattached + count('not-reattached');
    report.swept = count('swept');
    const kept: OpencodeV2KeptCounts = {
      keptOther: count('keptOther'),
      keptUnmarked: count('keptUnmarked'),
      keptUnknown: count('keptUnknown'),
    };
    logger.info('opencode-v2-reattach-complete', { ...report, ...kept });
    return report;
  } catch (error) {
    logger.warn('opencode-v2-reattach-failed', {
      error: error instanceof Error ? error.message : String(error),
    });
    return report;
  }
}
