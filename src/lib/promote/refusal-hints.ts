/**
 * Why a promote was refused and what to do next, by the refusal's code and reason (Issue #4421).
 *
 * One table for both readers: the CLI prints the English sentence of an `invalid_promote_to`
 * under its error line (`mem add|update --promote-to`), and the approval screen
 * (`DecisionPromotePanel`) shows the locale's sentence of the same entry for a refused preview,
 * approval or reconcile (`mem.decisions.refusal.<id>` in `locales/{ja,en}/common.json`).
 *
 * The sentences are fixed: nothing a person or an agent typed is put in them (only the code and
 * the reason, both fixed words, are shown beside them).
 *
 * Pure: no `fs`, no path aliases (the CLI build reads it too).
 *
 * @module lib/promote/refusal-hints
 */

import type { PromoteErrorCode } from './model';

/** The English sentences, by id. The locale key of each is `mem.decisions.refusal.<id>`. */
export const PROMOTE_REFUSAL_SENTENCES = {
  // The disk-free rule of a destination (Issue #4354; the CLI's `PROMOTE_TO_REFUSAL_HINTS`).
  agent_instructions:
    "An agent's instruction file (CLAUDE.md, AGENTS.md, .claude/ and the like) cannot be a destination: a decision an agent wrote is data, not an instruction. Choose a document under docs/ (path:docs/<name>.md) or issue:#N, and reflect it into the instruction file by hand.",
  git_dir: 'A path under .git cannot be a destination. Choose a document under docs/ (path:docs/<name>.md) or issue:#N.',
  not_markdown: 'A document destination must be a .md file (path:docs/<name>.md), or use issue:#N / pr:#N.',
  destination_removal: 'A destination cannot be removed. Replace it with another one (--promote-to issue:#N, pr:#N or path:docs/<name>.md).',
  // The document on the disk (checkDocPath, writeDocBlock).
  absolute_path: 'A document destination is a path inside the repository (path:docs/<name>.md), not an absolute one.',
  outside_repository: 'The document must be inside the worktree. Choose a document under docs/ (path:docs/<name>.md) or issue:#N.',
  symlink: 'A symbolic link cannot be written. Choose a regular .md file under docs/ or issue:#N.',
  hardlink: 'A file with more than one hard link cannot be written. Choose another .md file under docs/ or issue:#N.',
  sensitive_path: 'A sensitive path (.git, keys, environment files and the like) cannot be a destination. Choose a document under docs/ or issue:#N.',
  doc_not_writable:
    'The document cannot be written there (its folder is missing or not a folder, or it is not a regular file, or it is too large). Choose another .md under docs/ or issue:#N.',
  unsupported: 'This system cannot write a document safely. Record the decision as issue:#N instead.',
  base_changed: 'The document changed after the diff was made. Make the diff again.',
  unreadable: 'The document could not be read. Check the file and its permissions, then make the diff again.',
  block_missing: 'The written block is no longer in the document. Look at the document, then reconcile again.',
  block_altered: 'The written block was changed in the document. Look at the document, then reconcile again.',
  // The worktree.
  branch_unresolved: "The worktree's branch could not be read (a detached HEAD, or git not answering). Check out the decision's branch there and make the diff again.",
  branch_changed: "The worktree is on another branch than the decision's. Choose a worktree on the decision's branch and make the diff again.",
  // GitHub.
  host_not_allowed: "The Issue is not in this worktree's repository. Use issue:#N of the repository the worktree pushes to.",
  issue_unreadable: 'The Issue could not be read with gh. Check that it exists and that gh is signed in (gh auth status), then make the diff again.',
  user_unreadable: 'The GitHub user could not be read with gh. Check gh auth status, then make the diff again.',
  token_unavailable: 'gh gave no token to write with. Sign in (gh auth login), then approve again.',
  // The item and the target.
  ambiguous: "The repository's roots disagree on the branch's mem settings, or its registration is changing. Align the settings on Repositories → mem and try again.",
  item_gone: 'The decision is gone (removed or purged). Reload the list.',
  item_closed:
    'The decision is already closed, so it does not move. Use "Treat as recorded (the outcome only; the closed item does not move)" on the operation instead.',
  item_open: 'The decision is still open, so there is nothing to acknowledge. Use "Treat as recorded" on the operation instead.',
  target_not_found: 'The repository or the branch was not found. Reload the list.',
  not_registered: 'The repository has no registered worktree. Register it on Repositories, then reload the list.',
  // By the code, when the reason says nothing more.
  screen_only: 'This is done on the screen only.',
  invalid_request: 'The request was not complete. Reload the list and try again.',
  not_found: 'The decision, the operation or the worktree was not found. Reload the list.',
  not_decision: 'Only a decision is recorded this way. Reload the list.',
  state_forbids: 'The decision or its operation is not in a state that allows this. Reload the list and look at its state.',
  disabled: 'mem is not on for this branch. Turn it on in Repositories → mem, then try again.',
  invalid_destination: 'The destination cannot be used. Choose a document under docs/ (path:docs/<name>.md) or issue:#N.',
  withheld: 'The decision is withheld (a secret-like text). Fix the text first; a withheld text is never written.',
  secret_like: 'The text to be written looks like a secret. Rewrite the decision without it, then make the diff again.',
  reapproval_required: 'It changed since the diff was made. Make the diff again.',
  operation_in_progress: 'Another write of this decision is on its way. Wait for it, then reload the list.',
  diff_not_acknowledged: 'The decision changed after it was written. Check the difference, then confirm it.',
  version_conflict: 'The decision changed since it was read. Reload the list and try again.',
  worktree_recreated: 'The worktree was made again since the diff. Make the diff again.',
  gh_failed: 'gh did not answer as expected. Check gh auth status and the network, then try again.',
  internal_error: 'Something went wrong on the server. Try again; if it repeats, look at the server log.',
  generic: 'It could not be done. Reload the list and try again.',
} as const;

