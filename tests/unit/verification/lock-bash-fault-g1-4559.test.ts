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
import { BASH_SCENARIOS, ENUM, REPO, resolvedRun } from './lock-bash-fault-rows-4559';
import { tableRows } from './lock-bash-fault-table-4559';
import { G1_ENTRIES, G1_KINDS, MUTATIONS, NORMAL_ROWS, SCENE_COUNT, g1TableOracle, staticPoints, type Mutation } from './lock-bash-fault-g1-4559.oracle';

vi.setConfig({ testTimeout: REAL_SHELL_TEST_TIMEOUT_MS });

/**
 * I-G1b: the (entry, point) pairs no scene of the entry reaches, each with its reason — where the point is tried (the
 * entries named reach it: checked) or why no scene can. The pairs are those of UNREACHED_FIXED.
 */
const UNREACHED: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  lock_acquire: {
    'beacon-gen-end': "an acquisition's generation or queue step: tried at lock_recover_only, lock_release_as_head",
    'empty-owner-move': 'an owner of 0 bytes past its grace: no scene of the table reaches it',
    'end-link': "a generation's end: tried at lock_cleanup_on_exit, lock_process_undrained",
    'end-tmp': "a generation's end: tried at lock_cleanup_on_exit, lock_process_undrained",
    'gen-end-read': "an acquisition's generation or queue step: tried at lock_recover_only, lock_release_as_head",
    'gen-fields-read': "an acquisition's generation or queue step: tried at lock_recover_only, lock_release_as_head",
    'gen-hash': 'a <lock> outside the root (its chain named by the hash of its path): the env column of lock-bash-fault-gaps-4559.test.ts (outsideRoot): no scene of the table reaches it',
    'gen-tmp-lstat': "an acquisition's generation or queue step: no scene of the table reaches it",
    'gone-lstat': 'a record moved aside: tried at lock_release_own_gone',
    'gone-owner': 'a record moved aside: tried at lock_release_own_gone',
    'group': "a holder's record judged gone: tried at lock_drain_group, lock_stop_gate",
    'handoff-gen-link': "a hand-off's record (owner.h<k>): written by a hand-off only: tried at lock_hand_off, run_lock_set_pid",
    'handoff-gen-tmp': "a hand-off's record (owner.h<k>): written by a hand-off only: tried at lock_hand_off, run_lock_set_pid",
    'holder-group': "a generation's record judged by a head (LOCK_GEN_JUDGING): no scene of the table reaches it",
    'holder-pid': "a generation's record judged by a head (LOCK_GEN_JUDGING): tried at lock_recover_only, lock_release_as_head",
    'holder-read': "an acquisition's generation or queue step: tried at lock_cleanup_on_exit, lock_process_undrained",
    'holder-relist': "an acquisition's generation or queue step: tried at lock_recover_only, lock_release_as_head",
    'lock-list': "the half put-back's check (take-back-half 1, a head's settle): tried at lock_acquire_path, lock_reclaim_gone",
    'lock-owner': "the half put-back's check (take-back-half 1, a head's settle): tried at lock_acquire_path, lock_reclaim_gone",
    'lock-rmdir': "past a failed owner step (an errno at owner-publish or owner-readback): only an injection leads here, never a discovery run — the entry's own rows at those points: no scene of the table reaches it",
    'owner-tmp-pid': 'an owner-less <lock> with temporaries past the grace (LOCK_OWNERLESS_GRACE_MS): no scene of the table reaches it',
    'owner-undo-link': "past a failed owner step (an errno at owner-publish or owner-readback): only an injection leads here, never a discovery run — the entry's own rows at those points: no scene of the table reaches it",
    'owner-undo-lstat': "past a failed owner step (an errno at owner-publish or owner-readback): only an injection leads here, never a discovery run — the entry's own rows at those points: no scene of the table reaches it",
    'owner-undo-rename': "past a failed owner step (an errno at owner-publish or owner-readback): only an injection leads here, never a discovery run — the entry's own rows at those points: no scene of the table reaches it",
    'ownerless-gen-mtime': "an owner-less generation's tomb, written by a head: no scene of the table reaches it",
    'ownerless-mtime': 'an owner-less <lock> with temporaries past the grace (LOCK_OWNERLESS_GRACE_MS): no scene of the table reaches it',
    'ownerless-rmdir': 'an owner-less <lock> with temporaries past the grace (LOCK_OWNERLESS_GRACE_MS): no scene of the table reaches it',
    'ownerless-tmp-lstat': 'an owner-less <lock> with temporaries past the grace (LOCK_OWNERLESS_GRACE_MS): no scene of the table reaches it',
    'ownerless-tmp-unlink': 'an owner-less <lock> with temporaries past the grace (LOCK_OWNERLESS_GRACE_MS): no scene of the table reaches it',
    'pid': "a holder's record judged gone: tried at lock_recover_only, lock_release_as_head",
    'reclaim-owner': 'a record moved aside: tried at lock_reclaim_gone, lock_release_own_gone',
    'reclaim-rename': 'a record moved aside: tried at lock_reclaim_gone, lock_release_own_gone',
    'reclaim-rmdir': "the half put-back's check (take-back-half 1, a head's settle): tried at lock_reclaim_gone",
    'recover-owner': "a holder's record judged gone: tried at lock_recover_judged, lock_recover_only",
    'rename-aside': "a holder's record judged gone: tried at lock_recover_judged, lock_recover_only",
    'restore-mkdir': 'the put-back of a record moved aside that is not gone (or rewritten after the re-read: the seam recover-rechecked): no scene of the table reaches it',
    'restore-rename': 'the put-back of a record moved aside that is not gone (or rewritten after the re-read: the seam recover-rechecked): no scene of the table reaches it',
    'tomb-link': "an owner-less generation's tomb, written by a head: no scene of the table reaches it",
    'tomb-tmp': "an owner-less generation's tomb, written by a head: no scene of the table reaches it",
  },
  lock_acquire_path: {
    'beacon-gen-end': "an acquisition's generation or queue step: tried at lock_recover_only, lock_release_as_head",
    'empty-owner-move': 'an owner of 0 bytes past its grace: no scene of the table reaches it',
    'end-link': "a generation's end: tried at lock_cleanup_on_exit, lock_process_undrained",
    'end-tmp': "a generation's end: tried at lock_cleanup_on_exit, lock_process_undrained",
    'gen-end-read': "an acquisition's generation or queue step: tried at lock_recover_only, lock_release_as_head",
    'gen-fields-read': "an acquisition's generation or queue step: tried at lock_recover_only, lock_release_as_head",
    'gen-hash': 'a <lock> outside the root (its chain named by the hash of its path): the env column of lock-bash-fault-gaps-4559.test.ts (outsideRoot): no scene of the table reaches it',
    'gen-tmp-lstat': "an acquisition's generation or queue step: no scene of the table reaches it",
    'gone-lstat': 'a record moved aside: tried at lock_release_own_gone',
    'gone-owner': 'a record moved aside: tried at lock_release_own_gone',
    'group': "a holder's record judged gone: tried at lock_drain_group, lock_stop_gate",
    'handoff-gen-link': "a hand-off's record (owner.h<k>): written by a hand-off only: tried at lock_hand_off, run_lock_set_pid",
    'handoff-gen-tmp': "a hand-off's record (owner.h<k>): written by a hand-off only: tried at lock_hand_off, run_lock_set_pid",
    'holder-group': "a generation's record judged by a head (LOCK_GEN_JUDGING): no scene of the table reaches it",
    'holder-pid': "a generation's record judged by a head (LOCK_GEN_JUDGING): tried at lock_recover_only, lock_release_as_head",
    'holder-read': "an acquisition's generation or queue step: tried at lock_cleanup_on_exit, lock_process_undrained",
    'holder-relist': "an acquisition's generation or queue step: tried at lock_recover_only, lock_release_as_head",
    'lock-rmdir': "past a failed owner step (an errno at owner-publish or owner-readback): only an injection leads here, never a discovery run — the entry's own rows at those points: no scene of the table reaches it",
    'owner-tmp-pid': 'an owner-less <lock> with temporaries past the grace (LOCK_OWNERLESS_GRACE_MS): no scene of the table reaches it',
    'owner-undo-link': "past a failed owner step (an errno at owner-publish or owner-readback): only an injection leads here, never a discovery run — the entry's own rows at those points: no scene of the table reaches it",
    'owner-undo-lstat': "past a failed owner step (an errno at owner-publish or owner-readback): only an injection leads here, never a discovery run — the entry's own rows at those points: no scene of the table reaches it",
    'owner-undo-rename': "past a failed owner step (an errno at owner-publish or owner-readback): only an injection leads here, never a discovery run — the entry's own rows at those points: no scene of the table reaches it",
    'ownerless-gen-mtime': "an owner-less generation's tomb, written by a head: no scene of the table reaches it",
    'ownerless-mtime': 'an owner-less <lock> with temporaries past the grace (LOCK_OWNERLESS_GRACE_MS): no scene of the table reaches it',
    'ownerless-rmdir': 'an owner-less <lock> with temporaries past the grace (LOCK_OWNERLESS_GRACE_MS): no scene of the table reaches it',
    'ownerless-tmp-lstat': 'an owner-less <lock> with temporaries past the grace (LOCK_OWNERLESS_GRACE_MS): no scene of the table reaches it',
    'ownerless-tmp-unlink': 'an owner-less <lock> with temporaries past the grace (LOCK_OWNERLESS_GRACE_MS): no scene of the table reaches it',
    'pid': "a holder's record judged gone: tried at lock_recover_only, lock_release_as_head",
    'reclaim-owner': 'a record moved aside: tried at lock_reclaim_gone, lock_release_own_gone',
    'reclaim-rename': 'a record moved aside: tried at lock_reclaim_gone, lock_release_own_gone',
    'reclaim-rmdir': "the half put-back's check (take-back-half 1, a head's settle): tried at lock_reclaim_gone",
    'recover-owner': "a holder's record judged gone: tried at lock_recover_judged, lock_recover_only",
    'rename-aside': "a holder's record judged gone: tried at lock_recover_judged, lock_recover_only",
    'restore-mkdir': 'the put-back of a record moved aside that is not gone (or rewritten after the re-read: the seam recover-rechecked): no scene of the table reaches it',
    'restore-rename': 'the put-back of a record moved aside that is not gone (or rewritten after the re-read: the seam recover-rechecked): no scene of the table reaches it',
    'tomb-link': "an owner-less generation's tomb, written by a head: no scene of the table reaches it",
    'tomb-tmp': "an owner-less generation's tomb, written by a head: no scene of the table reaches it",
  },
  lock_child_wait: {
    'handoff-go': 'the handed child whose parent is gone before the go: no scene of the table reaches it',
    'handoff-self': 'the handed child whose parent is gone before the go: no scene of the table reaches it',
  },
  lock_cleanup_on_exit: {
    'beacon-gen-end': "an acquisition's generation or queue step: tried at lock_recover_only, lock_release_as_head",
    'gen-owner-link': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'gen-owner-tmp': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'gone-lstat': 'a record moved aside: tried at lock_release_own_gone',
    'gone-owner': 'a record moved aside: tried at lock_release_own_gone',
    'group': "a holder's record judged gone: tried at lock_drain_group, lock_stop_gate",
    'handoff-gen-link': "a hand-off's record (owner.h<k>): written by a hand-off only: tried at lock_hand_off, run_lock_set_pid",
    'handoff-gen-tmp': "a hand-off's record (owner.h<k>): written by a hand-off only: tried at lock_hand_off, run_lock_set_pid",
    'holder-group': "a generation's record judged by a head (LOCK_GEN_JUDGING): no scene of the table reaches it",
    'lock-list': "the half put-back's check (take-back-half 1, a head's settle): tried at lock_acquire_path, lock_reclaim_gone",
    'lock-owner': "the half put-back's check (take-back-half 1, a head's settle): tried at lock_acquire_path, lock_reclaim_gone",
    'pid': "a holder's record judged gone: tried at lock_recover_only, lock_release_as_head",
    'reclaim-owner': 'a record moved aside: tried at lock_reclaim_gone, lock_release_own_gone',
    'reclaim-rename': 'a record moved aside: tried at lock_reclaim_gone, lock_release_own_gone',
    'reclaim-rmdir': "the half put-back's check (take-back-half 1, a head's settle): tried at lock_reclaim_gone",
    'release-list': 'a record moved aside: tried at lock_release_as_head, lock_release_held',
    'tomb-link': "an owner-less generation's tomb, written by a head: no scene of the table reaches it",
    'tomb-tmp': "an owner-less generation's tomb, written by a head: no scene of the table reaches it",
  },
  lock_collect_garbage: {},
  lock_drain_group: {
    'holder-group': "a generation's record judged by a head (LOCK_GEN_JUDGING): no scene of the table reaches it",
  },
  lock_hand_off: {
    'end-link': "a generation's end: tried at lock_cleanup_on_exit, lock_process_undrained",
    'end-tmp': "a generation's end: tried at lock_cleanup_on_exit, lock_process_undrained",
    'gen-owner-link': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'gen-owner-tmp': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'tomb-link': "an owner-less generation's tomb, written by a head: no scene of the table reaches it",
    'tomb-tmp': "an owner-less generation's tomb, written by a head: no scene of the table reaches it",
  },
  lock_process_undrained: {
    'beacon-gen-end': "an acquisition's generation or queue step: tried at lock_recover_only, lock_release_as_head",
    'gen-owner-link': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'gen-owner-tmp': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'gone-lstat': 'a record moved aside: tried at lock_release_own_gone',
    'gone-owner': 'a record moved aside: tried at lock_release_own_gone',
    'group': "a holder's record judged gone: tried at lock_drain_group, lock_stop_gate",
    'handoff-gen-link': "a hand-off's record (owner.h<k>): written by a hand-off only: tried at lock_hand_off, run_lock_set_pid",
    'handoff-gen-tmp': "a hand-off's record (owner.h<k>): written by a hand-off only: tried at lock_hand_off, run_lock_set_pid",
    'holder-group': "a generation's record judged by a head (LOCK_GEN_JUDGING): no scene of the table reaches it",
    'lock-list': "the half put-back's check (take-back-half 1, a head's settle): tried at lock_acquire_path, lock_reclaim_gone",
    'lock-owner': "the half put-back's check (take-back-half 1, a head's settle): tried at lock_acquire_path, lock_reclaim_gone",
    'pid': "a holder's record judged gone: tried at lock_recover_only, lock_release_as_head",
    'reclaim-owner': 'a record moved aside: tried at lock_reclaim_gone, lock_release_own_gone',
    'reclaim-rename': 'a record moved aside: tried at lock_reclaim_gone, lock_release_own_gone',
    'reclaim-rmdir': "the half put-back's check (take-back-half 1, a head's settle): tried at lock_reclaim_gone",
    'release-list': 'a record moved aside: tried at lock_release_as_head, lock_release_held',
    'tomb-link': "an owner-less generation's tomb, written by a head: no scene of the table reaches it",
    'tomb-tmp': "an owner-less generation's tomb, written by a head: no scene of the table reaches it",
  },
  lock_reclaim_gone: {},
  lock_recover_judged: {
    'lock-list': "the half put-back's check (take-back-half 1, a head's settle): tried at lock_acquire_path, lock_reclaim_gone",
    'restore-mkdir': 'the put-back of a record moved aside that is not gone (or rewritten after the re-read: the seam recover-rechecked): no scene of the table reaches it',
    'restore-rename': 'the put-back of a record moved aside that is not gone (or rewritten after the re-read: the seam recover-rechecked): no scene of the table reaches it',
  },
  lock_recover_only: {
    'empty-owner-move': 'an owner of 0 bytes past its grace: no scene of the table reaches it',
    'gen-hash': 'a <lock> outside the root (its chain named by the hash of its path): the env column of lock-bash-fault-gaps-4559.test.ts (outsideRoot): no scene of the table reaches it',
    'gen-owner-link': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'gen-owner-tmp': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'gen-postlist': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'gone-lstat': 'a record moved aside: tried at lock_release_own_gone',
    'gone-owner': 'a record moved aside: tried at lock_release_own_gone',
    'group': "a holder's record judged gone: tried at lock_drain_group, lock_stop_gate",
    'handoff-gen-link': "a hand-off's record (owner.h<k>): written by a hand-off only: tried at lock_hand_off, run_lock_set_pid",
    'handoff-gen-tmp': "a hand-off's record (owner.h<k>): written by a hand-off only: tried at lock_hand_off, run_lock_set_pid",
    'holder-group': "a generation's record judged by a head (LOCK_GEN_JUDGING): no scene of the table reaches it",
    'lock-list': "the half put-back's check (take-back-half 1, a head's settle): tried at lock_acquire_path, lock_reclaim_gone",
    'owner-tmp-pid': 'an owner-less <lock> with temporaries past the grace (LOCK_OWNERLESS_GRACE_MS): no scene of the table reaches it',
    'ownerless-gen-mtime': "an owner-less generation's tomb, written by a head: no scene of the table reaches it",
    'ownerless-mtime': 'an owner-less <lock> with temporaries past the grace (LOCK_OWNERLESS_GRACE_MS): no scene of the table reaches it',
    'ownerless-rmdir': 'an owner-less <lock> with temporaries past the grace (LOCK_OWNERLESS_GRACE_MS): no scene of the table reaches it',
    'ownerless-tmp-lstat': 'an owner-less <lock> with temporaries past the grace (LOCK_OWNERLESS_GRACE_MS): no scene of the table reaches it',
    'ownerless-tmp-unlink': 'an owner-less <lock> with temporaries past the grace (LOCK_OWNERLESS_GRACE_MS): no scene of the table reaches it',
    'reclaim-owner': 'a record moved aside: tried at lock_reclaim_gone, lock_release_own_gone',
    'reclaim-rename': 'a record moved aside: tried at lock_reclaim_gone, lock_release_own_gone',
    'reclaim-rmdir': "the half put-back's check (take-back-half 1, a head's settle): tried at lock_reclaim_gone",
    'restore-mkdir': 'the put-back of a record moved aside that is not gone (or rewritten after the re-read: the seam recover-rechecked): no scene of the table reaches it',
    'restore-rename': 'the put-back of a record moved aside that is not gone (or rewritten after the re-read: the seam recover-rechecked): no scene of the table reaches it',
    'tomb-link': "an owner-less generation's tomb, written by a head: no scene of the table reaches it",
    'tomb-tmp': "an owner-less generation's tomb, written by a head: no scene of the table reaches it",
  },
  lock_release: {
    'beacon-gen-end': "an acquisition's generation or queue step: tried at lock_recover_only, lock_release_as_head",
    'gen-owner-link': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'gen-owner-tmp': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'gone-lstat': 'a record moved aside: tried at lock_release_own_gone',
    'gone-owner': 'a record moved aside: tried at lock_release_own_gone',
    'group': "a holder's record judged gone: tried at lock_drain_group, lock_stop_gate",
    'handoff-gen-link': "a hand-off's record (owner.h<k>): written by a hand-off only: tried at lock_hand_off, run_lock_set_pid",
    'handoff-gen-tmp': "a hand-off's record (owner.h<k>): written by a hand-off only: tried at lock_hand_off, run_lock_set_pid",
    'holder-group': "a generation's record judged by a head (LOCK_GEN_JUDGING): no scene of the table reaches it",
    'lock-list': "the half put-back's check (take-back-half 1, a head's settle): tried at lock_acquire_path, lock_reclaim_gone",
    'lock-owner': "the half put-back's check (take-back-half 1, a head's settle): tried at lock_acquire_path, lock_reclaim_gone",
    'pid': "a holder's record judged gone: tried at lock_recover_only, lock_release_as_head",
    'reclaim-owner': 'a record moved aside: tried at lock_reclaim_gone, lock_release_own_gone',
    'reclaim-rename': 'a record moved aside: tried at lock_reclaim_gone, lock_release_own_gone',
    'reclaim-rmdir': "the half put-back's check (take-back-half 1, a head's settle): tried at lock_reclaim_gone",
    'release-list': 'a record moved aside: tried at lock_release_as_head, lock_release_held',
    'tomb-link': "an owner-less generation's tomb, written by a head: no scene of the table reaches it",
    'tomb-tmp': "an owner-less generation's tomb, written by a head: no scene of the table reaches it",
  },
  lock_release_as_head: {
    'gen-hash': 'a <lock> outside the root (its chain named by the hash of its path): the env column of lock-bash-fault-gaps-4559.test.ts (outsideRoot): no scene of the table reaches it',
    'gen-owner-link': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'gen-owner-tmp': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'gen-postlist': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'gone-lstat': 'a record moved aside: tried at lock_release_own_gone',
    'gone-owner': 'a record moved aside: tried at lock_release_own_gone',
    'group': "a holder's record judged gone: tried at lock_drain_group, lock_stop_gate",
    'handoff-gen-link': "a hand-off's record (owner.h<k>): written by a hand-off only: tried at lock_hand_off, run_lock_set_pid",
    'handoff-gen-tmp': "a hand-off's record (owner.h<k>): written by a hand-off only: tried at lock_hand_off, run_lock_set_pid",
    'holder-group': "a generation's record judged by a head (LOCK_GEN_JUDGING): no scene of the table reaches it",
    'lock-list': "the half put-back's check (take-back-half 1, a head's settle): tried at lock_acquire_path, lock_reclaim_gone",
    'ownerless-gen-mtime': "an owner-less generation's tomb, written by a head: no scene of the table reaches it",
    'reclaim-owner': 'a record moved aside: tried at lock_reclaim_gone, lock_release_own_gone',
    'reclaim-rename': 'a record moved aside: tried at lock_reclaim_gone, lock_release_own_gone',
    'reclaim-rmdir': "the half put-back's check (take-back-half 1, a head's settle): tried at lock_reclaim_gone",
    'restore-mkdir': 'the put-back of a record moved aside that is not gone (or rewritten after the re-read: the seam recover-rechecked): no scene of the table reaches it',
    'restore-rename': 'the put-back of a record moved aside that is not gone (or rewritten after the re-read: the seam recover-rechecked): no scene of the table reaches it',
    'tomb-link': "an owner-less generation's tomb, written by a head: no scene of the table reaches it",
    'tomb-tmp': "an owner-less generation's tomb, written by a head: no scene of the table reaches it",
  },
  lock_release_held: {
    'beacon-gen-end': "an acquisition's generation or queue step: tried at lock_recover_only, lock_release_as_head",
    'gen-owner-link': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'gen-owner-tmp': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'gone-lstat': 'a record moved aside: tried at lock_release_own_gone',
    'gone-owner': 'a record moved aside: tried at lock_release_own_gone',
    'group': "a holder's record judged gone: tried at lock_drain_group, lock_stop_gate",
    'handoff-gen-link': "a hand-off's record (owner.h<k>): written by a hand-off only: tried at lock_hand_off, run_lock_set_pid",
    'handoff-gen-tmp': "a hand-off's record (owner.h<k>): written by a hand-off only: tried at lock_hand_off, run_lock_set_pid",
    'holder-group': "a generation's record judged by a head (LOCK_GEN_JUDGING): no scene of the table reaches it",
    'lock-list': "the half put-back's check (take-back-half 1, a head's settle): tried at lock_acquire_path, lock_reclaim_gone",
    'lock-owner': "the half put-back's check (take-back-half 1, a head's settle): tried at lock_acquire_path, lock_reclaim_gone",
    'reclaim-owner': 'a record moved aside: tried at lock_reclaim_gone, lock_release_own_gone',
    'reclaim-rename': 'a record moved aside: tried at lock_reclaim_gone, lock_release_own_gone',
    'reclaim-rmdir': "the half put-back's check (take-back-half 1, a head's settle): tried at lock_reclaim_gone",
    'tomb-link': "an owner-less generation's tomb, written by a head: no scene of the table reaches it",
    'tomb-tmp': "an owner-less generation's tomb, written by a head: no scene of the table reaches it",
  },
  lock_release_own_gone: {
    'group': "a holder's record judged gone: tried at lock_drain_group, lock_stop_gate",
    'holder-group': "a generation's record judged by a head (LOCK_GEN_JUDGING): no scene of the table reaches it",
    'lock-list': "the half put-back's check (take-back-half 1, a head's settle): tried at lock_acquire_path, lock_reclaim_gone",
    'lock-owner': "the half put-back's check (take-back-half 1, a head's settle): tried at lock_acquire_path, lock_reclaim_gone",
    'reclaim-rmdir': "the half put-back's check (take-back-half 1, a head's settle): tried at lock_reclaim_gone",
  },
  lock_stop_gate: {
    'holder-group': "a generation's record judged by a head (LOCK_GEN_JUDGING): no scene of the table reaches it",
  },
  lock_take_ticket: {},
  lock_ticket_retirable: {
    'group': "a holder's record judged gone: tried at lock_drain_group, lock_stop_gate",
    'holder-group': "a generation's record judged by a head (LOCK_GEN_JUDGING): no scene of the table reaches it",
    'holder-pid': "a generation's record judged by a head (LOCK_GEN_JUDGING): tried at lock_recover_only, lock_release_as_head",
  },
  lock_wait_head: {
    'group': "a holder's record judged gone: tried at lock_drain_group, lock_stop_gate",
    'holder-group': "a generation's record judged by a head (LOCK_GEN_JUDGING): no scene of the table reaches it",
    'holder-pid': "a generation's record judged by a head (LOCK_GEN_JUDGING): tried at lock_recover_only, lock_release_as_head",
    'pid': "a holder's record judged gone: tried at lock_recover_only, lock_release_as_head",
  },
  product_lock_acquire: {
    'beacon-gen-end': "an acquisition's generation or queue step: tried at lock_recover_only, lock_release_as_head",
    'empty-owner-move': 'an owner of 0 bytes past its grace: no scene of the table reaches it',
    'end-link': "a generation's end: tried at lock_cleanup_on_exit, lock_process_undrained",
    'end-tmp': "a generation's end: tried at lock_cleanup_on_exit, lock_process_undrained",
    'etime': "the pid identity's clock branch (a live record with lstart=): the env axes' table holds the clock (lock-env-axes-4559.test.ts); a scene reads no clock (I-E3): no scene of the table reaches it",
    'gen-end-read': "an acquisition's generation or queue step: tried at lock_recover_only, lock_release_as_head",
    'gen-fields-read': "an acquisition's generation or queue step: tried at lock_recover_only, lock_release_as_head",
    'gen-hash': 'a <lock> outside the root (its chain named by the hash of its path): the env column of lock-bash-fault-gaps-4559.test.ts (outsideRoot): no scene of the table reaches it',
    'gen-tmp-lstat': "an acquisition's generation or queue step: no scene of the table reaches it",
    'gone-lstat': 'a record moved aside: tried at lock_release_own_gone',
    'gone-owner': 'a record moved aside: tried at lock_release_own_gone',
    'group': "a holder's record judged gone: tried at lock_drain_group, lock_stop_gate",
    'handoff-gen-link': "a hand-off's record (owner.h<k>): written by a hand-off only: tried at lock_hand_off, run_lock_set_pid",
    'handoff-gen-tmp': "a hand-off's record (owner.h<k>): written by a hand-off only: tried at lock_hand_off, run_lock_set_pid",
    'holder-group': "a generation's record judged by a head (LOCK_GEN_JUDGING): no scene of the table reaches it",
    'holder-pid': "a generation's record judged by a head (LOCK_GEN_JUDGING): tried at lock_recover_only, lock_release_as_head",
    'holder-read': "an acquisition's generation or queue step: tried at lock_cleanup_on_exit, lock_process_undrained",
    'holder-relist': "an acquisition's generation or queue step: tried at lock_recover_only, lock_release_as_head",
    'lock-rmdir': "past a failed owner step (an errno at owner-publish or owner-readback): only an injection leads here, never a discovery run — the entry's own rows at those points: no scene of the table reaches it",
    'lstart': "the pid identity's clock branch (a live record with lstart=): the env axes' table holds the clock (lock-env-axes-4559.test.ts); a scene reads no clock (I-E3): no scene of the table reaches it",
    'owner-tmp-pid': 'an owner-less <lock> with temporaries past the grace (LOCK_OWNERLESS_GRACE_MS): no scene of the table reaches it',
    'owner-undo-link': "past a failed owner step (an errno at owner-publish or owner-readback): only an injection leads here, never a discovery run — the entry's own rows at those points: no scene of the table reaches it",
    'owner-undo-lstat': "past a failed owner step (an errno at owner-publish or owner-readback): only an injection leads here, never a discovery run — the entry's own rows at those points: no scene of the table reaches it",
    'owner-undo-rename': "past a failed owner step (an errno at owner-publish or owner-readback): only an injection leads here, never a discovery run — the entry's own rows at those points: no scene of the table reaches it",
    'ownerless-gen-mtime': "an owner-less generation's tomb, written by a head: no scene of the table reaches it",
    'ownerless-mtime': 'an owner-less <lock> with temporaries past the grace (LOCK_OWNERLESS_GRACE_MS): no scene of the table reaches it',
    'ownerless-rmdir': 'an owner-less <lock> with temporaries past the grace (LOCK_OWNERLESS_GRACE_MS): no scene of the table reaches it',
    'ownerless-tmp-lstat': 'an owner-less <lock> with temporaries past the grace (LOCK_OWNERLESS_GRACE_MS): no scene of the table reaches it',
    'ownerless-tmp-unlink': 'an owner-less <lock> with temporaries past the grace (LOCK_OWNERLESS_GRACE_MS): no scene of the table reaches it',
    'pid': "a holder's record judged gone: tried at lock_recover_only, lock_release_as_head",
    'reclaim-owner': 'a record moved aside: tried at lock_reclaim_gone, lock_release_own_gone',
    'reclaim-rename': 'a record moved aside: tried at lock_reclaim_gone, lock_release_own_gone',
    'reclaim-rmdir': "the half put-back's check (take-back-half 1, a head's settle): tried at lock_reclaim_gone",
    'recover-owner': "a holder's record judged gone: tried at lock_recover_judged, lock_recover_only",
    'rename-aside': "a holder's record judged gone: tried at lock_recover_judged, lock_recover_only",
    'restore-mkdir': 'the put-back of a record moved aside that is not gone (or rewritten after the re-read: the seam recover-rechecked): no scene of the table reaches it',
    'restore-rename': 'the put-back of a record moved aside that is not gone (or rewritten after the re-read: the seam recover-rechecked): no scene of the table reaches it',
    'tomb-link': "an owner-less generation's tomb, written by a head: no scene of the table reaches it",
    'tomb-tmp': "an owner-less generation's tomb, written by a head: no scene of the table reaches it",
  },
  product_lock_recover_only: {
    'empty-owner-move': 'an owner of 0 bytes past its grace: no scene of the table reaches it',
    'etime': "the pid identity's clock branch (a live record with lstart=): the env axes' table holds the clock (lock-env-axes-4559.test.ts); a scene reads no clock (I-E3): no scene of the table reaches it",
    'gen-hash': 'a <lock> outside the root (its chain named by the hash of its path): the env column of lock-bash-fault-gaps-4559.test.ts (outsideRoot): no scene of the table reaches it',
    'gen-owner-link': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'gen-owner-tmp': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'gen-postlist': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'gone-lstat': 'a record moved aside: tried at lock_release_own_gone',
    'gone-owner': 'a record moved aside: tried at lock_release_own_gone',
    'group': "a holder's record judged gone: tried at lock_drain_group, lock_stop_gate",
    'handoff-gen-link': "a hand-off's record (owner.h<k>): written by a hand-off only: tried at lock_hand_off, run_lock_set_pid",
    'handoff-gen-tmp': "a hand-off's record (owner.h<k>): written by a hand-off only: tried at lock_hand_off, run_lock_set_pid",
    'holder-group': "a generation's record judged by a head (LOCK_GEN_JUDGING): no scene of the table reaches it",
    'lock-list': "the half put-back's check (take-back-half 1, a head's settle): tried at lock_acquire_path, lock_reclaim_gone",
    'lstart': "the pid identity's clock branch (a live record with lstart=): the env axes' table holds the clock (lock-env-axes-4559.test.ts); a scene reads no clock (I-E3): no scene of the table reaches it",
    'owner-tmp-pid': 'an owner-less <lock> with temporaries past the grace (LOCK_OWNERLESS_GRACE_MS): no scene of the table reaches it',
    'ownerless-gen-mtime': "an owner-less generation's tomb, written by a head: no scene of the table reaches it",
    'ownerless-mtime': 'an owner-less <lock> with temporaries past the grace (LOCK_OWNERLESS_GRACE_MS): no scene of the table reaches it',
    'ownerless-rmdir': 'an owner-less <lock> with temporaries past the grace (LOCK_OWNERLESS_GRACE_MS): no scene of the table reaches it',
    'ownerless-tmp-lstat': 'an owner-less <lock> with temporaries past the grace (LOCK_OWNERLESS_GRACE_MS): no scene of the table reaches it',
    'ownerless-tmp-unlink': 'an owner-less <lock> with temporaries past the grace (LOCK_OWNERLESS_GRACE_MS): no scene of the table reaches it',
    'reclaim-owner': 'a record moved aside: tried at lock_reclaim_gone, lock_release_own_gone',
    'reclaim-rename': 'a record moved aside: tried at lock_reclaim_gone, lock_release_own_gone',
    'reclaim-rmdir': "the half put-back's check (take-back-half 1, a head's settle): tried at lock_reclaim_gone",
    'restore-mkdir': 'the put-back of a record moved aside that is not gone (or rewritten after the re-read: the seam recover-rechecked): no scene of the table reaches it',
    'restore-rename': 'the put-back of a record moved aside that is not gone (or rewritten after the re-read: the seam recover-rechecked): no scene of the table reaches it',
    'tomb-link': "an owner-less generation's tomb, written by a head: no scene of the table reaches it",
    'tomb-tmp': "an owner-less generation's tomb, written by a head: no scene of the table reaches it",
  },
  product_lock_release: {
    'beacon-gen-end': "an acquisition's generation or queue step: tried at lock_recover_only, lock_release_as_head",
    'gen-owner-link': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'gen-owner-tmp': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'gone-lstat': 'a record moved aside: tried at lock_release_own_gone',
    'gone-owner': 'a record moved aside: tried at lock_release_own_gone',
    'group': "a holder's record judged gone: tried at lock_drain_group, lock_stop_gate",
    'handoff-gen-link': "a hand-off's record (owner.h<k>): written by a hand-off only: tried at lock_hand_off, run_lock_set_pid",
    'handoff-gen-tmp': "a hand-off's record (owner.h<k>): written by a hand-off only: tried at lock_hand_off, run_lock_set_pid",
    'holder-group': "a generation's record judged by a head (LOCK_GEN_JUDGING): no scene of the table reaches it",
    'lock-list': "the half put-back's check (take-back-half 1, a head's settle): tried at lock_acquire_path, lock_reclaim_gone",
    'lock-owner': "the half put-back's check (take-back-half 1, a head's settle): tried at lock_acquire_path, lock_reclaim_gone",
    'reclaim-owner': 'a record moved aside: tried at lock_reclaim_gone, lock_release_own_gone',
    'reclaim-rename': 'a record moved aside: tried at lock_reclaim_gone, lock_release_own_gone',
    'reclaim-rmdir': "the half put-back's check (take-back-half 1, a head's settle): tried at lock_reclaim_gone",
    'tomb-link': "an owner-less generation's tomb, written by a head: no scene of the table reaches it",
    'tomb-tmp': "an owner-less generation's tomb, written by a head: no scene of the table reaches it",
  },
  run_lock_acquire: {
    'beacon-gen-end': "an acquisition's generation or queue step: tried at lock_recover_only, lock_release_as_head",
    'empty-owner-move': 'an owner of 0 bytes past its grace: no scene of the table reaches it',
    'end-link': "a generation's end: tried at lock_cleanup_on_exit, lock_process_undrained",
    'end-tmp': "a generation's end: tried at lock_cleanup_on_exit, lock_process_undrained",
    'etime': "the pid identity's clock branch (a live record with lstart=): the env axes' table holds the clock (lock-env-axes-4559.test.ts); a scene reads no clock (I-E3): no scene of the table reaches it",
    'gen-end-read': "an acquisition's generation or queue step: tried at lock_recover_only, lock_release_as_head",
    'gen-fields-read': "an acquisition's generation or queue step: tried at lock_recover_only, lock_release_as_head",
    'gen-hash': 'a <lock> outside the root (its chain named by the hash of its path): the env column of lock-bash-fault-gaps-4559.test.ts (outsideRoot): no scene of the table reaches it',
    'gen-tmp-lstat': "an acquisition's generation or queue step: no scene of the table reaches it",
    'gone-lstat': 'a record moved aside: tried at lock_release_own_gone',
    'gone-owner': 'a record moved aside: tried at lock_release_own_gone',
    'group': "a holder's record judged gone: tried at lock_drain_group, lock_stop_gate",
    'handoff-gen-link': "a hand-off's record (owner.h<k>): written by a hand-off only: tried at lock_hand_off, run_lock_set_pid",
    'handoff-gen-tmp': "a hand-off's record (owner.h<k>): written by a hand-off only: tried at lock_hand_off, run_lock_set_pid",
    'holder-group': "a generation's record judged by a head (LOCK_GEN_JUDGING): no scene of the table reaches it",
    'holder-pid': "a generation's record judged by a head (LOCK_GEN_JUDGING): tried at lock_recover_only, lock_release_as_head",
    'holder-read': "an acquisition's generation or queue step: tried at lock_cleanup_on_exit, lock_process_undrained",
    'holder-relist': "an acquisition's generation or queue step: tried at lock_recover_only, lock_release_as_head",
    'inherit-gone-owner': "run-lock's inherited or explained holding: no scene of the table reaches it",
    'inherit-list': "run-lock's inherited or explained holding: no scene of the table reaches it",
    'inherit-owner': "run-lock's inherited or explained holding: no scene of the table reaches it",
    'lock-rmdir': "past a failed owner step (an errno at owner-publish or owner-readback): only an injection leads here, never a discovery run — the entry's own rows at those points: no scene of the table reaches it",
    'lstart': "the pid identity's clock branch (a live record with lstart=): the env axes' table holds the clock (lock-env-axes-4559.test.ts); a scene reads no clock (I-E3): no scene of the table reaches it",
    'owner-tmp-pid': 'an owner-less <lock> with temporaries past the grace (LOCK_OWNERLESS_GRACE_MS): no scene of the table reaches it',
    'owner-undo-link': "past a failed owner step (an errno at owner-publish or owner-readback): only an injection leads here, never a discovery run — the entry's own rows at those points: no scene of the table reaches it",
    'owner-undo-lstat': "past a failed owner step (an errno at owner-publish or owner-readback): only an injection leads here, never a discovery run — the entry's own rows at those points: no scene of the table reaches it",
    'owner-undo-rename': "past a failed owner step (an errno at owner-publish or owner-readback): only an injection leads here, never a discovery run — the entry's own rows at those points: no scene of the table reaches it",
    'ownerless-gen-mtime': "an owner-less generation's tomb, written by a head: no scene of the table reaches it",
    'ownerless-mtime': 'an owner-less <lock> with temporaries past the grace (LOCK_OWNERLESS_GRACE_MS): no scene of the table reaches it',
    'ownerless-rmdir': 'an owner-less <lock> with temporaries past the grace (LOCK_OWNERLESS_GRACE_MS): no scene of the table reaches it',
    'ownerless-tmp-lstat': 'an owner-less <lock> with temporaries past the grace (LOCK_OWNERLESS_GRACE_MS): no scene of the table reaches it',
    'ownerless-tmp-unlink': 'an owner-less <lock> with temporaries past the grace (LOCK_OWNERLESS_GRACE_MS): no scene of the table reaches it',
    'pid': "a holder's record judged gone: tried at lock_recover_only, lock_release_as_head",
    'reclaim-owner': 'a record moved aside: tried at lock_reclaim_gone, lock_release_own_gone',
    'reclaim-rename': 'a record moved aside: tried at lock_reclaim_gone, lock_release_own_gone',
    'reclaim-rmdir': "the half put-back's check (take-back-half 1, a head's settle): tried at lock_reclaim_gone",
    'recover-owner': "a holder's record judged gone: tried at lock_recover_judged, lock_recover_only",
    'rename-aside': "a holder's record judged gone: tried at lock_recover_judged, lock_recover_only",
    'restore-mkdir': 'the put-back of a record moved aside that is not gone (or rewritten after the re-read: the seam recover-rechecked): no scene of the table reaches it',
    'restore-rename': 'the put-back of a record moved aside that is not gone (or rewritten after the re-read: the seam recover-rechecked): no scene of the table reaches it',
    'tomb-link': "an owner-less generation's tomb, written by a head: no scene of the table reaches it",
    'tomb-tmp': "an owner-less generation's tomb, written by a head: no scene of the table reaches it",
    'why-list': "run-lock's inherited or explained holding: no scene of the table reaches it",
    'why-owner': "run-lock's inherited or explained holding: no scene of the table reaches it",
  },
  run_lock_release: {
    'beacon-gen-end': "an acquisition's generation or queue step: tried at lock_recover_only, lock_release_as_head",
    'etime': "the pid identity's clock branch (a live record with lstart=): the env axes' table holds the clock (lock-env-axes-4559.test.ts); a scene reads no clock (I-E3): no scene of the table reaches it",
    'gen-end-read': "an acquisition's generation or queue step: tried at lock_recover_only, lock_release_as_head",
    'gen-fields-read': "an acquisition's generation or queue step: tried at lock_recover_only, lock_release_as_head",
    'gen-hash': 'a <lock> outside the root (its chain named by the hash of its path): the env column of lock-bash-fault-gaps-4559.test.ts (outsideRoot): no scene of the table reaches it',
    'gen-list': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'gen-owner-link': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'gen-owner-tmp': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'gen-postlist': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'gen-realpath': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'gen-root-mkdir': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'gone-lstat': 'a record moved aside: tried at lock_release_own_gone',
    'gone-owner': 'a record moved aside: tried at lock_release_own_gone',
    'group': "a holder's record judged gone: tried at lock_drain_group, lock_stop_gate",
    'handoff-gen-link': "a hand-off's record (owner.h<k>): written by a hand-off only: tried at lock_hand_off, run_lock_set_pid",
    'handoff-gen-tmp': "a hand-off's record (owner.h<k>): written by a hand-off only: tried at lock_hand_off, run_lock_set_pid",
    'holder-group': "a generation's record judged by a head (LOCK_GEN_JUDGING): no scene of the table reaches it",
    'holder-pid': "a generation's record judged by a head (LOCK_GEN_JUDGING): tried at lock_recover_only, lock_release_as_head",
    'holder-relist': "an acquisition's generation or queue step: tried at lock_recover_only, lock_release_as_head",
    'list-queue': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'lock-list': "the half put-back's check (take-back-half 1, a head's settle): tried at lock_acquire_path, lock_reclaim_gone",
    'lock-owner': "the half put-back's check (take-back-half 1, a head's settle): tried at lock_acquire_path, lock_reclaim_gone",
    'lstart': "the pid identity's clock branch (a live record with lstart=): the env axes' table holds the clock (lock-env-axes-4559.test.ts); a scene reads no clock (I-E3): no scene of the table reaches it",
    'ownerless-gen-mtime': "an owner-less generation's tomb, written by a head: no scene of the table reaches it",
    'reclaim-owner': 'a record moved aside: tried at lock_reclaim_gone, lock_release_own_gone',
    'reclaim-rename': 'a record moved aside: tried at lock_reclaim_gone, lock_release_own_gone',
    'reclaim-rmdir': "the half put-back's check (take-back-half 1, a head's settle): tried at lock_reclaim_gone",
    'recover-owner': "a holder's record judged gone: tried at lock_recover_judged, lock_recover_only",
    'rename-aside': "a holder's record judged gone: tried at lock_recover_judged, lock_recover_only",
    'restore-mkdir': 'the put-back of a record moved aside that is not gone (or rewritten after the re-read: the seam recover-rechecked): no scene of the table reaches it',
    'restore-rename': 'the put-back of a record moved aside that is not gone (or rewritten after the re-read: the seam recover-rechecked): no scene of the table reaches it',
    'tomb-link': "an owner-less generation's tomb, written by a head: no scene of the table reaches it",
    'tomb-tmp': "an owner-less generation's tomb, written by a head: no scene of the table reaches it",
  },
  run_lock_release_as_head: {
    'etime': "the pid identity's clock branch (a live record with lstart=): the env axes' table holds the clock (lock-env-axes-4559.test.ts); a scene reads no clock (I-E3): no scene of the table reaches it",
    'gen-hash': 'a <lock> outside the root (its chain named by the hash of its path): the env column of lock-bash-fault-gaps-4559.test.ts (outsideRoot): no scene of the table reaches it',
    'gen-owner-link': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'gen-owner-tmp': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'gen-postlist': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'gone-lstat': 'a record moved aside: tried at lock_release_own_gone',
    'gone-owner': 'a record moved aside: tried at lock_release_own_gone',
    'group': "a holder's record judged gone: tried at lock_drain_group, lock_stop_gate",
    'handoff-gen-link': "a hand-off's record (owner.h<k>): written by a hand-off only: tried at lock_hand_off, run_lock_set_pid",
    'handoff-gen-tmp': "a hand-off's record (owner.h<k>): written by a hand-off only: tried at lock_hand_off, run_lock_set_pid",
    'holder-group': "a generation's record judged by a head (LOCK_GEN_JUDGING): no scene of the table reaches it",
    'lock-list': "the half put-back's check (take-back-half 1, a head's settle): tried at lock_acquire_path, lock_reclaim_gone",
    'lstart': "the pid identity's clock branch (a live record with lstart=): the env axes' table holds the clock (lock-env-axes-4559.test.ts); a scene reads no clock (I-E3): no scene of the table reaches it",
    'ownerless-gen-mtime': "an owner-less generation's tomb, written by a head: no scene of the table reaches it",
    'reclaim-owner': 'a record moved aside: tried at lock_reclaim_gone, lock_release_own_gone',
    'reclaim-rename': 'a record moved aside: tried at lock_reclaim_gone, lock_release_own_gone',
    'reclaim-rmdir': "the half put-back's check (take-back-half 1, a head's settle): tried at lock_reclaim_gone",
    'restore-mkdir': 'the put-back of a record moved aside that is not gone (or rewritten after the re-read: the seam recover-rechecked): no scene of the table reaches it',
    'restore-rename': 'the put-back of a record moved aside that is not gone (or rewritten after the re-read: the seam recover-rechecked): no scene of the table reaches it',
    'tomb-link': "an owner-less generation's tomb, written by a head: no scene of the table reaches it",
    'tomb-tmp': "an owner-less generation's tomb, written by a head: no scene of the table reaches it",
  },
  run_lock_set_pid: {
    'end-link': "a generation's end: tried at lock_cleanup_on_exit, lock_process_undrained",
    'end-tmp': "a generation's end: tried at lock_cleanup_on_exit, lock_process_undrained",
    'gen-owner-link': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'gen-owner-tmp': "an acquisition's generation or queue step: tried at lock_acquire, lock_acquire_path",
    'tomb-link': "an owner-less generation's tomb, written by a head: no scene of the table reaches it",
    'tomb-tmp': "an owner-less generation's tomb, written by a head: no scene of the table reaches it",
  },
};

