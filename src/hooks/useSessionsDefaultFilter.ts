/**
 * useSessionsDefaultFilter — the saved default condition of /sessions (Issue #4388).
 *
 * The page owns the condition; this hook reads the saved default
 * (`GET /api/settings/sessions-filter`), applies it to the page once, saves the
 * current condition as the default (`PUT`), puts it back, and says whether the
 * page is looking at something other than the default. Changes made on the page
 * are never saved implicitly: leaving the page and coming back starts again
 * from the default.
 *
 * The rules come from `@/lib/sessions-default-filter` and are not re-made here:
 * deleted roles are dropped by `applySessionsDefaultFilter`, the mark is
 * `differsFromDefault`.
 *
 * Invariants (each has a test in tests/unit/hooks/useSessionsDefaultFilter-4388.test.ts):
 * - I1: a change the user makes before the default arrives is not overwritten by it.
 * - I2: the default is applied once, after the role list is settled. When roles
 *   cannot be read, stored roles are kept as they are (not reported as deleted) —
 *   or, once a list was read, solved against the last list read plus the list the
 *   page still shows; the apply and `defaults` always use the same list (#4443).
 *   A default applied while the roles cannot be read keeps its own roles too, so a
 *   role made elsewhere after the last read does not fall out of it.
 * - I3: a failed save changes neither the condition nor the default; of
 *   overlapping saves only the latest request's result is adopted.
 * - I3' / I3'': saves are serial — the next PUT goes out only after the previous
 *   one answered, and of the clicks made meanwhile only the last waits. The wait
 *   lives in module state, one per destination (the PUT URL), so it survives
 *   leaving the page and coming back; another destination is never held back.
 *   So within one tab the server's last write is the default this page shows.
 *   (Two tabs saving at once are out of scope: that needs a version on the server.)
 * - K8-I2 (#4442): the read reads this tab's own writes. A GET made while a PUT to the
 *   same place is out (or waiting), even one sent by an earlier visit, waits for the lane
 *   to empty; if one of our writes succeeded after the GET went out, its value is the
 *   default, otherwise the GET's. A failed write is never taken (I3). The lane keeps its
 *   write generation (`answered`) and its last success for this.
 * - I4: nothing saved / the read failed → the page is left as it is (no filter).
 * - I5: `differs` is `differsFromDefault(current, default)` and nothing else.
 * - I6 / I6': "every chosen role was deleted" is not "no role chosen": when nothing
 *   else is left, the deleted ids stay in the condition so the list stays narrowed
 *   (0 rows) instead of showing everything. "Nothing else is left" is the filter's
 *   own judgement (`isEmptyFilter`: `compileBranchPattern` + `hasRoleCondition`,
 *   whitespace trimmed there), not a copy.
 * - I8: the deleted-role notice is derived every render — the ids of the current
 *   condition (and, while the page shows the default, of the saved default) that
 *   are not among the roles that exist. It is not a separate state a save clears.
 *   Only a list read now (`ready`) says a role does not exist: while the roles are
 *   unavailable or loading there is no notice, and the default keeps a role that is
 *   on the last list read or on the list the page still shows (#4443).
 * - I7: a GET is guarded by its own effect's flag; an older reply (StrictMode
 *   runs the effect twice) is dropped, success or failure.
 *
 * @module hooks/useSessionsDefaultFilter
 */

'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ApiError, SESSIONS_DEFAULT_FILTER_PATH, sessionsApi } from '@/lib/api-client';
import { applySessionsDefaultFilter, differsFromDefault } from '@/lib/sessions-default-filter';
import { compileBranchPattern, hasRoleCondition } from '@/lib/sessions-filter';
import type { SessionsDefaultFilterResponse, SessionsFilterCondition } from '@/types/sessions-default-filter';

/**
 * Whether the role list can be used to tell a deleted role.
 * - `loading`: not read yet — wait.
 * - `ready`: read; a stored role missing from it was deleted.
 * - `unavailable`: could not be read — do not judge (keep stored roles).
 */
export type SessionsRolesReadiness = 'loading' | 'ready' | 'unavailable';

export type SessionsDefaultSaveError =
  | { kind: 'invalid'; detail: string }
  | { kind: 'failed' };

