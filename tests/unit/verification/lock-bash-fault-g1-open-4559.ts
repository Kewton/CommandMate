import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import { HOST } from './lock-env-axes-4559-harness';

/**
 * #4559 PR-3c-3 (G1, decision 4): the heavy table's scene rows (sceneRows) that are red today, each with the kinds of
 * its verdict (the text before the first ':' of each line of rowVerdict), its class and the section of the triage that
 * reads it (workspace/orchestration/runs/2026-12-05/s19/enabler-triage-4559-pr3c3-open231.md, #<n>; the PM's
 * disposition lane1/pm-disposition-4559-pr3c3-open231.md). The table was first run on the scenes in PR-3c-3: 943 rows,
 * 231 red. The 76 rows whose JS pair lacked the bash's setting (the owner-less grace #1 #2, CM_RUN_LOCK_TOKEN #6) were
 * fixed in the scenes and taken out; six of them stayed red in the heavy table and are back (the second triage,
 * enabler-triage-4559-pr3c3-six.md, rows 1–6). The rest wait for the human's answer:
 *   test-gap:as-core        #4  the as-core compare adds lib.sh's own fields to records the scene's prepare wrote
 *   test-gap:stderr         #3  the point is named on stderr only, and the judgement does not read stderr there
 *   test-gap:no-answer-row  #5  no answer row (or rule) for the entry's scene: nothing is checked
 *   test-gap:reread         #7  the bash reads the record again (T0 twice) where the JS reads it once
 *   product:js-group-check  #10 the JS removes its record moved aside without checking its group is gone (§2.5)
 *   product:trap-gen-end    #9  the EXIT trap does not end the generation when its record was moved aside
 *   product:naming          #8  an unknown left unnamed (LRG_UNKNOWN not read, reclaim-owner's errno not named)
 *   test-gap:k-order        six#1,#2  lock_recover_only reads lock-list in the other order in bash and in the JS
 *   test-gap:js-unreached   six#5,#6  the JS's inheritance has no gone-lstat (and no '(js not reached)' mark)
 *   product:answer-word     six#3,#4  the <lock> gone mid clean-up: bash answers kept, the JS absent
 * They are listed for the follow-up, not excused: a row's kinds must match exactly (a row that turns green, or red
 * another way, is red until this list is updated), every other scene row must be green, and the count of each class is
 * pinned (SCENE_OPEN_BY_CLASS; a row moved alone to another class is red). The counts are fixed: adding a row needs
 * both the constants and this list changed, which a review sees. A product:* row (#4817) is pinned further, to its
 * verdict's digest and the mutants that passed (sceneOpenMatch): measured twice (the heavy table at a26811e45 and
 * bac96e8d6, and a run of those 73 rows at the review r1 fix), the same text each time, so no row is held at its
 * kinds only. Review r2: the digest drops only what is known to change from run to run, by name (normalizeVerdictLine:
 * the host, the temp and home paths, a live pid, a time); all 73 were taken again with it (a run of the 73 rows at the
 * r2 fix; the six deadAside rows changed, their verdicts holding this machine's host name).
 */
export type SceneOpenClass =
  | 'test-gap:as-core'
  | 'test-gap:stderr'
  | 'test-gap:no-answer-row'
  | 'test-gap:reread'
  | 'product:js-group-check'
  | 'product:trap-gen-end'
  | 'product:naming'
  | 'test-gap:k-order'
  | 'test-gap:js-unreached'
  | 'product:answer-word';
