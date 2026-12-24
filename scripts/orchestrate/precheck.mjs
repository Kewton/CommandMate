#!/usr/bin/env node
/**
 * `/orchestrate` 6-1-1: the fast local check before a PR, recorded per HEAD
 * (Issue #3477).
 *
 * It reads only — nothing is pushed or written outside the run directory. The
 * steps, each skipped when it cannot apply:
 *   changelog      node scripts/changelog-fragments.mjs check
 *   removed-tests  it / test / describe lines the branch removes (2-4-2 forbids it)
 *   eslint         ESLint on the changed .js/.ts files
 *   lint-sh        node scripts/run-lint-sh-if-changed.mjs (only when a .sh changed, #3478)
 *   suppressions   node scripts/count-suppressions.mjs (refactor / metrics Issues only, #3483)
 *   tsc            npx tsc --noEmit, with the heap cap of CI's Type Check (TSC_ENV, #4981)
 *   build          npm run build        ┐ only with --build: the three steps of CI's `Build` job
 *   build-cli      npm run build:cli    │ (.github/workflows/ci-pr.yml), so build / build-cli /
 *   build-server   npm run build:server ┘ build-server all ok stands in for it (6-2 / 6-3)
 *   related        npx vitest related --run --dir tests/unit <changed src/scripts code>
 *   tests          npx vitest run <changed tests> <tests naming a changed path> tests/unit/guards tests/unit/docs
 *   table          the table contract of the five high-risk areas (#4664 PR-2b α): the input is read
 *                  once (table-read.mjs readTableInput) right after the dirty check, and table-seal.mjs
 *                  sealFor says what to leave at <run-dir>/table-seal/<issue>[-<item>]-<HEAD>: the
 *                  acceptance (the stage acts and the contract holds: `table=ok`), the rejection (the
 *                  input does not read, the contract fails, or whether the stage acts is unknown:
 *                  `table=fail`), or no file (the stage does not act: no `table` step, the note as
 *                  before). The seal is left before the other steps; a write or a removal that fails is
 *                  `table=fail`. With a table step the options token ends `,tin:<sha256>` (Q2). An ok
 *                  record is reused only when sealAllows says the seal on disk (read before it is
 *                  written) is the one asked for now. The table check (step 7) goes to the log only
 *                  (table-notes.mjs). merge-train passes `table: false`: no read, no seal.
 *                  A contract of another work item (`other-item`: the sidecar's item is not --item) ends
 *                  the precheck here, before any other step: exit 1, and the record names `table=fail`
 *                  alone, its options and environment as ever (#4974). Any other `table=fail` lets the
 *                  other steps run.
 *
 * The `tests` step and a wide `related` step run under the machine-wide
 * `cpu.heavy` lock the verify gates `unit` / `integration` / `unit-related` hold
 * (Issue #3884 H-10), so they do not run beside another worktree's suite and flip
 * a verdict by load. `tests` takes it however few tests are named: the guards and
 * docs it always runs are load enough (Issue #4934). A narrow `related` does not
 * (HEAVY_TEST_FILES / HEAVY_RELATED_SOURCES), except inside merge-pr and
 * merge-train, whose precheck takes it for every vitest step. The lock wait is recorded apart
 * from the execution (`mutexSec` / `runSec` of the record). A lock that stays
 * held for the whole budget leaves the step unrun and the precheck undecided
 * (`<step>=held`, result `skip`, exit 3) — neither ok nor a failed test, and
 * worth running again once the machine is quieter.
 *
 * `--heavy-to-ci` (Issue #4265): a wide step is not run and does not wait for
 * the lock; it is recorded as `<step>=ci` — left to the PR's CI, which
 * merge-pr.mjs waits for on that same HEAD before it merges. merge-pr passes it
 * only for the HEAD its own 6-2 refresh made; the first precheck (before
 * publish-pr) and one merge-pr runs without a refresh are not given it. The
 * light steps and a narrow `related` / `tests` run as always, and a failed one
 * fails the precheck. Given by hand, the narrow ones run without the lock, as
 * before; inside merge-pr and merge-train they take it (`lockNarrowTests`, #4934). A `<step>=ci` record is reused only by another
 * `--heavy-to-ci` precheck: without the flag the heavy step runs.
 *
 * The result goes to the `precheck` stage of `run-log.mjs` with the HEAD it
 * ran on. An `ok` precheck for the same HEAD and the same options (base, kind,
 * metrics, allow-removed-tests, build) is reused instead of run again — every
 * step reads only the committed tree (a dirty tree is refused) and the options.
 * A step the `verify` stage already passed on that HEAD is not run twice only
 * where the two are the same check on the same tree: verify.yaml's `lint`
 * covers eslint, `typecheck` tsc, `lint-sh` lint-sh. A gate the contract
 * defined (`<id>@contract`) covers nothing, and no test gate covers the test
 * steps (`unit-related` selects tests differently, so its pass says nothing
 * about the guards or the tests naming a changed path).
 *
 * One Issue can carry several PRs: `--item <work item>` (#3883) reads and
 * writes that work item's records only (run-log.mjs inItem; without it the
 * Issue's own records), and the log is that work item's next free
 * `precheck-<issue>[-<item>]-<short>[.a<n>].log` — a rerun on the same HEAD
 * does not overwrite the log of the run before.
 *
 * Exit code: 0 ok (or reused), 1 a step failed, or HEAD was seen elsewhere —
 * after a wait before a step, after the last step, or when an ok was to be
 * recorded — or could not be read there, even if it came back since (nothing is recorded: an ok would belong
 * to neither HEAD, #4934; headFlag, recordResult) —, 2 usage
 * error or a dirty tree (the result would not belong to HEAD), 3 held: a heavy
 * step could not take cpu.heavy within HEAVY_LOCK_TIMEOUT_SEC (or the lock could
 * not be read) and was not run (EXIT_HELD; run it again). The wait for the machine's
 * other heavy runs holds a step only inside merge-pr and merge-train: there it shares
 * a budget with cpu.heavy (resource-budget.mjs, #4934), and running out or a `ps`
 * that cannot be read is a hold. On its own this script waits for them without an
 * end, and goes on when `ps` cannot be read (heavy-runs.mjs).
 *
 * Usage:
 *   node scripts/orchestrate/precheck.mjs --run-dir <dir> --issues <range> --issue <N> --worktree <path>
 *        [--base origin/develop] [--kind <feature|bug|refactor|docs>] [--metrics] [--build] [--allow-removed-tests] [--force]
 *        [--heavy-to-ci] [--item <work item>]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { appendRecord, findLatest, precheckFor, readRecords } from './run-log.mjs';
import { itemOption, workHeadOf } from './pr-common.mjs';
import { dirtyPaths } from './dirty-tree.mjs';
import { allocateLog, executionKey, workItemName } from './execution-key.mjs';
import { diffManifest, manifestHash, takeManifest, verifyEnvState } from './env-manifest.mjs';
import { LOCK_POLL_MS, acquireMachineLockSync as acquireTicketedLockSync } from './machine-lock-sync.mjs';
import { heavyWaiter } from './heavy-runs.mjs';
import { acquireHold, askWait, budgetedAcquire, budgetedWait, holdFields, makeResourceBudget, waitHold } from './resource-budget.mjs';
import { readTableInput } from './table-read.mjs';
import { applySeal, readSeal, sealAllows, sealFor, sealPath } from './table-seal.mjs';
import { readTableNotes } from './table-notes.mjs';

export const DEFAULT_BASE = 'origin/develop';
/**
 * The exit code of a precheck a heavy step could not run in (Issue #3884 N1):
 * cpu.heavy stayed held for the whole budget. Not a verdict — the same as the
 * verify gate a mutex wait skips (gate-runner.ts mutexWaitTimeoutLog).
 */
