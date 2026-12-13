/**
 * #4559 PR-3c-3 (G1): per entry, the points it reaches in the code are reached by a scene of its own (a disk state) or
 * are in UNREACHED with a reason — never neither. The table (tests/helpers/table-test) is entry × mutation: each
 * mutation is one negative control of the decision (a scene taken out, a point made up, a reason erased, a reached
 * point kept), and the oracle (lock-bash-fault-g1-4559.oracle.ts) says what the check names for each, by kind and entry.
 *
 * The invariants:
 *   I-G1a  per entry, its static points ⊆ (the points its scenes reach, one discovery run each) ∪ UNREACHED. The static
 *          points are the oracle's own reading (bash's `declare -f` after the load), never the fault table's enumerator;
 *          the two readings are compared below (each with a control)
 *   I-G1b  a pair of UNREACHED has its reason, one line: where the point is tried (an entry of the table named there
 *          must reach it) or why no scene can
 *   I-G1c  a pair of UNREACHED a scene reaches is red (take it out); a pair that is not a static point is red. The fixed
 *          set of the fault table (UNREACHED_FIXED in lock-bash-fault-table-4559.test.ts) only loses the pairs reached
 *   I-G1d  the normal table's rows and the number of scenes are constants (the oracle's NORMAL_ROWS, SCENE_COUNT)
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defineTableTest, type TableRow } from '../../helpers/table-test';
import { REAL_SHELL_TEST_TIMEOUT_MS } from '../../helpers/real-shell-budget';
import { ENUM_FILES } from './lock-bash-fault-enum-4559';
import { HOST } from './lock-env-axes-4559-harness';
import { BASH_SCENARIOS, ENUM, REPO, resolvedRun, sceneRun, scenesOf as entryScenes, unionReach } from './lock-bash-fault-rows-4559';
import { rowKey, sceneRows, tableRows } from './lock-bash-fault-table-4559';
import { SCENE_OPEN, SCENE_OPEN_AT, SCENE_OPEN_BY_CLASS, SCENE_OPEN_COUNT, sceneOpenDiff, normalizeVerdictLine, sceneOpenMatch, verdictDigest, type SceneOpen } from './lock-bash-fault-g1-open-4559';
import { G1_ENTRIES, G1_KINDS, MUTATIONS, NORMAL_ROWS, SCENE_COUNT, g1TableOracle, staticPoints, type Mutation } from './lock-bash-fault-g1-4559.oracle';

vi.setConfig({ testTimeout: REAL_SHELL_TEST_TIMEOUT_MS });

/**
 * I-G1b: the (entry, point) pairs no scene of the entry reaches, each with its reason — where the point is tried (the
 * entries named reach it: checked) or why no scene can. The pairs are those of UNREACHED_FIXED (186 of the 401: the scenes
 * of G1_SCENES reach the others).
 */
