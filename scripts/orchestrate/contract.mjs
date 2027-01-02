#!/usr/bin/env node
/**
 * Generate a `/orchestrate` task contract from a per-Issue config (Issue #3477).
 *
 * The 2026-10-06〜07 runs rebuilt this generator in the session scratchpad every
 * time, and the fixes made during a run (contract key separate from the Issue
 * number, the CHANGELOG section override, `requireCommit: true`) were lost with
 * it. The worker-facing rules live in `templates/` — this directory owns them,
 * and `.claude/commands/orchestrate.md` 2-4-1 / 2-4-2 only point here.
 *
 * `generate --worktree` also writes `contract: pins: #<N>:` lines on stderr after the contract and sidecar are
 * written (tests that pin files the scope changes, never a stop); see docs/orchestrate/contract.md「2-4 変えるファイルを固定している試験の知らせ（contract: pins:）」.
 *
 * Config: one YAML or JSON file per Issue.
 *
 *   issue: 3477              # required
 *   key: "3477-opus"         # contract file name issue-<key>.yaml (default: the Issue number)
 *   item: d2                 # the 2nd+ PR (work item) of the Issue only (docs/orchestrate/run-log.md 1-5); with it the goal
 *                            # tells the worker to fold into develop's changelog.d/<issue>.md (a key suffix alone does not)
 *   title: "<Issue title>"   # required
 *   kind: feature            # feature | bug | refactor | docs
 *   agent: claude            # claude | command-code | opencode-v2 (antigravity was replaced by command-code, #4238)
 *   model: opus              # opus | sonnet ("-" / omitted for command-code / opencode-v2)
 *   gates: [lint, typecheck, unit-related]   # omitted: the kind's default, with build-server when the scope reaches the server build and --worktree's verify.yaml declares it
 *   scope: ["scripts/orchestrate/**"]   # changelog.d/<issue>.md is added for you
 *   decisions: ["…"]         # answers to the Issue's open questions
 *   changelog: { section: Added, bump: minor }   # section overrides the kind default
 *   commit: { type: feat, scope: orchestrate }
 *   issueBody: "…"           # or issueBodyFile: <path relative to the config>
 *   isolatedLiveCheck: [server, tmux]   # allow an isolated live check (orchestrate.md 2-5 / 2-6)
 *   refactor: { mergesCopies: true }    # kind: refactor only, and required there (orchestrate.md 2-4-3)
 *   routes:                  # optional: the route × interrupt table (orchestrate.md 2-4, #3884)
 *     order: ["…"]           # the interrupt order the change must keep (await points, record → compare)
 *     exclude: { columns: { push: "<reason>" }, rows: { legacy: "<reason>" } }
 *     cells: [{ row: disable, column: poller, tests: ["tests/unit/…test.ts"] },
 *             { row: disable, column: hook, excluded: "<reason>" }]
 *     extraColumns: [tile]   # routes beyond ROUTE_COLUMNS (extraRows likewise)
 *
 * The checks below hold the OUTPUT contract to the limits of the canonical
 * parser (src/lib/tasks/contract-parser.ts `parseTaskContract`), so a config
 * that generates is a contract `send --contract` accepts. A .mjs cannot import
 * the TS parser at run time; the test compares the two verdicts instead.
 *
 * Usage:
 *   node scripts/orchestrate/contract.mjs generate --config <file> [--worktree <dir>] [--out <file>] [--stdout] [--force]
 *     [--replace-sidecar]    # with --worktree: write over / remove the table sidecar of another item (#5076)
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { SECTION_ORDER } from '../changelog-fragments.mjs';
import { ITEM_PATTERN } from './execution-key.mjs';
import { classifyChanges } from '../run-related-unit-tests.mjs';
import { DONE_LINE_VERDICT, doneLineForm, judgeUnitReasonBody, staleCheckoutWarning } from './wait-verify.mjs';
import { MAX_BRACE_EXPANSIONS, expandBraces, hasBalancedBraces, matchesPath, segmentMatches } from './glob-path.mjs';
import { AREA_PATHS, RISK_AREAS, areasOf, removeSidecar, requireReason, sidecarPath, writeSidecar } from './table-contract.mjs';
import { sidecarShapeProblem } from './table-judge.mjs';
import { SIDECAR_SHAPE, checkShape } from './table-shape.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const TEMPLATE_DIR = path.join(HERE, 'templates');
export const GOAL_TEMPLATE = path.join(TEMPLATE_DIR, 'goal.md');
export const FRAGMENT_RULES_TEMPLATE = path.join(TEMPLATE_DIR, 'fragment-rules.md');
export const REFACTOR_RULES_TEMPLATE = path.join(TEMPLATE_DIR, 'refactor-rules.md');

// Same bounds as src/lib/tasks/contract-parser.ts (and GATE_ID_PATTERN of verify-config.ts).
export const MAX_GOAL_LENGTH = 8000;
export const MAX_TITLE_LENGTH = 200;
export const MAX_PATTERN_LENGTH = 200;
export const MAX_SCOPE_PATTERNS = 200;
export const MAX_GATE_IDS = 32;
export const GATE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;
export const ORCHESTRATE_PATH = path.resolve(HERE, '../../.claude/commands/orchestrate.md');
/** isolatedLiveCheck kind → the orchestrate.md section whose rules the goal carries. */
const ISOLATION_SECTIONS = { tmux: '2-5', server: '2-6' };
export const REPO_URL = 'https://github.com/Kewton/CommandMate';
export const SHARED_FILES = ['CHANGELOG.md', 'docs/module-reference.md'];
export const DEFAULT_GATES = ['lint', 'typecheck', 'unit-related'];
/**
 * Who runs a generated contract's gates (#4653): always the sender — the
 * orchestrator runs `wait --verify` after the return, and the goal forbids the
 * worker the heavy commands below. Written into the contract so the product's
 * preamble says the same (`verify.runBy`, docs/design/task-contract.md §2).
 */
export const CONTRACT_RUN_BY = 'sender';
/**
 * The commands goal.md step 4 tells a worker not to run (#4653) — the one source;
 * the template is filled from it (`{{FULL_SUITE_COMMAND}}` is the first, the rest
 * go to `{{ALSO_FORBIDDEN_COMMANDS}}`) instead of spelling them out. The coherence
 * test reads it to check that no preamble row asks one of them to succeed.
 * An entry forbids the command itself and the command followed by a space and more
 * (`npx vitest run tests/unit/x.test.ts` is not forbidden by the second entry).
 * run-related-unit-tests.mjs is listed by its two running forms, not by its name:
 * `--list-selfcheck` runs no test and is the first self-check command below (#4868).
 */
export const WORKER_FORBIDDEN_COMMANDS = Object.freeze([
  'npm run test:unit',
  'npx vitest run tests/unit',
  'node scripts/run-related-unit-tests.mjs --base',
  'node scripts/run-related-unit-tests.mjs --write-baseline',
]);
/**
 * The commands goal.md step 4 tells a worker to use for its self-check (#4653) — the
 * one source; filled into `{{SELF_CHECK_COMMANDS}}`. Several of them (lint,
 * typecheck) are also gates the sender runs, which is why the product's sender row
 * says 「ゲートとしてはあなたは実行しない」 and not a bare "do not run these"; the
 * coherence test reads this list to check that.
 * The first one takes its files from `--list-selfcheck` (#4868), not from the worker's
 * judgement. The list goes through a file, and vitest starts only when the tool ended
 * with 0 and the list has its last line: an exit code alone can be 0 for a list cut short.
 */
export const WORKER_SELF_CHECK_COMMANDS = Object.freeze([
  'L=$(mktemp) && node scripts/run-related-unit-tests.mjs --list-selfcheck --base origin/develop > "$L" && [ "$(tail -n 1 "$L")" = tests/unit/docs ] && xargs npx vitest run < "$L"',
  'npm run lint',
  'npx tsc --noEmit',
]);
/** 2-4-3: a refactor is judged by lint / typecheck locally; the full suite runs in the PR's CI. */
export const REFACTOR_DEFAULT_GATES = ['lint', 'typecheck'];
/**
 * `typecheck` reads tsconfig.json only, whose `lib` is wider than the server build's
 * (#4135: `isWellFormed` passed it and failed CI's Build). Measured 3.3-3.7s against
 * typecheck's 24s at load 30-41, so it goes into the default instead of a new gate.
 */
export const SERVER_BUILD_GATE = 'build-server';
/**
 * Issue #4527: a worktree whose verify.yaml declares `lint-sh` gets it in every
 * contract generated for it. #4433's contract wrote `gates: [lint, typecheck,
 * build-server, unit-related]`, verify run 3534 passed every gate it declared,
 * and the same commit still failed the precheck and CI's shellcheck (SC1003 at
 * scripts/uat/run-server.sh:126) — a written-out list runs exactly as written.
 */
