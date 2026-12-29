/**
 * What the ownership check logs when tmux could not be read (Issue #5027).
 *
 * An operation refused because nothing could be read looks, to the person at the
 * screen, like one refused because the session is another server's. The log is
 * where the two are told apart, so it has to say so at a level production keeps,
 * once per name rather than on every check, and without using up the one warning
 * a session that really is foreign gets.
 *
 * @vitest-environment node
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionIdentity } from '@/lib/tmux/tmux';

const rig = vi.hoisted(() => ({
  /** What tmux says, one entry per check, in order. */
  answers: [] as unknown[],
  /** Every `warn`, in order. */
  warnings: [] as Array<{ action: string; data: Record<string, unknown> }>,
}));

vi.mock('@/lib/tmux/tmux', () => ({
  readSessionIdentity: async () => {
    if (rig.answers.length === 0) throw new Error('asked more often than the test has answers for');
    return rig.answers.shift();
  },
}));

vi.mock('@/lib/logger', () => ({
  createLogger: () => {
    const logger: Record<string, unknown> = {
      debug: () => undefined,
      info: () => undefined,
      warn: (action: string, data: Record<string, unknown> = {}) => {
        rig.warnings.push({ action, data });
      },
      error: () => undefined,
    };
    logger.withContext = () => logger;
    return logger;
  },
}));

import { checkSessionOwnership, resetForeignSessionWarningsForTesting } from '@/lib/tmux/session-ownership';

const WORKTREE_PATH = '/nonexistent-5027/this-server/wt-5027';
const OTHER_PATH = '/nonexistent-5027/other-server/wt-5027';

const UNREADABLE: SessionIdentity = { state: 'unreadable' };
const ABSENT: SessionIdentity = { state: 'absent' };

function present(path: string): SessionIdentity {
  return { state: 'present', sessionId: '$1', serverPid: 4242, path };
}

/** Check `sessionName` once per answer. */
async function check(sessionName: string, ...answers: SessionIdentity[]): Promise<void> {
  for (const answer of answers) {
    rig.answers.push(answer);
    await checkSessionOwnership(sessionName, WORKTREE_PATH);
  }
}

/** The session names `action` was warned about, in order. */
function warnedNames(action: string): unknown[] {
  return rig.warnings.filter((warning) => warning.action === action).map((warning) => warning.data.sessionName);
}

beforeEach(() => {
  rig.answers.length = 0;
  rig.warnings.length = 0;
  resetForeignSessionWarningsForTesting();
});

describe('a session that could not be read is warned about (Issue #5027)', () => {
  it('once per name, not on every check', async () => {
    await check('mcbd-claude-often', UNREADABLE, UNREADABLE, UNREADABLE);
    await check('mcbd-claude-once', UNREADABLE);
    expect(warnedNames('session:ownership-unreadable')).toStrictEqual(['mcbd-claude-often', 'mcbd-claude-once']);
  });

  it.each([
    { read: 'absent', name: 'mcbd-claude-absent', answer: ABSENT },
    { read: 'its own', name: 'mcbd-claude-own', answer: present(WORKTREE_PATH) },
    { read: 'foreign', name: 'mcbd-claude-foreign', answer: present(OTHER_PATH) },
  ])('again once it had been read in between ($read)', async ({ name, answer }) => {
    await check(name, UNREADABLE, answer, UNREADABLE);
    expect(warnedNames('session:ownership-unreadable')).toStrictEqual([name, name]);
  });

  it('[対照] and leaves the warning about a session that really is foreign', async () => {
    await check('mcbd-claude-later', UNREADABLE, present(OTHER_PATH));
    // With its path: a warning spent on the read that failed would have none.
    expect(rig.warnings.filter((warning) => warning.action === 'session:foreign-detected')).toStrictEqual([
      {
        action: 'session:foreign-detected',
        data: { sessionName: 'mcbd-claude-later', sessionPath: OTHER_PATH, worktreePath: WORKTREE_PATH },
      },
    ]);
  });
});
