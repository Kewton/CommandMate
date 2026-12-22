/**
 * Issue #4874 — what the two marks of a whole-repository test must answer, read
 * off the Issue and its approved plan. Independent on purpose: nothing here
 * comes from `src/`, `tests/setup.ts` or the judgement under test.
 */

/** Modules under `tests/` whose importers read the whole of `src/` or `scripts/`. */
const READERS = [
  'tests/helpers/tolerant-walk.ts',
  'tests/unit/components/send-choke-point-scan-4622.ts',
  'tests/unit/guards/pane-key-writers-scan.ts',
  'tests/unit/guards/route-tmux-reach.ts',
  'tests/unit/lib/brief/brief-call-chain.ts',
  'tests/unit/lib/promote/promote-write-chain-4225.helpers.ts',
  'tests/unit/lib/send-outcome/route-post-site-judge.ts',
  'tests/unit/lib/send-outcome/send-post-sites-k1.ts',
  'tests/unit/pwa/api-route-corpus.ts',
  'tests/unit/verification/lock-bash-fault-enum-4559.ts',
];

/** Ways of writing a module down that make the test depend on it (or may: the budget errs that way). */
const REACHING_WAYS = [
  'relative',
  'alias',
  'extension',
  'js-extension',
  'multi-line',
  'type-only',
  'inline-type',
  'side-effect',
  'dynamic',
  'helper',
  'helper-of-helper',
  're-export',
  'commented-import',
];

/** Mark (A): the reader the file reaches, by path. */
export function readerOracle(row: Record<string, unknown>): string | null {
  const module = String(row.module);
  return REACHING_WAYS.includes(String(row.way)) && READERS.includes(module) ? module : null;
}

/** The shapes that list a directory all the way down. */
const WALKING_SHAPES = [
  'recursive option',
  'recursive shorthand',
  'options constant',
  'promises readdir',
  'opendir',
  'renamed import',
  'self call',
  'self call by value',
  'mutual calls',
  'inner arrow',
  'listing helper',
  'worklist',
  'glob',
  'fs.promises.glob',
  'fast-glob',
  'fast-glob sync',
  'git ls-files',
  'git wrapper',
  'git grep',
  'find',
  'grep -r',
  'rg',
  'rg --files',
  'shell line',
];

/** Where each way of naming a root ends up; `null` is no part of `src/` or `scripts/`. */
const PLACES: Record<string, string | null> = {
  'src literal': 'src',
  'scripts constant': 'scripts',
  'below src': 'src/lib',
  repository: '.',
  template: 'src',
  'import.meta': 'src',
  'assigned later': 'scripts',
  'listed in objects': 'src/hooks',
  'imported root': 'src',
  'temp dir': null,
  tests: null,
  'skills dir': null,
  'src-like name': null,
  unknown: '<undecided>',
};

/** Mark (B): the roots the file itself walks. */
export function walkOracle(row: Record<string, unknown>): string[] {
  const place = PLACES[String(row.root)];
  return WALKING_SHAPES.includes(String(row.shape)) && place !== null && place !== undefined ? [place] : [];
}

/** 20 seconds (the approved value) outside CI for either mark, the default otherwise. */
export function budgetOracle(row: Record<string, unknown>): number | null {
  return row.ci === false && row.mark !== 'none' ? 20_000 : null;
}