export const LINT_SH_GATE = 'lint-sh';
export const UNIT_RELATED_GATE = {
  id: 'unit-related',
  command: 'node scripts/run-related-unit-tests.mjs --base origin/develop',
  timeoutSec: 5400,
  mutex: 'cpu.heavy',
};
/** Why a contract selects the full `unit` gate (Issue #4875; docs/orchestrate/ci-merge.md 6-1-1). */
export const UNIT_REASON_KINDS = Object.freeze(['setup', 'rename', 'shared-meaning']);
const UNIT_REASON_REQUIRED_PROBLEM =
  'unitReason: gates includes "unit" needs unitReason { kind: setup | rename | shared-meaning, why: "<1 文>" } — 全体の unit は手元で 50〜90 分超（ci-merge.md 6-1-1）。既定は unit-related、全体は CI の Unit Tests が見る';

/**
 * The routes table (#3884): columns are the paths that read or publish a shared
 * state, rows the interrupts a change has to survive. Every cell is either tied
 * to a test or excluded with a reason — a table that only exists passes nothing.
 */
export const ROUTE_COLUMNS = {
  poller: 'poller',
  hook: 'hook',
  'prompt-response': 'prompt-response',
  'current-output': 'current-output',
  ws: 'WS',
  push: 'push',
  wait: 'wait',
  observe: '観測',
  pc: 'PC',
  mobile: 'スマホ／タイル',
};
export const ROUTE_ROWS = {
  disable: '無効化',
  'manual-answer': '手動回答',
  'interval-change': '区間変更',
  'generation-change': '世代変更',
  missing: '欠落',
  legacy: '旧形式',
};
const ROUTE_TOKEN = /^[a-z0-9][a-z0-9-]{0,31}$/;
/** A test a cell is tied to: a test file under tests/, optionally `<file> > <test name>`. */
const ROUTE_TEST = /^tests\/[^\s]+\.(?:test|spec)\.[cm]?[jt]sx?(?: > .+)?$/;

/**
 * Files a scope pattern drags in (#4015). A test pins a list that the change
 * itself moves, so a worker who stayed inside the scope still fails the gate.
 * `when` sees the scope the config wrote; the fragment is added separately.
 */
const SCOPE_COMPANIONS = [
  {
    // tests/unit/lib/slash-command-description-override.test.ts pins the leaves a split description produces (#3998).
    pattern: 'tests/unit/lib/slash-command-description-override.test.ts',
    when: (scope) => scope.includes('src/config/slash-commands-catalog.json'),
  },
  {
    // tests/unit/skills/sync-map.test.ts pins the sha256 of every file of a mapped package (#4106).
    pattern: '.claude/skills/sync-map.json',
    when: (scope) => scope.some((pattern) => pattern === '.claude/skills' || pattern.startsWith('.claude/skills/')),
  },
  {
    // The CLI's copy of an API response lives in src/cli/types/ (#4132: api-responses.ts fell outside the scope, #4148).
    pattern: 'src/cli/types/**',
    when: (scope) => changesCliResponses(scope),
  },
];

const API_ROOT = ['src', 'app', 'api'];
const CLI_ROOT = ['src', 'cli'];
const CLI_TYPES_ROOT = [...CLI_ROOT, 'types'];
const GLOBSTAR = /^\*{2,}$/;

/**
 * A pattern's brace alternatives as path segments, read as the scope gate reads them
 * (src/lib/verification/scope-gate-glob.ts): a trailing slash says nothing. Null past the brace limit.
 */
function scopeAlternatives(pattern) {
  const alternatives = hasBalancedBraces(pattern) ? expandBraces(pattern) : [pattern];
  return alternatives && alternatives.map((alternative) => alternative.replace(/\/+$/, '').split('/'));
}

/**
 * Where a pattern can stand once `directory` is consumed. `**` crosses zero or more segments,
 * `*` and `?` stay in one, and an index past the end means the pattern matched a directory
 * above or at `directory`, which also admits everything beneath it.
 */
function positionsAfter(segments, directory) {
  const withSkips = (positions) => {
    const reached = new Set(positions);
    for (const at of reached) if (GLOBSTAR.test(segments[at] ?? '')) reached.add(at + 1);
    return reached;
  };
  let reached = withSkips([0]);
  for (const name of directory) {
    const next = [];
    for (const at of reached) {
      if (at === segments.length || GLOBSTAR.test(segments[at])) next.push(at);
      else if (segmentMatches(segments[at], name)) next.push(at + 1);
    }
    reached = withSkips(next);
  }
  return [...reached];
}

/**
 * Whether every path under src/cli/types/ is admitted, the files directly in it included: only `**`
 * follows, or one last `*` (which also admits what is beneath a directory it matches).
 * `src/cli/types/*\/**` does not hold it: a `**` after a `*` needs a segment of its own.
 */
function holdsCliTypes(segments) {
  return positionsAfter(segments, CLI_TYPES_ROOT).some((at) => {
    const rest = segments.slice(at);
    return rest.every((segment) => GLOBSTAR.test(segment)) || (rest.length === 1 && rest[0] === '*');
  });
}

/**
 * Whether the last segment can name code (every file under src/app/api and src/cli is `.ts`). As in
 * {@link fullUnitPattern}, one without a dot stands for a directory; `*.md` and `*.tsx` are other files.
 */
function canNameTsCode(segments) {
  const last = segments.at(-1);
  if (!last.includes('.')) return true;
  for (let back = 1; back <= '.ts'.length; back++) {
    const char = last.at(-back);
    if (char === undefined) return false;
    if (char === '*') return true;
    if (char !== '?' && char !== '.ts'.at(-back)) return false;
  }
  return true;
}

/** Whether some code under src/app/api, or under src/cli outside src/cli/types, is admitted. */
function reachesCliResponses(segments) {
  if (!canNameTsCode(segments)) return false;
  if (positionsAfter(segments, API_ROOT).length > 0) return true;
  return positionsAfter(segments, CLI_ROOT).some((at) => segments[at] !== 'types');
}

/**
 * Whether a scope changes what the CLI reads from the API and does not already hold src/cli/types/.
 * An intersection in the scope gate's meaning, so `src/app/**\/route.ts` counts and `src/app/**\/page.tsx`
 * does not. A pattern too wide to write out decides nothing here: {@link cliTypesNote} says so.
 */
function changesCliResponses(scope) {
  const alternatives = scope.flatMap((pattern) => scopeAlternatives(pattern) ?? []);
  return !alternatives.some(holdsCliTypes) && alternatives.some(reachesCliResponses);
}

/** What `generate` says about a pattern {@link changesCliResponses} could not judge, or null. */
export function cliTypesNote(config) {
  const alternatives = config.scope.flatMap((pattern) => scopeAlternatives(pattern) ?? []);
  if (alternatives.some(holdsCliTypes)) return null;
  const pattern = config.scope.find((candidate) => scopeAlternatives(candidate) === null);
  if (pattern === undefined) return null;
  return `contract: note: #${config.issue}: scope "${pattern}" has more than ${MAX_BRACE_EXPANSIONS} brace expansions, so whether it reaches an API route or CLI code was not judged and src/cli/types/** was not added — write it in the scope if it does (docs/orchestrate/contract.md)`;
}

/** Whether the scope reaches `tests/fixtures/` (the scanning tests have to be told about a new fixture, #4000). */
/** Root files `npm run build:server` compiles or is configured by; everything else it reads is under src/. */
const SERVER_BUILD_ROOT_FILES = ['server.ts', 'tsconfig.server.json', 'tsconfig.base.json'];
/**
 * Whether a scope reaches what `npm run build:server` compiles or is configured by (#4135),
 * in the meaning the scope gate gives a pattern: `src`, `src/` and `src/**` are the same,
 * and `**\/*.ts` or `{src,docs}/**` reach under src/ as well. Judged on the first segment,
 * which is all that tells whether a path under src/ or a root file can match; a pattern too
 * wide to write out counts as reaching it.
 */
export function touchesServerBuild(scope) {
  return scope.some((pattern) => {
    const alternatives = hasBalancedBraces(pattern) ? expandBraces(pattern) : [pattern];
    if (alternatives === null) return true;
    return alternatives.some((alternative) => {
      const [first, ...rest] = alternative.replace(/\/+$/, '').split('/');
      if (first === '**' || segmentMatches(first, 'src')) return true;
      return rest.length === 0 && SERVER_BUILD_ROOT_FILES.some((file) => segmentMatches(first, file));
    });
  });
}

/**
 * The first scope pattern that reaches a file outside src/ and tests/ — one `classifyChanges` in
 * scripts/run-related-unit-tests.mjs marks `full` (#4148). Since #4467 that mark no longer runs the
 * whole unit suite: `unit-related` runs the tests the change reaches plus every repo-reading test
 * (log `mode=related reason=non-source:<file>`), and the whole suite is CI's `Unit Tests`.
 * The scope is what the worker may touch, not what it will, so this says "can": a plan note, not a stop.
 * A glob with no extension stands for code, so `src/**` is related and `src/**\/*.json` is not.
 */
