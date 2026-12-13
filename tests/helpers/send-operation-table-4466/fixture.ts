/**
 * Issue #4466 PR0: the names of the table's world — the worktree, its roster and the values
 * the rows send. The database is built by the test file (it owns the mocks).
 */

import { execFileSync } from 'child_process';
import type Database from 'better-sqlite3';

export const FIXTURE = {
  worktreeId: 'wt-4466',
  /** A second worktree holding a reply-to end only: the K1 rows change its roster, not the target's (no U4). */
  replyWorktreeId: 'wt-4466-r',
  /** A roster instance of each tool, the targets of the rows (`cx` is not the primary). */
  instanceOf: { codex: 'cx', antigravity: 'agy', claude: 'cl' },
  /** The reply-to ends: a claude session, and an antigravity one (rule 0). */
  replyTo: 'review',
  replyToAntigravity: 'review-agy',
  /** An id on no roster (the `--register` and ad-hoc rows). */
  adHoc: 'adhoc-new',
  roleName: 'reviewer',
  contractPath: '.commandmate/tasks/x.yaml',
  contract: 'version: 1\ntitle: t\ngoal: |\n  Do the work.\nscope:\n  allow: ["src/**"]\n',
  message: 'hello',
  noteText: 'the review',
  antigravityModel: 'gemini-3-pro',
  claudeModel: 'sonnet',
} as const;

/** The roster every row starts from (the primary `codex` first). */
export const FIXTURE_ROSTER = ([['codex', 'codex'], ['cx', 'codex'], ['agy', 'antigravity'], ['cl', 'claude'], ['review', 'claude'], ['review-agy', 'antigravity']] as const)
  .map(([id, cliTool], order) => ({ id, cliTool, alias: `Alias ${id}`, order }));

/** Rows that fill the roster to `limit` (`MAX_AGENT_INSTANCES`) for the roster-refusal rows. */
export function fillerRows(limit: number, from: number = FIXTURE_ROSTER.length): Array<{ id: string; cliTool: string; alias: string; order: number }> {
  return Array.from({ length: Math.max(0, limit - from) }, (_unused, index) => ({ id: `filler-${from + index}`, cliTool: 'codex', alias: `Filler ${from + index}`, order: from + index }));
}

/** Where git is (`/usr/bin` holds no agy, no claude, no codex). */
export const GIT_PATH = '/usr/bin:/bin';

/**
 * The environment git runs with: every `GIT_*` of this process dropped (a caller's `GIT_DIR`
 * would point git outside the test), `HOME` = `home`, no system / global config, PATH = git only.
 */
export function isolatedGitEnv(home: string): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))) as NodeJS.ProcessEnv;
  return { ...env, PATH: GIT_PATH, HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
}

/** A git repository at `dir` on `main` with one empty commit, so mem resolves its branch. */
export function gitInit(dir: string): void {
  const env = isolatedGitEnv(dir);
  execFileSync('git', ['-C', dir, 'init', '-q', '-b', 'main'], { cwd: dir, env, stdio: 'ignore' });
  execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: dir, env, stdio: 'ignore' });
}

/**
 * What a roster write touches beside the roster: a `now` slot of mem (`session_notes`) for
 * three instances, and an idempotency key of `POST /instances/roles`. Present before every
 * row, so a refusal that drops or rewrites them shows in the diff.
 */
export function seedRosterNeighbours(db: Database.Database): void {
  const insertNote = db.prepare('INSERT INTO session_notes (worktree_id, instance_id, note, updated_at, version) VALUES (?, ?, ?, ?, ?)');
  for (const instanceId of [FIXTURE.instanceOf.codex, FIXTURE.instanceOf.antigravity, FIXTURE.replyTo]) {
    insertNote.run(FIXTURE.worktreeId, instanceId, `now of ${instanceId}`, 1_700_000_000_000, 1);
  }
  db.prepare(
    'INSERT INTO agent_instance_creation_keys (worktree_id, idempotency_key, instance_id, request_fingerprint, created_at) VALUES (?, ?, ?, ?, ?)'
  ).run(FIXTURE.worktreeId, 'seed-key-4466-0000', FIXTURE.replyTo, 'seed-fingerprint', Date.now());
}