export interface SceneOpen {
  kinds: readonly string[];
  cls: SceneOpenClass;
  /**
   * product:* rows only (review r1, b 1): the digest of the whole verdict, normalized (verdictDigest), and the mutants
   * that passed (`wrong answer passed: <mutant>`) — a product row red in another way, of the same kinds, is red
   */
  digest?: string;
  mutants?: readonly string[];
  /** the triage's section: `#<n>` of the first triage, `six#<n>,#<m>` of the second (enabler-triage-4559-pr3c3-six.md) */
  at: string;
}
export const SCENE_OPEN_COUNT = 161;
export const SCENE_OPEN_BY_CLASS: Readonly<Record<SceneOpenClass, number>> = {
  'test-gap:as-core': 19,
  'test-gap:stderr': 32,
  'test-gap:no-answer-row': 22,
  'test-gap:reread': 11,
  'product:js-group-check': 12,
  'product:trap-gen-end': 17,
  'product:naming': 42,
  'test-gap:k-order': 2,
  'test-gap:js-unreached': 2,
  'product:answer-word': 2,
};
/** The triage's section of each class (a row's `at` must be its class's). */
export const SCENE_OPEN_AT: Readonly<Record<SceneOpenClass, string>> = {
  'test-gap:as-core': '#4',
  'test-gap:stderr': '#3',
  'test-gap:no-answer-row': '#5',
  'test-gap:reread': '#7',
  'product:js-group-check': '#10',
  'product:trap-gen-end': '#9',
  'product:naming': '#8',
  'test-gap:k-order': 'six#1,#2',
  'test-gap:js-unreached': 'six#5,#6',
  'product:answer-word': 'six#3,#4',
};
export const SCENE_OPEN: Readonly<Record<string, SceneOpen>> = {
  'lock_acquire@emptyOwner reclaim-owner#1=EINVAL': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' , digest: '7be953930aef957a', mutants: [] },
  'lock_acquire@emptyOwner reclaim-owner#1=EIO': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' , digest: 'a1fbe924d52c940c', mutants: [] },
  'lock_acquire@emptyOwner reclaim-owner#1=ESRCH': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' , digest: '1067ce3807d02abe', mutants: [] },
  'lock_acquire@goneAlive end-link#1=EIO': { kinds: ['wrong answer passed'], cls: 'test-gap:stderr', at: '#3' },
  'lock_acquire@goneAlive end-tmp#1=EEXIST': { kinds: ['wrong answer passed'], cls: 'test-gap:stderr', at: '#3' },
  'lock_acquire@goneAlive end-tmp#1=EIO': { kinds: ['wrong answer passed'], cls: 'test-gap:stderr', at: '#3' },
  'lock_acquire@goneAlive restore-mkdir#1=EIO': { kinds: ['wrong answer passed'], cls: 'test-gap:stderr', at: '#3' },
  'lock_acquire@goneAlive restore-mkdir#1=ENOENT': { kinds: ['wrong answer passed'], cls: 'test-gap:stderr', at: '#3' },
  'lock_acquire@goneAlive restore-rename#1=EEXIST': { kinds: ['wrong answer passed'], cls: 'test-gap:stderr', at: '#3' },
  'lock_acquire@goneAlive restore-rename#1=EIO': { kinds: ['wrong answer passed'], cls: 'test-gap:stderr', at: '#3' },
  'lock_acquire@halfPutBack reclaim-owner#1=EINVAL': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' , digest: '7be953930aef957a', mutants: [] },
  'lock_acquire@halfPutBack reclaim-owner#1=EIO': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' , digest: 'a1fbe924d52c940c', mutants: [] },
  'lock_acquire@halfPutBack reclaim-owner#1=ESRCH': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' , digest: '1067ce3807d02abe', mutants: [] },
  'lock_acquire@halfPutBack reclaim-rename#1=EIO': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' , digest: 'a1fbe924d52c940c', mutants: [] },
  'lock_acquire_path@emptyOwner reclaim-owner#1=EINVAL': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' , digest: '7be953930aef957a', mutants: [] },
  'lock_acquire_path@emptyOwner reclaim-owner#1=EIO': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' , digest: 'a1fbe924d52c940c', mutants: [] },
  'lock_acquire_path@emptyOwner reclaim-owner#1=ESRCH': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' , digest: '1067ce3807d02abe', mutants: [] },
  'lock_acquire_path@goneAlive end-link#1=EIO': { kinds: ['wrong answer passed'], cls: 'test-gap:stderr', at: '#3' },
  'lock_acquire_path@goneAlive end-tmp#1=EEXIST': { kinds: ['wrong answer passed'], cls: 'test-gap:stderr', at: '#3' },
  'lock_acquire_path@goneAlive end-tmp#1=EIO': { kinds: ['wrong answer passed'], cls: 'test-gap:stderr', at: '#3' },
  'lock_acquire_path@goneAlive restore-mkdir#1=EIO': { kinds: ['wrong answer passed'], cls: 'test-gap:stderr', at: '#3' },
  'lock_acquire_path@goneAlive restore-mkdir#1=ENOENT': { kinds: ['wrong answer passed'], cls: 'test-gap:stderr', at: '#3' },
  'lock_acquire_path@goneAlive restore-rename#1=EEXIST': { kinds: ['wrong answer passed'], cls: 'test-gap:stderr', at: '#3' },
  'lock_acquire_path@goneAlive restore-rename#1=EIO': { kinds: ['wrong answer passed'], cls: 'test-gap:stderr', at: '#3' },
  'lock_acquire_path@halfPutBack reclaim-owner#1=EINVAL': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' , digest: '7be953930aef957a', mutants: [] },
  'lock_acquire_path@halfPutBack reclaim-owner#1=EIO': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' , digest: 'a1fbe924d52c940c', mutants: [] },
  'lock_acquire_path@halfPutBack reclaim-owner#1=ESRCH': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' , digest: '1067ce3807d02abe', mutants: [] },
  'lock_acquire_path@halfPutBack reclaim-rename#1=EIO': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' , digest: 'a1fbe924d52c940c', mutants: [] },
  'lock_child_wait@parentGone handoff-go#1=EEXIST': { kinds: ['check not run', 'rule'], cls: 'test-gap:no-answer-row', at: '#5' },
  'lock_child_wait@parentGone handoff-go#1=EIO': { kinds: ['check not run', 'rule'], cls: 'test-gap:no-answer-row', at: '#5' },
  'lock_child_wait@parentGone handoff-self#1=EIO': { kinds: ['check not run', 'rule'], cls: 'test-gap:no-answer-row', at: '#5' },
  'lock_child_wait@parentGone handoff-self#1=EPERM': { kinds: ['check not run', 'rule'], cls: 'test-gap:no-answer-row', at: '#5' },
  'lock_child_wait@parentGone handoff-self#1=ESRCH': { kinds: ['check not run', 'rule'], cls: 'test-gap:no-answer-row', at: '#5' },
  'lock_cleanup_on_exit@asideGroup gone-lstat#1=EIO': { kinds: ['rule'], cls: 'product:trap-gen-end', at: '#9' , digest: 'e7093f440c1d0392', mutants: [] },
  'lock_cleanup_on_exit@asideGroup gone-lstat#1=ENOENT': { kinds: ['rule'], cls: 'product:trap-gen-end', at: '#9' , digest: 'e7093f440c1d0392', mutants: [] },
  'lock_cleanup_on_exit@asideGroup gone-owner#1=EINVAL': { kinds: ['rule'], cls: 'product:trap-gen-end', at: '#9' , digest: 'e7093f440c1d0392', mutants: [] },
  'lock_cleanup_on_exit@asideGroup gone-owner#1=EIO': { kinds: ['rule'], cls: 'product:trap-gen-end', at: '#9' , digest: 'e7093f440c1d0392', mutants: [] },
  'lock_cleanup_on_exit@asideGroup gone-owner#1=ENOENT': { kinds: ['rule'], cls: 'product:trap-gen-end', at: '#9' , digest: 'e7093f440c1d0392', mutants: [] },
  'lock_cleanup_on_exit@asideGroup group#1=EINVAL': { kinds: ['rule'], cls: 'product:trap-gen-end', at: '#9' , digest: 'e7093f440c1d0392', mutants: [] },
  'lock_cleanup_on_exit@asideGroup group#1=EIO': { kinds: ['rule'], cls: 'product:trap-gen-end', at: '#9' , digest: 'e7093f440c1d0392', mutants: [] },
  'lock_cleanup_on_exit@asideGroup group#1=EPERM': { kinds: ['rule'], cls: 'product:trap-gen-end', at: '#9' , digest: 'e7093f440c1d0392', mutants: [] },
  'lock_cleanup_on_exit@asideGroup group#1=ESRCH': { kinds: ['rule'], cls: 'product:trap-gen-end', at: '#9' , digest: 'f281f9acb38e2f9e', mutants: [] },
  'lock_cleanup_on_exit@asideGroup reclaim-owner#1=EINVAL': { kinds: ['rule'], cls: 'product:trap-gen-end', at: '#9' , digest: 'e7093f440c1d0392', mutants: [] },
  'lock_cleanup_on_exit@asideGroup reclaim-owner#1=EIO': { kinds: ['rule'], cls: 'product:trap-gen-end', at: '#9' , digest: 'e7093f440c1d0392', mutants: [] },
  'lock_cleanup_on_exit@asideGroup reclaim-owner#1=ENOENT': { kinds: ['rule'], cls: 'product:trap-gen-end', at: '#9' , digest: 'e7093f440c1d0392', mutants: [] },
  'lock_cleanup_on_exit@asideGroup reclaim-owner#1=ESRCH': { kinds: ['rule'], cls: 'product:trap-gen-end', at: '#9' , digest: 'e7093f440c1d0392', mutants: [] },
  'lock_cleanup_on_exit@asideGroup reclaim-rename#1=EIO': { kinds: ['rule'], cls: 'product:trap-gen-end', at: '#9' , digest: 'e7093f440c1d0392', mutants: [] },
  'lock_cleanup_on_exit@asideGroup reclaim-rename#1=ENOENT': { kinds: ['rule'], cls: 'product:trap-gen-end', at: '#9' , digest: 'e7093f440c1d0392', mutants: [] },
  'lock_cleanup_on_exit@asideGroup release-list#1=EIO': { kinds: ['rule'], cls: 'product:trap-gen-end', at: '#9' , digest: 'e7093f440c1d0392', mutants: [] },
  'lock_cleanup_on_exit@asideGroup release-list#1=ENOENT': { kinds: ['rule'], cls: 'product:trap-gen-end', at: '#9' , digest: 'e7093f440c1d0392', mutants: [] },
  'lock_recover_judged@ownerless lock-list#1=EIO': { kinds: ['check not run', 'rule'], cls: 'test-gap:no-answer-row', at: '#5' },
  'lock_recover_judged@ownerless lock-list#1=ENOENT': { kinds: ['check not run', 'rule'], cls: 'test-gap:no-answer-row', at: '#5' },
  'lock_recover_only@emptyOwner reclaim-owner#1=EINVAL': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' , digest: '7be953930aef957a', mutants: [] },
  'lock_recover_only@emptyOwner reclaim-owner#1=EIO': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' , digest: 'a1fbe924d52c940c', mutants: [] },
  'lock_recover_only@emptyOwner reclaim-owner#1=ESRCH': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' , digest: '1067ce3807d02abe', mutants: [] },
  'lock_recover_only@goneAlive restore-mkdir#1=EIO': { kinds: ['wrong answer passed'], cls: 'test-gap:stderr', at: '#3' },
  'lock_recover_only@goneAlive restore-mkdir#1=ENOENT': { kinds: ['wrong answer passed'], cls: 'test-gap:stderr', at: '#3' },
  'lock_recover_only@goneGroupOverEmpty reclaim-owner#1=EINVAL': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' , digest: '7be953930aef957a', mutants: [] },
  'lock_recover_only@goneGroupOverEmpty reclaim-owner#1=EIO': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' , digest: 'a1fbe924d52c940c', mutants: [] },
  'lock_recover_only@goneGroupOverEmpty reclaim-owner#1=ESRCH': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' , digest: '1067ce3807d02abe', mutants: [] },
  'lock_recover_only@goneGroupOverEmpty reclaim-rename#1=EIO': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' , digest: 'a1fbe924d52c940c', mutants: [] },
  'lock_release@asideGroup group#1=EINVAL': { kinds: ['diff'], cls: 'product:js-group-check', at: '#10' , digest: '8fefc6e8476d2027', mutants: [] },
  'lock_release@asideGroup group#1=EIO': { kinds: ['diff'], cls: 'product:js-group-check', at: '#10' , digest: '8fefc6e8476d2027', mutants: [] },
  'lock_release@asideGroup group#1=EPERM': { kinds: ['diff'], cls: 'product:js-group-check', at: '#10' , digest: '8fefc6e8476d2027', mutants: [] },
  'lock_release_as_head@deadAside group#1=EINVAL': { kinds: ['diff'], cls: 'product:js-group-check', at: '#10' , digest: '2cf8b0d1cbdd6c6d', mutants: [] },
  'lock_release_as_head@deadAside group#1=EIO': { kinds: ['diff'], cls: 'product:js-group-check', at: '#10' , digest: '2cf8b0d1cbdd6c6d', mutants: [] },
  'lock_release_as_head@deadAside group#1=EPERM': { kinds: ['diff'], cls: 'product:js-group-check', at: '#10' , digest: '2cf8b0d1cbdd6c6d', mutants: [] },
  'lock_release_held@asideGroup group#1=EINVAL': { kinds: ['diff'], cls: 'product:js-group-check', at: '#10' , digest: 'fc07e465e19c8e88', mutants: [] },
  'lock_release_held@asideGroup group#1=EIO': { kinds: ['diff'], cls: 'product:js-group-check', at: '#10' , digest: 'fc07e465e19c8e88', mutants: [] },
  'lock_release_held@asideGroup group#1=EPERM': { kinds: ['diff'], cls: 'product:js-group-check', at: '#10' , digest: 'fc07e465e19c8e88', mutants: [] },
  'lock_release_own_gone@groupGone group#1=EINVAL': { kinds: ['check not run', 'rule'], cls: 'test-gap:no-answer-row', at: '#5' },
  'lock_release_own_gone@groupGone group#1=EIO': { kinds: ['check not run', 'rule'], cls: 'test-gap:no-answer-row', at: '#5' },
  'lock_release_own_gone@groupGone group#1=EPERM': { kinds: ['check not run', 'rule'], cls: 'test-gap:no-answer-row', at: '#5' },
  'lock_release_own_gone@groupGone group#1=ESRCH': { kinds: ['check not run', 'rule'], cls: 'test-gap:no-answer-row', at: '#5' },
  'lock_ticket_retirable@ticketGroup group#1=EINVAL': { kinds: ['check not run', 'rule'], cls: 'test-gap:no-answer-row', at: '#5' },
  'lock_ticket_retirable@ticketGroup group#1=EIO': { kinds: ['check not run', 'rule'], cls: 'test-gap:no-answer-row', at: '#5' },
  'lock_ticket_retirable@ticketGroup group#1=EPERM': { kinds: ['check not run', 'rule'], cls: 'test-gap:no-answer-row', at: '#5' },
  'lock_ticket_retirable@ticketGroup group#1=ESRCH': { kinds: ['check not run', 'rule'], cls: 'test-gap:no-answer-row', at: '#5' },
  'lock_wait_head@ticketAhead group#1=EINVAL': { kinds: ['check not run', 'rule'], cls: 'test-gap:no-answer-row', at: '#5' },
  'lock_wait_head@ticketAhead group#1=EIO': { kinds: ['check not run', 'rule'], cls: 'test-gap:no-answer-row', at: '#5' },
  'lock_wait_head@ticketAhead group#1=EPERM': { kinds: ['check not run', 'rule'], cls: 'test-gap:no-answer-row', at: '#5' },
  'lock_wait_head@ticketAhead group#1=ESRCH': { kinds: ['check not run', 'rule'], cls: 'test-gap:no-answer-row', at: '#5' },
  'lock_wait_head@ticketAhead pid#1=EIO': { kinds: ['check not run', 'rule'], cls: 'test-gap:no-answer-row', at: '#5' },
  'lock_wait_head@ticketAhead pid#1=EPERM': { kinds: ['check not run', 'rule'], cls: 'test-gap:no-answer-row', at: '#5' },
  'lock_wait_head@ticketAhead pid#1=ESRCH': { kinds: ['check not run', 'rule'], cls: 'test-gap:no-answer-row', at: '#5' },
  'product_lock_acquire@deadGroup end-link#1=ENOENT': { kinds: ['rule'], cls: 'test-gap:as-core', at: '#4' },
  'product_lock_acquire@deadGroup gen-end-read#1=ENOENT': { kinds: ['rule'], cls: 'test-gap:as-core', at: '#4' },
  'product_lock_acquire@deadGroup gen-fields-read#1=ENOENT': { kinds: ['rule'], cls: 'test-gap:as-core', at: '#4' },
  'product_lock_acquire@deadGroup group#1=ESRCH': { kinds: ['rule'], cls: 'test-gap:as-core', at: '#4' },
  'product_lock_acquire@deadGroup holder-group#1=ESRCH': { kinds: ['rule'], cls: 'test-gap:as-core', at: '#4' },
  'product_lock_acquire@deadGroup holder-pid#1=ESRCH': { kinds: ['rule'], cls: 'test-gap:as-core', at: '#4' },
  'product_lock_acquire@deadGroup holder-read#2=ENOENT': { kinds: ['rule'], cls: 'test-gap:as-core', at: '#4' },
  'product_lock_acquire@deadGroup holder-relist#1=ENOENT': { kinds: ['rule'], cls: 'test-gap:as-core', at: '#4' },
  'product_lock_acquire@deadGroup pid#1=ESRCH': { kinds: ['rule'], cls: 'test-gap:as-core', at: '#4' },
  'product_lock_acquire@emptyOwner reclaim-owner#1=EINVAL': { kinds: ['rule', 'unnamed'], cls: 'product:naming', at: '#8' , digest: '84f9badec6582328', mutants: [] },
  'product_lock_acquire@emptyOwner reclaim-owner#1=EIO': { kinds: ['rule', 'unnamed'], cls: 'product:naming', at: '#8' , digest: '71db55c22dff80aa', mutants: [] },
  'product_lock_acquire@emptyOwner reclaim-owner#1=ENOENT': { kinds: ['rule'], cls: 'test-gap:as-core', at: '#4' },
  'product_lock_acquire@emptyOwner reclaim-owner#1=ESRCH': { kinds: ['rule', 'unnamed'], cls: 'product:naming', at: '#8' , digest: 'f8299214fb632b61', mutants: [] },
  'product_lock_acquire@goneAlive end-link#1=EEXIST': { kinds: ['rule'], cls: 'test-gap:as-core', at: '#4' },
  'product_lock_acquire@goneAlive end-link#1=EIO': { kinds: ['rule'], cls: 'test-gap:as-core', at: '#4' },
  'product_lock_acquire@goneAlive end-link#1=ENOENT': { kinds: ['rule'], cls: 'test-gap:as-core', at: '#4' },
  'product_lock_acquire@goneAlive end-tmp#1=EEXIST': { kinds: ['rule'], cls: 'test-gap:as-core', at: '#4' },
  'product_lock_acquire@goneAlive end-tmp#1=EIO': { kinds: ['rule'], cls: 'test-gap:as-core', at: '#4' },
  'product_lock_acquire@goneAlive pid#1=EIO': { kinds: ['rule'], cls: 'test-gap:as-core', at: '#4' },
  'product_lock_acquire@goneAlive pid#1=EPERM': { kinds: ['rule'], cls: 'test-gap:as-core', at: '#4' },
  'product_lock_acquire@goneAlive restore-mkdir#1=EIO': { kinds: ['wrong answer passed'], cls: 'test-gap:stderr', at: '#3' },
  'product_lock_acquire@goneAlive restore-mkdir#1=ENOENT': { kinds: ['wrong answer passed'], cls: 'test-gap:stderr', at: '#3' },
  'product_lock_acquire@goneAlive restore-rename#1=EEXIST': { kinds: ['wrong answer passed'], cls: 'test-gap:stderr', at: '#3' },
  'product_lock_acquire@goneAlive restore-rename#1=EIO': { kinds: ['wrong answer passed'], cls: 'test-gap:stderr', at: '#3' },
  'product_lock_acquire@halfPutBack pid#1=EIO': { kinds: ['rule'], cls: 'test-gap:as-core', at: '#4' },
  'product_lock_acquire@halfPutBack pid#1=EPERM': { kinds: ['rule'], cls: 'test-gap:as-core', at: '#4' },
  'product_lock_acquire@halfPutBack reclaim-owner#1=EINVAL': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' , digest: '7be953930aef957a', mutants: [] },
  'product_lock_acquire@halfPutBack reclaim-owner#1=EIO': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' , digest: 'a1fbe924d52c940c', mutants: [] },
  'product_lock_acquire@halfPutBack reclaim-owner#1=ESRCH': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' , digest: '1067ce3807d02abe', mutants: [] },
  'product_lock_acquire@halfPutBack reclaim-rename#1=EIO': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' , digest: 'a1fbe924d52c940c', mutants: [] },
  'product_lock_recover_only@emptyOwner reclaim-owner#1=EINVAL': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' , digest: '7be953930aef957a', mutants: [] },
  'product_lock_recover_only@emptyOwner reclaim-owner#1=EIO': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' , digest: 'a1fbe924d52c940c', mutants: [] },
  'product_lock_recover_only@emptyOwner reclaim-owner#1=ESRCH': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' , digest: '1067ce3807d02abe', mutants: [] },
  'product_lock_recover_only@goneAlive restore-mkdir#1=EIO': { kinds: ['wrong answer passed'], cls: 'test-gap:stderr', at: '#3' },
  'product_lock_recover_only@goneAlive restore-mkdir#1=ENOENT': { kinds: ['wrong answer passed'], cls: 'test-gap:stderr', at: '#3' },
  'product_lock_recover_only@goneGroupOverEmpty reclaim-owner#1=EINVAL': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' , digest: '7be953930aef957a', mutants: [] },
  'product_lock_recover_only@goneGroupOverEmpty reclaim-owner#1=EIO': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' , digest: 'a1fbe924d52c940c', mutants: [] },
  'product_lock_recover_only@goneGroupOverEmpty reclaim-owner#1=ESRCH': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' , digest: '1067ce3807d02abe', mutants: [] },
  'product_lock_recover_only@goneGroupOverEmpty reclaim-rename#1=EIO': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' , digest: 'a1fbe924d52c940c', mutants: [] },
  'run_lock_acquire@emptyOwner reclaim-owner#1=EINVAL': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' , digest: '7be953930aef957a', mutants: [] },
  'run_lock_acquire@emptyOwner reclaim-owner#1=EIO': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' , digest: 'a1fbe924d52c940c', mutants: [] },
  'run_lock_acquire@emptyOwner reclaim-owner#1=ESRCH': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' , digest: '1067ce3807d02abe', mutants: [] },
  'run_lock_acquire@goneAlive end-link#1=EIO': { kinds: ['wrong answer passed'], cls: 'test-gap:stderr', at: '#3' },
  'run_lock_acquire@goneAlive end-tmp#1=EEXIST': { kinds: ['wrong answer passed'], cls: 'test-gap:stderr', at: '#3' },
  'run_lock_acquire@goneAlive end-tmp#1=EIO': { kinds: ['wrong answer passed'], cls: 'test-gap:stderr', at: '#3' },
  'run_lock_acquire@goneAlive restore-mkdir#1=EIO': { kinds: ['wrong answer passed'], cls: 'test-gap:stderr', at: '#3' },
  'run_lock_acquire@goneAlive restore-mkdir#1=ENOENT': { kinds: ['wrong answer passed'], cls: 'test-gap:stderr', at: '#3' },
  'run_lock_acquire@goneAlive restore-rename#1=EEXIST': { kinds: ['wrong answer passed'], cls: 'test-gap:stderr', at: '#3' },
  'run_lock_acquire@goneAlive restore-rename#1=EIO': { kinds: ['wrong answer passed'], cls: 'test-gap:stderr', at: '#3' },
  'run_lock_acquire@halfPutBack reclaim-owner#1=EINVAL': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' , digest: '7be953930aef957a', mutants: [] },
  'run_lock_acquire@halfPutBack reclaim-owner#1=EIO': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' , digest: 'a1fbe924d52c940c', mutants: [] },
  'run_lock_acquire@halfPutBack reclaim-owner#1=ESRCH': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' , digest: '1067ce3807d02abe', mutants: [] },
  'run_lock_acquire@halfPutBack reclaim-rename#1=EIO': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' , digest: 'a1fbe924d52c940c', mutants: [] },
  'run_lock_acquire@ownerlessYoung end-link#1=EIO': { kinds: ['wrong answer passed'], cls: 'test-gap:stderr', at: '#3' },
  'run_lock_acquire@ownerlessYoung end-tmp#1=EEXIST': { kinds: ['wrong answer passed'], cls: 'test-gap:stderr', at: '#3' },
  'run_lock_acquire@ownerlessYoung end-tmp#1=EIO': { kinds: ['wrong answer passed'], cls: 'test-gap:stderr', at: '#3' },
  'run_lock_release@asideGroup gone-lstat#1=EIO': { kinds: ['diff'], cls: 'test-gap:reread', at: '#7' },
  'run_lock_release@asideGroup gone-lstat#1=ENOENT': { kinds: ['diff'], cls: 'test-gap:reread', at: '#7' },
  'run_lock_release@asideGroup gone-owner#1=EINVAL': { kinds: ['diff'], cls: 'test-gap:reread', at: '#7' },
  'run_lock_release@asideGroup gone-owner#1=EIO': { kinds: ['diff'], cls: 'test-gap:reread', at: '#7' },
  'run_lock_release@asideGroup gone-owner#1=ENOENT': { kinds: ['diff'], cls: 'test-gap:reread', at: '#7' },
  'run_lock_release@asideGroup reclaim-owner#1=EINVAL': { kinds: ['diff'], cls: 'test-gap:reread', at: '#7' },
  'run_lock_release@asideGroup reclaim-owner#1=EIO': { kinds: ['diff'], cls: 'test-gap:reread', at: '#7' },
  'run_lock_release@asideGroup reclaim-owner#1=ENOENT': { kinds: ['diff'], cls: 'test-gap:reread', at: '#7' },
  'run_lock_release@asideGroup reclaim-owner#1=ESRCH': { kinds: ['diff'], cls: 'test-gap:reread', at: '#7' },
  'run_lock_release@asideGroup reclaim-rename#1=EIO': { kinds: ['diff'], cls: 'test-gap:reread', at: '#7' },
  'run_lock_release@asideGroup reclaim-rename#1=ENOENT': { kinds: ['diff'], cls: 'test-gap:reread', at: '#7' },
  'run_lock_release_as_head@deadAside group#1=EINVAL': { kinds: ['diff'], cls: 'product:js-group-check', at: '#10' , digest: '2cf8b0d1cbdd6c6d', mutants: [] },
  'run_lock_release_as_head@deadAside group#1=EIO': { kinds: ['diff'], cls: 'product:js-group-check', at: '#10' , digest: '2cf8b0d1cbdd6c6d', mutants: [] },
  'run_lock_release_as_head@deadAside group#1=EPERM': { kinds: ['diff'], cls: 'product:js-group-check', at: '#10' , digest: '2cf8b0d1cbdd6c6d', mutants: [] },
  // bac96e8d6's heavy table: six of the 76 rows taken out stayed red (enabler-triage-4559-pr3c3-six.md); back, as measured
  'lock_recover_only@ownerlessTemps lock-list#1=EIO': { kinds: ['diff'], cls: 'test-gap:k-order', at: 'six#1,#2' },
  'lock_recover_only@ownerlessTemps lock-list#2=EIO': { kinds: ['diff'], cls: 'test-gap:k-order', at: 'six#1,#2' },
  'lock_recover_only@ownerlessTemps lock-list#2=ENOENT': { kinds: ['diff'], cls: 'product:answer-word', at: 'six#3,#4' , digest: '5c9ac2f4aced76c7', mutants: [] },
  'lock_recover_only@ownerlessTemps ownerless-mtime#1=ENOENT': { kinds: ['diff', 'wrong answer passed'], cls: 'product:answer-word', at: 'six#3,#4' , digest: '300d94d1f4e8546e', mutants: ['result'] },
  'run_lock_acquire@inherited gone-lstat#1=EIO': { kinds: ['diff', 'unnamed'], cls: 'test-gap:js-unreached', at: 'six#5,#6' },
  'run_lock_acquire@inherited gone-lstat#1=ENOENT': { kinds: ['diff'], cls: 'test-gap:js-unreached', at: 'six#5,#6' },
};
/** What differs between a list and the pinned counts of its classes (and its sections): empty when they agree. */
export function sceneOpenDiff(
  open: Readonly<Record<string, SceneOpen>>,
  byClass: Readonly<Record<SceneOpenClass, number>> = SCENE_OPEN_BY_CLASS,
): string[] {
  const got: Record<string, number> = {};
  const out: string[] = [];
  for (const [k, o] of Object.entries(open)) {
    got[o.cls] = (got[o.cls] ?? 0) + 1;
    if (SCENE_OPEN_AT[o.cls] !== o.at)
      out.push(
        `section: ${k}: ${o.cls} is ${SCENE_OPEN_AT[o.cls]}, not ${o.at}`,
      );
  }
  for (const c of new Set([...Object.keys(byClass), ...Object.keys(got)])) {
    const want = byClass[c as SceneOpenClass] ?? 0;
    if ((got[c] ?? 0) !== want)
      out.push(`count: ${c}: ${got[c] ?? 0}, pinned ${want}`);
  }
  return out;
}