export function fullUnitPattern(scope) {
  for (const pattern of scope) {
    const alternatives = hasBalancedBraces(pattern) ? expandBraces(pattern) : [pattern];
    if (alternatives === null) return pattern;
    for (const alternative of alternatives) {
      const trimmed = alternative.replace(/\/+$/, '');
      const sample = trimmed.replace(/\*+|\?/g, 'x');
      const file = trimmed.split('/').pop().includes('.') ? sample : `${sample}/x.ts`;
      if (classifyChanges([file]).mode === 'full') return pattern;
    }
  }
  return null;
}

/** What `generate` says about {@link fullUnitPattern} for a contract that runs `unit-related`, or null. */
export function fullUnitNote(config) {
  if (!config.gates.includes('unit-related')) return null;
  const pattern = fullUnitPattern(config.scope);
  if (pattern === null) return null;
  return `contract: note: #${config.issue}: scope "${pattern}" reaches files outside src/ and tests/ — unit-related runs the related tests plus the repo-reading tests there (mode=related reason=non-source), not the whole suite; the whole suite is CI's Unit Tests (docs/orchestrate/plan-check.md)`;
}

/**
 * Whether the worktree the contract is for declares a gate. `POST /tasks` answers an unknown
 * gate with 400, so a default is not grown by a gate the worktree cannot resolve; no
 * verify.yaml, or one that cannot be read, declares nothing.
 */
function declaresGate(worktree, id) {
  try {
    const gates = YAML.parse(fs.readFileSync(path.join(worktree, '.commandmate', 'verify.yaml'), 'utf8'))?.gates;
    return Array.isArray(gates) && gates.some((gate) => gate?.id === id);
  } catch {
    return false;
  }
}

const SETUP_PATH_GLOB_CHARS = ['*', '?', '[', ']', '{', '}', '!'];

/** Whether the scope includes one of the paths that makes `kind: setup` mechanical (ci-merge.md 6-1-1). */
function scopeCoversUnitSetup(scope) {
  return scope.some((pattern) => {
    if (pattern === 'tests/setup.ts' || pattern === 'vitest.config.ts' || pattern === 'tests/helpers/**') {
      return true;
    }
    if (!pattern.startsWith('tests/helpers/') || pattern.endsWith('/')) return false;
    const rest = pattern.slice('tests/helpers/'.length);
    if (rest === '') return false;
    return rest
      .split('/')
      .every(
        (segment) =>
          segment !== '' &&
          segment !== '.' &&
          segment !== '..' &&
          !SETUP_PATH_GLOB_CHARS.some((char) => segment.includes(char))
      );
  });
}

export function touchesFixtures(scope) {
  return scope.some((pattern) => pattern === 'tests/fixtures' || pattern.startsWith('tests/fixtures/'));
}

const FIXTURE_RULE =
  '- `tests/fixtures/` の下に足すので、fixture を走査するテスト（件数・許可リスト・判定表を持つもの。`grep -rl "tests/fixtures" tests/unit` で探す）の表・許可リストへの登録も受入基準に入れる。' +
  '走査するテストは scope に入れておく。scope の外にあるなら変えず、「本文に無い指摘」として報告する。';

const KINDS = {
  feature: { label: '機能追加', section: 'Added', type: 'feat' },
  bug: { label: '不具合修正', section: 'Fixed', type: 'fix' },
  refactor: { label: '整理', section: 'Changed', type: 'refactor' },
  docs: { label: 'ドキュメント', section: 'Documentation', type: 'docs' },
};
const AGENTS = ['claude', 'command-code', 'opencode-v2'];
/**
 * Workers that no longer take the easy tier (Issue #4238): the config is refused
 * with the worker that replaced it, so a config written before the switch does
 * not quietly become a contract for a tool the run no longer sends to.
 */
export const REPLACED_AGENTS = { antigravity: 'command-code' };
const MODELS = ['opus', 'sonnet'];
const BUMPS = ['minor', 'major'];

/** The line 2-4-2 requires in every sonnet goal (the escape hatch for the middle tier). */
export const SONNET_RULE =
  'Issue 本文に無い変更が必要に見えたら、そのファイルを変更せず、コミットメッセージ本文に「本文に無い指摘: <file>:<line> <内容>」と書いて報告すること。';

export class ContractConfigError extends Error {
  constructor(problems) {
    super(`contract config is invalid:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    this.name = 'ContractConfigError';
    this.problems = problems;
  }
}

const SECTION_MARK = /^#! (>>>|<<<) ([a-z-]+)$/;
/** fragment-rules.md section only a second work item's goal carries (#4212). */
export const SECOND_WORK_ITEM_SECTION = 'second-work-item';

/**
 * A template with its `#!` note lines removed. Lines between `#! >>> <name>` and
 * `#! <<< <name>` are kept only when `<name>` is in `include`.
 *
 * @param {string} file
 * @param {{ include?: string[] }} [options]
 */
export function readTemplate(file, { include = [] } = {}) {
  let skipping = null;
  const kept = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const mark = line.match(SECTION_MARK);
    if (mark) {
      const [, edge, name] = mark;
      if (edge === '>>>' && skipping === null && !include.includes(name)) skipping = name;
      else if (edge === '<<<' && skipping === name) skipping = null;
      continue;
    }
    if (skipping !== null || line.startsWith('#!')) continue;
    kept.push(line);
  }
  if (skipping !== null) throw new Error(`${file}: "#! >>> ${skipping}" has no "#! <<< ${skipping}"`);
  return kept.join('\n');
}

/**
 * Whether a scope pattern names exactly one file. The scope gate
 * (src/lib/verification/scope-gate.ts `globToRegExp`) lets a pattern that
 * matches a directory match everything beneath it, so `tests/unit` and
 * `tests/unit/` mean `tests/unit/**`. A file is a pattern with no glob
 * character (`*`, `?`, `{`; `[` `]` are literal there) whose last segment has an
 * extension, like `tests/unit/x/a.test.ts`.
 */
export function namesOneFile(pattern) {
  if (/[*?{]/.test(pattern) || pattern.endsWith('/')) return false;
  const last = pattern.split('/').pop() ?? '';
  return /^[^.].*\.[A-Za-z0-9]+$/.test(last);
}

function stringList(value, name, problems) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || item.trim() === '')) {
    problems.push(`${name}: must be a list of non-empty strings`);
    return [];
  }
  return value.map((item) => item.trim());
}

/**
 * A scope pattern with the shell's bracket escapes written out (#4459): `[[]id[]]` → `[id]`.
 * The scope gate (src/lib/verification/scope-gate-glob.ts) reads `[` and `]` as themselves, so the
 * escaped form matches only a path that literally contains `[[]id[]]` — none — and a change inside
 * `src/app/api/worktrees/[id]/` came out as a scope violation (run 3307). The gate is right and is
 * not changed; what goes into the contract is what the gate matches.
 */
export function literalBrackets(pattern) {
  return pattern.replaceAll('[[]', '[').replaceAll('[]]', ']');
}

/**
 * Validate a parsed config and fill in the defaults.
 *
 * @param {Record<string, unknown>} raw
 * @param {{ baseDir?: string, worktree?: string }} [options] `baseDir`: where `issueBodyFile` is resolved from; `worktree`: the `--worktree` of the run
 */
