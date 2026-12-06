/**
 * The independent expectations of table-seal-4664.test.ts (Issue #4664 PR-2b α; r6.5 §1-1〜§1-4,
 * T5, and the rule table C1・C4 of the brief). Nothing here is imported from the product: the order
 * of the judge's front steps, the order that decides `acts`, the kinds of the seal and the bytes of
 * a seal are written out by hand from the design's words.
 *
 * - `factsOracle`: the facts of one branch (axes below) → the verdict, its reason codes, `acts`,
 *   whether a waiver passed, and the seal's kind (r6.5 §1-3's table).
 * - `step4Oracle`: merge-pr's step 4 after the wait (C1): stop ⇔ the input is not read ∨ the latest
 *   precheck of the HEAD says table=fail ∨ (a seal is there ∧ its bytes are not the acceptance).
 * - `allowsOracle`: sealAllows (C4): (accept ∧ the seal's bytes are the write's) ∨ (delete ∧ no seal).
 * - `acceptText` / `rejectText`: the seal's bytes, `canonical({ v: 1, … })` written as text.
 */

export const MARKER = 'scripts/orchestrate/table-gate.json';
export const DATA_FILE = 'src/lib/db/x.ts';
export const DOCS_FILE = 'docs/x.md';

// ----------------------------------------------------------------------------- the facts (T5, §1-3)

export type MarkerAxis = 'present' | 'absent';
export type MarkerChange = 'none' | 'D' | 'T';
export type AreaAxis = 'data' | 'none';
/** own: one commit with one parent; merges: one row with two parents; root: one row with none; empty: no row. */
export type HistoryAxis = 'own' | 'empty' | 'merges' | 'root';
export type RootAxis = 'present' | 'absent';
/** declares: risk [data] with a table; empty: risk and table null; waiver: risk.none with a reason. */
export type SidecarAxis = 'declares' | 'absent' | 'empty' | 'waiver';

export interface FactsRow {
  marker: MarkerAxis;
  markerChange: MarkerChange;
  area: AreaAxis;
  history: HistoryAxis;
  root: RootAxis;
  sidecar: SidecarAxis;
}

export type Kind = 'accept' | 'reject' | 'delete';

export interface FactsObservation {
  verdict: 'not-applicable' | 'ok' | 'fail';
  codes: string[];
  acts: true | false | 'unknown';
  waived: boolean;
  kind: Kind;
}

/** The areas of the changed paths, by hand: the marker is under scripts/orchestrate/ (gate), the data file under src/lib/db/ (data). */
function areasOf(row: FactsRow): string[] {
  const areas: string[] = [];
  if (row.area === 'data') areas.push('data');
  if (row.markerChange !== 'none') areas.push('gate');
  return areas;
}

function ownCount(row: FactsRow): number {
  return row.history === 'own' ? 1 : 0;
}

function historyRows(row: FactsRow): number {
  return row.history === 'empty' ? 0 : 1;
}

/** acts in the order of r6.5 §1-2: ① unknown ② false ③ true. */
function actsOracle(row: FactsRow): true | false | 'unknown' {
  const parentless = row.history === 'root';
  if (parentless || (ownCount(row) === 0 && historyRows(row) >= 1)) return 'unknown';
  const rootAbsent = ownCount(row) > 0 && row.root === 'absent';
  if (row.marker === 'absent' && row.markerChange === 'none' && row.sidecar === 'absent' && (historyRows(row) === 0 || rootAbsent)) return false;
  return true;
}

