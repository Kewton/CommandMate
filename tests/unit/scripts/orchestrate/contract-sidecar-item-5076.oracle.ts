/**
 * The reference reading of `contract.mjs generate --worktree` when the tree already has a table
 * sidecar (Issue #5076 item 5).
 *
 * It imports nothing. The rule, as the specification states it:
 *
 *   1. a sidecar that cannot be read: exit 1, nothing written or removed, "unreadable"; the flag
 *      does not get past it (there is no item to name);
 *   2. else a sidecar of another item, without `--replace-sidecar`: exit 1, nothing written or
 *      removed, "another item";
 *   3. else exit 0: the contract is written (to its file, or to stdout), and the sidecar is written
 *      anew or removed, as the config says. Only a flag that got past another item prints a line.
 *
 * "No item" and a named item are different items, in both directions; `key` is not compared.
 *
 * What the axis values of `sidecar` stand for (the item in the tree → the item of the config):
 *
 *   | value          | in the tree                                 | the config |
 *   |----------------|---------------------------------------------|------------|
 *   | none           | no sidecar                                  | item-next  |
 *   | same           | item-next, the same key                     | item-next  |
 *   | same-other-key | item-next, another key                      | item-next  |
 *   | other-name     | item-prev                                   | item-next  |
 *   | tree-itemless  | item: null                                  | item-next  |
 *   | config-itemless| item-prev                                   | no item    |
 *   | not-json       | a file that is not JSON                     | item-next  |
 *   | item-number    | `item` is a number                          | item-next  |
 *   | other-issue    | `issue` is another Issue's number           | item-next  |
 *   | link           | a symbolic link to a sidecar of item-next   | item-next  |
 *
 * A second table ({@link gateOracle}) crosses the sidecar with what is at the contract's target (the
 * default path, or the `--out` path): the sidecar is asked first, then the contract.
 *
 *   1. a sidecar that cannot be read: exit 1, nothing changes, whatever the flags (I3, I6);
 *   2. else a sidecar of another item without `--replace-sidecar`: exit 1, nothing changes (`--force`
 *      is not that flag) (I1, I5);
 *   3. else, with a target to write, a contract there that differs and no `--force`: exit 1, the
 *      contract and the sidecar as they were, and no line of a replacement (`--replace-sidecar` is not
 *      that flag either) (I9);
 *   4. else exit 0. `--stdout` has no target: the contract there keeps its bytes, and the new one is on
 *      stdout. A run that stops prints nothing on stdout.
 *
 * `--out` answers as the default path does, on its own target; neither writes at the other's.
 */

export type SidecarCase =
  | 'none'
  | 'same'
  | 'same-other-key'
  | 'other-name'
  | 'tree-itemless'
  | 'config-itemless'
  | 'not-json'
  | 'item-number'
  | 'other-issue'
  | 'link';
/** Whether the config's generation writes a sidecar, or removes the one there is. */
export type ConfigCase = 'writes' | 'removes';
export type OutputCase = 'default' | 'stdout';
export type FlagCase = 'none' | 'replace';

export interface SidecarRow {
  sidecar: SidecarCase;
  config: ConfigCase;
  output: OutputCase;
  flag: FlagCase;
}

export const ISSUE = 5076;
export const PREVIOUS_ITEM = 'item-prev';
export const NEXT_ITEM = 'item-next';
/** How a line writes "no item". */
export const NO_ITEM = '(none)';

export interface SidecarObservation {
  exit: number | null;
  /** Where the contract went. */
  contract: 'file' | 'stdout' | 'none' | string;
  /** The sidecar afterwards: as it was (byte for byte), the one this generation writes, or not there. */
  sidecar: 'before' | 'new' | 'absent' | string;
  /** stderr without the notes every generation may print: 'nothing', a kind of refusal, or the line. */
  stderr: 'nothing' | 'other-item' | 'unreadable' | string;
}

const UNREADABLE: ReadonlySet<SidecarCase> = new Set(['not-json', 'item-number', 'other-issue', 'link']);