const UNREACHED: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  lock_acquire: {
    'gen-hash': 'a <lock> outside the root (its chain named by the hash of its path): the env column of lock-bash-fault-gaps-4559.test.ts (outsideRoot): no scene of the table reaches it',
    'handoff-gen-link': "a hand-off's record (owner.h<k>): written by a hand-off only: tried at lock_hand_off, run_lock_set_pid",
    'handoff-gen-tmp': "a hand-off's record (owner.h<k>): written by a hand-off only: tried at lock_hand_off, run_lock_set_pid",
    'lock-rmdir': "past a failed owner step (an errno at owner-publish or owner-readback): only an injection leads here, never a discovery run — the entry's own rows at those points: no scene of the table reaches it",
    'owner-undo-link': "past a failed owner step (an errno at owner-publish or owner-readback): only an injection leads here, never a discovery run — the entry's own rows at those points: no scene of the table reaches it",
    'owner-undo-lstat': "past a failed owner step (an errno at owner-publish or owner-readback): only an injection leads here, never a discovery run — the entry's own rows at those points: no scene of the table reaches it",
    'owner-undo-rename': "past a failed owner step (an errno at owner-publish or owner-readback): only an injection leads here, never a discovery run — the entry's own rows at those points: no scene of the table reaches it",
  },
  lock_acquire_path: {
    'gen-hash': 'a <lock> outside the root (its chain named by the hash of its path): the env column of lock-bash-fault-gaps-4559.test.ts (outsideRoot): no scene of the table reaches it',
    'handoff-gen-link': "a hand-off's record (owner.h<k>): written by a hand-off only: tried at lock_hand_off, run_lock_set_pid",
    'handoff-gen-tmp': "a hand-off's record (owner.h<k>): written by a hand-off only: tried at lock_hand_off, run_lock_set_pid",
    'lock-rmdir': "past a failed owner step (an errno at owner-publish or owner-readback): only an injection leads here, never a discovery run — the entry's own rows at those points: no scene of the table reaches it",
    'owner-undo-link': "past a failed owner step (an errno at owner-publish or owner-readback): only an injection leads here, never a discovery run — the entry's own rows at those points: no scene of the table reaches it",
    'owner-undo-lstat': "past a failed owner step (an errno at owner-publish or owner-readback): only an injection leads here, never a discovery run — the entry's own rows at those points: no scene of the table reaches it",
    'owner-undo-rename': "past a failed owner step (an errno at owner-publish or owner-readback): only an injection leads here, never a discovery run — the entry's own rows at those points: no scene of the table reaches it",
  },
  lock_child_wait: {},
  lock_cleanup_on_exit: {
    'beacon-gen-end': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'gen-owner-link': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'gen-owner-tmp': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'handoff-gen-link': "a hand-off's record (owner.h<k>): written by a hand-off only: tried at lock_hand_off, run_lock_set_pid",
    'handoff-gen-tmp': "a hand-off's record (owner.h<k>): written by a hand-off only: tried at lock_hand_off, run_lock_set_pid",
    'holder-group': "a generation's record judged by a head (LOCK_GEN_JUDGING): tried at lock_acquire, lock_acquire_path",
    'lock-list': "the half put-back's check (take-back-half 1, a head's settle): tried at lock_acquire, lock_acquire_path",
    'lock-owner': "the half put-back's check (take-back-half 1, a head's settle): tried at lock_acquire, lock_acquire_path",
    'pid': "a holder's record judged gone: tried at lock_acquire, lock_acquire_path",
    'reclaim-rmdir': "the half put-back's check (take-back-half 1, a head's settle): tried at lock_acquire, lock_acquire_path",
    'tomb-link': "an owner-less generation's tomb, written by a head: tried at lock_acquire, lock_acquire_path",
    'tomb-tmp': "an owner-less generation's tomb, written by a head: tried at lock_acquire, lock_acquire_path",
  },
  lock_collect_garbage: {},
  lock_drain_group: {
    'holder-group': "a generation's record judged by a head (LOCK_GEN_JUDGING): tried at lock_acquire, lock_acquire_path",
  },
  lock_hand_off: {
    'end-link': "a generation's end: tried at lock_acquire, lock_acquire_path",
    'end-tmp': "a generation's end: tried at lock_acquire, lock_acquire_path",
    'gen-owner-link': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'gen-owner-tmp': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'tomb-link': "an owner-less generation's tomb, written by a head: tried at lock_acquire, lock_acquire_path",
    'tomb-tmp': "an owner-less generation's tomb, written by a head: tried at lock_acquire, lock_acquire_path",
  },
  lock_process_undrained: {
    'beacon-gen-end': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'gen-owner-link': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'gen-owner-tmp': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'handoff-gen-link': "a hand-off's record (owner.h<k>): written by a hand-off only: tried at lock_hand_off, run_lock_set_pid",
    'handoff-gen-tmp': "a hand-off's record (owner.h<k>): written by a hand-off only: tried at lock_hand_off, run_lock_set_pid",
    'holder-group': "a generation's record judged by a head (LOCK_GEN_JUDGING): tried at lock_acquire, lock_acquire_path",
    'lock-list': "the half put-back's check (take-back-half 1, a head's settle): tried at lock_acquire, lock_acquire_path",
    'lock-owner': "the half put-back's check (take-back-half 1, a head's settle): tried at lock_acquire, lock_acquire_path",
    'pid': "a holder's record judged gone: tried at lock_acquire, lock_acquire_path",
    'reclaim-rmdir': "the half put-back's check (take-back-half 1, a head's settle): tried at lock_acquire, lock_acquire_path",
    'tomb-link': "an owner-less generation's tomb, written by a head: tried at lock_acquire, lock_acquire_path",
    'tomb-tmp': "an owner-less generation's tomb, written by a head: tried at lock_acquire, lock_acquire_path",
  },
  lock_reclaim_gone: {},
  lock_recover_judged: {
    'restore-mkdir': 'the put-back of a record moved aside that is not gone (or rewritten after the re-read: the seam recover-rechecked): tried at lock_acquire, lock_acquire_path',
    'restore-rename': 'the put-back of a record moved aside that is not gone (or rewritten after the re-read: the seam recover-rechecked): tried at lock_acquire, lock_acquire_path',
  },
  lock_recover_only: {
    'gen-hash': 'a <lock> outside the root (its chain named by the hash of its path): the env column of lock-bash-fault-gaps-4559.test.ts (outsideRoot): no scene of the table reaches it',
    'gen-owner-link': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'gen-owner-tmp': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'gen-postlist': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'handoff-gen-link': "a hand-off's record (owner.h<k>): written by a hand-off only: tried at lock_hand_off, run_lock_set_pid",
    'handoff-gen-tmp': "a hand-off's record (owner.h<k>): written by a hand-off only: tried at lock_hand_off, run_lock_set_pid",
    'restore-rename': 'the put-back of a record moved aside that is not gone (or rewritten after the re-read: the seam recover-rechecked): tried at lock_acquire, lock_acquire_path',
  },
  lock_release: {
    'beacon-gen-end': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'gen-owner-link': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'gen-owner-tmp': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'handoff-gen-link': "a hand-off's record (owner.h<k>): written by a hand-off only: tried at lock_hand_off, run_lock_set_pid",
    'handoff-gen-tmp': "a hand-off's record (owner.h<k>): written by a hand-off only: tried at lock_hand_off, run_lock_set_pid",
    'holder-group': "a generation's record judged by a head (LOCK_GEN_JUDGING): tried at lock_acquire, lock_acquire_path",
    'lock-list': "the half put-back's check (take-back-half 1, a head's settle): tried at lock_acquire, lock_acquire_path",
    'lock-owner': "the half put-back's check (take-back-half 1, a head's settle): tried at lock_acquire, lock_acquire_path",
    'pid': "a holder's record judged gone: tried at lock_acquire, lock_acquire_path",
    'reclaim-rmdir': "the half put-back's check (take-back-half 1, a head's settle): tried at lock_acquire, lock_acquire_path",
    'tomb-link': "an owner-less generation's tomb, written by a head: tried at lock_acquire, lock_acquire_path",
    'tomb-tmp': "an owner-less generation's tomb, written by a head: tried at lock_acquire, lock_acquire_path",
  },
  lock_release_as_head: {
    'gen-hash': 'a <lock> outside the root (its chain named by the hash of its path): the env column of lock-bash-fault-gaps-4559.test.ts (outsideRoot): no scene of the table reaches it',
    'gen-owner-link': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'gen-owner-tmp': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'gen-postlist': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'handoff-gen-link': "a hand-off's record (owner.h<k>): written by a hand-off only: tried at lock_hand_off, run_lock_set_pid",
    'handoff-gen-tmp': "a hand-off's record (owner.h<k>): written by a hand-off only: tried at lock_hand_off, run_lock_set_pid",
    'lock-list': "the half put-back's check (take-back-half 1, a head's settle): tried at lock_acquire, lock_acquire_path",
    'ownerless-gen-mtime': "an owner-less generation's tomb, written by a head: tried at lock_acquire, lock_acquire_path",
    'reclaim-rmdir': "the half put-back's check (take-back-half 1, a head's settle): tried at lock_acquire, lock_acquire_path",
    'restore-mkdir': 'the put-back of a record moved aside that is not gone (or rewritten after the re-read: the seam recover-rechecked): tried at lock_acquire, lock_acquire_path',
    'restore-rename': 'the put-back of a record moved aside that is not gone (or rewritten after the re-read: the seam recover-rechecked): tried at lock_acquire, lock_acquire_path',
    'tomb-link': "an owner-less generation's tomb, written by a head: tried at lock_acquire, lock_acquire_path",
    'tomb-tmp': "an owner-less generation's tomb, written by a head: tried at lock_acquire, lock_acquire_path",
  },
  lock_release_held: {
    'beacon-gen-end': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'gen-owner-link': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'gen-owner-tmp': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'handoff-gen-link': "a hand-off's record (owner.h<k>): written by a hand-off only: tried at lock_hand_off, run_lock_set_pid",
    'handoff-gen-tmp': "a hand-off's record (owner.h<k>): written by a hand-off only: tried at lock_hand_off, run_lock_set_pid",
    'holder-group': "a generation's record judged by a head (LOCK_GEN_JUDGING): tried at lock_acquire, lock_acquire_path",
    'lock-list': "the half put-back's check (take-back-half 1, a head's settle): tried at lock_acquire, lock_acquire_path",
    'lock-owner': "the half put-back's check (take-back-half 1, a head's settle): tried at lock_acquire, lock_acquire_path",
    'reclaim-rmdir': "the half put-back's check (take-back-half 1, a head's settle): tried at lock_acquire, lock_acquire_path",
    'tomb-link': "an owner-less generation's tomb, written by a head: tried at lock_acquire, lock_acquire_path",
    'tomb-tmp': "an owner-less generation's tomb, written by a head: tried at lock_acquire, lock_acquire_path",
  },
  lock_release_own_gone: {
    'holder-group': "a generation's record judged by a head (LOCK_GEN_JUDGING): tried at lock_acquire, lock_acquire_path",
    'lock-list': "the half put-back's check (take-back-half 1, a head's settle): tried at lock_acquire, lock_acquire_path",
    'lock-owner': "the half put-back's check (take-back-half 1, a head's settle): tried at lock_acquire, lock_acquire_path",
    'reclaim-rmdir': "the half put-back's check (take-back-half 1, a head's settle): tried at lock_acquire, lock_acquire_path",
  },
  lock_stop_gate: {
    'holder-group': "a generation's record judged by a head (LOCK_GEN_JUDGING): tried at lock_acquire, lock_acquire_path",
  },
  lock_take_ticket: {},
  lock_ticket_retirable: {
    'holder-group': "a generation's record judged by a head (LOCK_GEN_JUDGING): tried at lock_acquire, lock_acquire_path",
    'holder-pid': "a generation's record judged by a head (LOCK_GEN_JUDGING): tried at lock_acquire, lock_acquire_path",
  },
  lock_wait_head: {
    'holder-group': "a generation's record judged by a head (LOCK_GEN_JUDGING): tried at lock_acquire, lock_acquire_path",
    'holder-pid': "a generation's record judged by a head (LOCK_GEN_JUDGING): tried at lock_acquire, lock_acquire_path",
  },
  product_lock_acquire: {
    'etime': "the pid identity's clock branch (a live record with lstart=): the env axes' table holds the clock (lock-env-axes-4559.test.ts); a scene reads no clock (I-E3): no scene of the table reaches it",
    'gen-hash': 'a <lock> outside the root (its chain named by the hash of its path): the env column of lock-bash-fault-gaps-4559.test.ts (outsideRoot): no scene of the table reaches it',
    'handoff-gen-link': "a hand-off's record (owner.h<k>): written by a hand-off only: tried at lock_hand_off, run_lock_set_pid",
    'handoff-gen-tmp': "a hand-off's record (owner.h<k>): written by a hand-off only: tried at lock_hand_off, run_lock_set_pid",
    'lock-rmdir': "past a failed owner step (an errno at owner-publish or owner-readback): only an injection leads here, never a discovery run — the entry's own rows at those points: no scene of the table reaches it",
    'lstart': "the pid identity's clock branch (a live record with lstart=): the env axes' table holds the clock (lock-env-axes-4559.test.ts); a scene reads no clock (I-E3): no scene of the table reaches it",
    'owner-undo-link': "past a failed owner step (an errno at owner-publish or owner-readback): only an injection leads here, never a discovery run — the entry's own rows at those points: no scene of the table reaches it",
    'owner-undo-lstat': "past a failed owner step (an errno at owner-publish or owner-readback): only an injection leads here, never a discovery run — the entry's own rows at those points: no scene of the table reaches it",
    'owner-undo-rename': "past a failed owner step (an errno at owner-publish or owner-readback): only an injection leads here, never a discovery run — the entry's own rows at those points: no scene of the table reaches it",
  },
  product_lock_recover_only: {
    'etime': "the pid identity's clock branch (a live record with lstart=): the env axes' table holds the clock (lock-env-axes-4559.test.ts); a scene reads no clock (I-E3): no scene of the table reaches it",
    'gen-hash': 'a <lock> outside the root (its chain named by the hash of its path): the env column of lock-bash-fault-gaps-4559.test.ts (outsideRoot): no scene of the table reaches it',
    'gen-owner-link': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'gen-owner-tmp': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'gen-postlist': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'handoff-gen-link': "a hand-off's record (owner.h<k>): written by a hand-off only: tried at lock_hand_off, run_lock_set_pid",
    'handoff-gen-tmp': "a hand-off's record (owner.h<k>): written by a hand-off only: tried at lock_hand_off, run_lock_set_pid",
    'lstart': "the pid identity's clock branch (a live record with lstart=): the env axes' table holds the clock (lock-env-axes-4559.test.ts); a scene reads no clock (I-E3): no scene of the table reaches it",
    'restore-rename': 'the put-back of a record moved aside that is not gone (or rewritten after the re-read: the seam recover-rechecked): tried at lock_acquire, lock_acquire_path',
  },
  product_lock_release: {
    'beacon-gen-end': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'gen-owner-link': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'gen-owner-tmp': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'handoff-gen-link': "a hand-off's record (owner.h<k>): written by a hand-off only: tried at lock_hand_off, run_lock_set_pid",
    'handoff-gen-tmp': "a hand-off's record (owner.h<k>): written by a hand-off only: tried at lock_hand_off, run_lock_set_pid",
    'holder-group': "a generation's record judged by a head (LOCK_GEN_JUDGING): tried at lock_acquire, lock_acquire_path",
    'lock-list': "the half put-back's check (take-back-half 1, a head's settle): tried at lock_acquire, lock_acquire_path",
    'lock-owner': "the half put-back's check (take-back-half 1, a head's settle): tried at lock_acquire, lock_acquire_path",
    'reclaim-rmdir': "the half put-back's check (take-back-half 1, a head's settle): tried at lock_acquire, lock_acquire_path",
    'tomb-link': "an owner-less generation's tomb, written by a head: tried at lock_acquire, lock_acquire_path",
    'tomb-tmp': "an owner-less generation's tomb, written by a head: tried at lock_acquire, lock_acquire_path",
  },
  run_lock_acquire: {
    'etime': "the pid identity's clock branch (a live record with lstart=): the env axes' table holds the clock (lock-env-axes-4559.test.ts); a scene reads no clock (I-E3): no scene of the table reaches it",
    'gen-hash': 'a <lock> outside the root (its chain named by the hash of its path): the env column of lock-bash-fault-gaps-4559.test.ts (outsideRoot): no scene of the table reaches it',
    'handoff-gen-link': "a hand-off's record (owner.h<k>): written by a hand-off only: tried at lock_hand_off, run_lock_set_pid",
    'handoff-gen-tmp': "a hand-off's record (owner.h<k>): written by a hand-off only: tried at lock_hand_off, run_lock_set_pid",
    'lock-rmdir': "past a failed owner step (an errno at owner-publish or owner-readback): only an injection leads here, never a discovery run — the entry's own rows at those points: no scene of the table reaches it",
    'lstart': "the pid identity's clock branch (a live record with lstart=): the env axes' table holds the clock (lock-env-axes-4559.test.ts); a scene reads no clock (I-E3): no scene of the table reaches it",
    'owner-undo-link': "past a failed owner step (an errno at owner-publish or owner-readback): only an injection leads here, never a discovery run — the entry's own rows at those points: no scene of the table reaches it",
    'owner-undo-lstat': "past a failed owner step (an errno at owner-publish or owner-readback): only an injection leads here, never a discovery run — the entry's own rows at those points: no scene of the table reaches it",
    'owner-undo-rename': "past a failed owner step (an errno at owner-publish or owner-readback): only an injection leads here, never a discovery run — the entry's own rows at those points: no scene of the table reaches it",
  },
  run_lock_release: {
    'beacon-gen-end': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'etime': "the pid identity's clock branch (a live record with lstart=): the env axes' table holds the clock (lock-env-axes-4559.test.ts); a scene reads no clock (I-E3): no scene of the table reaches it",
    'gen-end-read': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'gen-fields-read': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'gen-hash': 'a <lock> outside the root (its chain named by the hash of its path): the env column of lock-bash-fault-gaps-4559.test.ts (outsideRoot): no scene of the table reaches it',
    'gen-list': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'gen-owner-link': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'gen-owner-tmp': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'gen-postlist': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'gen-realpath': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'gen-root-mkdir': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'handoff-gen-link': "a hand-off's record (owner.h<k>): written by a hand-off only: tried at lock_hand_off, run_lock_set_pid",
    'handoff-gen-tmp': "a hand-off's record (owner.h<k>): written by a hand-off only: tried at lock_hand_off, run_lock_set_pid",
    'holder-group': "a generation's record judged by a head (LOCK_GEN_JUDGING): tried at lock_acquire, lock_acquire_path",
    'holder-pid': "a generation's record judged by a head (LOCK_GEN_JUDGING): tried at lock_acquire, lock_acquire_path",
    'holder-relist': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'list-queue': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'lock-list': "the half put-back's check (take-back-half 1, a head's settle): tried at lock_acquire, lock_acquire_path",
    'lock-owner': "the half put-back's check (take-back-half 1, a head's settle): tried at lock_acquire, lock_acquire_path",
    'lstart': "the pid identity's clock branch (a live record with lstart=): the env axes' table holds the clock (lock-env-axes-4559.test.ts); a scene reads no clock (I-E3): no scene of the table reaches it",
    'ownerless-gen-mtime': "an owner-less generation's tomb, written by a head: tried at lock_acquire, lock_acquire_path",
    'reclaim-rmdir': "the half put-back's check (take-back-half 1, a head's settle): tried at lock_acquire, lock_acquire_path",
    'recover-owner': "a holder's record judged gone: tried at lock_acquire, lock_acquire_path",
    'rename-aside': "a holder's record judged gone: tried at lock_acquire, lock_acquire_path",
    'restore-mkdir': 'the put-back of a record moved aside that is not gone (or rewritten after the re-read: the seam recover-rechecked): tried at lock_acquire, lock_acquire_path',
    'restore-rename': 'the put-back of a record moved aside that is not gone (or rewritten after the re-read: the seam recover-rechecked): tried at lock_acquire, lock_acquire_path',
    'tomb-link': "an owner-less generation's tomb, written by a head: tried at lock_acquire, lock_acquire_path",
    'tomb-tmp': "an owner-less generation's tomb, written by a head: tried at lock_acquire, lock_acquire_path",
  },
  run_lock_release_as_head: {
    'etime': "the pid identity's clock branch (a live record with lstart=): the env axes' table holds the clock (lock-env-axes-4559.test.ts); a scene reads no clock (I-E3): no scene of the table reaches it",
    'gen-hash': 'a <lock> outside the root (its chain named by the hash of its path): the env column of lock-bash-fault-gaps-4559.test.ts (outsideRoot): no scene of the table reaches it',
    'gen-owner-link': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'gen-owner-tmp': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'gen-postlist': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'handoff-gen-link': "a hand-off's record (owner.h<k>): written by a hand-off only: tried at lock_hand_off, run_lock_set_pid",
    'handoff-gen-tmp': "a hand-off's record (owner.h<k>): written by a hand-off only: tried at lock_hand_off, run_lock_set_pid",
    'lock-list': "the half put-back's check (take-back-half 1, a head's settle): tried at lock_acquire, lock_acquire_path",
    'lstart': "the pid identity's clock branch (a live record with lstart=): the env axes' table holds the clock (lock-env-axes-4559.test.ts); a scene reads no clock (I-E3): no scene of the table reaches it",
    'ownerless-gen-mtime': "an owner-less generation's tomb, written by a head: tried at lock_acquire, lock_acquire_path",
    'reclaim-rmdir': "the half put-back's check (take-back-half 1, a head's settle): tried at lock_acquire, lock_acquire_path",
    'restore-mkdir': 'the put-back of a record moved aside that is not gone (or rewritten after the re-read: the seam recover-rechecked): tried at lock_acquire, lock_acquire_path',
    'restore-rename': 'the put-back of a record moved aside that is not gone (or rewritten after the re-read: the seam recover-rechecked): tried at lock_acquire, lock_acquire_path',
    'tomb-link': "an owner-less generation's tomb, written by a head: tried at lock_acquire, lock_acquire_path",
    'tomb-tmp': "an owner-less generation's tomb, written by a head: tried at lock_acquire, lock_acquire_path",
  },
  run_lock_set_pid: {
    'end-link': "a generation's end: tried at lock_acquire, lock_acquire_path",
    'end-tmp': "a generation's end: tried at lock_acquire, lock_acquire_path",
    'gen-owner-link': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'gen-owner-tmp': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'tomb-link': "an owner-less generation's tomb, written by a head: tried at lock_acquire, lock_acquire_path",
    'tomb-tmp': "an owner-less generation's tomb, written by a head: tried at lock_acquire, lock_acquire_path",
  },
};