export function normalizeConfig(raw, options = {}) {
  const problems = [];
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ContractConfigError(['the config must be a mapping']);
  }

  const issue = Number(raw.issue);
  if (!Number.isInteger(issue) || issue <= 0) problems.push(`issue: must be a positive integer (got ${raw.issue})`);

  // The contract key names the file; it is NOT the Issue number (a second
  // contract on the same branch is issue-<N>-opus.yaml, its fragment is still <N>).
  const key = raw.key === undefined ? String(issue) : String(raw.key);
  if (!/^[0-9A-Za-z][0-9A-Za-z._-]*$/.test(key)) problems.push(`key: must be a file-name-safe token (got ${raw.key})`);

  // Issue #4212: a second work item of the same Issue (a config with `item`)
  // shares changelog.d/<issue>.md with the first PR, so its goal says to fold
  // into the fragment develop already has (run-log.md 1-5). A key suffix alone
  // does not count: it also restacks a contract of the SAME PR (the -opus
  // upgrade of switching.md, design → implementation, -b), which has no first PR.
  const item = raw.item === undefined ? null : String(raw.item);
  if (item !== null && !ITEM_PATTERN.test(item)) {
    problems.push(`item: the --item name of the run (letters, digits, "-", "_"; at most 32 characters; got ${raw.item})`);
  }
  const secondWorkItem = item !== null;

  const title = typeof raw.title === 'string' ? raw.title.trim() : '';
  if (!title) problems.push('title: required');
  const fullTitle = `Issue #${issue}: ${title}`;
  if (fullTitle.length > MAX_TITLE_LENGTH) {
    problems.push(`title: the contract title "Issue #${issue}: …" is ${fullTitle.length} characters, at most ${MAX_TITLE_LENGTH}`);
  }

  const kindName = raw.kind === undefined ? 'feature' : raw.kind;
  const kind = KINDS[kindName];
  if (!kind) problems.push(`kind: must be one of ${Object.keys(KINDS).join(' / ')} (got ${raw.kind})`);

  const agent = raw.agent === undefined ? 'claude' : raw.agent;
  if (Object.hasOwn(REPLACED_AGENTS, agent)) {
    problems.push(
      `agent: ${agent} was replaced by ${REPLACED_AGENTS[agent]} for the easy tier (#4238); write agent: ${REPLACED_AGENTS[agent]} (no contract generated)`
    );
  } else if (!AGENTS.includes(agent)) problems.push(`agent: must be one of ${AGENTS.join(' / ')} (got ${raw.agent})`);

  let model = raw.model === undefined || raw.model === '-' ? null : raw.model;
  if (agent === 'claude') {
    model = model ?? 'opus';
    if (!MODELS.includes(model)) problems.push(`model: must be one of ${MODELS.join(' / ')} (got ${raw.model})`);
  } else if (model !== null) {
    problems.push(`model: only a claude worker has a model (got ${raw.model} for ${agent})`);
  }

  const defaultGates = kindName === 'refactor' ? REFACTOR_DEFAULT_GATES : DEFAULT_GATES;
  const gates = raw.gates === undefined ? [...defaultGates] : stringList(raw.gates, 'gates', problems);
  // Add-only (#4527): the gates the config wrote keep their order, and a gate the worktree
  // cannot resolve is never added (POST /tasks answers it with 400) — but one verify.yaml
  // declares is never left out of a contract generated for that worktree. Only an explicit
  // `options.worktree` is read here. `writeContract` defaults it to process.cwd(), so the
  // file-writing path does add lint-sh from the cwd's verify.yaml; `--stdout` has no worktree
  // and does not (the difference is pinned in contract-lint-sh-4527.test.ts and written in
  // docs/orchestrate/contract.md 2-4). The runbook always passes `--worktree`.
  // Before the checks below, so the added gate counts toward MAX_GATE_IDS and is validated.
  if (options.worktree !== undefined && !gates.includes(LINT_SH_GATE) && declaresGate(options.worktree, LINT_SH_GATE)) {
    const after = gates.indexOf('lint');
    gates.splice(after === -1 ? gates.length : after + 1, 0, LINT_SH_GATE);
  }
  if (raw.gates !== undefined && gates.length === 0) problems.push('gates: at least one gate is required');
  if (gates.length > MAX_GATE_IDS) problems.push(`gates: at most ${MAX_GATE_IDS} (got ${gates.length})`);
  gates.forEach((id, index) => {
    if (!GATE_ID_PATTERN.test(id)) problems.push(`gates[${index}]: "${id}" must match ${GATE_ID_PATTERN.source}`);
    else if (gates.indexOf(id) !== index) problems.push(`gates[${index}]: duplicate gate id "${id}"`);
  });

  const fragment = `changelog.d/${issue}.md`;
  const scope = stringList(raw.scope, 'scope', problems).map(literalBrackets);
  if (scope.length === 0) problems.push('scope: at least one path is required');
  for (const shared of SHARED_FILES) {
    if (scope.includes(shared)) problems.push(`scope: ${shared} is shared — the worker writes a fragment instead (2-4-1)`);
  }
  const asWritten = [...scope];
  // Only a default grows: a list written out runs as written, and a refactor keeps its two gates (2-4-3).
  if (raw.gates === undefined && kindName !== 'refactor' && touchesServerBuild(asWritten) && declaresGate(options.worktree ?? process.cwd(), SERVER_BUILD_GATE)) {
    gates.splice(gates.indexOf('typecheck') + 1, 0, SERVER_BUILD_GATE);
  }
  for (const companion of SCOPE_COMPANIONS) {
    if (companion.when(asWritten) && !scope.includes(companion.pattern)) scope.push(companion.pattern);
  }
  if (!scope.includes(fragment)) scope.push(fragment);
  if (scope.length > MAX_SCOPE_PATTERNS) problems.push(`scope: at most ${MAX_SCOPE_PATTERNS} patterns (got ${scope.length})`);
  scope.forEach((pattern, index) => {
    const at = `scope[${index}]`;
    if (pattern.length > MAX_PATTERN_LENGTH) problems.push(`${at}: at most ${MAX_PATTERN_LENGTH} characters (got ${pattern.length})`);
    else if (pattern.includes('\0')) problems.push(`${at}: must not contain a NUL byte`);
    else if (pattern.startsWith('/')) problems.push(`${at}: must be relative to the worktree root (got "${pattern}")`);
    else if (pattern.split('/').includes('..')) problems.push(`${at}: must not escape the worktree root with ".." (got "${pattern}")`);
  });

  const rawUnitReason = raw.unitReason;
  let unitReason = null;
  if (rawUnitReason !== undefined && rawUnitReason !== null) {
    if (typeof rawUnitReason !== 'object' || Array.isArray(rawUnitReason)) {
      problems.push('unitReason: must be a mapping { kind, why }');
    } else {
      for (const key of Object.keys(rawUnitReason)) {
        if (!['kind', 'why'].includes(key)) problems.push(`unitReason.${key}: unknown key (kind / why)`);
      }
      const { kind, why } = rawUnitReason;
      const kindLabel =
        typeof kind === 'string' ? kind : kind === null ? 'null' : Array.isArray(kind) ? 'list' : typeof kind;
      if (!UNIT_REASON_KINDS.includes(kind)) {
        problems.push(`unitReason.kind: must be one of ${UNIT_REASON_KINDS.join(' / ')} (got ${kindLabel})`);
      }
      const body = judgeUnitReasonBody(why);
      if (body.lineSeparator !== null) {
        problems.push(
          body.lineSeparator === 'CR/LF'
            ? 'unitReason.why: the reason must be a single line'
            : `unitReason.why: the reason must be a single line (contains ${body.lineSeparator})`
        );
      } else {
        const reason = requireReason(why, 'unitReason.why: the reason must be a non-empty string', problems);
        if (reason !== null && !body.ok) {
          problems.push('unitReason.why: the reason needs body text besides placeholders, parentheses, spaces or references');
        } else if (UNIT_REASON_KINDS.includes(kind) && reason !== null) {
          unitReason = { kind, why: reason };
        }
      }
    }
  }
  const hasUnit = gates.includes('unit');
  if (hasUnit && (rawUnitReason === undefined || rawUnitReason === null)) {
    problems.push(UNIT_REASON_REQUIRED_PROBLEM);
  }
  if (rawUnitReason !== undefined && rawUnitReason !== null && !hasUnit) {
    problems.push(`unitReason: gates must include "unit" (got ${gates.join(', ') || 'none'})`);
  }
  if (
    hasUnit &&
    rawUnitReason !== undefined &&
    rawUnitReason !== null &&
    typeof rawUnitReason === 'object' &&
    !Array.isArray(rawUnitReason) &&
    rawUnitReason.kind === 'setup' &&
    !scopeCoversUnitSetup(scope)
  ) {
    problems.push(
      'unitReason.kind: "setup" needs the scope to include tests/setup.ts, tests/helpers/** or vitest.config.ts (ci-merge.md 6-1-1)'
    );
  }

  // 2-4-3: a refactor must not rewrite tests — only the tests the contract names, for their import lines.
  if (kindName === 'refactor') {
    for (const pattern of scope) {
      // `tests`, `tests/…`, and anything that starts with a wildcard (`**/*.test.ts`) can reach tests/.
      const reachesTests = pattern === 'tests' || pattern.startsWith('tests/') || /^[*?{]/.test(pattern);
      if (reachesTests && !namesOneFile(pattern)) {
        problems.push(`scope: a refactor names test files one by one, not "${pattern}" (2-4-3)`);
      }
    }
  }

  const decisions = stringList(raw.decisions, 'decisions', problems);

  const changelog = raw.changelog ?? {};
  const section = changelog.section ?? kind?.section;
  if (!SECTION_ORDER.includes(section)) {
    problems.push(`changelog.section: must be one of ${SECTION_ORDER.join(' / ')} (got ${changelog.section})`);
  }
  const bump = changelog.bump ?? null;
  if (bump !== null && !BUMPS.includes(bump)) problems.push(`changelog.bump: must be ${BUMPS.join(' / ')} (got ${bump})`);

  const commit = raw.commit ?? {};
  const commitType = commit.type ?? kind?.type;
  const commitScope = commit.scope ?? null;
  if (commitScope !== null && !/^[a-z0-9,-]+$/.test(commitScope)) problems.push(`commit.scope: must match [a-z0-9,-]+ (got ${commitScope})`);

  let issueBody = typeof raw.issueBody === 'string' ? raw.issueBody : null;
  if (raw.issueBodyFile !== undefined) {
    if (issueBody !== null) problems.push('issueBody and issueBodyFile are exclusive');
    const file = path.resolve(options.baseDir ?? process.cwd(), String(raw.issueBodyFile));
    try {
      issueBody = fs.readFileSync(file, 'utf8');
    } catch {
      problems.push(`issueBodyFile: cannot read ${file}`);
    }
  }

  const isolatedLiveCheck = stringList(raw.isolatedLiveCheck, 'isolatedLiveCheck', problems);
  for (const kind of isolatedLiveCheck) {
    if (!(kind in ISOLATION_SECTIONS)) {
      problems.push(`isolatedLiveCheck: must list ${Object.keys(ISOLATION_SECTIONS).join(' / ')} (got ${kind})`);
    }
  }

  // Whether the `git diff --shortstat` rule applies is the step's own call (2-4-3
  // "採用の基準"), so a refactor config has to say it; nothing else may.
  let mergesCopies = null;
  if (kindName === 'refactor') {
    if (typeof raw.refactor?.mergesCopies !== 'boolean') {
      problems.push('refactor.mergesCopies: required for kind refactor — true merges copies (adds the shortstat rule), false splits a long function');
    } else {
      mergesCopies = raw.refactor.mergesCopies;
    }
  } else if (raw.refactor !== undefined) {
    problems.push(`refactor: only for kind refactor (got kind ${kindName})`);
  }

  const routes = raw.routes === undefined ? null : normalizeRoutes(raw.routes, problems);
  const risk = normalizeRisk(raw.risk, raw.table, problems);
  const table = raw.table === undefined ? null : normalizeTable(raw.table, scope, options.worktree, problems);

  if (problems.length > 0) throw new ContractConfigError(problems);
  return {
    issue,
    key,
    item,
    secondWorkItem,
    title,
    kind: kindName,
    kindLabel: kind.label,
    agent,
    model,
    gates,
    scope,
    decisions,
    unitReason,
    section,
    bump,
    commitType,
    commitScope,
    issueBody: issueBody === null ? null : issueBody.trim(),
    isolatedLiveCheck,
    mergesCopies,
    routes,
    risk,
    table,
  };
}