export const EXIT_HELD = 3;
/** The step status of a heavy step left unrun for want of the lock. */
export const HELD = 'held';
/** The step status of a heavy step `--heavy-to-ci` left to the PR's CI (Issue #4265). */
export const TO_CI = 'ci';
/** Run order: cheap and decisive first, the test runs last. */
export const STEPS = ['changelog', 'removed-tests', 'eslint', 'lint-sh', 'suppressions', 'tsc', 'related', 'tests'];
/** The verify-stage gate whose pass on the same HEAD already covers a step. */
export const COVERED_BY_GATE = {
  eslint: ['lint'],
  tsc: ['typecheck'],
  'lint-sh': ['lint-sh'],
};
/**
 * Run only when asked (`--build`); the PR's CI Build is the default judge (6-2 / 6-3).
 * They are the steps of CI's `Build` job, one for one: a pass of `npm run build`
 * alone says nothing about the CLI or the server build, so all three are needed
 * before merge-pr.mjs stops waiting for `Build`.
 */
export const BUILD_STEPS = ['build', 'build-cli', 'build-server'];
export const OPTIONAL_STEPS = [...BUILD_STEPS];
/** Always part of the test step (2-4-2: the guards are never left out). */
export const ALWAYS_TESTS = ['tests/unit/guards', 'tests/unit/docs'];
/**
 * The machine-wide lock a wide test step takes (Issue #3884 H-10): the
 * `mutex` of verify.yaml's `unit` / `integration` and of the contract gate
 * `unit-related` (contract.mjs UNIT_RELATED_GATE), at the path both runners
 * use (`<CM_VERIFY_LOCK_ROOT or ~/.commandmate/locks>/<name>.lock`,
 * src/lib/verification/machine-lock.ts).
 */
export const HEAVY_MUTEX = 'cpu.heavy';
/**
 * A test step is wide from this many test files on, the guards and docs not
 * counted: about 2% of tests/unit (2436 files on 2026-10-25). A wide `related`
 * takes the lock, and `--heavy-to-ci` leaves a wide step to CI. It does not
 * decide whether `tests` takes the lock — that one always does (#4934: 28 named
 * tests with the guards and docs were 175 files, and ran 305 s unlocked beside
 * a verify's `unit-related`).
 */
export const HEAVY_TEST_FILES = 50;
/**
 * `vitest related` is heavy from this many changed sources on, whatever the
 * estimate says: the estimate (estimateRelatedTests) follows the static import
 * graph, and a change across 20 modules is wide whatever the graph misses
 * (a path built at run time, a setup file).
 */
export const HEAVY_RELATED_SOURCES = 20;
/** The wait budget: the `timeoutSec` of the `unit` gate the lock is shared with (verify.yaml). */
export const HEAVY_LOCK_TIMEOUT_SEC = 5400;
/**
 * What the `tsc` step adds to the inherited environment (Issue #4981): the default ~4 GB heap ran out with no type
 * error printed. The value is ci-pr.yml's Type Check's; ci-steps-local-coverage-3478.test.ts holds them equal.
 */