/** The scenes of an entry: what each one's discovery run reaches. */
interface SceneReach {
  name: string;
  reach: ReadonlySet<string>;
}
const sceneReaches = new Map<string, SceneReach[]>();
const scenesOf = (entry: string): SceneReach[] => {
  const got = sceneReaches.get(entry) ?? entryScenes(entry).map(([name]) => ({ name: name || 'own', reach: new Set(sceneRun(entry, name).reach.keys()) }));
  sceneReaches.set(entry, got);
  return got;
};
const unionOf = (scenes: readonly SceneReach[]): Set<string> => new Set(scenes.flatMap((s) => [...s.reach]));
/** The mark a reason puts after `<entry>@<scene>` when every heavy-table row of that scene at the point is in SCENE_OPEN. */
export const OPEN_ONLY = '（FULL・SCENE_OPEN）';
/** Whether a reason's entry tries the point: `scene` and `marked` when the reason names `<entry>@<scene>[OPEN_ONLY]`. */
export type TriedAt = (entry: string, point: string, scene?: string, marked?: boolean) => boolean;
/** The heavy table's rows of one G1 scene at one point (sceneRows: the points its entry's own scene does not reach). */
let sceneRowIndex: Map<string, string[]> | undefined;
/** Review r2 (b 1): sceneRows('all') is built once, keyed by `<entry>@<scene> <point>` — no rebuild per check. */
const sceneRowKeys = (entry: string, scene: string, point: string): string[] => {
  if (sceneRowIndex === undefined) {
    sceneRowIndex = new Map();
    for (const r of sceneRows('all')) {
      const at = `${r.entry}@${r.scene} ${r.point}`;
      sceneRowIndex.set(at, [...(sceneRowIndex.get(at) ?? []), rowKey(r)]);
    }
  }
  return sceneRowIndex.get(`${entry}@${scene} ${point}`) ?? [];
};
/** Every row of the scene at the point is in the open list (red, classed): the scene's rows judge nothing there yet. */
const openOnly = (open: Readonly<Record<string, unknown>>, entry: string, scene: string, point: string): boolean => {
  const keys = sceneRowKeys(entry, scene, point);
  return keys.length > 0 && keys.every((k) => k in open);
};
/**
 * Review r1 (a 2): a reason's entry tries the point when its own scene reaches it (the normal table's rows), or one of
 * its G1 scenes does with a heavy-table row outside SCENE_OPEN. A reason naming `<entry>@<scene>` says which scene;
 * the mark OPEN_ONLY after it must be there exactly when every row of that scene at the point is in SCENE_OPEN.
 */
