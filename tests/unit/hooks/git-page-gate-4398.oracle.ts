/**
 * Issue #4398 (a1) — the expectation of the table `git-page-gate-4398.test.tsx`, written from the contract
 * (plan-4398a §4: invariants 1〜6), never read from the product: nothing here imports `src/`.
 *
 * The rows are the Git pane's writes (13): the press of each handler of `useBranches` (checkout・create・
 * delete), `useChanges` (stage・unstage・commit), `useDangerZone` (reset・revert), `useGitPaneNetworkOps`
 * (push — the one network call site; fetch / pull go through the same `run`) and `useStash`
 * (push・pop・apply・drop), × what the page's gate and the server answer, × inside a page or outside one.
 *
 * - allowed (`allow`): one request, the same URL・method・headers・body as before (invariant 1); the success
 *   reloads what it reloaded; no failure; the commit message is cleared.
 * - refused (`refuse`: another entry took a 401 before the press, the page may not start a new operation):
 *   nothing is sent, no failure is shown, nothing is reloaded as a success, the commit message is kept, and
 *   no flag of the hook (busy・committing・progress・errors) moves at all during the press (invariants 2・6).
 * - refused in the gate (`refuse-in-gate`: allowed at the press, the 401 taken between the press and the
 *   request leaving) and the page made again after the press (`recreated-after-press`: the press's
 *   registration decides — 1c's T8): as `refuse` — nothing sent, no failure, nothing reloaded, the message
 *   kept, the network ops not re-synced and idle — except that the press had begun (its busy flag came and
 *   went: `touched`).
 * - an ordinary failure (`500`, `no-response`): the request leaves as before and the failure is shown as
 *   before (invariant 3, the negative control); the network ops re-sync after every settle (DR1-009), the
 *   others reload nothing.
 * - outside a page (no owner): as before (invariant 4) — there is no gate to refuse, so `refuse` is not a row.
 */

export type GitWrite =
  | 'checkout'
  | 'branch-create'
  | 'branch-delete'
  | 'stage'
  | 'unstage'
  | 'commit'
  | 'reset'
  | 'revert'
  | 'network-push'
  | 'stash-push'
  | 'stash-pop'
  | 'stash-apply'
  | 'stash-drop';

export type GateAnswer = 'allow' | 'refuse' | 'refuse-in-gate' | 'recreated-after-press' | '500' | 'no-response';

/** The answers where the page's gate refuses the request (nothing is sent). */
export const REFUSED_ANSWERS: readonly GateAnswer[] = ['refuse', 'refuse-in-gate', 'recreated-after-press'];
export type PagePlace = 'page' | 'outside';

export const GIT_WRITES: readonly GitWrite[] = [
  'checkout',
  'branch-create',
  'branch-delete',
  'stage',
  'unstage',
  'commit',
  'reset',
  'revert',
  'network-push',
  'stash-push',
  'stash-pop',
  'stash-apply',
  'stash-drop',
];

/** The worktree the rows press in. */
export const GATE_WORKTREE = 'wt-a';

export interface SentWrite {
  url: string;
  method: string;
  /** The `Content-Type` header the request carried (`null`: none). */
  contentType: string | null;
  /** The parsed JSON body (`null`: none). */
  body: unknown;
}

export interface GitGateObservation {
  /** The writes that reached `fetch` (reads are not counted). */
  sent: SentWrite[];
  /** The hook shows a failure (its error field, or the network ops' `progressState === 'error'`). */
  failed: boolean;
  /** What the success reloads was reloaded (the injected cascade, or the hook's own list re-read). */
  reloaded: boolean;
  /** For `commit`: the commit message after the press (`null` for the other rows). */
  commitMessage: string | null;
  /**
   * Some render during or after the press showed a flag of the hook (busy・committing・the network ops'
   * operation and progress・the error and conflict fields・the commit message) other than before it.
   */
  touched: boolean;
}

const JSON_TYPE = 'application/json';
const base = `/api/worktrees/${GATE_WORKTREE}/git`;