export type PromoteRefusalSentenceId = keyof typeof PROMOTE_REFUSAL_SENTENCES;

/** Every code of a promote refusal has a sentence (a code added to `PromoteErrorCode` does not type-check until it has one). */
export const PROMOTE_REFUSAL_BY_CODE: Readonly<Record<PromoteErrorCode, PromoteRefusalSentenceId>> = {
  screen_only: 'screen_only',
  invalid_request: 'invalid_request',
  not_found: 'not_found',
  not_decision: 'not_decision',
  state_forbids: 'state_forbids',
  disabled: 'disabled',
  invalid_destination: 'invalid_destination',
  withheld: 'withheld',
  secret_like: 'secret_like',
  reapproval_required: 'reapproval_required',
  operation_in_progress: 'operation_in_progress',
  diff_not_acknowledged: 'diff_not_acknowledged',
  version_conflict: 'version_conflict',
  worktree_recreated: 'worktree_recreated',
  gh_failed: 'gh_failed',
  internal_error: 'internal_error',
};

/** The disk-free rule's reasons, under both codes that carry them (the CLI's and the screen's). */
const PATH_RULE_REASONS = ['agent_instructions', 'git_dir', 'not_markdown'] as const;

/** `<code>:<reason>` → sentence. A reason means the same thing under each code it is listed for. */
export const PROMOTE_REFUSAL_BY_REASON: Readonly<Record<string, PromoteRefusalSentenceId>> = {
  ...Object.fromEntries(PATH_RULE_REASONS.map((reason) => [`invalid_promote_to:${reason}`, reason])),
  'invalid_promote_to:destination_removal': 'destination_removal',
  ...Object.fromEntries(PATH_RULE_REASONS.map((reason) => [`invalid_destination:${reason}`, reason])),
  'invalid_destination:absolute_path': 'absolute_path',
  'invalid_destination:outside_repository': 'outside_repository',
  'invalid_destination:symlink': 'symlink',
  'invalid_destination:hardlink': 'hardlink',
  'invalid_destination:sensitive_path': 'sensitive_path',
  'invalid_destination:invalid_destination': 'doc_not_writable',
  'invalid_destination:unsupported': 'unsupported',
  'invalid_destination:base_changed': 'base_changed',
  'invalid_destination:unreadable': 'unreadable',
  'invalid_destination:block_missing': 'block_missing',
  'invalid_destination:block_altered': 'block_altered',
  'invalid_destination:branch_unresolved': 'branch_unresolved',
  'invalid_destination:branch_changed': 'branch_changed',
  'invalid_destination:host_not_allowed': 'host_not_allowed',
  'gh_failed:issue_unreadable': 'issue_unreadable',
  'gh_failed:user_unreadable': 'user_unreadable',
  'gh_failed:token_unavailable': 'token_unavailable',
  'disabled:ambiguous': 'ambiguous',
  'not_found:ambiguous': 'ambiguous',
  'not_found:item_gone': 'item_gone',
  'not_found:not_found': 'target_not_found',
  'not_found:not_registered': 'not_registered',
  'not_found:branch_unresolved': 'branch_unresolved',
  'state_forbids:item_open': 'item_open',
  'state_forbids:item_closed': 'item_closed',
};

export interface PromoteRefusal {
  /** The table's entry. */
  id: PromoteRefusalSentenceId;
  /** The English sentence (the CLI prints it). */
  en: string;
  /** The locale key of the same sentence (the screen shows it). */
  key: string;
}

const refusalOf = (id: PromoteRefusalSentenceId): PromoteRefusal => ({ id, en: PROMOTE_REFUSAL_SENTENCES[id], key: `mem.decisions.refusal.${id}` });

/**
 * The sentence of a refusal: the one for `<code>:<reason>`, else the code's, else the generic one.
 * Never undefined, so a reason added on the server without a sentence still says something.
 */
export function lookupPromoteRefusal(code: string | undefined, reason?: string | null): PromoteRefusal {
  if (code !== undefined && reason) {
    const byReason = PROMOTE_REFUSAL_BY_REASON[`${code}:${reason}`];
    if (byReason) return refusalOf(byReason);
  }
  if (code !== undefined && Object.prototype.hasOwnProperty.call(PROMOTE_REFUSAL_BY_CODE, code)) {
    return refusalOf(PROMOTE_REFUSAL_BY_CODE[code as PromoteErrorCode]);
  }
  return refusalOf('generic');
}

/** The reason-level sentence only (the CLI prints nothing when there is none). */
export function promoteRefusalForReason(code: string, reason: string): PromoteRefusal | undefined {
  const id = PROMOTE_REFUSAL_BY_REASON[`${code}:${reason}`];
  return id ? refusalOf(id) : undefined;
}