const triedAtWith =
  (open: Readonly<Record<string, unknown>>): TriedAt =>
  (entry, point, scene, marked) =>
    scene !== undefined
      ? scenesOf(entry).some((s) => s.name === scene && s.reach.has(point)) && marked === openOnly(open, entry, scene, point)
      : sceneRun(entry).reach.has(point) || scenesOf(entry).slice(1).some((s) => s.reach.has(point) && !openOnly(open, entry, s.name, point));
const triedAt: TriedAt = triedAtWith(SCENE_OPEN);
/** The entries a reason names: `<entry>`, or `<entry>@<scene>` with or without OPEN_ONLY. */
const namedIn = (why: string): Array<{ entry: string; scene?: string; marked: boolean }> =>
  [...why.matchAll(/\b([a-z][a-z0-9_]*)(?:@([A-Za-z]+)(（FULL・SCENE_OPEN）)?)?/g)]
    .filter((m) => (G1_ENTRIES as readonly string[]).includes(m[1]))
    .map((m) => ({ entry: m[1], scene: m[2], marked: m[3] !== undefined }));
const staticOf = (entry: string): string[] => staticPoints(REPO, BASH_SCENARIOS[entry].load, entry);

/**
 * The G1 check of one entry: every failure, named `<kind>: <entry>: <point or scene>` (sorted). `tried` says whether
 * another entry (or its scene) a reason names tries the point (triedAt).
 */