const AREA_IDS = Object.keys(RISK_AREAS);
const TABLE_TEST = /^tests\/[^\s]+\.(?:test|spec)\.[cm]?[jt]sx?$/;
const TABLE_ORACLE = /^tests\/[^\s]+\.oracle\.tsx?$/;
/** Where the table contract is written up for the worker and the reviewer. */
const TABLE_DOC = 'docs/orchestrate/contract.md「表の契約」';

/**
 * `risk` (#4664): the five-area ids the change declares, `[send, …]`, or `{ none: "<reason>" }`
 * for a change that hits an area by accident. Only a config that writes `risk` is checked here.
 *
 * @returns {{ areas: string[] } | { none: string } | null}
 */
function normalizeRisk(value, tableValue, problems) {
  if (value === undefined) {
    if (tableValue !== undefined) problems.push(`table: needs risk: [<area>…] (one of ${AREA_IDS.join(' / ')})`);
    return null;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) problems.push(`risk: at least one area (one of ${AREA_IDS.join(' / ')}), or { none: "<reason>" }`);
    const bad = value.filter((id) => typeof id !== 'string' || !AREA_IDS.includes(id));
    for (const id of bad) problems.push(`risk: "${id}" is not an area (one of ${AREA_IDS.join(' / ')})`);
    if (tableValue === undefined) problems.push(`risk: [${value.join(', ')}] requires table { test, oracle } (${TABLE_DOC})`);
    return { areas: [...new Set(value)] };
  }
  if (value !== null && typeof value === 'object' && Object.keys(value).length === 1 && 'none' in value) {
    const reason = requireReason(value.none, 'risk.none: the reason must be a non-empty string', problems);
    return { none: reason ?? '' };
  }
  problems.push(`risk: must be a list of areas (one of ${AREA_IDS.join(' / ')}) or { none: "<reason>" }`);
  return null;
}

/** Files under `<worktree>/<under>` (fs, without node_modules and .git), repository-relative. */
function filesUnder(worktree, under) {
  const found = [];
  const walk = (rel) => {
    let entries;
    try {
      entries = fs.readdirSync(path.join(worktree, rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      const next = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(next);
      else if (entry.isFile()) found.push(next);
    }
  };
  walk(under.replace(/\/+$/, ''));
  return found;
}

/**
 * `table` (#4664): the table test, its oracle and optionally the writers the test must name.
 *
 * @returns {{ test: string, oracle: string, writers: { grep: string, under: string } | null } | null}
 */
function normalizeTable(value, scope, worktree, problems) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    problems.push('table: must be a mapping { test, oracle, writers? }');
    return null;
  }
  for (const key of Object.keys(value)) {
    if (!['test', 'oracle', 'writers'].includes(key)) problems.push(`table.${key}: unknown key (one of test / oracle / writers)`);
  }
  const inScope = (file) => scope.some((pattern) => matchesPath(pattern, file));
  const file = (name, pattern, what) => {
    const got = value[name];
    if (typeof got !== 'string' || !pattern.test(got)) {
      problems.push(`table.${name}: must be ${what} (got ${got})`);
      return '';
    }
    // `tests/**` reaches a `..` segment too, so a path that climbs out of tests/ would pass the scope.
    if (got.split('/').includes('..')) {
      problems.push(`table.${name}: must not escape the worktree root with ".." (got "${got}")`);
      return '';
    }
    if (!inScope(got)) problems.push(`table.${name}: ${got} is outside the scope`);
    return got;
  };
  const test = file('test', TABLE_TEST, 'a test file under tests/');
  const oracle = file('oracle', TABLE_ORACLE, 'a tests/…/*.oracle.ts file');

  let writers = null;
  if (value.writers !== undefined && value.writers !== null) {
    const raw = value.writers;
    if (typeof raw !== 'object' || Array.isArray(raw)) {
      problems.push('table.writers: must be a mapping { grep, under }');
    } else {
      const under = raw.under === undefined ? 'src' : raw.under;
      let pattern = null;
      if (typeof raw.grep !== 'string' || raw.grep === '' || raw.grep.length > MAX_PATTERN_LENGTH) {
        problems.push(`table.writers.grep: a JS regular expression of 1〜${MAX_PATTERN_LENGTH} characters`);
      } else {
        try {
          pattern = new RegExp(raw.grep);
        } catch (error) {
          problems.push(`table.writers.grep: not a JS regular expression (${error.message})`);
        }
      }
      if (typeof under !== 'string' || under === '' || under.startsWith('/') || under.split('/').includes('..')) {
        problems.push(`table.writers.under: a directory relative to the worktree root (got ${raw.under})`);
      } else if (pattern !== null) {
        writers = { grep: raw.grep, under };
        if (worktree !== undefined) {
          const hit = filesUnder(worktree, under).some((rel) => {
            try {
              return pattern.test(fs.readFileSync(path.join(worktree, rel), 'utf8'));
            } catch {
              return false;
            }
          });
          if (!hit) problems.push(`table.writers: /${raw.grep}/ hits no file under ${under} in ${worktree}`);
        }
      }
    }
  }
  return { test, oracle, writers };
}

/** A path a glob stands for, its wildcards written as `x` (`a/**` → `a/x/x.ts`). */
function sampleOf(alternative) {
  const trimmed = alternative.replace(/\/+$/, '');
  const sample = trimmed.replace(/\*+|\?/g, 'x');
  return trimmed.split('/').pop().includes('.') ? sample : `${sample}/x.ts`;
}

const alternativesOf = (pattern) => (hasBalancedBraces(pattern) ? expandBraces(pattern) : [pattern]) ?? [pattern];

/**
 * The areas a scope reaches (#4664): a pattern reaches an area when a path it stands for is in the
 * area, or a path the area stands for is in the pattern. A plan note only — the judge reads the
 * files a branch changed, never the scope.
 *
 * @returns {Array<{ area: string, pattern: string }>}
 */
export function scopeAreas(scope) {
  const found = [];
  for (const pattern of scope) {
    const samples = alternativesOf(pattern).map(sampleOf);
    for (const area of AREA_IDS) {
      const reached =
        samples.some((sample) => areasOf([sample]).has(area)) ||
        AREA_PATHS[area].some((areaPattern) => alternativesOf(areaPattern).some((alt) => matchesPath(pattern, sampleOf(alt))));
      if (reached) found.push({ area, pattern });
    }
  }
  return found;
}