export interface UseSessionsDefaultFilterOptions {
  /** The condition the page shows now. */
  current: SessionsFilterCondition;
  /** Ids of the roles that exist (used when `rolesReadiness` is `ready`). */
  existingRoleIds: readonly string[] | null;
  rolesReadiness: SessionsRolesReadiness;
  /** Replace the page's condition. */
  apply: (condition: SessionsFilterCondition) => void;
}

export interface UseSessionsDefaultFilterResult {
  /** The default as it applies now (deleted roles dropped when known); null = none. */
  defaults: SessionsFilterCondition | null;
  /** True once a saved default is known. */
  hasDefault: boolean;
  /** The current condition is not the default (I5). */
  differs: boolean;
  /** Role ids dropped from the default because they were deleted. */
  droppedRoleIds: string[];
  /** Call on every change the user makes to the condition (I1). */
  noteUserChange: () => void;
  /** Put the default back (no-op when there is none). */
  resetToDefault: () => void;
  /** Save the current condition as the default. */
  saveAsDefault: () => Promise<void>;
  saving: boolean;
  saved: boolean;
  saveError: SessionsDefaultSaveError | null;
}

function copyCondition(c: SessionsFilterCondition): SessionsFilterCondition {
  return { ...c, roleIds: [...c.roleIds] };
}

/**
 * The default against the roles that exist now. Deleted roles are left out
 * (`applySessionsDefaultFilter`), except that when that would leave no condition
 * at all, the deleted ids are kept: they match nothing, so the list stays
 * narrowed instead of widening to every session (I6 / I6').
 */
function resolveDefault(
  stored: SessionsFilterCondition,
  existingRoleIds: readonly string[]
): SessionsFilterCondition {
  const result = applySessionsDefaultFilter(stored, existingRoleIds);
  if (result.droppedRoleIds.length > 0 && isEmptyFilter(result.condition)) {
    return { ...result.condition, roleIds: [...result.droppedRoleIds] };
  }
  return result.condition;
}

/**
 * True when the condition sets nothing, judged only by /sessions' own filter
 * (src/lib/sessions-filter.ts): no branch pattern (empty / whitespace-only, the
 * trim is there) and no role condition (I6').
 */
function isEmptyFilter(c: SessionsFilterCondition): boolean {
  const branch = compileBranchPattern(c.branchPattern);
  return branch.regex === null && branch.error === null && !hasRoleCondition(c);
}

function missingRoleIds(ids: readonly string[], existing: readonly string[]): string[] {
  return ids.filter((id) => !existing.includes(id));
}

/** How one queued save ended. `superseded`: a later click replaced it before it was sent. */
export type SerialSaveResult<T> =
  | { status: 'fulfilled'; value: T }
  | { status: 'rejected'; reason: unknown }
  | { status: 'superseded' };

interface SaveJob {
  send: () => Promise<unknown>;
  settle: (result: SerialSaveResult<unknown>) => void;
}
interface SaveLane {
  busy: boolean;
  pending: SaveJob | null;
  /** How many sends of this lane have answered (success or failure): the lane's write generation. */
  answered: number;
  /** K8-I2: the last send that succeeded, with the generation it answered at. A failure never lands here (I3). */
  lastSuccess: { answered: number; value: unknown } | null;
  /** Called once the lane has nothing out and nothing waiting. */
  idleWaiters: Array<() => void>;
}

/** I3'': one lane per destination, outside any mount, so a remounted page still waits. */
const saveLanes = new Map<string, SaveLane>();

function laneOf(key: string): SaveLane {
  let lane = saveLanes.get(key);
  if (!lane) {
    lane = { busy: false, pending: null, answered: 0, lastSuccess: null, idleWaiters: [] };
    saveLanes.set(key, lane);
  }
  return lane;
}

async function drainLane(lane: SaveLane, first: SaveJob): Promise<void> {
  lane.busy = true;
  let job: SaveJob | null = first;
  while (job) {
    let result: SerialSaveResult<unknown>;
    try {
      result = { status: 'fulfilled', value: await job.send() };
    } catch (reason) {
      result = { status: 'rejected', reason };
    }
    lane.answered += 1;
    if (result.status === 'fulfilled') lane.lastSuccess = { answered: lane.answered, value: result.value };
    job.settle(result);
    job = lane.pending;
    lane.pending = null;
  }
  lane.busy = false;
  const waiters = lane.idleWaiters.splice(0);
  for (const wake of waiters) wake();
}

