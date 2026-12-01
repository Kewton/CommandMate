/**
 * useBodyScrollLock (Issue #4424)
 *
 * The body scroll lock, written in exactly one place and decided by how many
 * owners have it on — not by each mount's effect (K8-I1).
 *
 * ## Why it is counted
 *
 * `document.body.style.overflow` is shared by every overlay: a `ui/Modal`, a
 * `common/FullScreenModal`, the unified file screen inside `FileViewer`. Each
 * of them used to write it from its own effect, and each cleanup wrote
 * `'unset'`. A Modal mounted while closed ran its `isOpen === false` branch and
 * unlocked the body under another, open modal. Two stacked modals lost the lock
 * whenever either closed. The lock has to follow the number of open owners,
 * and only the last one out restores what was there before the first one in.
 *
 * ## What it does
 *
 * - A module-level count of owners with `active` true. `0 -> 1` remembers the
 *   current inline value and sets `'hidden'`; `1 -> 0` restores the remembered
 *   value. In between, nothing is written — no other owner's decision is
 *   overwritten.
 * - `active === false` writes nothing at all: mounting a closed modal leaves
 *   the body alone.
 * - One owner counts once, even when React StrictMode runs its effect twice
 *   (mount, cleanup, mount again): the decrement happens in the cleanup and the
 *   increment in the effect body, so a re-run pairs them.
 *
 * `FileViewer` passes `isUnifiedEditable && isOpen`: the unified screen is a
 * viewport-sized surface of its own, and only while it is the one on screen.
 */

'use client';

import { useEffect } from 'react';

type OverflowValue = string;

let owners = 0;
/** The inline `overflow` in place before the first owner locked. */
let savedOverflow: OverflowValue | null = null;

function lock(): void {
  owners += 1;
  if (owners !== 1) return;
  savedOverflow = document.body.style.overflow;
  document.body.style.overflow = 'hidden';
}

function unlock(): void {
  if (owners === 0) return;
  owners -= 1;
  if (owners !== 0) return;
  document.body.style.overflow = savedOverflow ?? '';
  savedOverflow = null;
}

/**
 * Locks the body scroll while `active`, and releases it when the owner goes
 * away (or turns inactive). Counted across every owner in the document.
 */
export function useBodyScrollLock(active: boolean): void {
  useEffect(() => {
    if (!active) return;
    lock();
    return unlock;
  }, [active]);
}

/** The number of owners holding the lock. 試験のため（製品の呼び手は使わない）。 */
export function getBodyScrollLockOwnersForTest(): number {
  return owners;
}
