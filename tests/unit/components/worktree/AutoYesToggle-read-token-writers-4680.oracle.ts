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
 * The rule of one write (table B):
 *
 *   - a read of one instance (the poll of the pane the writer shows, the 12 s
 *     whole read, the list read of a tile) replaces that instance's entry object
 *     — and only that one's;
 *   - a `success` / a plain re-render / a copied row replace no entry: the token
 *     object an instance's entry carries is the same one as before;
 *   - `read-whole` (the 12 s map, the tile's list read) replaces every
 *     instance's entry object.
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
export type Observed = 'shown' | 'other';

export interface WriterRow {
  writer: Writer;
  event: Event;
  observed: Observed;
}

/**
 * Whether the row's read replaced the observed instance's entry — and so whether
 * the token the toggle is handed for it is a new object.
 *
 * Rows whose event is a single-instance read select the instance the writer
 * shows (Z1/Z2: the polled pane; Z3: the tile's instance): `event === 'read-shown'`
 * is that one, `read-other` the other. Rows observed at the instance the write
 * did NOT touch see the same object as before.
 */
export function tokenMovesIn(row: WriterRow, instance: Observed): boolean {
  if (row.event === 'read-whole') return true;
  if (row.event !== 'read-shown' && row.event !== 'read-other') return false;
  return instance === row.observed;
}
