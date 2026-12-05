/**
 * The held rows of Issue #4354 PR1c (S19-1, H3・H4): the only doors of the tables and `it`s of the three
 * files K1 owns (destination-rule-4354, update-fields-4354, suggest-grant-4354). A held row runs
 * between `beginHeldRow` and `endHeldRow` (`db-diff-4354.ts`): it must open exactly one window
 * (`runRow`), compare it (`expectDbAfter`), and change no row after it. A raw `defineTableTest` or `it` in
 * those files is allowed only for the names of the exclusion list (`mem-write-boundary-4354.test.ts`).
 */
import { it } from 'vitest';
import { defineTableTest, type TableHandle, type TableSpec } from '@tests/helpers/table-test';
import { abandonHeldRow, beginHeldRow, endHeldRow } from './db-diff-4354';

async function held<T>(run: () => Promise<T> | T): Promise<T> {
  beginHeldRow();
  try {
    const value = await run();
    endHeldRow();
    return value;
  } finally {
    abandonHeldRow();
  }
}

/** A table every row of which is held (one window, compared, nothing after it). */
export function defineHeldTable<O>(spec: TableSpec<O>): TableHandle {
  return defineTableTest<O>({ ...spec, run: (row) => held(() => spec.run(row)) });
}

/** An `it` that is held the same way. */
export function heldIt(name: string, body: () => Promise<void> | void): void {
  it(name, () => held(body));
}
