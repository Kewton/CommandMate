/**
 * Independent expectation for `dirtyPaths` on rename/copy records (Issue #4520).
 *
 * It imports nothing from `scripts/` or `src/`: an R/C record is judged on the
 * same path set `parsePorcelainStatusEntries` reports — `[new, old]` — and the
 * ignored prefixes are matched directly on raw paths, both written out here.
 */

import type { TableRow } from '@tests/helpers/table-test';

/** One `old -> new` rename/copy fixture. */
export interface PathPair {
  label: string;
  old: string;
  new: string;
}

const IGNORED_DIRTY_PREFIXES: readonly string[] = ['.commandmate/tasks/', 'dev-reports/'];
const AGENT_STATE_FILES: readonly string[] = ['.commandcode/settings.local.json'];
const AGENT_STATE_DIR_PREFIXES: readonly string[] = ['.commandcode/taste/'];

function isIgnoredDirty(path: string): boolean {
  return IGNORED_DIRTY_PREFIXES.some((prefix) => path.startsWith(prefix));
}

function isAgentStatePath(path: string): boolean {
  if (AGENT_STATE_FILES.includes(path)) return true;
  return AGENT_STATE_DIR_PREFIXES.some(
    (prefix) => path.startsWith(prefix) && !path.slice(prefix.length).split('/').includes('..')
  );
}

/**
 * Expected `dirtyPaths` result for one R/C record: both `[new, old]` paths are
 * judged; if either is outside `IGNORED_DIRTY` the record is counted and shown
 * as `old -> new`, otherwise it is excluded.
 */
export function renameCopyOracle(row: TableRow): string[] {
  const code = row.code as string;
  const pair = row.pair as PathPair;
  const [x, y] = code;
  const paths = x === 'R' || x === 'C' || y === 'R' || y === 'C' ? [pair.new, pair.old] : [pair.new];
  const counted = paths.some((path) => !isIgnoredDirty(path));
  return counted ? [`${pair.old} -> ${pair.new}`] : [];
}

/**
 * Expected `dirtyPaths` result for one R/C record whose original path is empty
 * or absent: `parsePorcelainStatusEntries` keeps only `[new]`, so the record is
 * judged on the destination alone and shown as that path.
 */
export function missingOriginalRenameCopyOracle(row: TableRow): string[] {
  const file = row.file as string;
  // An R/C record with an empty or missing original path reports [new] only.
  const paths = [file];
  return paths.some((path) => !isIgnoredDirty(path)) ? [file] : [];
}

/** Expected `dirtyPaths` result for one non-R/C record with a single path. */
export function singlePathOracle(row: TableRow): string[] {
  const file = row.path as string;
  return isIgnoredDirty(file) ? [] : [file];
}

/** Expected `dirtyPaths` result for one untracked record (`??`) including agent state. */
export function agentStateOracle(row: TableRow): string[] {
  const file = row.path as string;
  if (isAgentStatePath(file)) return [];
  return isIgnoredDirty(file) ? [] : [file];
}