/** The scenes of an entry: what each one's discovery run reaches. */
interface SceneReach {
  name: string;
  reach: ReadonlySet<string>;
}
const scenesOf = (entry: string): SceneReach[] => [{ name: 'base', reach: new Set(resolvedRun(entry).reach.keys()) }];
const unionOf = (scenes: readonly SceneReach[]): Set<string> => new Set(scenes.flatMap((s) => [...s.reach]));
const reachOfEntry = (entry: string): ReadonlySet<string> => unionOf(scenesOf(entry));
const staticOf = (entry: string): string[] => staticPoints(REPO, BASH_SCENARIOS[entry].load, entry);

/**
 * The G1 check of one entry: every failure, named `<kind>: <entry>: <point or scene>` (sorted). `reachOf` gives another
 * entry's points (a reason naming it is checked against them).
 */
export function g1Verdict(
  entry: string,
  statics: readonly string[],
  scenes: readonly SceneReach[],
  unreached: Readonly<Record<string, string>>,
  reachOf: (entry: string) => ReadonlySet<string>,
): string[] {
  const out: string[] = [];
  const union = unionOf(scenes);
  for (const p of statics) if (!union.has(p) && !(p in unreached)) out.push(`${G1_KINDS.more}: ${entry}: ${p}`);
  for (const [p, why] of Object.entries(unreached)) {
    if (!statics.includes(p)) out.push(`${G1_KINDS.notStatic}: ${entry}: ${p}`);
    if (why.trim().length === 0) out.push(`${G1_KINDS.noReason}: ${entry}: ${p}`);
    if (union.has(p)) out.push(`${G1_KINDS.takeOut}: ${entry}: ${p}`);
    for (const w of new Set(why.match(/\b[a-z][a-z0-9_]*\b/g) ?? []))
      if ((G1_ENTRIES as readonly string[]).includes(w) && !(w === entry ? union : reachOf(w)).has(p)) out.push(`${G1_KINDS.wrongEntry}: ${entry}: ${p} (${w})`);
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
    const all = G1_ENTRIES.flatMap((entry) => g1Verdict(entry, staticOf(entry), scenesOf(entry), UNREACHED[entry] ?? {}, reachOfEntry));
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
    expect(reachOfEntry('lock_take_ticket').has(p)).toBe(false);
    expect(g1Verdict('lock_acquire', staticOf('lock_acquire'), scenesOf('lock_acquire'), why, reachOfEntry)).toEqual([`${G1_KINDS.wrongEntry}: lock_acquire: ${p} (lock_take_ticket)`]);
  });

  it('the controls name their points: a scene taken out, a made-up point, an erased reason, a reached point kept', () => {
    const entry = 'lock_release';
    const statics = staticOf(entry);
    const scenes = scenesOf(entry);
    const lost = [...unionOf(scenes)].filter((p) => statics.includes(p) && !(p in UNREACHED[entry]) && !unionOf(scenes.slice(0, -1)).has(p));
    expect(lost.length).toBeGreaterThan(0);
    expect(g1Verdict(entry, statics, scenes.slice(0, -1), UNREACHED[entry], reachOfEntry)).toEqual(lost.map((p) => `${G1_KINDS.more}: ${entry}: ${p}`).sort());
    expect(g1Verdict(entry, statics, scenes, { ...UNREACHED[entry], 'neg-g1-point': 'x' }, reachOfEntry)).toEqual([`${G1_KINDS.notStatic}: ${entry}: neg-g1-point`]);
    const [first] = Object.keys(UNREACHED[entry]).sort();
    expect(g1Verdict(entry, statics, scenes, { ...UNREACHED[entry], [first]: '' }, reachOfEntry)).toEqual([`${G1_KINDS.noReason}: ${entry}: ${first}`]);
    const [reached] = [...unionOf(scenes)].filter((p) => statics.includes(p)).sort();
    expect(g1Verdict(entry, statics, scenes, { ...UNREACHED[entry], [reached]: 'kept' }, reachOfEntry)).toEqual([`${G1_KINDS.takeOut}: ${entry}: ${reached}`]);
  });

  it('I-G1d: the normal table’s rows and the scenes are the constants (a row or a scene more is red)', () => {
    expect(tableRows('ends').length).toBe(NORMAL_ROWS);
    expect(G1_ENTRIES.reduce((n, e) => n + scenesOf(e).length - 1, 0)).toBe(SCENE_COUNT);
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
    expect(g1Verdict('lock_release', read, scenesOf('lock_release'), UNREACHED.lock_release, reachOfEntry)).toEqual([`${G1_KINDS.more}: lock_release: neg-g1-x`]);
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
    return coarse(g1Verdict(entry, staticOf(entry), scenes, unreached, reachOfEntry));
  },
});
