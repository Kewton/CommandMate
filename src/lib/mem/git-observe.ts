/**
 * What mem asks git (Issue #4221, design §9.3・§2.1). One module so the routes'
 * tests replace git in one place.
 *
 * @module lib/mem/git-observe
 */

import { execGitCommandCapture } from '@/lib/git/git-exec';
import { probeGitCommonDir, type GitCommonDirProbe } from '@/lib/git/git-common-dir';

/** The HEAD of a worktree and the git it belongs to. */
export interface WorktreeHeadObservation {
  /** null with `detached`, or when nothing could be read. */
  branch: string | null;
  detached: boolean;
  /** null on an unborn branch or a failure. */
  head: string | null;
  commonDir: string | null;
  /** false: git could not say which branch (or whether detached). */
  known: boolean;
}

/**
 * The three reads start together: none needs another's answer, and a caller with a
 * deadline waits for the slowest rather than for their sum (Issue #5025).
 *
 * @param probe - How the common dir is asked. Default: git, every time.
 */
export async function observeWorktreeHead(
  worktreePath: string,
  probe: (path: string) => Promise<GitCommonDirProbe> = probeGitCommonDir
): Promise<WorktreeHeadObservation> {
  const [symbolic, head, answer] = await Promise.all([
    execGitCommandCapture(['symbolic-ref', '--quiet', '--short', 'HEAD'], worktreePath),
    execGitCommandCapture(['rev-parse', '--verify', '--quiet', 'HEAD'], worktreePath),
    probe(worktreePath),
  ]);
  const commonDir = answer.kind === 'repository' ? answer.commonDir : null;
  const sha = head.ok && /^[0-9a-f]{40}$/.test(head.stdout) ? head.stdout : null;
  if (symbolic.ok && symbolic.stdout.length > 0) {
    return { branch: symbolic.stdout, detached: false, head: sha, commonDir, known: true };
  }
  if (sha) return { branch: null, detached: true, head: sha, commonDir, known: true };
  return { branch: null, detached: false, head: null, commonDir, known: false };
}

/** The URL of `origin`, or null. */
export async function readOriginUrl(worktreePath: string): Promise<string | null> {
  const outcome = await execGitCommandCapture(['remote', 'get-url', 'origin'], worktreePath);
  return outcome.ok && outcome.stdout.length > 0 ? outcome.stdout.split('\n')[0] : null;
}

/** The commit a ref names, or null. */
export async function readRefTip(worktreePath: string, ref: string): Promise<string | null> {
  if (!/^[A-Za-z0-9._/-]+$/.test(ref) || ref.startsWith('-')) return null;
  const outcome = await execGitCommandCapture(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], worktreePath);
  return outcome.ok && /^[0-9a-f]{40}$/.test(outcome.stdout) ? outcome.stdout : null;
}