/** The host name (HOST), the temp and home directories, by their names in a verdict (this machine's; longest first). */
const NAMED_PLACES: ReadonlyArray<readonly [string, string]> = (
  [
    [HOST, '<host>'],
    ...[os.tmpdir(), os.homedir()].flatMap((d, i) => {
      const tag = i === 0 ? '<tmp>' : '<home>';
      let real = d;
      try {
        real = fs.realpathSync(d);
      } catch {
        /* the path as given */
      }
      return [...new Set([d, real])].map((x) => [x, tag] as const);
    }),
  ] as Array<readonly [string, string]>
)
  .filter(([v]) => v.length > 1)
  .sort((a, b) => b[0].length - a[0].length);
/**
 * Review r2 (b 2, a 1 / b 3): a verdict line without what is known to change from run to run, each by its name — no
 * number is hidden for being a number:
 *   the host name (HOST, the harness's: a record prepare wrote keeps it raw, e.g. deadAside's owner#host) → <host>
 *   the temp and home directories (os.tmpdir(), os.homedir(), real paths too) → <tmp>, <home>
 *   a live pid where a pid is written (`#pid: `, `#pgid: `, `pid=`, `.tmp.`): 1 to 7 digits (pid_max is 4194304) → <pid>;
 *     DEAD (2147480001, 10 digits) is the scene's fixed value and stays
 *   a time: an ISO-8601 instant, or the digits of a time field (`#at: `, `#acquiredAt: `, …: 10 digits or more) → <t>
 * Every other number stays (an exit code, a count, the generation's 12 digits, the grace's 600000).
 */