const TSC_ENV = Object.freeze({ NODE_OPTIONS: '--max-old-space-size=6144' });
const CODE_FILE = /\.(?:[cm]?js|jsx|tsx?)$/;
const TEST_FILE = /^tests\/unit\/.+\.test\.tsx?$/;
const RELATED_SOURCE = /^(?:src|scripts)\/.+\.(?:[cm]?js|jsx|tsx?)$/;
const TEST_CALL = /^\s*(?:it|test|describe)(?:\.[A-Za-z]+(?:\([^)]*\))?)*\s*\(/;

/** `env` is laid over the inherited environment, as in pr-common.mjs's defaultRun (the `run` merge-pr and merge-train give). */
function defaultRun(command, args, { cwd, env } = {}) {
  const result = spawnSync(command, args, { cwd, ...(env ? { env: { ...process.env, ...env } } : {}), encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (result.error) throw result.error;
  return { status: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

/** Test files under `tests/unit` whose text names one of `paths` (repo-relative). */
export function findTestsNaming(worktree, paths) {
  const root = path.join(worktree, 'tests', 'unit');
  if (paths.length === 0 || !fs.existsSync(root)) return [];
  const found = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.test\.tsx?$/.test(entry.name)) {
        const text = fs.readFileSync(full, 'utf8');
        if (paths.some((p) => text.includes(p))) found.push(path.relative(worktree, full).split(path.sep).join('/'));
      }
    }
  };
  walk(root);
  return found.sort();
}

/** The import specifier a test names a changed source by: `@/lib/x` for src/lib/x.ts, `scripts/x` for scripts/x.mjs. */
function sourceSpecifiers(file) {
  const bare = file.replace(/\.(?:[cm]?js|jsx|tsx?)$/, '');
  const specifiers = [file, bare.startsWith('src/') ? `@/${bare.slice('src/'.length)}` : bare];
  // `@/lib/db` imports src/lib/db/index.ts.
  if (/\/index$/.test(bare)) specifiers.push(specifiers[1].replace(/\/index$/, ''));
  return specifiers;
}

/** Where the import graph of estimateRelatedTests is read: the code a unit test can reach. */
const GRAPH_ROOTS = ['src', 'scripts', 'tests'];
const GRAPH_SKIP_DIRS = new Set(['node_modules', '.next', 'dist', 'e2e', 'fixtures']);
/** A static or dynamic module reference: `from '…'`, `import '…'`, `import('…')`, `require('…')`, `vi.mock('…')`. */
const MODULE_REFERENCE = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*|\bvi\.(?:mock|doMock|importActual)\s*\(\s*)(['"`])([^'"`\n]+)\1/g;
/** Files whose import declarations can be type-only. */
const TYPED_FILE = /\.(?:[cm]?ts|tsx)$/;
/** Cheap filter: a file without `type` in it has no type-only declaration to parse for. */
const MAY_HAVE_TYPE_ONLY = /\btype(?:of)?\b|\bimport\s*\(|\bimport\s+\w+\s*=/;
const require = createRequire(import.meta.url);
/** @type {typeof import('typescript') | null | undefined} */
let typescript;

/** The repository's own `typescript` (a devDependency), loaded once; null when it is not installed. */
function loadTypescript() {
  if (typescript === undefined) {
    try {
      typescript = require('typescript');
    } catch {
      typescript = null;
    }
  }
  return typescript;
}

/**
 * Whether an import / export declaration is erased by the transform (Issue
 * #3884 N5 / N6): `import type …` / `export type …`, or a clause whose every
 * specifier is `type X` with no default import. Read from the syntax tree, so
 * `{ type as value }` (a value named `type`) and `import type /* … *\/ from`
 * (a default import named `type`) stay runtime edges.
 */
function isTypeOnlyDeclaration(ts, statement) {
  if (ts.isImportDeclaration(statement)) {
    const clause = statement.importClause;
    if (!clause) return false; // `import './x'`: a side effect.
    if (clause.isTypeOnly) return true;
    const bindings = clause.namedBindings;
    return (
      !clause.name &&
      bindings !== undefined &&
      ts.isNamedImports(bindings) &&
      bindings.elements.length > 0 &&
      bindings.elements.every((element) => element.isTypeOnly)
    );
  }
  if (ts.isExportDeclaration(statement) && statement.moduleSpecifier) {
    if (statement.isTypeOnly) return true;
    const clause = statement.exportClause;
    return (
      clause !== undefined &&
      ts.isNamedExports(clause) &&
      clause.elements.length > 0 &&
      clause.elements.every((element) => element.isTypeOnly)
    );
  }
  return false;
}

/**
 * `text` with its type-only module references blanked out (Issue #3884 N5).
 * The transform erases them, so `vitest related`, which follows the
 * transformed module's dependencies, never reaches a module through them: a
 * types file read by a thousand modules as types alone runs only its runtime
 * readers' tests. An import with one value specifier (`{ type A, b }`) stays
 * an edge. The declarations are told apart by the TypeScript parser (N6); the
 * module references themselves are still read by MODULE_REFERENCE, which also
 * sees `import()` / `require` / `vi.mock`. Without `typescript` installed
 * nothing is blanked — the estimate errs wide, as before N5.
 */
function runtimeReferences(text, file) {
  if (!TYPED_FILE.test(file) || !MAY_HAVE_TYPE_ONLY.test(text)) return text;
  const ts = loadTypescript();
  if (!ts) return text;
  let source;
  try {
    source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false, file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  } catch {
    return text; // A parser failure errs wide.
  }
  // A file that did not parse cannot be told apart reliably: keep every reference (the wide side).
  if (source.parseDiagnostics && source.parseDiagnostics.length > 0) return text;
  /** @type {Array<[number, number]>} */
  const ranges = [];
  for (const statement of source.statements) {
    if (isTypeOnlyDeclaration(ts, statement)) ranges.push([statement.getStart(source), statement.end]);
  }
  // `import('x').T` / `typeof import('x')` in a type position and `import type x = require('y')` are erased too.
  const visit = (node) => {
    if (ts.isImportTypeNode(node) || (ts.isImportEqualsDeclaration(node) && node.isTypeOnly)) {
      ranges.push([node.getStart(source), node.end]);
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  // Blanked to the same length, so the offsets of the other ranges stay valid.
  let out = text;
  for (const [from, end] of ranges) out = out.slice(0, from) + ' '.repeat(end - from) + out.slice(end);
  return out;
}

const RESOLVE_SUFFIXES = ['', '.ts', '.tsx', '.js', '.mjs', '.cjs', '.jsx', '/index.ts', '/index.tsx', '/index.js', '/index.mjs'];
/** The tsconfig `paths` (and vitest `alias`) of this repository. */
const PATH_ALIASES = [
  ['@/', 'src/'],
  ['@tests/', 'tests/'],
];

/** Every code file under GRAPH_ROOTS, repo-relative with `/`. */
function listGraphFiles(worktree) {
  const files = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!GRAPH_SKIP_DIRS.has(entry.name)) walk(full);
      } else if (CODE_FILE.test(entry.name)) files.push(path.relative(worktree, full).split(path.sep).join('/'));
    }
  };
  for (const root of GRAPH_ROOTS) walk(path.join(worktree, root));
  return files;
}

/** The repo file `specifier` (written in `from`) names, or null for a package or a file outside the graph. */
function resolveModule(from, specifier, known) {
  let target = null;
  for (const [alias, dir] of PATH_ALIASES) {
    if (specifier.startsWith(alias)) target = dir + specifier.slice(alias.length);
  }
  if (target === null && specifier.startsWith('.')) target = path.posix.join(path.posix.dirname(from), specifier);
  if (target === null) return null;
  target = path.posix.normalize(target.split('?')[0]);
  // ESM TypeScript names `./x.js` for x.ts.
  const stems = [target, target.replace(/\.(?:[cm]?js|jsx)$/, '')];
  for (const stem of stems) {
    for (const suffix of RESOLVE_SUFFIXES) {
      if (known.has(stem + suffix)) return stem + suffix;
    }
  }
  return null;
}

/**
 * How many unit test files `vitest related` will run for `sources` (Issue #3884
 * H-10 / N2). `vitest related` follows the import graph transitively, so a test
 * reaching a source through another module counts: a change to a module every
 * logger user imports is as wide as the logger's users, however few tests name
 * the module itself. The graph is the static and dynamic module references of
 * src / scripts / tests (aliases `@/` and `@tests/`, relative paths), resolved
 * to files; a test that names a source only by path in its text (a fixture, a
 * `vi.mock` of a path the graph cannot resolve) is counted too. Erring wide is
 * the safe side — a step counted heavy only waits for the lock it should share.
 * Type-only references are not edges (runtimeReferences): the transform erases
 * them, and vitest follows the transformed dependencies.
 */
export function estimateRelatedTests(worktree, sources) {
  const root = path.join(worktree, 'tests', 'unit');
  if (sources.length === 0 || !fs.existsSync(root)) return 0;
  const files = listGraphFiles(worktree);
  const known = new Set(files);
  /** @type {Map<string, Set<string>>} module -> the files referencing it */
  const importers = new Map();
  /** @type {Map<string, string>} */
  const texts = new Map();
  for (const file of files) {
    let text;
    try {
      text = fs.readFileSync(path.join(worktree, file), 'utf8');
    } catch {
      continue;
    }
    // The naming match below reads the whole text; only the graph drops type-only edges.
    texts.set(file, text);
    for (const match of runtimeReferences(text, file).matchAll(MODULE_REFERENCE)) {
      const target = resolveModule(file, match[2], known);
      if (target === null || target === file) continue;
      if (!importers.has(target)) importers.set(target, new Set());
      importers.get(target).add(file);
    }
  }
  const isUnitTest = (file) => TEST_FILE.test(file);
  const reached = new Set(sources);
  const queue = [...sources];
  while (queue.length > 0) {
    const current = queue.pop();
    for (const importer of importers.get(current) ?? []) {
      if (reached.has(importer)) continue;
      reached.add(importer);
      queue.push(importer);
    }
  }
  const tests = new Set([...reached].filter((file) => isUnitTest(file) && !sources.includes(file)));
  // The tests naming a source by path or import specifier as a whole module name
  // (`@/lib/db` must not count a test of `@/lib/dbx` or `@/lib/db/x`).
  const specifiers = sources.flatMap(sourceSpecifiers);
  const pattern = new RegExp(
    `(?:${specifiers.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})(?![\\w/-])`
  );
  for (const [file, text] of texts) {
    if (isUnitTest(file) && pattern.test(text)) tests.add(file);
  }
  return tests.size;
}

/**
 * The content of a test call's first argument when it is a string literal
 * standing as that whole argument (`'…'`, `"…"`, `` `…` ``), or null when it
 * is not — `'a' + B`, a call, or a template with `${…}` is compared as the
 * whole line. Hand-read rather than matched, so an escaped quote does not end
 * the literal early and an unterminated one yields null.
 */
function firstStringLiteral(text) {
  const opening = /^\s*(['"`])/.exec(text);
  if (!opening) return null;
  const quote = opening[1];
  let out = '';
  for (let i = opening[0].length; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\') {
      out += ch + (text[i + 1] ?? '');
      i++;
    } else if (ch === quote) {
      // Only a literal that is the first argument on its own names the test:
      // the next token after it must be the argument separator or the call's end.
      const rest = text.slice(i + 1).trimStart();
      if (!rest.startsWith(',') && !rest.startsWith(')')) return null;
      return quote === '`' && out.includes('${') ? null : out;
    } else {
      out += ch;
    }
  }
  return null;
}

/**
 * What countRemovedTests compares: the call chain (TEST_CALL's prefix, with
 * every `.skip` / `.only` / `.todo` / `.each(…)` modifier) plus the first
 * argument's string literal — so the function's shape after the name is not
 * part of the key (Issue #4590). A line without a readable name keeps the
 * whole trimmed line as its key.
 */
function testKey(text) {
  const call = TEST_CALL.exec(text);
  if (!call) return text.trim();
  const name = firstStringLiteral(text.slice(call[0].length));
  return name === null ? text.trim() : `${call[0].trim()}\u0000${name}`;
}

/**
 * `it(` / `test(` / `describe(` lines the diff removes and does not add back
 * under the same call chain and name elsewhere (a moved test cancels out; a
 * renamed one counts). The key is the call chain plus the first argument's
 * string literal, so changing only the function's shape (`() =>` →
 * `async () =>`, `function () {` → `async function () {`) no longer reads as
 * a removed test (Issue #4590). A line whose name cannot be read is compared
 * as the whole line.
 */
export function countRemovedTests(diffText) {
  const added = new Map();
  const removed = [];
  for (const line of diffText.split('\n')) {
    if (line.startsWith('+++ ') || line.startsWith('--- ')) continue;
    if (line.startsWith('+') && TEST_CALL.test(line.slice(1))) {
      const key = testKey(line.slice(1));
      added.set(key, (added.get(key) ?? 0) + 1);
    } else if (line.startsWith('-') && TEST_CALL.test(line.slice(1))) {
      const text = line.slice(1);
      removed.push({ key: testKey(text), line: text.trim() });
    }
  }
  return removed
    .filter(({ key }) => {
      const left = added.get(key) ?? 0;
      if (left === 0) return true;
      added.set(key, left - 1);
      return false;
    })
    .map(({ line }) => line);
}

/**
 * Which steps run, and with what. Pure: the inputs are what git said.
 *
 * @param {{ changed: string[], deleted: string[] }} changes  committed changes against the base
 * A `heavy` step runs under HEAVY_MUTEX: `tests` always, `related` when it is
 * wide (`relatedTests` is estimateRelatedTests' count for the changed sources).
 * A `wide` step is the one `--heavy-to-ci` leaves to CI.
 * `env` is laid over the inherited environment of that step only (`tsc`, #4981).
 *
 * @param {{ base: string, kind?: string, metrics?: boolean, build?: boolean, namingTests?: string[], relatedTests?: number }} options
 * @returns {Record<string, { command: [string, string[]] | null, env?: Record<string, string>, reason?: string, heavy?: boolean, wide?: boolean }>}
 */
export function planSteps({ changed, deleted }, { base, kind, metrics = false, build = false, namingTests = [], relatedTests = 0 }) {
  /** @type {Record<string, { command: [string, string[]] | null, env?: Record<string, string>, reason?: string, heavy?: boolean, wide?: boolean }>} */
  const plan = {};
  const lintable = changed.filter((file) => CODE_FILE.test(file));
  const shChanged = [...changed, ...deleted].some((file) => file.endsWith('.sh'));
  const sources = changed.filter((file) => RELATED_SOURCE.test(file));
  const tests = [...new Set([...changed.filter((file) => TEST_FILE.test(file)), ...namingTests])].sort();

  plan.changelog = { command: ['node', ['scripts/changelog-fragments.mjs', 'check']] };
  plan['removed-tests'] = { command: null, reason: 'internal' };
  plan.eslint = lintable.length > 0 ? { command: ['npx', ['eslint', ...lintable]] } : { command: null, reason: 'no changed .js/.ts' };
  plan['lint-sh'] = shChanged
    ? { command: ['node', ['scripts/run-lint-sh-if-changed.mjs', '--base', base]] }
    : { command: null, reason: 'no changed .sh' };
  plan.suppressions =
    kind === 'refactor' || metrics
      ? { command: ['node', ['scripts/count-suppressions.mjs', '--base', base]] }
      : { command: null, reason: 'not a refactor / metrics Issue' };
  plan.tsc = { command: ['npx', ['tsc', '--noEmit']], env: { ...TSC_ENV } };
  if (build) {
    plan.build = { command: ['npm', ['run', 'build']] };
    plan['build-cli'] = { command: ['npm', ['run', 'build:cli']] };
    plan['build-server'] = { command: ['npm', ['run', 'build:server']] };
  }
  const wideRelated = sources.length >= HEAVY_RELATED_SOURCES || relatedTests >= HEAVY_TEST_FILES;
  // `--dir tests/unit`: the same tree the unit gates cover; integration / e2e are CI's.
  plan.related =
    sources.length > 0
      ? {
          command: ['npx', ['vitest', 'related', '--run', '--dir', 'tests/unit', '--passWithNoTests', ...sources]],
          heavy: wideRelated,
          wide: wideRelated,
        }
      : { command: null, reason: 'no changed src/scripts code' };
  // Always under the lock: ALWAYS_TESTS alone are load enough to flip a verdict beside another suite (#4934).
  plan.tests = { command: ['npx', ['vitest', 'run', ...tests, ...ALWAYS_TESTS]], heavy: true, wide: tests.length >= HEAVY_TEST_FILES };
  return plan;
}

/**
 * Whether a step's command starts what heavy-runs.mjs counts (#4631): vitest, or `npm run build` (next build).
 *
 * @param {[string, string[]]} command
 */
export function startsHeavyRun([cmd, args]) {
  return args.includes('vitest') || (cmd === 'npm' && args[0] === 'run' && args[1] === 'build');
}

/**
 * The wait before each heavy step of the precheck merge-pr and merge-train run inside (Issue #4934).
 * It counts what precheck's own wait counts (`precheckPeers: false`: another precheck only by its
 * vitest / next build child), and it ends: those two hold their merge / train lock meanwhile. A wait that
 * ran out, or a table that could not be read, is not `free` (resource-budget.mjs budgetedWait), for which
 * `main` leaves the step unrun (held), never run beside the others. At `timeoutMs` nothing is read any more.
 *
 * @param {{
 *   label: string,
 *   readPs: () => { ok: boolean, text: string, detail?: string },
 *   sleep: (ms: number) => void,
 *   now: () => number,
 *   error: (line: string) => void,
 *   selfPid: number,
 * }} deps
 * @returns {(timeoutMs: number) => { state: string, waitedMs: number, timedOut: boolean, point?: string, errno?: string }}
 */
export function stepHeavyWaiter({ label, readPs, sleep, now, error, selfPid }) {
  return (timeoutMs) =>
    budgetedWait({ budget: makeResourceBudget(timeoutMs, { clock: now }), label, readPs: () => readPs(), sleep, error, selfPid, precheckPeers: false });
}

/**
 * Whether the wait before a step leaves it unrun: an answer with a `state` lets it run only when free. One
 * without (nothing, a number, the standalone entry's heavyWaiter) lets it run unless it says `timedOut` — only
 * where there is no budget: with one, `main` asks through askWait, whose answer always has a `state`.
 */
function stepWaitHeld(answer) {
  return typeof answer?.state === 'string' ? answer.state !== 'free' : Boolean(answer?.timedOut);
}

/**
 * The result of a precheck from what its steps wrote (Issue #4974). `ok` is given only when every planned
 * step wrote a word that allows it, never because no bad word was seen:
 *   - `ok`;
 *   - `skip`, for a step with nothing to run (`runs: false`);
 *   - `ci`, under --heavy-to-ci, for a wide step.
 * A `fail`, or inputs that changed meanwhile, is `fail`; else a held step is `skip` (exit 3, #3884 N1); any
 * other word, or a planned step without one, is `fail`.
 *
 * @param {{
 *   planned: Array<{ step: string, runs: boolean, wide: boolean }>,   the steps to run, `table` included when it has one
 *   results: Record<string, string | undefined>,
 *   heavyToCi: boolean,
 *   envChanged: boolean,
 * }} given
 * @returns {'ok' | 'fail' | 'skip'}
 */
export function resultOfSteps({ planned, results, heavyToCi, envChanged }) {
  const words = Object.values(results);
  if (words.includes('fail') || envChanged !== false) return 'fail';
  if (words.includes(HELD)) return 'skip';
  const allows = ({ step, runs, wide }) => {
    const word = results[step];
    if (word === 'ok') return true;
    if (word === 'skip') return runs === false;
    return word === TO_CI && heavyToCi === true && wide === true;
  };
  return planned.length > 0 && planned.every(allows) ? 'ok' : 'fail';
}

/** Why cpu.heavy was not taken, for the log. What the lock could not observe (#4288) is point, path and errno — not an ordinary conflict. */
function notTakenWords(answer, waitedMs) {
  const unknown = answer?.unknown ? `; unknown point=${answer.unknown.point} path=${answer.unknown.path} errno=${answer.unknown.code}` : '';
  return `${HEAVY_MUTEX} held${answer?.heldBy ? ` by ${answer.heldBy}` : ''} for ${(waitedMs / 1000).toFixed(1)}s${unknown}`;
}

/**
 * All the wiring merge-pr and merge-train give their precheck when they have a budget (#4934 S1b): the wait
 * before each heavy step and cpu.heavy within what is left of it, cpu.heavy for the narrow steps too, no heavy
 * or build step after the first hold, whose cause goes to `onHeld`, and the HEAD they decided on. `main` below
 * stops when one of them is missing. No `waiter` (their `waitHeavyStep`): thrown, before the precheck starts.
 *
 * @param {{ budget: object, waiter: Function | undefined, expectHead: string, onHeld: Function, home?: string, sleep?: (ms: number) => void, acquireHeavyLock?: Function }} given
 */
export function budgetedPrecheckDeps({ budget, waiter, expectHead, onHeld, home = os.homedir(), sleep, acquireHeavyLock }) {
  if (typeof waiter !== 'function') throw new Error('the wait before each heavy step (waitHeavyStep) was not given with the budget — the precheck is not started');
  return {
    budget,
    expectHead,
    onHeld,
    lockNarrowTests: true,
    waitHeavy: () => askWait(budget, waiter),
    acquireHeavyLock: acquireHeavyLock ?? (() => budgetedAcquire({ budget, name: HEAVY_MUTEX, root: machineLockRoot(home), sleep })),
    holdAllHeavy: true,
  };
}

/** `name=status` pairs of a precheck / verify note. */
export function parseNote(note) {
  /** @type {Record<string, string>} */
  const steps = {};
  for (const match of String(note ?? '').matchAll(/(?:^|\s)([a-z-]+)=(ok|fail|skip|held|ci)\b/g)) steps[match[1]] = match[2];
  return steps;
}

/**
 * Gate ids the verify stage passed, from its `passed=a,b` note (wait-verify.mjs).
 * Contract-defined gates (`<id>@contract`) keep their suffix, so they never
 * match a verify.yaml gate id in COVERED_BY_GATE.
 */
export function passedGates(verifyRecord) {
  if (!verifyRecord || verifyRecord.result !== 'ok') return [];
  const match = /(?:^|\s)passed=(\S+)/.exec(verifyRecord.note ?? '');
  return match && match[1] !== '-' ? match[1].split(',') : [];
}

/** The options a precheck result depends on, as one token of its note. */
export function optionsToken({ base, kind, metrics, allowRemovedTests, build }) {
  return `opts=base:${base},kind:${kind ?? '-'},metrics:${metrics},allow-removed:${allowRemovedTests},build:${build}`;
}

/**
 * The precheck flags of an earlier record's `opts=` token (optionsToken), for
 * running the same precheck on another HEAD (merge-pr.mjs after a refresh).
 * Without a token, the defaults with `fallbackBase`.
 */
export function optionsFromNote(note, fallbackBase = DEFAULT_BASE) {
  const token = String(note ?? '').split(/\s+/).find((part) => part.startsWith('opts='));
  if (!token) return ['--base', fallbackBase];
  /** @type {Record<string, string>} */
  const values = {};
  for (const pair of token.slice('opts='.length).split(',')) {
    const at = pair.indexOf(':');
    if (at > 0) values[pair.slice(0, at)] = pair.slice(at + 1);
  }
  return [
    '--base', values.base || fallbackBase,
    ...(values.kind && values.kind !== '-' ? ['--kind', values.kind] : []),
    ...(values.metrics === 'true' ? ['--metrics'] : []),
    ...(values['allow-removed'] === 'true' ? ['--allow-removed-tests'] : []),
    ...(values.build === 'true' ? ['--build'] : []),
  ];
}

/**
 * Take the machine-wide lock `name` the way src/lib/verification/machine-lock.ts
 * does — in ticket order since #4277, so a long wait here is not overtaken by a
 * verify gate that came later (machine-lock-sync.mjs) — synchronously: precheck
 * runs its steps with spawnSync. Waits up to `timeoutMs`.
 *
 * @param {string} name
 * @param {{ root: string, timeoutMs: number, pollMs?: number, sleep?: (ms: number) => void }} options
 * @returns {{ acquired: boolean, waitedMs: number, heldBy: string | null, unknown?: { point: string, path: string, code: string }, release: () => void }}
 */
export function acquireMachineLockSync(name, { root, timeoutMs, pollMs = LOCK_POLL_MS, sleep }) {
  return acquireTicketedLockSync(name, { root, timeoutMs, pollMs, ...(sleep ? { sleep } : {}) });
}

/**
 * `<CM_VERIFY_LOCK_ROOT>`, else `<home>/.commandmate/locks` — machine-lock.ts resolveMachineLockRoot.
 *
 * @param {string} home
 * @param {Record<string, string | undefined>} [env]
 */
export function machineLockRoot(home, env = process.env) {
  const override = env.CM_VERIFY_LOCK_ROOT;
  return override && override.trim() !== '' ? override : path.join(home, '.commandmate', 'locks');
}

function git(run, worktree, args) {
  const { status, stdout, stderr } = run('git', ['-C', worktree, ...args]);
  if (status !== 0) throw new Error(`git ${args.join(' ')} failed: ${stderr.trim()}`);
  return stdout;
}

/**
 * The flag of one run (Issue #4934): give it each read of HEAD, and it answers why no `ok` may be written,
 * or null while every read was `head`. A read that fails raises it as another HEAD does, and is not thrown:
 * a failed or held precheck still has its line to write. It keeps the first reason and never goes back to
 * null: a HEAD that came back does not undo the steps that ran on the other one. A move and return between
 * two reads is not seen.
 *
 * @returns {(read: () => string) => string | null}
 */
function headFlag(head) {
  let reason = null;
  return (read) => {
    let seen = null;
    try {
      const current = read().trim();
      if (current !== head) seen = `HEAD moved from ${head.slice(0, 7)} to ${current.slice(0, 7)}`;
    } catch (err) {
      seen = `HEAD could not be read (${err instanceof Error ? err.message : String(err)})`;
    }
    reason ??= seen;
    return reason;
  };
}

/**
 * Write the precheck's line, the only place that does (Issue #4934). An `ok` is written only right after
 * HEAD is read here, is still `record.head`, and was so at every look of this run (`seenHead`, the
 * run's {@link headFlag}): it is what a later precheck reuses and merge-pr merges on, and the end
 * manifest names no HEAD. The look is in here, with nothing between it and the write, so that
 * no caller can leave it out or put work after it. A failed or held line passes as it is: it lets nothing through.
 *
 * @returns {{ file: string } | { refused: string }} `refused`: nothing was written, and why
 */
function recordResult({ run, worktree, runDir, issues, seenHead }, record, at) {
  if (record.result === 'ok') {
    const refused = seenHead(() => git(run, worktree, ['rev-parse', 'HEAD']));
    if (refused !== null) return { refused };
  }
  return { file: appendRecord(runDir, issues, record, at).file };
}

const lines = (text) => text.split('\n').map((l) => l.trim()).filter(Boolean);

const USAGE = `Usage:
  node scripts/orchestrate/precheck.mjs --run-dir <dir> --issues <range> --issue <N> --worktree <path>
       [--base ${DEFAULT_BASE}] [--kind <feature|bug|refactor|docs>] [--metrics] [--build] [--allow-removed-tests] [--force] [--heavy-to-ci] [--item <work item>]`;

const FLAGS = {
  '--run-dir': 'runDir',
  '--issues': 'issues',
  '--issue': 'issue',
  '--worktree': 'worktree',
  '--base': 'base',
  '--kind': 'kind',
  '--item': 'item',
};
const SWITCHES = {
  '--metrics': 'metrics',
  '--build': 'build',
  '--allow-removed-tests': 'allowRemovedTests',
  '--force': 'force',
  '--heavy-to-ci': 'heavyToCi',
};

export function parseArgs(argv) {
  const options = { base: DEFAULT_BASE, metrics: false, build: false, allowRemovedTests: false, force: false, heavyToCi: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (SWITCHES[arg]) options[SWITCHES[arg]] = true;
    else if (FLAGS[arg] && i + 1 < argv.length) options[FLAGS[arg]] = argv[++i];
    else return { error: `unknown or incomplete argument: ${arg}` };
  }
  for (const flag of ['--run-dir', '--issues', '--issue', '--worktree']) {
    if (!options[FLAGS[flag]]) return { error: `${flag} is required` };
  }
  const item = itemOption(options);
  if ('error' in item) return { error: item.error };
  options.item = item.item;
  return { options };
}

/**
 * @param {string[]} argv
 * @param {{
 *   run?: typeof defaultRun,
 *   findTestsNaming?: typeof findTestsNaming,
 *   estimateRelatedTests?: typeof estimateRelatedTests,
 *   acquireHeavyLock?: (timeoutMs: number) => { acquired: boolean, waitedMs: number, heldBy: string | null, unknown?: { point: string, path: string, code: string }, release: () => void },
 *   now?: () => Date,
 *   home?: string,
 *   log?: (line: string) => void,
 *   error?: (line: string) => void,
 *   waitHeavy?: (timeoutMs: number) => { state?: string, timedOut?: boolean } | void,   before each vitest / next build step runs (#4631); only an entry gives the real one. stepWaitHeld judges the answer (#4934)
 *   expectHead?: string,      the HEAD the caller decided on: another one is not checked, nothing is recorded, exit 1
 *   holdAllHeavy?: boolean,   after the first hold no heavy step and no build step runs, all for that one cause
 *   budget?: object,          what the waits are taken from. Given, or with holdAllHeavy, the caller has a budget (budgetedPrecheckDeps): all it gives is then required — one missing is exit 1, nothing run or recorded
 *   onHeld?: (cause: import('./resource-budget.mjs').HoldCause) => void,   the first hold's cause, once
 *   lockNarrowTests?: boolean, a narrow `related` / `tests` step takes cpu.heavy too, --heavy-to-ci or not (merge-pr, merge-train; #4934)
 *   table?: boolean,          false: the table contract is not read and no seal is touched (merge-train, #4664)
 * }} [deps]
 * @returns {number} exit code
 */
export function main(argv, deps = {}) {
  const { run = defaultRun, now = () => new Date() } = deps;
  const findNaming = deps.findTestsNaming ?? findTestsNaming;
  const estimateRelated = deps.estimateRelatedTests ?? estimateRelatedTests;
  const log = deps.log ?? ((line) => console.log(line));
  const error = deps.error ?? ((line) => console.error(line));

  const parsed = parseArgs(argv);
  if (parsed.error) {
    error(`${parsed.error}\n${USAGE}`);
    return 2;
  }
  const o = parsed.options;
  const issue = Number(o.issue);
  const item = o.item;
  const name = `#${issue}${item ? `/${item}` : ''}`;

  // A caller with a budget gives all of budgetedPrecheckDeps: without one of them the precheck would wait, lock or judge as if there were none.
  const wired = {
    budget: typeof deps.budget?.open === 'function',
    holdAllHeavy: deps.holdAllHeavy === true,
    expectHead: typeof deps.expectHead === 'string',
    onHeld: typeof deps.onHeld === 'function',
    waitHeavy: typeof deps.waitHeavy === 'function',
    acquireHeavyLock: typeof deps.acquireHeavyLock === 'function',
    lockNarrowTests: deps.lockNarrowTests === true,
  };
  const unwired = Object.keys(wired).filter((key) => !wired[key]);
  // Without a budget merge-pr and merge-train give expectHead, onHeld and lockNarrowTests too: only these two tell, given with whatever value.
  if ((deps.budget !== undefined || deps.holdAllHeavy !== undefined) && unwired.length > 0) {
    error(`precheck ${name}: the caller has a budget and did not give ${unwired.join(', ')} — not started, nothing recorded`);
    return 1;
  }

  try {
    const head = git(run, o.worktree, ['rev-parse', 'HEAD']).trim();
    const short = head.slice(0, 7);
    if (deps.expectHead !== undefined && head !== deps.expectHead) {
      error(`precheck ${name}: HEAD is ${short}, not ${deps.expectHead.slice(0, 7)} the caller decided on — not started, nothing recorded`);
      return 1;
    }
    const dirty = dirtyPaths(run, o.worktree);
    if (dirty.length > 0) {
      error(`precheck ${name}: uncommitted changes in ${o.worktree} — the result would not belong to ${short}:\n  ${dirty.join('\n  ')}`);
      return 2;
    }

    // The table contract (#4664 PR-2b α, r6.5 §1-3): its input read once, here (I7), and the seal as
    // it is before this precheck writes it (the reuse below reads that one).
    const tableOn = deps.table !== false;
    const tableInput = tableOn ? readTableInput({ run, worktree: o.worktree, base: o.base, head, issue, item }) : null;
    const sealFile = tableOn ? sealPath(o.runDir, { issue, item, head }) : null;
    const sealBefore = tableOn ? readSeal(sealFile) : null;
    const sealed = tableOn ? sealFor({ issue, item, head, baseRef: o.base, input: tableInput }) : null;
    const sealHolds = !tableOn || sealAllows(sealed, sealBefore);

    const range = `${o.base}...HEAD`;
    const changed = lines(git(run, o.worktree, ['diff', '--name-only', '--no-renames', '--diff-filter=ACMR', range]));
    const deleted = lines(git(run, o.worktree, ['diff', '--name-only', '--no-renames', '--diff-filter=D', range]));
    const plan = planSteps(
      { changed, deleted },
      {
        base: o.base,
        kind: o.kind,
        metrics: o.metrics,
        build: o.build,
        namingTests: findNaming(o.worktree, [...changed, ...deleted]),
        relatedTests: estimateRelated(o.worktree, changed.filter((file) => RELATED_SOURCE.test(file))),
      }
    );
    const steps = [...STEPS, ...OPTIONAL_STEPS.filter((step) => plan[step])];
    const hasWork = (step) => plan[step].command !== null || step === 'removed-tests';
    const toRun = steps.filter(hasWork);
    const opts = optionsToken(o);

    const { records } = readRecords(o.runDir, o.issues);
    const home = deps.home ?? os.homedir();
    const where = { runDir: o.runDir, worktree: o.worktree, home };
    const acquireHeavyLock =
      deps.acquireHeavyLock ?? ((timeoutMs) => acquireMachineLockSync(HEAVY_MUTEX, { root: machineLockRoot(home), timeoutMs }));
    // The work HEAD under this one: a precheck of a refreshed HEAD stands for the
    // published HEAD, not for the worker's checks (run-log.mjs WORK_STAGES).
    const workHead = workHeadOf(run, o.worktree, head, { records, issue, item });
    if (!o.force) {
      // precheck.mjs's own latest record of this HEAD, never a line added by hand (#4614 run-log.mjs precheckFor).
      // precheck-reader: R1
      const previous = precheckFor(records, { issue, item, role: 'gate', head });
      if (previous && previous.result === 'ok') {
        const done = parseNote(previous.note);
        // A step left to CI counts as done only for another --heavy-to-ci precheck (#4265).
        const missing = toRun.filter((step) => done[step] !== 'ok' && !(o.heavyToCi && plan[step].wide && done[step] === TO_CI));
        // The fingerprint (`,tin:`) is the seal's to hold (sealHolds); the other options are the token's.
        const sameOptions = (previous.note ?? '').split(/\s+/).map((token) => token.replace(/,tin:[0-9a-f]+$/, '')).includes(opts);
        // The result holds for the environment it was taken in (#3883 N9); one from before env= is reused with a warning.
        const env = verifyEnvState(previous, where);
        // And for the work HEAD it named: one an earlier rule chose (#4076: W under a merge whose
        // own change could not be judged) is written again, or `status` keeps reading it.
        const recordedWorkHead = previous.workHead ?? previous.head;
        const sameWorkHead = recordedWorkHead === workHead;
        if (missing.length === 0 && sameOptions && sameWorkHead && env.state !== 'changed' && env.state !== 'missing' && sealHolds) {
          if (env.state === 'unrecorded') log(`  warning: precheck at ${short}: ${env.detail}`);
          log(`precheck ${name} reused: ok at ${short} (${previous.at}) — pass --force to run again`);
          return 0;
        }
        const why = !sameOptions
          ? 'was taken with other options'
          : missing.length > 0
            ? `did not run ${missing.join(', ')}`
            : !sameWorkHead
              ? `named the work HEAD ${recordedWorkHead.slice(0, 7)}, now ${workHead.slice(0, 7)}`
              : !sealHolds
                ? `is not covered by the table seal (${sealBefore.state === 'absent' ? 'none' : sealBefore.state === 'read' ? 'another one' : 'unreadable'} at ${path.basename(sealFile)})`
                : `was taken in another environment (${env.state} — ${env.detail})`;
        log(`precheck ${name}: the ok record at ${short} ${why} — running`);
      }
    }
    // A pass taken in another environment than this one is not reused (#3883 N3); one from before env= is, with a warning.
    const verifyRecord = findLatest(records, { issue, item, stage: 'verify', head });
    let verified = passedGates(verifyRecord);
    if (verified.length > 0) {
      const env = verifyEnvState(verifyRecord, where);
      if (env.state === 'unrecorded') log(`  warning: verify at ${short}: ${env.detail}`);
      else if (env.state !== 'same') {
        log(`  verify at ${short} not reused: environment ${env.state} — ${env.detail}`);
        verified = [];
      }
    }

    const { file: logFile, attempt } = allocateLog(o.runDir, 'precheck', `${workItemName(issue, item)}-${short}`);
    fs.writeFileSync(logFile, `precheck ${name} ${head} base=${o.base}\n`);
    // The seal before every other step (r6.5 §1-3): what the table's stage decided, whatever they do.
    const tableSeal = tableOn ? applySeal({ file: sealFile, sealed, input: tableInput }) : { step: null, tin: null, lines: [] };
    if (tableSeal.step !== null) {
      const notes = readTableNotes({ run, worktree: o.worktree, facts: tableInput.facts, judged: sealed.judged });
      const noteLines = notes.map((tableNote) => [`${tableNote.code}: ${tableNote.state}`, ...tableNote.details.map((detail) => `  ${detail}`)].join('\n'));
      fs.appendFileSync(logFile, `\n## table (${tableSeal.step})\n${tableSeal.lines.join('\n')}\n${noteLines.length > 0 ? `\n## table notes (the table check; not the verdict)\n${noteLines.join('\n')}\n` : ''}`);
    }
    const started = now();
    // The inputs the checks ran on, kept under this precheck's key next to its log (#3883 N9).
    const key = executionKey({ issues: o.issues, issue, item, taskId: `precheck-${short}`, attempt });
    const envStart = takeManifest({ worktree: o.worktree, home });
    const results = {};
    // The waits and the execution, apart (#3884): `durationSec` is the whole precheck.
    let mutexMs = 0;
    let runMs = 0;
    // Set once a heavy step waited out the budget: the steps after it do not wait again.
    let heldBy = null;
    // The first hold's cause (#4934 S1b): what the caller, the note and the last lines name, whatever is held after it.
    let firstHold = null;
    const holdAll = deps.holdAllHeavy === true;
    const nameHold = (cause, words) => {
      if (firstHold === null) {
        firstHold = cause;
        deps.onHeld?.(cause);
      }
      heldBy = holdAll ? `${holdFields(firstHold)}; not a test failure` : words;
    };
    // The same for the wait for the machine's other heavy runs (#4934): no step it stands before runs.
    let othersRan = false;
    const hold = (step) => {
      results[step] = HELD;
      fs.appendFileSync(logFile, `\n## ${step}: not run — ${heldBy}\n`);
      log(`  ${step} ${HELD} (not run: ${heldBy})`);
    };
    // A wait is long enough for the worktree to move on (#4934): what runs after it would be another
    // HEAD's. merge-pr looks again after its own wait; this is for the ones here, so that the step does not
    // run. What keeps a moved HEAD out of the record is recordResult: its own look, and the flag these raise.
    const seenHead = headFlag(head);
    const lookAtHead = () => seenHead(() => git(run, o.worktree, ['rev-parse', 'HEAD']));
    const stopMoved = (why) => {
      const line = `${why} during the precheck — stopped, nothing recorded; run the precheck again`;
      fs.appendFileSync(logFile, `\n## ${line}\n`);
      error(`precheck ${name}: ${line}`);
      return 1;
    };
    // The contract at hand is another work item's (#4974): no step here can make this precheck pass, so none
    // is started and none gets a word. The line keeps its options: merge-pr takes them from it.
    const otherItem = tableSeal.step === 'fail' ? (sealed.judged?.reasons ?? []).find((tableReason) => tableReason.code === 'other-item') : undefined;
    if (otherItem) {
      const line = `stopped before the other steps, none was run: ${otherItem.code}: ${otherItem.message}`;
      fs.appendFileSync(logFile, `\n## ${line}\n`);
      log(`  ${line}`);
    }
    const stepsHere = otherItem ? [] : steps;
    for (const step of stepsHere) {
      const { command, env: stepEnv, reason, wide } = plan[step];
      // A narrow `related`, and a narrow `tests` under --heavy-to-ci, take the lock only for the caller
      // that says so (#4934): the wait alone leaves a verify room to start its vitest right after it.
      const heavy =
        deps.lockNarrowTests === true ? step === 'related' || step === 'tests' : plan[step].heavy && (wide || !o.heavyToCi);
      if (step === 'removed-tests') {
        const removed = countRemovedTests(git(run, o.worktree, ['diff', '--unified=0', '--no-color', range, '--', 'tests']));
        fs.appendFileSync(logFile, `\n## removed-tests (${removed.length})\n${removed.join('\n')}\n`);
        results[step] = removed.length === 0 || o.allowRemovedTests ? 'ok' : 'fail';
        log(`  ${step} ${results[step]} (${removed.length} removed${removed.length > 0 && o.allowRemovedTests ? ', allowed' : ''})`);
        continue;
      }
      if (command === null) {
        results[step] = 'skip';
        log(`  ${step} skip (${reason})`);
        continue;
      }
      const gate = (COVERED_BY_GATE[step] ?? []).find((id) => verified.includes(id));
      if (gate) {
        results[step] = 'ok';
        log(`  ${step} ok (verify passed ${gate} at ${short})`);
        continue;
      }
      const [cmd, args] = command;
      // A heavy test step waits for cpu.heavy (#3884 H-10). A lock that stays held for the
      // whole budget leaves the step unrun (N1): running it beside the holder is the
      // load-flipped verdict the lock exists to prevent, and failing it would record
      // a resource conflict as a test failure.
      // --heavy-to-ci (#4265): the PR's CI on this HEAD runs a wide step; merge-pr waits for that CI.
      // Not after a hold with a budget (#4934 S1b): nothing is pushed then, so no CI runs it.
      if (wide && o.heavyToCi && !(holdAll && heldBy !== null)) {
        results[step] = TO_CI;
        fs.appendFileSync(logFile, `\n## ${step}: not run — left to the PR's CI (--heavy-to-ci; ${HEAVY_MUTEX} not taken)\n`);
        log(`  ${step} ${TO_CI} (not run: left to the PR's CI, ${HEAVY_MUTEX} not taken)`);
        continue;
      }
      if (heldBy !== null && (heavy || (othersRan && startsHeavyRun(command)) || (holdAll && (startsHeavyRun(command) || BUILD_STEPS.includes(step))))) {
        hold(step);
        continue;
      }
      // No other heavy run on the machine before each one this precheck starts (#4631): before every
      // vitest / next build step, not only the first — between two steps this precheck runs nothing
      // counted, and another precheck's vitest that started in that gap is waited for here. Not a lock
      // and not counted in mutexSec / runSec (only in durationSec): the split stays the lock's and the steps'.
      if (startsHeavyRun(command) && deps.waitHeavy) {
        const ask = () => deps.waitHeavy(HEAVY_LOCK_TIMEOUT_SEC * 1000);
        const waited = deps.budget !== undefined ? askWait(deps.budget, ask) : ask();
        if (stepWaitHeld(waited)) {
          othersRan = true;
          const cause = waitHold('step-ps', waited, step);
          nameHold(
            cause,
            cause.reason === 'deadline'
              ? `other heavy runs on the machine did not end within ${HEAVY_LOCK_TIMEOUT_SEC}s`
              : `the machine's heavy runs could not be read: point=${cause.point} errno=${cause.errno}`
          );
          hold(step);
          continue;
        }
        const moved = lookAtHead();
        if (moved !== null) return stopMoved(moved);
      }
      const lock = heavy ? acquireHeavyLock(HEAVY_LOCK_TIMEOUT_SEC * 1000) : null;
      let waitNote = '';
      if (heavy) {
        const lockMs = lock?.waitedMs ?? 0;
        mutexMs += lockMs;
        // No answer is not a lock either (#4934 S1b): a step that needs it runs with the handle of a taken one only.
        if (lock?.acquired !== true) {
          nameHold(acquireHold(step, lock), notTakenWords(lock, lockMs));
          hold(step);
          continue;
        }
        waitNote = `, waited ${HEAVY_MUTEX} ${(lockMs / 1000).toFixed(1)}s`;
      }
      const t0 = Date.now();
      let out;
      try {
        const moved = heavy ? lookAtHead() : null;
        if (moved !== null) return stopMoved(moved);
        out = run(cmd, args, { cwd: o.worktree, ...(stepEnv ? { env: stepEnv } : {}) });
      } finally {
        lock?.release();
      }
      const stepMs = Date.now() - t0;
      runMs += stepMs;
      fs.appendFileSync(logFile, `\n## ${step}: ${cmd} ${args.join(' ')} -> exit ${out.status}\n${out.stdout}${out.stderr}`);
      results[step] = out.status === 0 ? 'ok' : 'fail';
      log(`  ${step} ${results[step]} (exit ${out.status}, ${(stepMs / 1000).toFixed(1)}s${waitNote})`);
    }

    // The last step may have run on another HEAD that is gone by the time of the record. Only the flag is
    // raised: a failed or held precheck is recorded as ever.
    lookAtHead();
    const envEnd = takeManifest({ worktree: o.worktree, home });
    const envMoved = diffManifest(envStart, envEnd);
    const envFile = `${logFile.replace(/\.log$/, '')}.env.json`;
    fs.writeFileSync(
      envFile,
      `${JSON.stringify({ key, start: envStart, verify: envStart, end: envEnd, changed: { duringTask: [], duringVerify: envMoved } }, null, 2)}\n`
    );
    // Inputs that changed while the checks ran: the result belongs to neither environment.
    if (envMoved.length > 0) log(`  the inputs changed during the precheck (${envMoved.join(',')}; see ${path.basename(envFile)}) — fail`);
    // A failed step is a verdict whatever else was held; a held step with no failure is none (#3884 N1).
    if (tableSeal.step !== null) {
      results.table = tableSeal.step;
      log(`  table ${tableSeal.step} (${tableSeal.lines[0]})`);
    }
    const planned = stepsHere.map((step) => ({ step, runs: hasWork(step), wide: plan[step].wide === true }));
    if (tableSeal.step !== null) planned.push({ step: 'table', runs: true, wide: false });
    const result = resultOfSteps({ planned, results, heavyToCi: o.heavyToCi, envChanged: envMoved.length > 0 });
    const envNote = `key=${key} env=${manifestHash(envEnd)}${envMoved.length > 0 ? ` env-changed-during-precheck=${envMoved.join(',')}` : ''}`;
    const note = `${planned.map(({ step }) => `${step}=${results[step]}`).join(' ')} ${opts}${tableSeal.tin ? `,tin:${tableSeal.tin}` : ''} ${envNote}${holdAll && firstHold !== null ? ` ${holdFields(firstHold)}` : ''}`;
    const durationSec = Math.round((now().getTime() - started.getTime()) / 1000);
    const recorded = recordResult(
      { run, worktree: o.worktree, runDir: o.runDir, issues: o.issues, seenHead },
      {
        issue,
        item,
        stage: 'precheck',
        result,
        head,
        workHead,
        durationSec,
        mutexSec: Math.round(mutexMs / 1000),
        runSec: Math.round(runMs / 1000),
        note,
        key,
      },
      now()
    );
    if ('refused' in recorded) return stopMoved(recorded.refused);
    log(`precheck ${name} ${short} ${result}: ${note}`);
    if (result === 'skip') {
      log(`  undecided: ${holdFields(firstHold)} — not a test failure; run the precheck again (exit ${EXIT_HELD})`);
    } else if (firstHold !== null) {
      // A failure is the verdict (#3884 N1); what was not run beside it is still named.
      log(`  also not run: ${holdFields(firstHold)}`);
    }
    log(`recorded -> ${recorded.file} (log: ${logFile})`);
    return result === 'ok' ? 0 : result === 'skip' ? EXIT_HELD : 1;
  } catch (err) {
    error(err instanceof Error ? err.message : String(err));
    return 1;
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) process.exit(main(process.argv.slice(2), { waitHeavy: heavyWaiter({ label: 'precheck', precheckPeers: false }) }));