export function g1Verdict(
  entry: string,
  statics: readonly string[],
  scenes: readonly SceneReach[],
  unreached: Readonly<Record<string, string>>,
  tried: TriedAt,
): string[] {
  const out: string[] = [];
  const union = unionOf(scenes);
  for (const p of statics) if (!union.has(p) && !(p in unreached)) out.push(`${G1_KINDS.more}: ${entry}: ${p}`);
  for (const [p, why] of Object.entries(unreached)) {
    if (!statics.includes(p)) out.push(`${G1_KINDS.notStatic}: ${entry}: ${p}`);
    if (why.trim().length === 0) out.push(`${G1_KINDS.noReason}: ${entry}: ${p}`);
    if (union.has(p)) out.push(`${G1_KINDS.takeOut}: ${entry}: ${p}`);
    for (const w of namedIn(why))
      if (w.entry === entry ? !union.has(p) : !tried(w.entry, p, w.scene, w.marked))
        out.push(`${G1_KINDS.wrongEntry}: ${entry}: ${p} (${w.entry}${w.scene ? `@${w.scene}` : ''})`);
  }
  scenes.forEach((s, i) => {
    if (i === 0) return;
    const others = unionOf(scenes.filter((_, j) => j !== i));
    if (![...s.reach].some((p) => statics.includes(p) && !others.has(p))) out.push(`${G1_KINDS.idle}: ${entry}: ${s.name}`);
  });
  return out.sort();
}
/** The verdict by kind and entry (what the oracle says). */
const coarse = (v: readonly string[]): string[] => [...new Set(v.map((l) => l.split(': ').slice(0, 2).join(': ')))].sort();

