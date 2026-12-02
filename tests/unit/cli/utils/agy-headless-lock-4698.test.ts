/**
 * Issue #4698 review K7: `takeAgyHeadlessLock` says on stderr when the lock's release is
 * anything but `released` (the core returns `deferred` / `needs-head` / `kept` / `none`
 * instead of throwing), and tells an unreadable lock apart from one another run holds.
 * The lock core is replaced here; the real one is exercised by ask-headless-4698.test.ts.
 *
 * @vitest-environment node
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const acquire = vi.fn();
vi.mock('../../../../src/lib/verification/machine-lock-sync-core.generated', () => ({
  acquireMachineLockSync: (...args: unknown[]) => acquire(...args),
  machineLockRootOf: () => '/nonexistent-4698-lock-root',
}));

import { takeAgyHeadlessLock } from '../../../../src/cli/utils/agy-headless-run';

const mockError = vi.spyOn(console, 'error').mockImplementation(() => {});

afterEach(() => {
  acquire.mockReset();
  mockError.mockClear();
});

describe('takeAgyHeadlessLock: what release answers (review K7)', () => {
  it.each(['deferred', 'needs-head', 'kept', 'none'])('release answering %s: one stderr line naming it', (outcome) => {
    acquire.mockReturnValue({ acquired: true, heldBy: null, release: () => outcome });
    const lock = takeAgyHeadlessLock();
    expect(lock.acquired).toBe(true);
    if (lock.acquired) lock.release();
    expect(mockError.mock.calls.map((c) => String(c[0]))).toEqual([
      `Warning: the lock agy-headless was not released (${outcome}); the next ask --headless tries to recover it and exits 1 if it cannot read it.`,
    ]);
  });

  it('release that throws: one stderr line with its message', () => {
    acquire.mockReturnValue({ acquired: true, heldBy: null, release: () => { throw new Error('EIO: boom'); } });
    const lock = takeAgyHeadlessLock();
    if (lock.acquired) lock.release();
    expect(mockError.mock.calls.map((c) => String(c[0]))).toEqual([
      'Warning: the lock agy-headless was not released (EIO: boom); the next ask --headless tries to recover it and exits 1 if it cannot read it.',
    ]);
  });

  it('negative control: released says nothing, and a second release does not call the core again', () => {
    const release = vi.fn(() => 'released');
    acquire.mockReturnValue({ acquired: true, heldBy: null, release });
    const lock = takeAgyHeadlessLock();
    if (lock.acquired) {
      lock.release();
      lock.release();
    }
    expect(release).toHaveBeenCalledTimes(1);
    expect(mockError).not.toHaveBeenCalled();
  });
});

describe('takeAgyHeadlessLock: not taken (review K7)', () => {
  it('held by another run: heldBy, nothing unreadable', () => {
    acquire.mockReturnValue({ acquired: false, heldBy: 'pid 123', release: () => 'none' });
    expect(takeAgyHeadlessLock()).toEqual({ acquired: false, heldBy: 'pid 123', unreadable: null });
  });

  it('the core could not read the lock: unreadable names the errno and the path', () => {
    acquire.mockReturnValue({
      acquired: false,
      heldBy: 'unknown lock-owner /x/agy-headless.lock/owner EACCES',
      unknown: { point: 'lock-owner', path: '/x/agy-headless.lock/owner', code: 'EACCES' },
      release: () => 'none',
    });
    expect(takeAgyHeadlessLock()).toMatchObject({ acquired: false, unreadable: 'EACCES at /x/agy-headless.lock/owner' });
  });
});