/** The goal's table section (≤ 3 lines under the heading), or '' for a config without `risk`. */
export function tableSection(config) {
  if (!config.risk) return '';
  if ('none' in config.risk) {
    return ['', `## 表の契約（免除。${TABLE_DOC}）`, `- 5 領域に当たるが、表の契約を免除する。理由: ${config.risk.none}`].join('\n');
  }
  const lines = [
    '',
    `## 表の契約（risk: ${config.risk.areas.join(', ')}。${TABLE_DOC}）`,
    `- 表の試験 \`${config.table.test}\` と oracle \`${config.table.oracle}\` だけの 1 コミットを先に作る（下の「コミットは 1 つ」より優先）。`,
    '- その後で oracle と、oracle が tests/ の中で import するファイルを変えるコミットは、本文に `table-change: <行・理由>` を書く。',
  ];
  if (config.table.writers) {
    lines.push(`- \`${config.table.writers.under}\` の下で /${config.table.writers.grep}/ に当たる各ファイルの名前（一意でなければパス）を、試験か oracle に書く。`);
  }
  return lines.join('\n');
}

/**
 * The sidecar contract.mjs writes for a config, or null when it declares nothing and its scope reaches
 * no area. What it writes is held to table-shape.mjs SIDECAR_SHAPE, the declaration the reader
 * (table-read.mjs readSidecarFile) checks against too (#4664 PR-2b α), and to table-judge.mjs
 * sidecarShapeProblem, the judge's own reading of its values (a writers.grep that backtracks badly
 * included): one that fails either throws, so a generation never writes a sidecar the table stage
 * would read as malformed.
 */
export function tableSidecar(config) {
  const areas = scopeAreas(config.scope);
  if (areas.length === 0 && !config.risk && !config.table) return null;
  const sidecar = {
    version: 1,
    issue: config.issue,
    key: config.key,
    item: config.item,
    scopeAreas: areas,
    risk: config.risk,
    table: config.table,
  };
  const problem = checkShape(SIDECAR_SHAPE, sidecar);
  if (problem !== null) throw new Error(`contract: table: #${config.issue}: the sidecar is not of the declared shape (table-shape.mjs): ${problem}`);
  const judged = sidecarShapeProblem(sidecar);
  if (judged !== null) throw new Error(`contract: table: #${config.issue}: the table stage would read the sidecar as malformed (table-judge.mjs): ${judged}`);
  return sidecar;
}

/**
 * The `table:` lines of `generate` (a scope in an area with no risk; what was not done without
 * --worktree). They start `contract: table:`, not `contract: note:`: the runbook puts an item
 * whose generation prints `note:` in series (orchestrate.md, plan-check.md 1-4), and these lines
 * do not widen its tests.
 */
export function tableNotes(config, { worktree } = {}) {
  const notes = [];
  const at = `contract: table: #${config.issue}:`;
  const sidecar = tableSidecar(config);
  if (sidecar && !config.risk && sidecar.scopeAreas.length > 0) {
    const reached = sidecar.scopeAreas.map(({ area, pattern }) => `${area} ← "${pattern}"`).join(', ');
    notes.push(
      `${at} the scope reaches the five areas of team.md §6-2 (${reached}) — if the change does, write risk + table (or risk.none + reason) in the config (${TABLE_DOC}); a scope alone stops nothing`
    );
  }
  if (worktree === undefined) {
    if (sidecar) notes.push(`${at} sidecar not updated (no --worktree) — generate with --worktree to write ${sidecarPath('<worktree>', config.issue)}`);
    if (config.table?.writers) notes.push(`${at} writers /${config.table.writers.grep}/ were not looked up (no --worktree)`);
  }
  return notes;
}

/**
 * Whether the config's generation may write or remove the sidecar that is in `worktree` (#5076): the
 * file name holds the Issue number alone, so two work items of one Issue share it. Only `item` is
 * compared (a missing one reads as null; `key` changes with a re-instruction). Returns null when there
 * is no sidecar or it is of the same item, the two items when `replaceSidecar` got past another
 * item's, and throws otherwise — for one that cannot be read, whatever the flag says.
 *
 * @returns {{ previous: string, next: string } | null}
 */
function checkTableSidecar(config, worktree, { replaceSidecar = false } = {}) {
  const at = `contract: table: #${config.issue}:`;
  const file = sidecarPath(worktree, config.issue);
  const unreadable = (why) =>
    new Error(`${at} ${file} が読めない（${why}）ので、sidecar は変えずに止めた。中を見てから手で消す`);

  // lstat, not existsSync: a link to nothing is there, and it is not read through.
  let text;
  try {
    if (!fs.lstatSync(file).isFile()) throw unreadable('ふつうのファイルでない');
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error.code === undefined ? error : unreadable(error.code);
  }
  let found;
  try {
    found = JSON.parse(text);
  } catch {
    // Not the parser's words: they quote the file, over several lines.
    throw unreadable('JSON でない');
  }
  if (found === null || typeof found !== 'object' || Array.isArray(found)) throw unreadable('オブジェクトでない');
  if (Object.hasOwn(found, 'item') && found.item !== null && typeof found.item !== 'string') throw unreadable('item が字でも null でもない');
  if (Object.hasOwn(found, 'issue') && found.issue !== config.issue) throw unreadable(`issue が ${config.issue} でない`);

  const previous = found.item ?? null;
  if (previous === config.item) return null;
  const items = { previous: previous ?? '(none)', next: config.item ?? '(none)' };
  if (replaceSidecar) return items;
  throw new Error(
    `${at} ${file} は別の item の sidecar（item ${items.previous}、今回は item ${items.next}）なので、sidecar は変えずに止めた（前の item の作業が済んでいて置き換えるなら --replace-sidecar）`
  );
}

/**
 * Write or remove `<worktree>`'s sidecar of the config's issue (only a generation given --worktree calls
 * this). {@link checkTableSidecar} is asked again here, so a direct call does not write over another
 * item's either; the line of a flag that got past one comes after the write or the removal.
 */
export function syncTableSidecar(config, worktree, { replaceSidecar = false } = {}) {
  const sidecar = tableSidecar(config);
  const passed = checkTableSidecar(config, worktree, { replaceSidecar });
  if (sidecar) writeSidecar(worktree, sidecar);
  else removeSidecar(worktree, config.issue);
  if (passed) {
    console.error(
      `contract: table: #${config.issue}: --replace-sidecar: item ${passed.previous} → ${passed.next}${sidecar ? '' : ' (removed)'}`
    );
  }
}

function extraTokens(value, name, known, problems) {
  const tokens = stringList(value, name, problems);
  tokens.forEach((token, index) => {
    if (!ROUTE_TOKEN.test(token)) problems.push(`${name}[${index}]: "${token}" must match ${ROUTE_TOKEN.source}`);
    else if (token in known || tokens.indexOf(token) !== index) problems.push(`${name}[${index}]: "${token}" is already a ${name.endsWith('Columns') ? 'column' : 'row'}`);
  });
  return tokens;
}

function reasonMap(value, name, known, problems) {
  if (value === undefined) return {};
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    problems.push(`${name}: must be a mapping of name → reason`);
    return {};
  }
  /** @type {Record<string, string>} */
  const reasons = {};
  for (const [key, reason] of Object.entries(value)) {
    if (!known.includes(key)) problems.push(`${name}: unknown "${key}" (one of ${known.join(' / ')})`);
    else {
      const trimmed = requireReason(reason, `${name}.${key}: the reason must be a non-empty string`, problems);
      if (trimmed !== null) reasons[key] = trimmed;
    }
  }
  return reasons;
}

/**
 * Validate `routes` (#3884). Every row × column is covered by exactly one of:
 * a cell with tests, a cell excluded with a reason, or a whole row / column
 * excluded with a reason. At least one cell must name a test.
 *
 * @returns {{ columns: string[], rows: string[], labels: Record<string, string>, order: string[],
 *   excludedColumns: Record<string, string>, excludedRows: Record<string, string>,
 *   cells: Array<{ row: string, column: string, tests?: string[], excluded?: string }> } | null}
 */