/** The entry's inputs with `mutation` applied (the table's run). */
function mutated(entry: string, mutation: Mutation): { scenes: SceneReach[]; unreached: Record<string, string> } {
  const scenes = scenesOf(entry);
  const unreached = { ...(UNREACHED[entry] ?? {}) };
  switch (mutation) {
    case 'none':
      return { scenes, unreached };
    case 'scene-dropped':
      return { scenes: scenes.slice(0, -1), unreached };
    case 'fake-point':
      return { scenes, unreached: { ...unreached, 'neg-g1-point': 'a point the code does not have' } };
    case 'reason-erased': {
      const first = Object.keys(unreached).sort()[0];
      return { scenes, unreached: first === undefined ? unreached : { ...unreached, [first]: ' ' } };
    }
    case 'reached-kept': {
      const statics = staticOf(entry);
      const first = [...unionOf(scenes)].filter((p) => statics.includes(p)).sort()[0];
      return { scenes, unreached: { ...unreached, [first]: 'kept by mistake' } };
    }
  }
}

describe('#4559 PR-3c-3 G1: the static points of each entry are reached by its scenes or reasoned', () => {
  it('the entries are the scened ones (the oracle’s list), UNREACHED has no other', () => {
    expect([...G1_ENTRIES].sort()).toEqual(Object.keys(BASH_SCENARIOS).sort());
    expect(Object.keys(UNREACHED).filter((e) => !(G1_ENTRIES as readonly string[]).includes(e))).toEqual([]);
  });

  it('I-G1a/b/c: no entry names a failure (the table as it is)', () => {
    const all = G1_ENTRIES.flatMap((entry) => g1Verdict(entry, staticOf(entry), scenesOf(entry), UNREACHED[entry] ?? {}, triedAt));
    const dir = path.join(REPO, 'dev-reports');
    if (fs.existsSync(dir)) {
      const lines = G1_ENTRIES.map((e) => `| ${e} | ${Object.keys(UNREACHED[e] ?? {}).length} | ${Object.keys(UNREACHED[e] ?? {}).join(', ')} |`);
      fs.writeFileSync(path.join(dir, 'issue-4559-pr3c3-g1-unreached.md'), `# #4559 PR-3c-3 G1: the pairs no scene reaches\n\n| entry | count | points |\n|---|---:|---|\n${lines.join('\n')}\n`);
    }
    expect(all).toEqual([]);
  });

  it('I-G1b: a reason that names an entry whose scenes do not reach the point is red; the point named', () => {
    const [p] = Object.keys(UNREACHED.lock_acquire);
    const why = { ...UNREACHED.lock_acquire, [p]: 'tried at lock_take_ticket' };
    expect(triedAt('lock_take_ticket', p)).toBe(false);
    expect(g1Verdict('lock_acquire', staticOf('lock_acquire'), scenesOf('lock_acquire'), why, triedAt)).toEqual([`${G1_KINDS.wrongEntry}: lock_acquire: ${p} (lock_take_ticket)`]);
  });

  it('review r1 (a 2): an entry tried only by scene rows that are all in SCENE_OPEN is red, unless the reason names the scene with OPEN_ONLY', () => {
    // restore-mkdir: lock_acquire's own scene does not reach it; of lock_acquire@goneAlive's three rows two are open
    const p = 'restore-mkdir';
    const rows = sceneRowKeys('lock_acquire', 'goneAlive', p);
    expect(sceneRun('lock_acquire').reach.has(p)).toBe(false);
    expect(rows.filter((k) => !(k in SCENE_OPEN))).toHaveLength(1);
    expect(triedAt('lock_acquire', p)).toBe(true);
    const allOpen = triedAtWith({ ...SCENE_OPEN, ...Object.fromEntries(rows.map((k) => [k, true])) });
    const why = { ...UNREACHED.lock_recover_judged, [p]: 'tried at lock_acquire' };
    const v = (t: TriedAt, w: Record<string, string>): string[] => g1Verdict('lock_recover_judged', staticOf('lock_recover_judged'), scenesOf('lock_recover_judged'), w, t);
    expect(v(triedAt, why)).toEqual([]);
    expect(v(allOpen, why)).toEqual([`${G1_KINDS.wrongEntry}: lock_recover_judged: ${p} (lock_acquire)`]);
    // named with its scene and the mark: green exactly when every row there is open
    const marked = { ...why, [p]: `tried at lock_acquire@goneAlive${OPEN_ONLY}` };
    expect(v(allOpen, marked)).toEqual([]);
    expect(v(triedAt, marked)).toEqual([`${G1_KINDS.wrongEntry}: lock_recover_judged: ${p} (lock_acquire@goneAlive)`]);
    expect(v(allOpen, { ...why, [p]: 'tried at lock_acquire@goneAlive' })).toEqual([`${G1_KINDS.wrongEntry}: lock_recover_judged: ${p} (lock_acquire@goneAlive)`]);
    expect(v(triedAt, { ...why, [p]: 'tried at lock_acquire@deadGroup' })).toEqual([`${G1_KINDS.wrongEntry}: lock_recover_judged: ${p} (lock_acquire@deadGroup)`]);
  });

  it('review r1 (a 1): resolvedRun is the own scene’s run (the union is unionReach, read by the G1 ratchets only)', () => {
    const leaked = G1_ENTRIES.filter((e) => [...resolvedRun(e).reach.keys()].sort().join() !== [...sceneRun(e).reach.keys()].sort().join());
    expect(leaked).toEqual([]);
    // control: the union differs from the own scene's reach (a union read where resolvedRun is would be red above)
    expect(G1_ENTRIES.filter((e) => unionReach(e).size !== sceneRun(e).reach.size).length).toBeGreaterThan(0);
  });

  it('the controls name their points: a scene taken out, a made-up point, an erased reason, a reached point kept', () => {
    const entry = 'lock_release';
    const statics = staticOf(entry);
    const scenes = scenesOf(entry);
    const lost = [...unionOf(scenes)].filter((p) => statics.includes(p) && !(p in UNREACHED[entry]) && !unionOf(scenes.slice(0, -1)).has(p));
    expect(lost.length).toBeGreaterThan(0);
    expect(g1Verdict(entry, statics, scenes.slice(0, -1), UNREACHED[entry], triedAt)).toEqual(lost.map((p) => `${G1_KINDS.more}: ${entry}: ${p}`).sort());
    expect(g1Verdict(entry, statics, scenes, { ...UNREACHED[entry], 'neg-g1-point': 'x' }, triedAt)).toEqual([`${G1_KINDS.notStatic}: ${entry}: neg-g1-point`]);
    const [first] = Object.keys(UNREACHED[entry]).sort();
    expect(g1Verdict(entry, statics, scenes, { ...UNREACHED[entry], [first]: '' }, triedAt)).toEqual([`${G1_KINDS.noReason}: ${entry}: ${first}`]);
    const [reached] = [...unionOf(scenes)].filter((p) => statics.includes(p)).sort();
    expect(g1Verdict(entry, statics, scenes, { ...UNREACHED[entry], [reached]: 'kept' }, triedAt)).toEqual([`${G1_KINDS.takeOut}: ${entry}: ${reached}`]);
  });

  it('I-G1d: the normal table’s rows and the scenes are the constants (a row or a scene more is red)', () => {
    expect(tableRows('ends').length).toBe(NORMAL_ROWS);
    expect(G1_ENTRIES.reduce((n, e) => n + scenesOf(e).length - 1, 0)).toBe(SCENE_COUNT);
    // the scenes' rows are the heavy table's only (sceneRows): none of the normal table's, and every scene has some
    expect(tableRows('ends').filter((r) => r.scene !== undefined)).toEqual([]);
    expect(new Set(sceneRows('ends').map((r) => `${r.entry}@${r.scene}`)).size).toBe(SCENE_COUNT);
  });
});

