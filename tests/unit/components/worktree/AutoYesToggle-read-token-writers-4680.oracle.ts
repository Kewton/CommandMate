/**
 * The reference reading of "whose state a writer's read moves" (Issue #4680,
 * P2-2 and P2-3), plus the one piece of data the guard also reads: which files
 * are the writers of the read token (E2).
 *
 * It imports nothing from `src/` (G4). The constants below are plain data, so
 * the guard (`worktree-detail-single-mount-4680.test.ts`) and table B
 * (`AutoYesToggle-read-token-writers-4680.test.tsx`) name the same three files
 * without either importing the other.
 *
 * The rule of one write:
 *
 *   - a single-instance read replaces THAT instance's entry object and no other
 *     (Z1/Z2: the current-output poll of the pane the writer shows; Z3 has no
 *     such read — its token moves only on a list read). `read-other` is in this
 *     table's axes but excluded for every writer (see the test: Z1/Z2 cannot
 *     make a single write of the instance they do not show without the whole
 *     GET following it, and Z3 has no single-instance read at all);
 *   - a whole read (Z1/Z2: the 12 s `GET /auto-yes`; Z3: a new list row) replaces
 *     EVERY instance's entry object;
 *   - a re-render with no read, and a copied row, replace none: the token object
 *     an instance's entry carries is the same one as before.
 */

/** One writer of the read token: `id` names it in the table's rows, `path` its file. */
export interface ReadTokenWriter {
  id: 'Z1' | 'Z2' | 'Z3';
  path: string;
  /** What the writer hands the toggle (`instanceAutoYes` / `autoYesInstances`). */
  reason: string;
}

/**
 * E2 (P2): the token writers, as data. The guard's G3 and table B's `writer`
 * axis both read this, so the set the test proves and the set the guard pins are
 * one. `.test` files must not import each other (a guard's top-level `it`s would
 * register twice in jsdom); this `.oracle` is where the shared, product-free
 * constant lives.
 *
 * Each is the one place in `src/**` that puts a value into a property named
 * `readToken` (G3): the phone composer's `instanceAutoYes` (Z1), the PC split's
 * `autoYesInstances` (Z2) and a Sessions tile's `instanceAutoYes` (Z3).
 */
export const READ_TOKEN_WRITERS: readonly ReadTokenWriter[] = [
  {
    id: 'Z1',
    path: 'src/components/worktree/WorktreeDetailRefactored.tsx',
    reason: 'the phone composer hands `instanceAutoYes` (its poll and the 12 s whole read)',
  },
  {
    id: 'Z2',
    path: 'src/components/worktree/WorktreeDetailDesktop.tsx',
    reason: 'the PC split hands `autoYesInstances` to every `TerminalSplitPaneContent` (its 12 s whole read)',
  },
  {
    id: 'Z3',
    path: 'src/components/sessions/SessionTile.tsx',
    reason: 'a Sessions tile hands `instanceAutoYes`, keyed by the list read (`tileAutoYesSource(row)`)',
  },
];

/** The writer a path names, or undefined (a guard row is red when a path is off the list). */
export function writerAt(path: string): ReadTokenWriter | undefined {
  return READ_TOKEN_WRITERS.find((writer) => writer.path === path);
}

export type Writer = ReadTokenWriter['id'];
export type Event = 'rerender' | 'read-shown' | 'read-other' | 'read-whole' | 'row-copy';
/** Which instance's token the row looks at: the one the writer shows, or the other one. */
export type Observed = 'shown' | 'other';

export interface WriterRow {
  writer: Writer;
  event: Event;
  observed: Observed;
}

/**
 * Whether the row's event replaced the observed instance's entry — and so whether
 * the token the toggle is handed for it is a new object.
 *
 * A single-instance read (`read-shown`) replaces the entry of the instance the
 * writer SHOWS; the other instance's entry is untouched. A whole read replaces
 * every entry. A re-render with no read and a copied row replace none.
 */
export function tokenMovesIn(row: WriterRow, observed: Observed): boolean {
  if (row.event === 'read-whole') return true;
  if (row.event === 'read-shown') return observed === 'shown';
  if (row.event === 'read-other') return observed === 'other';
  return false;
}


/** What one row observes: the ONE instance the row names, and whether its token moved. */
export interface TokenObservation {
  /** `observed`'s entry — the token object the toggle was handed for it — moved. */
  moved: boolean;
}

/**
 * The token the row looks at moves when the event's read replaced that instance's
 * entry, and only then: a single-instance read replaces the instance it touched,
 * a whole read replaces both, a re-render with no read and a copied row replace
 * neither.
 */
export function movedFor(row: WriterRow): TokenObservation {
  return { moved: tokenMovesIn(row, row.observed) };
}

/**
 * Table B's `oracle`: the row as the mouth hands it (a bare record), read as a
 * {@link WriterRow}. The mouth's `oracle` field must be an imported NAME (G4), so
 * the call site writes this one rather than a lambda.
 */
export function tokenWritersOracle(row: Record<string, unknown>): TokenObservation {
  return movedFor(row as unknown as WriterRow);
}