export function normalizeRoutes(raw, problems) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    problems.push('routes: must be a mapping (order / exclude / cells / extraColumns / extraRows)');
    return null;
  }
  const allowed = ['order', 'exclude', 'cells', 'extraColumns', 'extraRows'];
  for (const key of Object.keys(raw)) {
    if (!allowed.includes(key)) problems.push(`routes.${key}: unknown key (one of ${allowed.join(' / ')})`);
  }
  const columns = [...Object.keys(ROUTE_COLUMNS), ...extraTokens(raw.extraColumns, 'routes.extraColumns', ROUTE_COLUMNS, problems)];
  const rows = [...Object.keys(ROUTE_ROWS), ...extraTokens(raw.extraRows, 'routes.extraRows', ROUTE_ROWS, problems)];
  const labels = { ...Object.fromEntries(columns.map((c) => [c, c])), ...Object.fromEntries(rows.map((r) => [r, r])), ...ROUTE_COLUMNS, ...ROUTE_ROWS };
  const order = stringList(raw.order, 'routes.order', problems);

  const exclude = raw.exclude ?? {};
  if (exclude === null || typeof exclude !== 'object' || Array.isArray(exclude)) problems.push('routes.exclude: must be a mapping (columns / rows)');
  const excludedColumns = reasonMap(exclude?.columns, 'routes.exclude.columns', columns, problems);
  const excludedRows = reasonMap(exclude?.rows, 'routes.exclude.rows', rows, problems);

  /** @type {Array<{ row: string, column: string, tests?: string[], excluded?: string }>} */
  const cells = [];
  const seen = new Set();
  const rawCells = raw.cells === undefined ? [] : raw.cells;
  if (!Array.isArray(rawCells)) problems.push('routes.cells: must be a list');
  (Array.isArray(rawCells) ? rawCells : []).forEach((cell, index) => {
    const at = `routes.cells[${index}]`;
    if (cell === null || typeof cell !== 'object' || Array.isArray(cell)) {
      problems.push(`${at}: must be a mapping { row, column, tests | excluded }`);
      return;
    }
    const { row, column } = cell;
    if (!rows.includes(row)) return problems.push(`${at}: unknown row "${row}" (one of ${rows.join(' / ')})`);
    if (!columns.includes(column)) return problems.push(`${at}: unknown column "${column}" (one of ${columns.join(' / ')})`);
    const name = `${row} × ${column}`;
    if (seen.has(name)) return problems.push(`${at}: ${name} is listed twice`);
    seen.add(name);
    if (row in excludedRows) return problems.push(`${at}: ${name} is in row ${row}, already excluded`);
    if (column in excludedColumns) return problems.push(`${at}: ${name} is in column ${column}, already excluded`);
    const hasTests = cell.tests !== undefined;
    const hasReason = cell.excluded !== undefined;
    if (hasTests === hasReason) return problems.push(`${at}: ${name} needs exactly one of tests / excluded`);
    if (hasReason) {
      const excluded = requireReason(cell.excluded, `${at}: ${name} excluded needs a reason`, problems);
      if (excluded === null) return;
      cells.push({ row, column, excluded });
      return;
    }
    const tests = stringList(cell.tests, `${at}.tests`, problems);
    if (tests.length === 0) return problems.push(`${at}: ${name} needs at least one test`);
    const bad = tests.filter((test) => !ROUTE_TEST.test(test));
    if (bad.length > 0) return problems.push(`${at}: ${name} tests must be test files under tests/ (got ${bad.join(', ')})`);
    cells.push({ row, column, tests });
  });

  const uncovered = [];
  for (const row of rows) {
    if (row in excludedRows) continue;
    for (const column of columns) {
      if (!(column in excludedColumns) && !seen.has(`${row} × ${column}`)) uncovered.push(`${row} × ${column}`);
    }
  }
  if (uncovered.length > 0) {
    problems.push(`routes: ${uncovered.length} cell(s) have neither a test nor a reason: ${uncovered.join(', ')}`);
  }
  if (uncovered.length === 0 && !cells.some((cell) => cell.tests)) {
    problems.push('routes: every cell is excluded — tie at least one cell to a test');
  }
  return { columns, rows, labels, order, excludedColumns, excludedRows, cells };
}

/** The columns of a normalized routes table that have at least one cell tied to a test. */
export function testedColumns(routes) {
  return new Set(routes.cells.filter((cell) => cell.tests).map((cell) => cell.column));
}

/** The routes table as goal / brief lines (a row is an interrupt, a column a route). */
export function routesSection(routes, heading = '## 経路表と割込み表（行＝割込み、列＝経路。この契約で守る）') {
  const label = (name) => routes.labels[name] ?? name;
  const lines = ['', heading];
  if (routes.order.length > 0) lines.push('割込みの順序（変えない）:', ...routes.order.map((item) => `- ${item}`));
  lines.push('必要なセル（結び付けたテストを書く・通す）:');
  for (const cell of routes.cells.filter((c) => c.tests)) {
    lines.push(`- ${label(cell.row)} × ${label(cell.column)}: ${cell.tests.join(', ')}`);
  }
  lines.push('除外したセル（理由）:');
  for (const [column, reason] of Object.entries(routes.excludedColumns)) lines.push(`- 列 ${label(column)}（全行）: ${reason}`);
  for (const [row, reason] of Object.entries(routes.excludedRows)) lines.push(`- 行 ${label(row)}（全列）: ${reason}`);
  for (const cell of routes.cells.filter((c) => c.excluded)) lines.push(`- ${label(cell.row)} × ${label(cell.column)}: ${cell.excluded}`);
  lines.push('必要なセルのテストが無いまま完了しない。除外したセルや表に無い経路に変更が及ぶと分かったら、そこを変更せず「本文に無い指摘」として報告する。');
  return lines.join('\n');
}

/** Replace `{{NAME}}`; a line that is only a placeholder whose value is empty is dropped. */
/**
 * The rules 2-5 / 2-6 tell the orchestrator to transcribe, keyed by section id,
 * read from orchestrate.md (their only owner) with the `> ` stripped.
 */
export function isolationRules(orchestrate = fs.readFileSync(ORCHESTRATE_PATH, 'utf8')) {
  /** @type {Record<string, string>} */
  const rules = {};
  for (const id of Object.values(ISOLATION_SECTIONS)) {
    const lines = orchestrate.split('\n');
    const start = lines.findIndex((line) => line.startsWith(`### ${id}.`));
    if (start === -1) throw new Error(`orchestrate.md has no ### ${id}. section`);
    const rest = lines.slice(start + 1);
    const end = rest.findIndex((line) => line.startsWith('### ') || line.startsWith('## '));
    const block = (end === -1 ? rest : rest.slice(0, end)).filter((line) => line.startsWith('>'));
    if (block.length === 0) throw new Error(`orchestrate.md ### ${id}. has no rules to transcribe`);
    rules[id] = block.map((line) => line.replace(/^> ?/, '')).join('\n');
  }
  return rules;
}

const PROCESS_BAN =
  '- tmux セッション、サーバー、バックグラウンドプロセスを起動しない。`$HOME` 配下にファイルを作らない（一時ファイルは `os.tmpdir()` 配下のみ）。';

function processRule(config) {
  if (config.isolatedLiveCheck.length === 0) return PROCESS_BAN;
  const rules = isolationRules();
  const ids = Object.entries(ISOLATION_SECTIONS)
    .filter(([kind]) => config.isolatedLiveCheck.includes(kind))
    .map(([, id]) => id)
    .sort();
  return [
    `- 実機の確認のために tmux セッション・サーバー・プロセスを起動してよいのは、次の隔離の手順（/orchestrate ${ids.join('・')}）に従うときだけ。それ以外では起動しない。` +
      '`$HOME` 配下にファイルを作らない（一時ファイルは `os.tmpdir()` 配下のみ）。',
    ...ids.map((id) => rules[id]),
  ].join('\n');
}

function fill(template, values) {
  const valueOf = (match, name) => {
    if (!(name in values)) throw new Error(`template placeholder ${match} has no value`);
    return values[name];
  };
  return template
    .split('\n')
    .filter((line) => {
      const only = line.match(/^\{\{([A-Z_]+)\}\}$/);
      return !only || valueOf(only[0], only[1]) !== '';
    })
    .map((line) => line.replace(/\{\{([A-Z_]+)\}\}/g, valueOf))
    .join('\n');
}

/**
 * Render the goal text from the templates. Throws when it exceeds MAX_GOAL_LENGTH.
 * No newline is added after the check: the parser counts the decoded YAML string (#4135).
 *
 * @returns {string}
 */