describe('#4559 PR-3c-3 G1: the oracle’s static points are the enumeration’s (two readings of the code)', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });
  it('per entry, the same points', () => {
    const e = ENUM();
    const diff = G1_ENTRIES.flatMap((entry) => {
      const enumerated = [...new Set((e.rows.find((r) => r.entry === entry)?.sites ?? []).map((s) => s[3]))].sort();
      const read = staticOf(entry);
      return [...read.filter((p) => !enumerated.includes(p)).map((p) => `oracle only: ${entry} ${p}`), ...enumerated.filter((p) => !read.includes(p)).map((p) => `enumerated only: ${entry} ${p}`)];
    });
    expect(diff).toEqual([]);
  });
  it('control (positive, I-G1a): a point added to the code where lock_release reaches it is read by the oracle and is red until a scene reaches it', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lock-g1-copy-'));
    dirs.push(dir);
    const rel = ENUM_FILES.core;
    const text = fs.readFileSync(path.join(REPO, rel), 'utf8');
    const head = 'lock_obs_owner() { # <point> <dir> [<file>]\n';
    expect(text.includes(head)).toBe(true);
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text.replace(head, `${head}  lock_test_obs_fault neg-g1-x "$2"\n`));
    const read = staticPoints(dir, 'core', 'lock_release');
    expect(read).toContain('neg-g1-x');
    expect(g1Verdict('lock_release', read, scenesOf('lock_release'), UNREACHED.lock_release, triedAt)).toEqual([`${G1_KINDS.more}: lock_release: neg-g1-x`]);
  });
});

defineTableTest<string[]>({
  name: '#4559 PR-3c-3 G1: entry × mutation (each negative control red by its kind)',
  axes: {
    entry: { values: G1_ENTRIES, neutral: 'lock_acquire' },
    mutation: { values: MUTATIONS, neutral: 'none' },
  },
  oracle: g1TableOracle,
  run: (row: TableRow) => {
    const entry = row.entry as string;
    const { scenes, unreached } = mutated(entry, row.mutation as Mutation);
    return coarse(g1Verdict(entry, staticOf(entry), scenes, unreached, triedAt));
  },
});

/**
 * #4559 PR-3c-3 (G1): the heavy table's open scene rows (SCENE_OPEN), each classed (test-gap:<kind> / product:<kind>)
 * with the triage's section; the count of each class is pinned. Read without running the heavy table.
 */