export const normalizeVerdictLine = (l: string): string => {
  let x = l;
  for (const [v, tag] of NAMED_PLACES)
    x = tag === '<host>' ? x.replace(new RegExp(`(?<![A-Za-z0-9.-])${v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9-])`, 'g'), tag) : x.split(v).join(tag);
  // a field's change `<path>#<field>: <before> -> <after>`: both sides
  const field = (names: string, value: RegExp, tag: string) => (y: string): string =>
    y.replace(new RegExp(`(#(?:${names}): )([^\\s",]+)( -> )([^\\s",]+)`, 'g'), (_m, a: string, b: string, arrow: string, c: string) => `${a}${value.test(b) ? tag : b}${arrow}${value.test(c) ? tag : c}`);
  const pids = field('pid|pgid', /^[0-9]{1,7}$/, '<pid>');
  const times = field('at|acquiredAt|createdAt|doneAt|lstart|mtime', /^[0-9]{10,}$/, '<t>');
  return times(pids(x))
    .replace(/(\bpid=|\.tmp\.)[0-9]{1,7}(?![0-9])/g, '$1<pid>')
    .replace(/\b[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]+)?(?:Z|[+-][0-9]{2}:?[0-9]{2})?/g, '<t>');
};
/** The digest of a whole verdict (its lines normalized, in order): sha256, 16 hex. */
export const verdictDigest = (v: readonly string[]): string =>
  crypto
    .createHash('sha256')
    .update(v.map(normalizeVerdictLine).join('\n'))
    .digest('hex')
    .slice(0, 16);