export function renderGoal(config) {
  const decisionItems = [...(config.decisions ?? [])];
  if (config.unitReason) {
    decisionItems.push(
      `【全体の unit】${config.unitReason.kind}: ${config.unitReason.why}（ci-merge.md 6-1-1）`
    );
  }
  const decisions =
    decisionItems.length === 0
      ? ''
      : `\n## この契約での決定（Issue の「決めること」への答え。これに従う）\n${decisionItems.map((d) => `- ${d}`).join('\n')}`;
  const issueBody = config.issueBody ? `\n## Issue 本文\n${config.issueBody}` : '';
  // changelog-fragments.mjs: the entry follows the optional `<!-- bump: … -->` line (#3480).
  const fragmentInclude = config.secondWorkItem ? [SECOND_WORK_ITEM_SECTION] : [];
  const fragmentRules = fill(readTemplate(FRAGMENT_RULES_TEMPLATE, { include: fragmentInclude }).replaceAll('<N>', String(config.issue)), {
    ENTRY_LINE: config.bump ? `3 行目。2 行目は最低の版の宣言 \`<!-- bump: ${config.bump} -->\`` : '2 行目',
    AFTER_ENTRY_LINE: config.bump ? '4 行目' : '3 行目',
  }).trimEnd();
  const sectionLines = [`- この Issue の断片は、1 行目を \`<!-- ### ${config.section} -->\` にする。`];
  if (config.bump) {
    sectionLines.push(`  2 行目は最低の版の宣言 \`<!-- bump: ${config.bump} -->\`、エントリは 3 行目。`);
  }
  const refactorRules =
    config.kind === 'refactor'
      ? readTemplate(REFACTOR_RULES_TEMPLATE, { include: config.mergesCopies ? ['merges-copies-only'] : [] })
          .replaceAll('<N>', String(config.issue))
          .trimEnd()
      : '';
  const prefix = config.commitScope ? `${config.commitType}(${config.commitScope})` : config.commitType;

  const goal = fill(readTemplate(GOAL_TEMPLATE), {
    ISSUE_URL: `${REPO_URL}/issues/${config.issue}`,
    KIND_LABEL: config.kindLabel,
    DECISIONS: decisions,
    ISSUE_BODY: issueBody,
    ROUTES: config.routes ? routesSection(config.routes) : '',
    TABLE: tableSection(config),
    TIER_RULE: config.model === 'sonnet' ? `- ${SONNET_RULE}` : '',
    PROCESS_RULE: processRule(config),
    REFACTOR_RULES: refactorRules,
    FIXTURE_RULE: touchesFixtures(config.scope) ? FIXTURE_RULE : '',
    FRAGMENT_RULES: fragmentRules,
    CHANGELOG_SECTION: sectionLines.join('\n'),
    COMMIT_PREFIX: prefix,
    SELF_CHECK_COMMANDS: WORKER_SELF_CHECK_COMMANDS.map((command) => `\`${command}\``).join('、'),
    FULL_SUITE_COMMAND: WORKER_FORBIDDEN_COMMANDS[0],
    ALSO_FORBIDDEN_COMMANDS: WORKER_FORBIDDEN_COMMANDS.slice(1)
      .map((command) => `\`${command}\``)
      .join(' と '),
    // The return line's words come from wait-verify, whose DONE_LINE_RE is built from them (#4653).
    DONE_VERDICT: `${DONE_LINE_VERDICT} <n>`,
    DONE_LINE: doneLineForm(config.issue),
    ISSUE: String(config.issue),
  }).trim();

  if (goal.length > MAX_GOAL_LENGTH) {
    throw new ContractConfigError([
      `goal: ${goal.length} characters exceeds ${MAX_GOAL_LENGTH} — shorten issueBody or decisions`,
    ]);
  }
  return goal;
}

/** The contract as a plain object, in the key order of docs/design/task-contract.md. */
export function buildContract(config) {
  /** @type {{ gates: string[], gateDefinitions?: Array<typeof UNIT_RELATED_GATE>, runBy: string }} */
  const verify = { gates: config.gates };
  if (config.gates.includes('unit-related')) verify.gateDefinitions = [{ ...UNIT_RELATED_GATE }];
  verify.runBy = CONTRACT_RUN_BY;
  return {
    version: 1,
    title: `Issue #${config.issue}: ${config.title}`, // length checked in normalizeConfig
    goal: renderGoal(config),
    scope: { allow: config.scope, deny: [] },
    verify,
    success: {
      requireWorkEvidence: true,
      // Never optional (#3430): without it an uncommitted tree passes `wait --verify`.
      requireCommit: true,
      requireScopeClean: true,
    },
  };
}

export function contractYaml(config) {
  return YAML.stringify(buildContract(config), { blockQuote: 'literal', lineWidth: 0 });
}

/** Read a config file (YAML or JSON — JSON is valid YAML) and normalize it. */
export function loadConfig(file, { worktree } = {}) {
  const raw = YAML.parse(fs.readFileSync(file, 'utf8'));
  return normalizeConfig(raw, { baseDir: path.dirname(path.resolve(file)), worktree });
}

export function contractPath(worktree, config) {
  return path.join(worktree, '.commandmate', 'tasks', `issue-${config.key}.yaml`);
}

/**
 * Write the contract. Re-running with the same config is a no-op; a different
 * contract already at the path is kept unless `force` (it may already be sent).
 *
 * @param {{ configFile: string, worktree?: string, out?: string, force?: boolean }} options
 * @returns {{ path: string, status: 'written' | 'unchanged' }}
 */
export function writeContract({ configFile, worktree = process.cwd(), out, force = false }) {
  const config = loadConfig(configFile, { worktree });
  const text = contractYaml(config);
  const target = out ? path.resolve(out) : contractPath(worktree, config);
  if (fs.existsSync(target)) {
    if (fs.readFileSync(target, 'utf8') === text) return { path: target, status: 'unchanged' };
    if (!force) throw new Error(`${target} already exists with a different contract (pass --force to replace it)`);
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, text);
  return { path: target, status: 'written' };
}

const USAGE =
  'Usage: node scripts/orchestrate/contract.mjs generate --config <file> [--worktree <dir>] [--out <file>] [--stdout] [--force] [--replace-sidecar]';

export const SCOPE_PINS_SCRIPT = path.join(HERE, 'scope-pins.mjs');

/**
 * Run scope-pins.mjs in a child node; failures become one 「調べていない」 line.
 *
 * @param {Record<string, unknown>} config
 * @param {{ worktree?: string, goal?: (() => string) | string, script?: string, timeoutMs?: number }} [options]
 * @returns {string[]}
 */
export function runScopePinsChild(config, { worktree, goal = '', script = SCOPE_PINS_SCRIPT, timeoutMs = 10_000 } = {}) {
  const at = `contract: pins: #${config.issue}:`;
  const fail = (reason) => [`${at} 調べていない: ${reason}`];
  let input;
  try {
    const goalText = typeof goal === 'function' ? goal() : goal;
    input = JSON.stringify({ issue: config.issue, scope: config.scope, worktree, goal: goalText });
  } catch {
    return fail('引数を作れない');
  }
  let child;
  try {
    child = spawnSync(
      process.execPath,
      ['--max-old-space-size=512', script, input],
      {
        timeout: timeoutMs,
        killSignal: 'SIGKILL',
        maxBuffer: 4 * 1024 * 1024,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );
  } catch {
    return fail('起動できない');
  }
  if (child.error) {
    const code = child.error.code;
    return fail(code === 'E2BIG' ? '引数が長い' : code === 'ETIMEDOUT' ? '時間切れ' : code === 'ENOBUFS' ? '出力が大きい' : '起動できない');
  }
  if (child.signal) return fail(`signal ${child.signal}`);
  if (child.status !== 0) return fail(`終了コード ${child.status}`);
  let lines;
  try {
    lines = JSON.parse(child.stdout);
  } catch {
    return fail('出力が JSON ではない');
  }
  if (!Array.isArray(lines) || lines.some((line) => typeof line !== 'string')) return fail('出力が字の配列ではない');
  if (lines.some((line) => !line.startsWith(at))) return fail('行の頭が違う');
  return lines;
}

function main(argv) {
  const [command, ...rest] = argv;
  if (command !== 'generate') {
    console.error(USAGE);
    return 2;
  }
  const options = { force: false, stdout: false, replaceSidecar: false };
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === '--config') options.configFile = rest[++i];
    else if (arg === '--worktree') options.worktree = rest[++i];
    else if (arg === '--out') options.out = rest[++i];
    else if (arg === '--force') options.force = true;
    else if (arg === '--stdout') options.stdout = true;
    else if (arg === '--replace-sidecar') options.replaceSidecar = true;
    else {
      console.error(`unknown argument: ${arg}\n${USAGE}`);
      return 2;
    }
  }
  if (!options.configFile) {
    console.error(USAGE);
    return 2;
  }
  if (options.replaceSidecar && options.worktree === undefined) {
    console.error(`--replace-sidecar needs --worktree\n${USAGE}`);
    return 2;
  }
  try {
    const config = loadConfig(options.configFile, { worktree: options.worktree });
    for (const note of [fullUnitNote(config), cliTypesNote(config), ...tableNotes(config, { worktree: options.worktree })]) {
      if (note) console.error(note);
    }
    // #5076: before any byte of the contract, to a file or to stdout.
    if (options.worktree !== undefined) checkTableSidecar(config, options.worktree, options);
    if (options.stdout) {
      process.stdout.write(contractYaml(loadConfig(options.configFile, { worktree: options.worktree })));
    } else {
      const result = writeContract(options);
      console.log(`contract ${result.status}: ${result.path}`);
    }
    // #4664: only a generation given --worktree writes or removes that tree's sidecar, whatever the output.
    if (options.worktree !== undefined) syncTableSidecar(config, options.worktree, options);
    // #4985: report tests that pin files of the scope; stderr only, after the contract and sidecar are written.
    for (const line of runScopePinsChild(config, { worktree: options.worktree, goal: () => renderGoal(config) })) {
      console.error(line);
    }
    return 0;
  } catch (error) {
    console.error(error.message);
    return 1;
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  // First on stderr when this checkout is behind origin/develop (#4574 N-V): the
  // goal is filled from templates/ here, so an old checkout writes an old goal.
  const stale = staleCheckoutWarning(HERE, { tool: 'contract.mjs' });
  if (stale) console.error(stale);
  process.exit(main(process.argv.slice(2)));
}