/** The items of the two sides, for the rows where they differ; null when they are the same item. */
export function otherItems(sidecar: SidecarCase): { previous: string; next: string } | null {
  if (sidecar === 'other-name') return { previous: PREVIOUS_ITEM, next: NEXT_ITEM };
  if (sidecar === 'tree-itemless') return { previous: NO_ITEM, next: NEXT_ITEM };
  if (sidecar === 'config-itemless') return { previous: PREVIOUS_ITEM, next: NO_ITEM };
  return null;
}

export function replacedLine(previous: string, next: string, removed: boolean): string {
  return `contract: table: #${ISSUE}: --replace-sidecar: item ${previous} → ${next}${removed ? ' (removed)' : ''}`;
}

/** Takes the table's row as it is, so the test names this function as its oracle. */
export function sidecarOracle(row: Record<string, unknown>): SidecarObservation {
  const { sidecar, config, output, flag } = row as unknown as SidecarRow;
  const refused = (stderr: 'other-item' | 'unreadable'): SidecarObservation => ({
    exit: 1,
    contract: 'none',
    sidecar: 'before',
    stderr,
  });
  if (UNREADABLE.has(sidecar)) return refused('unreadable');
  const other = otherItems(sidecar);
  if (other && flag === 'none') return refused('other-item');
  return {
    exit: 0,
    contract: output === 'stdout' ? 'stdout' : 'file',
    sidecar: config === 'writes' ? 'new' : 'absent',
    stderr: other ? replacedLine(other.previous, other.next, config === 'removes') : 'nothing',
  };
}

/** What is at the target before the run: nothing, the bytes this generation writes, or others. */
export type ExistingContractCase = 'absent' | 'same' | 'different';
export type HolderCase = Extract<SidecarCase, 'none' | 'same' | 'other-name' | 'not-json'>;
export type GateFlagCase = 'none' | 'replace' | 'force' | 'both';
export type GateOutputCase = OutputCase | 'out';

export interface GateRow {
  contract: ExistingContractCase;
  sidecar: HolderCase;
  config: ConfigCase;
  flag: GateFlagCase;
  output: GateOutputCase;
}

export interface GateObservation {
  exit: number | null;
  /** The target (the `--out` path, else the default one): its bytes as they were, or this generation's. */
  contract: 'absent' | 'before' | 'new' | string;
  /** stdout: nothing, the contract itself, or the report of the target. */
  stdout: 'empty' | 'contract' | 'written' | 'unchanged' | string;
  /** The path that is not the target (the default one with `--out`, else the `--out` one). */
  elsewhere: 'nothing' | string;
  sidecar: 'before' | 'new' | 'absent' | string;
  stderr: 'nothing' | 'other-item' | 'unreadable' | 'needs-force' | string;
}

export function gateOracle(row: Record<string, unknown>): GateObservation {
  const { contract, sidecar, config, flag, output } = row as unknown as GateRow;
  const replace = flag === 'replace' || flag === 'both';
  const force = flag === 'force' || flag === 'both';
  const other = sidecar === 'other-name';
  const asItWas = contract === 'absent' ? 'absent' : 'before';
  const refused = (stderr: 'other-item' | 'unreadable' | 'needs-force'): GateObservation => ({
    exit: 1,
    contract: asItWas,
    stdout: 'empty',
    elsewhere: 'nothing',
    sidecar: sidecar === 'none' ? 'absent' : 'before',
    stderr,
  });
  if (sidecar === 'not-json') return refused('unreadable');
  if (other && !replace) return refused('other-item');
  if (output !== 'stdout' && contract === 'different' && !force) return refused('needs-force');

  const toStdout = output === 'stdout';
  return {
    exit: 0,
    contract: toStdout || contract === 'same' ? asItWas : 'new',
    stdout: toStdout ? 'contract' : contract === 'same' ? 'unchanged' : 'written',
    elsewhere: 'nothing',
    sidecar: config === 'writes' ? 'new' : 'absent',
    stderr: other ? replacedLine(PREVIOUS_ITEM, NEXT_ITEM, config === 'removes') : 'nothing',
  };
}