/** The kinds of a verdict: the text before each line's first ':' (sorted, once each). */
export const verdictKinds = (v: readonly string[]): string[] => [...new Set(v.map((l) => l.split(':')[0].trim()))].sort();
/**
 * What differs between a scene row's verdict and the list (empty when it agrees): a row not listed must be green; a
 * listed row's kinds must be the listed ones; a product:* row's digest and passed mutants too.
 */
export function sceneOpenMatch(key: string, v: readonly string[], open: Readonly<Record<string, SceneOpen>> = SCENE_OPEN): string[] {
  const o = open[key];
  const out: string[] = [];
  const kinds = verdictKinds(v);
  if (JSON.stringify(kinds) !== JSON.stringify(o?.kinds ?? [])) out.push(`kinds: ${JSON.stringify(kinds)}, listed ${JSON.stringify(o?.kinds ?? [])}`);
  if (o?.digest !== undefined && verdictDigest(v) !== o.digest) out.push(`digest: ${verdictDigest(v)}, listed ${o.digest}`);
  const mutants = [...new Set(v.filter((l) => l.startsWith('wrong answer passed: ')).map((l) => l.slice('wrong answer passed: '.length)))].sort();
  if (o?.mutants !== undefined && JSON.stringify(mutants) !== JSON.stringify(o.mutants)) out.push(`mutants: ${JSON.stringify(mutants)}, listed ${JSON.stringify(o.mutants)}`);
  return out;
}
