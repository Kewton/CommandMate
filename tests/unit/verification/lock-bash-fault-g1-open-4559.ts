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
 * pinned (SCENE_OPEN_BY_CLASS: the list can only get shorter, and a row moved to another class is red).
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
  'lock_acquire@emptyOwner reclaim-owner#1=EINVAL': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' },
  'lock_acquire@emptyOwner reclaim-owner#1=EIO': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' },
  'lock_acquire@emptyOwner reclaim-owner#1=ESRCH': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' },
  'lock_acquire@goneAlive end-link#1=EIO': { kinds: ['wrong answer passed'], cls: 'test-gap:stderr', at: '#3' },
  'lock_acquire@goneAlive end-tmp#1=EEXIST': { kinds: ['wrong answer passed'], cls: 'test-gap:stderr', at: '#3' },
  'lock_acquire@goneAlive end-tmp#1=EIO': { kinds: ['wrong answer passed'], cls: 'test-gap:stderr', at: '#3' },
  'lock_acquire@goneAlive restore-mkdir#1=EIO': { kinds: ['wrong answer passed'], cls: 'test-gap:stderr', at: '#3' },
  'lock_acquire@goneAlive restore-mkdir#1=ENOENT': { kinds: ['wrong answer passed'], cls: 'test-gap:stderr', at: '#3' },
  'lock_acquire@goneAlive restore-rename#1=EEXIST': { kinds: ['wrong answer passed'], cls: 'test-gap:stderr', at: '#3' },
  'lock_acquire@goneAlive restore-rename#1=EIO': { kinds: ['wrong answer passed'], cls: 'test-gap:stderr', at: '#3' },
  'lock_acquire@halfPutBack reclaim-owner#1=EINVAL': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' },
  'lock_acquire@halfPutBack reclaim-owner#1=EIO': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' },
  'lock_acquire@halfPutBack reclaim-owner#1=ESRCH': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' },
  'lock_acquire@halfPutBack reclaim-rename#1=EIO': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' },
  'lock_acquire_path@emptyOwner reclaim-owner#1=EINVAL': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' },
  'lock_acquire_path@emptyOwner reclaim-owner#1=EIO': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' },
  'lock_acquire_path@emptyOwner reclaim-owner#1=ESRCH': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' },
  'lock_acquire_path@goneAlive end-link#1=EIO': { kinds: ['wrong answer passed'], cls: 'test-gap:stderr', at: '#3' },
  'lock_acquire_path@goneAlive end-tmp#1=EEXIST': { kinds: ['wrong answer passed'], cls: 'test-gap:stderr', at: '#3' },
  'lock_acquire_path@goneAlive end-tmp#1=EIO': { kinds: ['wrong answer passed'], cls: 'test-gap:stderr', at: '#3' },
  'lock_acquire_path@goneAlive restore-mkdir#1=EIO': { kinds: ['wrong answer passed'], cls: 'test-gap:stderr', at: '#3' },
  'lock_acquire_path@goneAlive restore-mkdir#1=ENOENT': { kinds: ['wrong answer passed'], cls: 'test-gap:stderr', at: '#3' },
  'lock_acquire_path@goneAlive restore-rename#1=EEXIST': { kinds: ['wrong answer passed'], cls: 'test-gap:stderr', at: '#3' },
  'lock_acquire_path@goneAlive restore-rename#1=EIO': { kinds: ['wrong answer passed'], cls: 'test-gap:stderr', at: '#3' },
  'lock_acquire_path@halfPutBack reclaim-owner#1=EINVAL': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' },
  'lock_acquire_path@halfPutBack reclaim-owner#1=EIO': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' },
  'lock_acquire_path@halfPutBack reclaim-owner#1=ESRCH': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' },
  'lock_acquire_path@halfPutBack reclaim-rename#1=EIO': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' },
  'lock_child_wait@parentGone handoff-go#1=EEXIST': { kinds: ['check not run', 'rule'], cls: 'test-gap:no-answer-row', at: '#5' },
  'lock_child_wait@parentGone handoff-go#1=EIO': { kinds: ['check not run', 'rule'], cls: 'test-gap:no-answer-row', at: '#5' },
  'lock_child_wait@parentGone handoff-self#1=EIO': { kinds: ['check not run', 'rule'], cls: 'test-gap:no-answer-row', at: '#5' },
  'lock_child_wait@parentGone handoff-self#1=EPERM': { kinds: ['check not run', 'rule'], cls: 'test-gap:no-answer-row', at: '#5' },
  'lock_child_wait@parentGone handoff-self#1=ESRCH': { kinds: ['check not run', 'rule'], cls: 'test-gap:no-answer-row', at: '#5' },
  'lock_cleanup_on_exit@asideGroup gone-lstat#1=EIO': { kinds: ['rule'], cls: 'product:trap-gen-end', at: '#9' },
  'lock_cleanup_on_exit@asideGroup gone-lstat#1=ENOENT': { kinds: ['rule'], cls: 'product:trap-gen-end', at: '#9' },
  'lock_cleanup_on_exit@asideGroup gone-owner#1=EINVAL': { kinds: ['rule'], cls: 'product:trap-gen-end', at: '#9' },
  'lock_cleanup_on_exit@asideGroup gone-owner#1=EIO': { kinds: ['rule'], cls: 'product:trap-gen-end', at: '#9' },
  'lock_cleanup_on_exit@asideGroup gone-owner#1=ENOENT': { kinds: ['rule'], cls: 'product:trap-gen-end', at: '#9' },
  'lock_cleanup_on_exit@asideGroup group#1=EINVAL': { kinds: ['rule'], cls: 'product:trap-gen-end', at: '#9' },
  'lock_cleanup_on_exit@asideGroup group#1=EIO': { kinds: ['rule'], cls: 'product:trap-gen-end', at: '#9' },
  'lock_cleanup_on_exit@asideGroup group#1=EPERM': { kinds: ['rule'], cls: 'product:trap-gen-end', at: '#9' },
  'lock_cleanup_on_exit@asideGroup group#1=ESRCH': { kinds: ['rule'], cls: 'product:trap-gen-end', at: '#9' },
  'lock_cleanup_on_exit@asideGroup reclaim-owner#1=EINVAL': { kinds: ['rule'], cls: 'product:trap-gen-end', at: '#9' },
  'lock_cleanup_on_exit@asideGroup reclaim-owner#1=EIO': { kinds: ['rule'], cls: 'product:trap-gen-end', at: '#9' },
  'lock_cleanup_on_exit@asideGroup reclaim-owner#1=ENOENT': { kinds: ['rule'], cls: 'product:trap-gen-end', at: '#9' },
  'lock_cleanup_on_exit@asideGroup reclaim-owner#1=ESRCH': { kinds: ['rule'], cls: 'product:trap-gen-end', at: '#9' },
  'lock_cleanup_on_exit@asideGroup reclaim-rename#1=EIO': { kinds: ['rule'], cls: 'product:trap-gen-end', at: '#9' },
  'lock_cleanup_on_exit@asideGroup reclaim-rename#1=ENOENT': { kinds: ['rule'], cls: 'product:trap-gen-end', at: '#9' },
  'lock_cleanup_on_exit@asideGroup release-list#1=EIO': { kinds: ['rule'], cls: 'product:trap-gen-end', at: '#9' },
  'lock_cleanup_on_exit@asideGroup release-list#1=ENOENT': { kinds: ['rule'], cls: 'product:trap-gen-end', at: '#9' },
  'lock_recover_judged@ownerless lock-list#1=EIO': { kinds: ['check not run', 'rule'], cls: 'test-gap:no-answer-row', at: '#5' },
  'lock_recover_judged@ownerless lock-list#1=ENOENT': { kinds: ['check not run', 'rule'], cls: 'test-gap:no-answer-row', at: '#5' },
  'lock_recover_only@emptyOwner reclaim-owner#1=EINVAL': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' },
  'lock_recover_only@emptyOwner reclaim-owner#1=EIO': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' },
  'lock_recover_only@emptyOwner reclaim-owner#1=ESRCH': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' },
  'lock_recover_only@goneAlive restore-mkdir#1=EIO': { kinds: ['wrong answer passed'], cls: 'test-gap:stderr', at: '#3' },
  'lock_recover_only@goneAlive restore-mkdir#1=ENOENT': { kinds: ['wrong answer passed'], cls: 'test-gap:stderr', at: '#3' },
  'lock_recover_only@goneGroupOverEmpty reclaim-owner#1=EINVAL': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' },
  'lock_recover_only@goneGroupOverEmpty reclaim-owner#1=EIO': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' },
  'lock_recover_only@goneGroupOverEmpty reclaim-owner#1=ESRCH': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' },
  'lock_recover_only@goneGroupOverEmpty reclaim-rename#1=EIO': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' },
  'lock_release@asideGroup group#1=EINVAL': { kinds: ['diff'], cls: 'product:js-group-check', at: '#10' },
  'lock_release@asideGroup group#1=EIO': { kinds: ['diff'], cls: 'product:js-group-check', at: '#10' },
  'lock_release@asideGroup group#1=EPERM': { kinds: ['diff'], cls: 'product:js-group-check', at: '#10' },
  'lock_release_as_head@deadAside group#1=EINVAL': { kinds: ['diff'], cls: 'product:js-group-check', at: '#10' },
  'lock_release_as_head@deadAside group#1=EIO': { kinds: ['diff'], cls: 'product:js-group-check', at: '#10' },
  'lock_release_as_head@deadAside group#1=EPERM': { kinds: ['diff'], cls: 'product:js-group-check', at: '#10' },
  'lock_release_held@asideGroup group#1=EINVAL': { kinds: ['diff'], cls: 'product:js-group-check', at: '#10' },
  'lock_release_held@asideGroup group#1=EIO': { kinds: ['diff'], cls: 'product:js-group-check', at: '#10' },
  'lock_release_held@asideGroup group#1=EPERM': { kinds: ['diff'], cls: 'product:js-group-check', at: '#10' },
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
  'product_lock_acquire@emptyOwner reclaim-owner#1=EINVAL': { kinds: ['rule', 'unnamed'], cls: 'product:naming', at: '#8' },
  'product_lock_acquire@emptyOwner reclaim-owner#1=EIO': { kinds: ['rule', 'unnamed'], cls: 'product:naming', at: '#8' },
  'product_lock_acquire@emptyOwner reclaim-owner#1=ENOENT': { kinds: ['rule'], cls: 'test-gap:as-core', at: '#4' },
  'product_lock_acquire@emptyOwner reclaim-owner#1=ESRCH': { kinds: ['rule', 'unnamed'], cls: 'product:naming', at: '#8' },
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
  'product_lock_acquire@halfPutBack reclaim-owner#1=EINVAL': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' },
  'product_lock_acquire@halfPutBack reclaim-owner#1=EIO': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' },
  'product_lock_acquire@halfPutBack reclaim-owner#1=ESRCH': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' },
  'product_lock_acquire@halfPutBack reclaim-rename#1=EIO': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' },
  'product_lock_recover_only@emptyOwner reclaim-owner#1=EINVAL': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' },
  'product_lock_recover_only@emptyOwner reclaim-owner#1=EIO': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' },
  'product_lock_recover_only@emptyOwner reclaim-owner#1=ESRCH': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' },
  'product_lock_recover_only@goneAlive restore-mkdir#1=EIO': { kinds: ['wrong answer passed'], cls: 'test-gap:stderr', at: '#3' },
  'product_lock_recover_only@goneAlive restore-mkdir#1=ENOENT': { kinds: ['wrong answer passed'], cls: 'test-gap:stderr', at: '#3' },
  'product_lock_recover_only@goneGroupOverEmpty reclaim-owner#1=EINVAL': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' },
  'product_lock_recover_only@goneGroupOverEmpty reclaim-owner#1=EIO': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' },
  'product_lock_recover_only@goneGroupOverEmpty reclaim-owner#1=ESRCH': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' },
  'product_lock_recover_only@goneGroupOverEmpty reclaim-rename#1=EIO': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' },
  'run_lock_acquire@emptyOwner reclaim-owner#1=EINVAL': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' },
  'run_lock_acquire@emptyOwner reclaim-owner#1=EIO': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' },
  'run_lock_acquire@emptyOwner reclaim-owner#1=ESRCH': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' },
  'run_lock_acquire@goneAlive end-link#1=EIO': { kinds: ['wrong answer passed'], cls: 'test-gap:stderr', at: '#3' },
  'run_lock_acquire@goneAlive end-tmp#1=EEXIST': { kinds: ['wrong answer passed'], cls: 'test-gap:stderr', at: '#3' },
  'run_lock_acquire@goneAlive end-tmp#1=EIO': { kinds: ['wrong answer passed'], cls: 'test-gap:stderr', at: '#3' },
  'run_lock_acquire@goneAlive restore-mkdir#1=EIO': { kinds: ['wrong answer passed'], cls: 'test-gap:stderr', at: '#3' },
  'run_lock_acquire@goneAlive restore-mkdir#1=ENOENT': { kinds: ['wrong answer passed'], cls: 'test-gap:stderr', at: '#3' },
  'run_lock_acquire@goneAlive restore-rename#1=EEXIST': { kinds: ['wrong answer passed'], cls: 'test-gap:stderr', at: '#3' },
  'run_lock_acquire@goneAlive restore-rename#1=EIO': { kinds: ['wrong answer passed'], cls: 'test-gap:stderr', at: '#3' },
  'run_lock_acquire@halfPutBack reclaim-owner#1=EINVAL': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' },
  'run_lock_acquire@halfPutBack reclaim-owner#1=EIO': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' },
  'run_lock_acquire@halfPutBack reclaim-owner#1=ESRCH': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' },
  'run_lock_acquire@halfPutBack reclaim-rename#1=EIO': { kinds: ['unnamed'], cls: 'product:naming', at: '#8' },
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
  'run_lock_release_as_head@deadAside group#1=EINVAL': { kinds: ['diff'], cls: 'product:js-group-check', at: '#10' },
  'run_lock_release_as_head@deadAside group#1=EIO': { kinds: ['diff'], cls: 'product:js-group-check', at: '#10' },
  'run_lock_release_as_head@deadAside group#1=EPERM': { kinds: ['diff'], cls: 'product:js-group-check', at: '#10' },
  // bac96e8d6's heavy table: six of the 76 rows taken out stayed red (enabler-triage-4559-pr3c3-six.md); back, as measured
  'lock_recover_only@ownerlessTemps lock-list#1=EIO': { kinds: ['diff'], cls: 'test-gap:k-order', at: 'six#1,#2' },
  'lock_recover_only@ownerlessTemps lock-list#2=EIO': { kinds: ['diff'], cls: 'test-gap:k-order', at: 'six#1,#2' },
  'lock_recover_only@ownerlessTemps lock-list#2=ENOENT': { kinds: ['diff'], cls: 'product:answer-word', at: 'six#3,#4' },
  'lock_recover_only@ownerlessTemps ownerless-mtime#1=ENOENT': { kinds: ['diff', 'wrong answer passed'], cls: 'product:answer-word', at: 'six#3,#4' },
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