/** The verdict in the order of r6.5 §1-1 (front steps, then the steps on values), before acts-unknown. */
function verdictOracle(row: FactsRow): { verdict: FactsObservation['verdict']; codes: string[]; waived: boolean } {
  const na = { verdict: 'not-applicable' as const, codes: [], waived: false };
  const fail = (...codes: string[]) => ({ verdict: 'fail' as const, codes, waived: false });
  const deletes = row.markerChange === 'D' || row.markerChange === 'T';
  if (row.marker === 'absent' && deletes) return fail('marker-deleted');
  if (row.marker === 'absent') return na;
  const areas = areasOf(row);
  const declares = row.sidecar === 'declares' || row.sidecar === 'waiver';
  if (areas.length === 0 && !declares) return na;
  if (ownCount(row) === 0) return fail('no-own-commit');
  if (row.root === 'absent') return na;
  // The steps on values: a change with no risk, a waiver, the declared areas and the table.
  if (areas.length > 0 && !declares) return fail(...areas.map(() => 'no-contract'));
  if (row.sidecar === 'waiver') return { verdict: 'ok', codes: [], waived: true };
  const undeclared = areas.filter((area) => area !== 'data');
  if (undeclared.length > 0) return fail(...undeclared.map(() => 'area-not-declared'));
  return { verdict: 'ok', codes: [], waived: false };
}

export function factsOracle(tableRow: Record<string, unknown>): FactsObservation {
  const row = tableRow as unknown as FactsRow;
  const acts = actsOracle(row);
  let { verdict, codes, waived } = verdictOracle(row);
  if (verdict !== 'fail' && acts === 'unknown') {
    verdict = 'fail';
    codes = [...codes, 'acts-unknown'];
    waived = false;
  }
  const kind: Kind = verdict === 'fail' || acts === 'unknown' ? 'reject' : acts === false ? 'delete' : 'accept';
  return { verdict, codes, acts, waived, kind };
}

// ----------------------------------------------------------------------------- the seal's bytes

export interface SealFields {
  issue: number;
  item: string | null;
  head: string;
  baseRef: string;
  tin: string;
  judge: string;
}

/** `canonical({ v: 1, issue, item, head, baseRef, tin, judge })`: the keys sorted, JSON values, no spaces, no newline. */
export function acceptText(f: SealFields): string {
  const j = JSON.stringify;
  return `{"baseRef":${j(f.baseRef)},"head":${j(f.head)},"issue":${j(f.issue)},"item":${j(f.item)},"judge":${j(f.judge)},"tin":${j(f.tin)},"v":1}`;
}

/** `canonical({ v: 1, issue, item, head, rejected: true })`. */
export function rejectText(f: Pick<SealFields, 'issue' | 'item' | 'head'>): string {
  const j = JSON.stringify;
  return `{"head":${j(f.head)},"issue":${j(f.issue)},"item":${j(f.item)},"rejected":true,"v":1}`;
}

// ----------------------------------------------------------------------------- C1: step 4

export type InputAxis = 'read' | 'unreadable' | 'malformed';
/**
 * The seal step 4 reads: absent, unreadable, the acceptance itself (`match`), the acceptance with one
 * field of another value (issue / item / head / baseRef / tin / judge / v), with a key added, with a
 * newline at the end, cut short, with its keys in another order, the rejection of the same head.
 */
export type Step4Seal =
  | 'match'
  | 'absent'
  | 'unreadable'
  | 'issue'
  | 'item'
  | 'head'
  | 'baseRef'
  | 'tin'
  | 'judge'
  | 'v'
  | 'extra-key'
  | 'newline'
  | 'cut'
  | 'order'
  | 'rejected';

export interface Step4Row {
  input: InputAxis;
  tableFail: boolean;
  seal: Step4Seal;
}

export function step4Oracle(tableRow: Record<string, unknown>): 'run' | 'stop' {
  const row = tableRow as unknown as Step4Row;
  if (row.input !== 'read') return 'stop';
  if (row.tableFail) return 'stop';
  if (row.seal === 'absent') return 'run';
  return row.seal === 'match' ? 'run' : 'stop';
}

// ----------------------------------------------------------------------------- C4: sealAllows

/** The seal sealAllows reads: absent, unreadable, the acceptance, the rejection, the acceptance of another judge, the acceptance with a newline. */
export type AllowsSeal = 'accept' | 'absent' | 'unreadable' | 'reject' | 'other-judge' | 'accept-newline';

export interface AllowsRow {
  kind: Kind;
  seal: AllowsSeal;
}

export function allowsOracle(tableRow: Record<string, unknown>): boolean {
  const row = tableRow as unknown as AllowsRow;
  if (row.kind === 'accept') return row.seal === 'accept';
  if (row.kind === 'delete') return row.seal === 'absent';
  return false;
}