/** Each press's request, as the hooks sent it before #4398 (the rows press with these arguments). */
export const REQUESTS: Readonly<Record<GitWrite, SentWrite>> = {
  checkout: { url: `${base}/checkout`, method: 'POST', contentType: JSON_TYPE, body: { branch: 'feat-x', force: false } },
  'branch-create': { url: `${base}/branch/create`, method: 'POST', contentType: JSON_TYPE, body: { name: 'feat-y', from: 'main' } },
  'branch-delete': { url: `${base}/branch/delete`, method: 'POST', contentType: JSON_TYPE, body: { name: 'old', force: true } },
  stage: { url: `${base}/stage`, method: 'POST', contentType: JSON_TYPE, body: { files: ['a.ts'] } },
  unstage: { url: `${base}/unstage`, method: 'POST', contentType: JSON_TYPE, body: { files: ['a.ts'] } },
  commit: { url: `${base}/commit`, method: 'POST', contentType: JSON_TYPE, body: { message: 'the message', amend: false } },
  reset: { url: `${base}/reset`, method: 'POST', contentType: JSON_TYPE, body: { target: 'abc123', mode: 'hard', confirmBranch: 'main' } },
  revert: { url: `${base}/revert`, method: 'POST', contentType: JSON_TYPE, body: { commitHash: 'abc123', noCommit: false } },
  'network-push': {
    url: `${base}/push`,
    method: 'POST',
    contentType: JSON_TYPE,
    body: { force: false, forceWithLease: true, setUpstream: false, remote: 'origin', branch: 'main' },
  },
  'stash-push': { url: `${base}/stash/push`, method: 'POST', contentType: JSON_TYPE, body: { message: 'wip', includeUntracked: true } },
  'stash-pop': { url: `${base}/stash/pop`, method: 'POST', contentType: JSON_TYPE, body: { index: 1 } },
  'stash-apply': { url: `${base}/stash/apply`, method: 'POST', contentType: JSON_TYPE, body: { index: 1 } },
  'stash-drop': { url: `${base}/stash/1`, method: 'DELETE', contentType: null, body: null },
};

/** The commit message typed before the press. */
export const TYPED_COMMIT_MESSAGE = 'the message';

/** Takes a table row as the mouth hands it; its axes are `write`, `gate`, `place`. */
export function gitPageGateOracle(table: Record<string, unknown>): GitGateObservation {
  const write = table.write as GitWrite;
  const gate = table.gate as GateAnswer;
  const refused = REFUSED_ANSWERS.includes(gate);
  const network = write === 'network-push';
  const commitMessage = write === 'commit' ? (gate === 'allow' ? '' : TYPED_COMMIT_MESSAGE) : null;
  return {
    sent: refused ? [] : [REQUESTS[write]],
    failed: gate === '500' || gate === 'no-response',
    reloaded: network ? !refused : gate === 'allow',
    commitMessage,
    touched: gate !== 'refuse',
  };
}

/**
 * The table contract's `writers`: the files under `src/hooks` that match /fetchForHandoffPage\(/ — the 1c
 * entries (`useSpecialKeys`・`useDirectInput`・`useFileOperations`・`useFileSearch`・`useInlinedHtmlImages`・
 * `useSplitMessages`・`useTerminalPanePolling`・`useWorktreeDetailController`・`page-owned-reads`) and the five
 * Git hooks #4398 a1 sends through the gate.
 */
export const HOOK_GATE_WRITERS: readonly string[] = [
  'page-owned-reads.ts',
  'useBranches.ts',
  'useChanges.ts',
  'useDangerZone.ts',
  'useDirectInput.ts',
  'useFileOperations.ts',
  'useFileSearch.ts',
  'useGitPaneNetworkOps.ts',
  'useInlinedHtmlImages.ts',
  'useSpecialKeys.ts',
  'useSplitMessages.ts',
  'useStash.ts',
  'useTerminalPanePolling.ts',
  'useWorktreeDetailController.ts',
];

/** The Git hooks' write call sites that go through the gate (a call site may serve several presses). */
export const GATED_WRITE_SITES: Readonly<Record<string, number>> = {
  'useBranches.ts': 3,
  'useChanges.ts': 3,
  'useDangerZone.ts': 2,
  'useGitPaneNetworkOps.ts': 1,
  'useStash.ts': 1,
};
