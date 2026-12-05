/**
 * The held rows of Issue #4354 PR1c (S19-1, H3・H4): the only doors of the tables and `it`s of the three
 * files K1 owns (destination-rule-4354, update-fields-4354, suggest-grant-4354). A held row runs
 * between `beginHeldRow` and `endHeldRow` (`db-diff-4354.ts`): it must open exactly one window
 * (`runRow`), compare it (`expectDbAfter`), and change no row after it.
 *
 * A table stays a `defineTableTest` with its oracle imported from its `*.oracle` (the guard
 * `table-oracle-independence`); its `run` is wrapped: `run: held((row) => …)`. A table without the
 * wrap, or a plain `it`, is allowed in those files only for the names of the exclusion list
 * (`mem-write-boundary-4354.test.ts`).
 */
import { it } from 'vitest';
import type { TableRow } from '@tests/helpers/table-test';
import { abandonHeldRow, beginHeldRow, endHeldRow } from './db-diff-4354';

async function holding<T>(run: () => Promise<T> | T): Promise<T> {
  beginHeldRow();
  try {
    const value = await run();
    endHeldRow();
    return value;
  } finally {
    abandonHeldRow();
  }
}

/** A table's `run`, held (one window, compared, nothing after it). */
export function held<O>(run: (row: TableRow) => O | Promise<O>): (row: TableRow) => Promise<O> {
  return (row) => holding(() => run(row));
}

/** An `it` that is held the same way. */
export function heldIt(name: string, body: () => Promise<void> | void): void {
  it(name, () => holding(body));
}