/** Resolves once `lane` has no send out and none waiting (at once when it is idle already). */
function whenLaneIdle(lane: SaveLane): Promise<void> {
  if (!lane.busy) return Promise.resolve();
  return new Promise((resolve) => lane.idleWaiters.push(resolve));
}

/**
 * Send to `key` one at a time: while a send is out, the latest call waits and an
 * earlier waiting call is answered `superseded` without being sent. Different keys
 * never wait for each other.
 */
export function sendSerially<T>(key: string, send: () => Promise<T>): Promise<SerialSaveResult<T>> {
  const target = laneOf(key);
  return new Promise<SerialSaveResult<T>>((resolve) => {
    const job: SaveJob = { send, settle: (r) => resolve(r as SerialSaveResult<T>) };
    if (target.busy) {
      target.pending?.settle({ status: 'superseded' });
      target.pending = job;
      return;
    }
    void drainLane(target, job);
  });
}

/**
 * Tests only: empty the map of lanes, so one test's unanswered save does not hold the
 * next (a later call starts on a new lane with no last success). A lane already taken
 * out of the map is not touched: a read waiting on it wakes when its send answers.
 */
export function resetSessionsDefaultFilterSaveQueueForTests(): void {
  saveLanes.clear();
}

export function useSessionsDefaultFilter({
  current,
  existingRoleIds,
  rolesReadiness,
  apply,
}: UseSessionsDefaultFilterOptions): UseSessionsDefaultFilterResult {
  /** undefined = still reading; null = nothing saved or the read failed (I4). */
  const [stored, setStored] = useState<SessionsFilterCondition | null | undefined>(undefined);
  const [knownRoleIds, setKnownRoleIds] = useState<readonly string[] | null>(null);
  /**
   * I2 (r2): the default was applied while the roles could not be read (against the
   * remembered list), so its own roles were not judged deleted — and are not later either,
   * until a list is read again.
   */
  const [keepStoredRoles, setKeepStoredRoles] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [saveError, setSaveError] = useState<SessionsDefaultSaveError | null>(null);

  const mounted = useRef(true);
  const touched = useRef(false);
  const applied = useRef(false);
  /** Number of the latest save clicked on this mount: only its outcome is shown (I3). */
  const saveSeq = useRef(0);
  const applyRef = useRef(apply);
  applyRef.current = apply;

  useEffect(() => {
    mounted.current = true;
    // I7: this effect's own flag — a later run (StrictMode) makes this reply stale.
    let active = true;
    // K8-I2: the read must see this tab's own writes to the same place, even one an
    // earlier visit sent. Note how many of them had answered when the GET went out.
    const lane = laneOf(SESSIONS_DEFAULT_FILTER_PATH);
    const answeredAtRead = lane.answered;
    void (async () => {
      let next: SessionsFilterCondition | null;
      try {
        const body = await sessionsApi.getDefaultFilter();
        next = body.configured ? copyCondition(body.filter) : null;
      } catch {
        next = null; // I4: a failed read filters nothing.
      }
      // A PUT still out (or waiting) may be handled after this GET: wait for it to answer.
      await whenLaneIdle(lane);
      if (!active) return;
      // A write of ours (this mount's own saves included) that answered after the GET went out is at least as new as its
      // answer; a failed one wrote nothing (I3). Otherwise the GET is the latest.
      const own = lane.lastSuccess;
      if (own && own.answered > answeredAtRead) {
        next = copyCondition((own.value as SessionsDefaultFilterResponse).filter);
      }
      setStored(next);
    })();
    return () => {
      active = false;
      mounted.current = false;
    };
  }, []);

  // Remember the last role list that could be read, so a later failed re-read
  // does not make the default look different. A copy, so it is never the list passed now.
  useEffect(() => {
    if (rolesReadiness === 'ready' && existingRoleIds) setKnownRoleIds([...existingRoleIds]);
  }, [rolesReadiness, existingRoleIds]);

  const roleIdsForDefault = rolesReadiness === 'ready' && existingRoleIds ? existingRoleIds : knownRoleIds;
  // I2 (#4443): the list used is the one passed now only when it was read now; otherwise
  // it is the remembered one, which decides nothing is deleted (a role the page still
  // lists is kept). Asked of the list used (not of rolesReadiness again), so whatever
  // picks the list also decides the notice.
  const rolesReadNow = roleIdsForDefault !== null && roleIdsForDefault === existingRoleIds;
  const roleIdsToKeep = useMemo<readonly string[] | null>(() => {
    if (rolesReadNow || !roleIdsForDefault) return roleIdsForDefault;
    const kept = keepStoredRoles && stored ? stored.roleIds : [];
    return [...new Set([...roleIdsForDefault, ...(existingRoleIds ?? []), ...kept])];
  }, [rolesReadNow, roleIdsForDefault, existingRoleIds, keepStoredRoles, stored]);

  // I1 / I2 / I4: apply the default once, after the role list has settled, solved
  // against the same list as `defaults` (so it is not "different" right after it).
  useEffect(() => {
    if (applied.current || stored === undefined) return;
    if (stored === null) {
      applied.current = true;
      return;
    }
    if (rolesReadiness === 'loading') return;
    applied.current = true;
    // Applied against the remembered list: the default's own roles are not judged deleted.
    const keepRoles = !rolesReadNow && roleIdsToKeep !== null;
    if (keepRoles) setKeepStoredRoles(true);
    if (touched.current) return;
    if (roleIdsToKeep) {
      applyRef.current(resolveDefault(stored, keepRoles ? [...roleIdsToKeep, ...stored.roleIds] : roleIdsToKeep));
    } else {
      // No role list was ever read: keep the stored roles; nothing is reported as deleted.
      applyRef.current(copyCondition(stored));
    }
  }, [stored, rolesReadiness, rolesReadNow, roleIdsToKeep]);

  const defaults = useMemo<SessionsFilterCondition | null>(() => {
    if (!stored) return null;
    return roleIdsToKeep ? resolveDefault(stored, roleIdsToKeep) : stored;
  }, [stored, roleIdsToKeep]);

  // I5: the mark is this function's answer and nothing else.
  const differs = differsFromDefault(current, defaults);

  // I8: derived every render, never stored apart from the condition.
  const droppedRoleIds = useMemo(() => {
    // I2: only a list read now says a role is gone — not while unreadable or loading (#4443).
    if (!roleIdsForDefault || !rolesReadNow) return [];
    const ids = new Set(missingRoleIds(current.roleIds, roleIdsForDefault));
    if (stored && !differs) for (const id of missingRoleIds(stored.roleIds, roleIdsForDefault)) ids.add(id);
    return [...ids];
  }, [current.roleIds, stored, differs, roleIdsForDefault, rolesReadNow]);

  const noteUserChange = useCallback(() => {
    touched.current = true;
    setSaved(false);
    setSaveError(null);
  }, []);

  const resetToDefault = useCallback(() => {
    if (!stored) return;
    touched.current = true;
    setSaved(false);
    setSaveError(null);
    if (roleIdsToKeep) {
      applyRef.current(resolveDefault(stored, roleIdsToKeep));
    } else {
      applyRef.current(copyCondition(stored));
    }
  }, [stored, roleIdsToKeep]);

  const saveAsDefault = useCallback(async () => {
    const seq = ++saveSeq.current;
    // Saving declares the current condition as chosen: a late initial read must not replace it.
    touched.current = true;
    setSaving(true);
    setSaved(false);
    setSaveError(null);
    const condition = copyCondition(current);
    // I3'': waits for any PUT to the same place that is still out, even from an earlier visit.
    const result = await sendSerially(SESSIONS_DEFAULT_FILTER_PATH, () => sessionsApi.putDefaultFilter(condition));
    if (!mounted.current || result.status === 'superseded') return;
    if (result.status === 'fulfilled') {
      // Answers come in the order sent, so this is the server's latest write.
      setStored(copyCondition(result.value.filter));
    }
    if (seq !== saveSeq.current) return; // a later click on this page shows its own outcome
    setSaving(false);
    if (result.status === 'fulfilled') {
      setSaved(true);
    } else {
      // I3: the condition and the default stay as they are.
      const error = result.reason;
      setSaveError(
        error instanceof ApiError && error.status === 400
          ? { kind: 'invalid', detail: error.message }
          : { kind: 'failed' }
      );
    }
  }, [current]);

  return {
    defaults,
    hasDefault: Boolean(stored),
    differs,
    droppedRoleIds,
    noteUserChange,
    resetToDefault,
    saveAsDefault,
    saving,
    saved,
    saveError,
  };
}