describe('#4559 PR-3c-3 G1: the open scene rows are classed, and each class’s count is pinned', () => {
  it('the classes add up to the list, every row’s section is its class’s, and the list names scene rows only', () => {
    expect(Object.keys(SCENE_OPEN).length).toBe(SCENE_OPEN_COUNT);
    expect(Object.values(SCENE_OPEN_BY_CLASS).reduce((a, b) => a + b, 0)).toBe(SCENE_OPEN_COUNT);
    expect(sceneOpenDiff(SCENE_OPEN)).toEqual([]);
    expect(Object.keys(SCENE_OPEN).filter((k) => !/^[a-z_]+@[A-Za-z]+ [a-z0-9-]+#\d+=[A-Z]+$/.test(k))).toEqual([]);
    expect(Object.values(SCENE_OPEN).filter((o) => o.kinds.length === 0)).toEqual([]);
  });
  const first = Object.keys(SCENE_OPEN)[0];
  const other = (Object.keys(SCENE_OPEN_AT) as SceneOpen['cls'][]).find((c) => c !== SCENE_OPEN[first].cls) ?? SCENE_OPEN[first].cls;
  it('control: a row taken out is red (its class one short)', () => {
    const { [first]: _gone, ...rest } = SCENE_OPEN;
    expect(sceneOpenDiff(rest)).toEqual([`count: ${SCENE_OPEN[first].cls}: ${SCENE_OPEN_BY_CLASS[SCENE_OPEN[first].cls] - 1}, pinned ${SCENE_OPEN_BY_CLASS[SCENE_OPEN[first].cls]}`]);
  });
  it('control: the six rows back from bac96e8d6’s heavy table, taken out again or moved, are red', () => {
    const six = Object.keys(SCENE_OPEN).filter((k) => ['test-gap:k-order', 'test-gap:js-unreached', 'product:answer-word'].includes(SCENE_OPEN[k].cls));
    expect(six).toHaveLength(6);
    const rest = Object.fromEntries(Object.entries(SCENE_OPEN).filter(([k]) => !six.includes(k)));
    expect(sceneOpenDiff(rest)).toEqual(['count: test-gap:k-order: 0, pinned 2', 'count: test-gap:js-unreached: 0, pinned 2', 'count: product:answer-word: 0, pinned 2']);
    const moved = { ...SCENE_OPEN, [six[0]]: { ...SCENE_OPEN[six[0]], cls: 'test-gap:stderr' as const, at: SCENE_OPEN_AT['test-gap:stderr'] } };
    expect(sceneOpenDiff(moved)).toHaveLength(2);
  });
  it('control: a row moved to another class is red (both counts, and its section)', () => {
    const moved = { ...SCENE_OPEN, [first]: { ...SCENE_OPEN[first], cls: other } };
    const d = sceneOpenDiff(moved);
    expect(d).toContain(`count: ${SCENE_OPEN[first].cls}: ${SCENE_OPEN_BY_CLASS[SCENE_OPEN[first].cls] - 1}, pinned ${SCENE_OPEN_BY_CLASS[SCENE_OPEN[first].cls]}`);
    expect(d).toContain(`count: ${other}: ${SCENE_OPEN_BY_CLASS[other] + 1}, pinned ${SCENE_OPEN_BY_CLASS[other]}`);
    expect(d).toContain(`section: ${first}: ${other} is ${SCENE_OPEN_AT[other]}, not ${SCENE_OPEN[first].at}`);
    const resectioned = { ...SCENE_OPEN, [first]: { ...SCENE_OPEN[first], cls: other, at: SCENE_OPEN_AT[other] as SceneOpen['at'] } };
    expect(sceneOpenDiff(resectioned)).toHaveLength(2);
  });
  it('review r1 (b 1): every product:* row is pinned to its digest and passed mutants; the test-gap:* rows to their kinds only', () => {
    const rows = Object.entries(SCENE_OPEN);
    expect(rows.filter(([, o]) => o.cls.startsWith('product:') !== (o.digest !== undefined && o.mutants !== undefined)).map(([k]) => k)).toEqual([]);
    expect(rows.filter(([, o]) => o.digest !== undefined && !/^[0-9a-f]{16}$/.test(o.digest)).map(([k]) => k)).toEqual([]);
    expect(rows.filter(([, o]) => o.cls.startsWith('product:')).length).toBe(73);
  });
  it('control (b 1): a product row red in another way of the same kinds, or with another mutant passed, is red; a test-gap row so is not', () => {
    const product = Object.keys(SCENE_OPEN).find((k) => SCENE_OPEN[k].cls === 'product:js-group-check' && SCENE_OPEN[k].kinds.join() === 'diff') ?? '';
    const gap = Object.keys(SCENE_OPEN).find((k) => SCENE_OPEN[k].cls.startsWith('test-gap:') && SCENE_OPEN[k].kinds.join() === 'diff') ?? '';
    const other = ['diff: SOMETHING ELSE ENTIRELY'];
    expect(sceneOpenMatch(product, other)).toEqual([`digest: ${verdictDigest(other)}, listed ${SCENE_OPEN[product].digest}`]);
    expect(sceneOpenMatch(gap, other)).toEqual([]);
    // the passed mutants: the row whose verdict has one (ownerless-mtime: wrong answer passed: result)
    const passed = Object.keys(SCENE_OPEN).find((k) => (SCENE_OPEN[k].mutants ?? []).length > 0) ?? '';
    const o = SCENE_OPEN[passed];
    const swapped = [...o.kinds.filter((k) => k !== 'wrong answer passed').map((k) => `${k}: x`), 'wrong answer passed: errno'];
    expect(sceneOpenMatch(passed, swapped).filter((l) => l.startsWith('mutants: '))).toEqual([`mutants: ["errno"], listed ${JSON.stringify(o.mutants)}`]);
    // a row not listed must be green; a listed one green is red
    expect(sceneOpenMatch('lock_release@asideGroup neg-g1#1=EIO', other)).toEqual(['kinds: ["diff"], listed []']);
    expect(sceneOpenMatch(product, [])).toContain(`kinds: [], listed ${JSON.stringify(SCENE_OPEN[product].kinds)}`);
  });
  it('review r2 (b 2, a 1): the digest drops the host, the temp and home paths, a live pid and a time — each by its name', () => {
    const host = HOST;
    const tmp = os.tmpdir();
    expect(normalizeVerdictLine(`locks/<name>.lock.gone-*/owner#host: ${host} -> none`)).toBe('locks/<name>.lock.gone-*/owner#host: <host> -> none');
    expect(normalizeVerdictLine(`${tmp}/locks/x.lock`)).toBe('<tmp>/locks/x.lock');
    // HOME and TMPDIR may be the same private directory: then the longer or the first name is used
    expect(['<home>/x', '<tmp>/x']).toContain(normalizeVerdictLine(`${os.homedir()}/x`));
    expect(normalizeVerdictLine('"locks/<name>.lock/owner#pid: 4194304 -> 81234","locks/<name>.lock/owner#pgid: none -> 77"')).toBe(
      '"locks/<name>.lock/owner#pid: <pid> -> <pid>","locks/<name>.lock/owner#pgid: none -> <pid>"',
    );
    expect(normalizeVerdictLine('owner.tmp.4242 pid=99')).toBe('owner.tmp.<pid> pid=<pid>');
    expect(normalizeVerdictLine('owner#at: 1765400000000 -> 2026-12-11T02:40:00.123Z')).toBe('owner#at: <t> -> <t>');
    // the digest of a verdict that differs only there is the same (another machine, another TMPDIR, another run)
    expect(verdictDigest([`owner#host: ${host} -> none`, `${tmp}/a pid=1234`])).toBe(verdictDigest(['owner#host: <host> -> none', '<tmp>/a pid=<pid>']));
  });
  it('control (r2, a 1 / b 3): a number that means something is not dropped — a change in it changes the digest', () => {
    for (const [a, b] of [
      ['diff: bash rc125|null|[] js rc126|null|[]', 'diff: bash rc125|null|[] js rc127|null|[]'],
      ['grace 600000', 'grace 600001'],
      ['locks/<name>.queue/000000000001: none -> file', 'locks/<name>.queue/000000000002: none -> file'],
      // DEAD (10 digits) is the scene's fixed pid, not a live one
      ['owner#pid: 2147480001 -> none', 'owner#pid: 2147480002 -> none'],
      ['owner#pid: 123 -> none count 4321', 'owner#pid: 123 -> none count 4322'],
      // the host's name inside another word is that word
      [`x${HOST}y`, `x${HOST}z`],
    ])
      expect(verdictDigest([a]), `${a} / ${b}`).not.toBe(verdictDigest([b]));
    expect(normalizeVerdictLine('owner#pid: 2147480001 -> none')).toBe('owner#pid: 2147480001 -> none');
    expect(normalizeVerdictLine('grace 600000 rc125')).toBe('grace 600000 rc125');
  });
});
