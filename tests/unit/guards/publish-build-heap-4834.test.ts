/**
 * Every step of publish.yml that ends up running `next build` must run it under
 * the same heap cap as ci-pr.yml's Build (Issue #4834).
 *
 * Scope: this catches careless changes; deliberate obfuscation is out of scope.
 *
 * Inputs pinned here (inside the line):
 * - L1 every step of publish.yml: position, name, full `run` (or `uses` + `with`).
 * - L2 the `env` of publish.yml's workflow / every job / every step, and of
 *   ci-pr.yml's workflow / job `build` / its `npm run build` step: equal in full
 *   to the tables with the `NODE_OPTIONS` key left out. NODE_OPTIONS の形は L2 の
 *   全ての場所で固定（R4）、値の等しさ・下限はビルド経路（EQ・FLOOR）。
 * - L3 no `defaults`, no `working-directory`, no `shell` there.
 * - L4 every package.json script that the npm commands of the table (`npm ci`,
 *   `npm pack`, `npm publish`, `npm run X`) may run: its current value or undefined.
 * - L5 no `.npmrc` at the repo root and no `publishConfig` in package.json.
 *
 * Out of scope:
 * 1. What happens without changing anything inside the line: the runner's
 *    environment (the `.npmrc` setup-node writes and its NPM_CONFIG_USERCONFIG,
 *    the global npmrc, the npm and Node versions), `$GITHUB_ENV` rewritten from
 *    another CI step, next.config.js or Next's worker memory settings.
 * 2. Deliberate hiding that builds the value from two or more places inside the
 *    line (variables, a combination of files).
 *
 * ## What happened
 *
 * #4807 put `NODE_OPTIONS=--max-old-space-size=6144` on ci-pr.yml's Build only.
 * The npm publish of v0.62.0 then died with a JS heap OOM inside publish.yml's
 * `Build Next.js` (#4830 / #4831 added the cap there), and v0.62.1 died the same
 * way one step later: `npm publish` runs `prepublishOnly` (`npm run build:all`),
 * which runs `next build` a second time, in a step that had no cap.
 *
 * ## How it is decided (and why no shell is parsed)
 *
 * - R1 (L1): the steps are compared with `PUBLISH_STEPS` in full. Any added,
 *   removed, reordered or edited step is red before anything is enumerated.
 * - ENV (L2): the env tables, `NODE_OPTIONS` left out; an env that is empty after
 *   that counts as absent.
 * - R3 (L4): `CLOSED_SCRIPT_NAMES` must equal `SCRIPTS_TABLE` in full.
 * - R2: the steps that reach `next build` are derived only from those closed
 *   tables: `npm run X` expands preX / X / postX, the npm commands in
 *   `NPM_LIFECYCLE_BY_PART` expand the lifecycle scripts npm runs for them.
 *   The expander throws on any string that is not exactly a table value, so it
 *   never interprets unknown input. Splitting on `' && '` is allowed only because
 *   the input is closed: if it changes, R1 / R3 are red first.
 * - R4 (L2, L5): NODE_OPTIONS must be, in full, `--max-old-space-size=<n>` (step >
 *   job > workflow env, the closest wins); no `.npmrc`, no `publishConfig`.
 * - R5 (L3), R6: ci-pr.yml's `build` job has exactly one step whose run is
 *   `npm run build`; its cap is the expected value.
 * - R7: enumerated steps are kept by position, and the cap is read by position.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { isDeepStrictEqual } from 'util';
import { afterEach, describe, expect, it } from 'vitest';
import { parse, stringify } from 'yaml';

type Env = Record<string, unknown> | undefined;

interface Step {
  name?: string;
  uses?: string;
  with?: Record<string, unknown>;
  run?: string;
  env?: Env;
  'working-directory'?: string;
  shell?: string;
}

interface Job {
  name?: string;
  env?: Env;
  defaults?: unknown;
  steps?: Step[];
}

interface Workflow {
  env?: Env;
  defaults?: unknown;
  jobs: Record<string, Job>;
}

type Scripts = Record<string, string | undefined>;

interface Pkg {
  scripts: Scripts;
  publishConfig?: unknown;
}

/** A row of PUBLISH_STEPS. `env` is the step env without NODE_OPTIONS (ENV, not R1). */
interface StepRow {
  job: string;
  index: number;
  name?: string;
  run?: string;
  uses?: string;
  with?: Record<string, unknown>;
  env?: Env;
}

interface EnvTable {
  publishWorkflow: Env;
  publishJobs: Record<string, Env>;
  ciWorkflow: Env;
  ciBuildJob: Env;
  ciBuildStep: Env;
}

interface StepRef {
  job: string;
  index: number;
  name: string | undefined;
}

type Rule = 'R1' | 'R3' | 'R4' | 'R5' | 'R6' | 'ENV' | 'EQ' | 'FLOOR';

interface Violation {
  rule: Rule;
  detail: string;
}

interface Tables {
  steps: StepRow[];
  env: EnvTable;
  scripts: Scripts;
}

const ROOT = join(__dirname, '..', '..', '..');
const PUBLISH_YML = join(ROOT, '.github', 'workflows', 'publish.yml');
const CI_PR_YML = join(ROOT, '.github', 'workflows', 'ci-pr.yml');
const PACKAGE_JSON = join(ROOT, 'package.json');

const RUN_NPM_CI = 'npm ci';
const RUN_CHECK_PACKAGE_SIZE =
  "npm pack --dry-run 2>&1 | tee pack-output.txt\n# Display package size information\nSIZE=$(grep \"total files\" pack-output.txt | grep -oE '[0-9]+(\\.[0-9]+)?\\s*(MB|kB)' || echo \"0 kB\")\necho \"Package size: $SIZE\"\n";
const RUN_PUBLISH = 'npm publish --provenance --access public';

/** L1 (R1) and the step env of L2 (ENV): every step of publish.yml, in order. */
const PUBLISH_STEPS: StepRow[] = [
  {
    job: 'publish',
    index: 0,
    name: 'Preflight the toolchain and the OIDC token endpoint',
    run: 'for tool in node npm git gh; do\n  command -v "$tool" >/dev/null || { echo "::error::missing required tool: $tool"; exit 1; }\ndone\nif [ -z "${ACTIONS_ID_TOKEN_REQUEST_URL:-}" ]; then\n  echo "::error::ACTIONS_ID_TOKEN_REQUEST_URL is unset — OIDC is unavailable, so npm Trusted Publishers and --provenance cannot work"\n  exit 1\nfi\nnode -v && npm -v\necho "runner: ${RUNNER_NAME:-unknown} (${RUNNER_OS:-?}/${RUNNER_ARCH:-?})"\n',
  },
  { job: 'publish', index: 1, uses: 'actions/checkout@v4' },
  {
    job: 'publish',
    index: 2,
    uses: 'actions/setup-node@v4',
    with: { 'node-version': '22', 'registry-url': 'https://registry.npmjs.org' },
  },
  { job: 'publish', index: 3, name: 'Upgrade npm for trusted publishing', run: 'npm i -g npm@^11.5.1' },
  { job: 'publish', index: 4, name: 'Show versions', run: 'node -v && npm -v' },
  { job: 'publish', index: 5, name: 'Install dependencies', run: RUN_NPM_CI },
  { job: 'publish', index: 6, name: 'Security audit', run: 'npm audit --audit-level=critical' },
  {
    job: 'publish',
    index: 7,
    name: 'Require CI to have passed on the tag commit',
    run: 'node scripts/check-release-ci.mjs --repo "${{ github.repository }}" --sha "${{ github.sha }}" --checks "Unit Tests,Build" --timeout-minutes 45 --interval-seconds 30',
    env: { GH_TOKEN: '${{ github.token }}' },
  },
  { job: 'publish', index: 8, name: 'Build Next.js', run: 'npm run build' },
  { job: 'publish', index: 9, name: 'Build CLI', run: 'npm run build:cli' },
  { job: 'publish', index: 10, name: 'Build server', run: 'npm run build:server' },
  { job: 'publish', index: 11, name: 'Check package size', run: RUN_CHECK_PACKAGE_SIZE },
  { job: 'publish', index: 12, name: 'Publish to npm (OIDC)', run: RUN_PUBLISH },
];

/** L2 (ENV): the other envs, NODE_OPTIONS left out (undefined = no env / empty). */
const ENV_TABLE: EnvTable = {
  publishWorkflow: undefined,
  publishJobs: { publish: undefined },
  ciWorkflow: undefined,
  ciBuildJob: undefined,
  ciBuildStep: { NEXT_IGNORE_ESLINT_DURING_BUILDS: true },
};

/*
 * L4: the lifecycle scripts each npm command of the table may run — all of them,
 * not the ones found so far. Sources:
 * - npm 11 docs, https://docs.npmjs.com/cli/v11/using-npm/scripts "Life Cycle
 *   Operation Order": the lists of `npm ci`, `npm pack`, `npm publish`,
 *   `npm run <user defined>` (pre<name>, <name>, post<name>).
 * - Arborist's dependencies hook, run by `npm ci` when node_modules changes:
 *   https://github.com/npm/cli/blob/v11.5.1/workspaces/arborist/lib/arborist/reify.js#L227-L250
 *   (`for (const event of ['predependencies', 'dependencies', 'postdependencies'])`).
 * `npm i -g npm@...` runs the scripts of the installed package, not the root's.
 */
const LIFECYCLE_NPM_CI = [
  'preinstall',
  'install',
  'postinstall',
  'prepublish',
  'preprepare',
  'prepare',
  'postprepare',
  'predependencies',
  'dependencies',
  'postdependencies',
];
const LIFECYCLE_NPM_PACK = ['prepack', 'prepare', 'postpack'];
const LIFECYCLE_NPM_PUBLISH = ['prepublishOnly', 'prepack', 'prepare', 'postpack', 'publish', 'postpublish'];
/** The X of every `npm run X` in the closed values (table runs and SCRIPTS_TABLE). */
const NPM_RUN_TARGETS = ['build', 'build:cli', 'build:server', 'build:all'];

/** L4 (R3): the closed set of script names. */
const CLOSED_SCRIPT_NAMES: readonly string[] = [
  ...new Set([
    ...NPM_RUN_TARGETS.flatMap((x) => [`pre${x}`, x, `post${x}`]),
    ...LIFECYCLE_NPM_CI,
    ...LIFECYCLE_NPM_PACK,
    ...LIFECYCLE_NPM_PUBLISH,
  ]),
];

/** L4 (R3): the full value of each closed name (absent = must be undefined). */
const SCRIPTS_TABLE: Scripts = {
  build: 'NODE_ENV=production next build',
  'build:cli': 'tsc --project tsconfig.cli.json',
  'build:server': 'tsc --project tsconfig.server.json && tsc-alias -p tsconfig.server.json',
  'build:all': 'npm run build && npm run build:cli && npm run build:server',
  prepublishOnly: 'npm run build:all',
};

/** R2: the closed parts that are `next build` itself. */
const NEXT_BUILD_PARTS = new Set(['NODE_ENV=production next build']);

/** R2: lifecycle scripts npm runs for the closed npm commands of the table. */
const NPM_LIFECYCLE_BY_PART: Record<string, string[]> = {
  [RUN_NPM_CI]: LIFECYCLE_NPM_CI,
  [RUN_CHECK_PACKAGE_SIZE]: LIFECYCLE_NPM_PACK,
  [RUN_PUBLISH]: LIFECYCLE_NPM_PUBLISH,
};

/**
 * The floor for ci-pr.yml's Build cap. #4807 (ci-pr Build) and #4830 (publish)
 * both OOM'd under Node's default ~4 GB heap, and tsc was measured at ~4.6 GB
 * (#4807). Equality alone would follow ci-pr.yml down, so the floor is pinned
 * here, in this one place.
 */
const HEAP_FLOOR_MB = 6144;

const REAL_TABLES: Tables = { steps: PUBLISH_STEPS, env: ENV_TABLE, scripts: SCRIPTS_TABLE };

const R1_HINT = '表に段を足すときは、その run が next build に至るかの根拠（展開）と対照も見直す';

function loadWorkflow(path: string): Workflow {
  return parse(readFileSync(path, 'utf-8')) as Workflow;
}

function loadPackage(path: string): Pkg {
  const pkg = JSON.parse(readFileSync(path, 'utf-8')) as { scripts?: Scripts; publishConfig?: unknown };
  return { scripts: pkg.scripts ?? {}, publishConfig: pkg.publishConfig };
}

/** The env with NODE_OPTIONS left out; empty counts as absent. */
function envSansNodeOptions(env: Env): Env {
  if (!env) return undefined;
  const rest = Object.fromEntries(Object.entries(env).filter(([k]) => k !== 'NODE_OPTIONS'));
  return Object.keys(rest).length > 0 ? rest : undefined;
}

function rowOf(job: string, index: number, step: Step): StepRow {
  const row: StepRow = { job, index };
  if (step.name !== undefined) row.name = step.name;
  if (step.run !== undefined) row.run = step.run;
  if (step.uses !== undefined) row.uses = step.uses;
  if (step.with !== undefined) row.with = step.with;
  return row;
}

function stepRows(workflow: Workflow): StepRow[] {
  return Object.entries(workflow.jobs).flatMap(([job, j]) => (j.steps ?? []).map((s, i) => rowOf(job, i, s)));
}

const withoutEnv = (row: StepRow | undefined): StepRow | undefined => {
  if (!row) return undefined;
  const { env: _env, ...rest } = row;
  return rest;
};

/** R1 (L1) */
function tableViolations(publish: Workflow, tables: Tables): Violation[] {
  const actual = stepRows(publish);
  const expected = tables.steps.map(withoutEnv);
  if (isDeepStrictEqual(actual, expected)) return [];
  const n = Math.max(actual.length, expected.length);
  for (let i = 0; i < n; i++) {
    if (!isDeepStrictEqual(actual[i], expected[i])) {
      return [
        {
          rule: 'R1',
          detail: `step #${i}: ${JSON.stringify(actual[i])} is not ${JSON.stringify(expected[i])} — ${R1_HINT}`,
        },
      ];
    }
  }
  return [{ rule: 'R1', detail: `steps differ from PUBLISH_STEPS — ${R1_HINT}` }];
}

/** ENV (L2) */
function envViolations(publish: Workflow, ci: Workflow, ciStepIndex: number | null, tables: Tables): Violation[] {
  const pairs: Array<[string, Env, Env]> = [['publish.yml workflow', publish.env, tables.env.publishWorkflow]];
  for (const id of new Set([...Object.keys(publish.jobs), ...Object.keys(tables.env.publishJobs)])) {
    pairs.push([`publish.yml job ${id}`, publish.jobs[id]?.env, tables.env.publishJobs[id]]);
  }
  for (const [job, j] of Object.entries(publish.jobs)) {
    (j.steps ?? []).forEach((s, i) => {
      const row = tables.steps.find((r) => r.job === job && r.index === i);
      pairs.push([`publish.yml ${job} step #${i}`, s.env, row?.env]);
    });
  }
  pairs.push(['ci-pr.yml workflow', ci.env, tables.env.ciWorkflow]);
  pairs.push(['ci-pr.yml job build', ci.jobs.build?.env, tables.env.ciBuildJob]);
  if (ciStepIndex !== null) {
    pairs.push(['ci-pr.yml build npm run build step', ci.jobs.build?.steps?.[ciStepIndex]?.env, tables.env.ciBuildStep]);
  }
  return pairs
    .filter(([, actual, expected]) => !isDeepStrictEqual(envSansNodeOptions(actual), expected))
    .map(([where, actual, expected]) => ({
      rule: 'ENV' as const,
      detail: `${where} env (without NODE_OPTIONS) is ${JSON.stringify(envSansNodeOptions(actual))}, expected ${JSON.stringify(expected)}`,
    }));
}

/** R3 (L4) */
function scriptViolations(scripts: Scripts, tables: Tables): Violation[] {
  return CLOSED_SCRIPT_NAMES.filter((name) => scripts[name] !== tables.scripts[name]).map((name) => ({
    rule: 'R3' as const,
    detail: `scripts["${name}"] is ${JSON.stringify(scripts[name])}, expected ${JSON.stringify(tables.scripts[name])}`,
  }));
}

/** R5 (L3) */
function stepKeyViolations(publish: Workflow, ci: Workflow): Violation[] {
  const out: Violation[] = [];
  for (const [label, wf, jobIds] of [
    ['publish.yml', publish, Object.keys(publish.jobs)],
    ['ci-pr.yml', ci, ['build']],
  ] as const) {
    if (wf.defaults !== undefined) out.push({ rule: 'R5', detail: `${label} sets workflow defaults` });
    for (const id of jobIds) {
      const job = wf.jobs[id];
      if (job?.defaults !== undefined) out.push({ rule: 'R5', detail: `${label} job ${id} sets defaults` });
      const steps = label === 'ci-pr.yml' ? (job?.steps ?? []).filter((s) => s.run === 'npm run build') : (job?.steps ?? []);
      steps.forEach((s, i) => {
        if (s['working-directory'] !== undefined || s.shell !== undefined) {
          out.push({ rule: 'R5', detail: `${label} ${id} step #${i} sets working-directory/shell` });
        }
      });
    }
  }
  return out;
}

/** R4 (L5) */
function npmConfigViolations(pkg: Pkg, root: string): Violation[] {
  const out: Violation[] = [];
  if (existsSync(join(root, '.npmrc'))) out.push({ rule: 'R4', detail: '.npmrc exists at the repo root' });
  if (pkg.publishConfig !== undefined) out.push({ rule: 'R4', detail: 'package.json has publishConfig' });
  return out;
}

/**
 * R2: whether a closed string reaches `next build`. Throws on any string that is
 * not exactly a table value — unknown input is never interpreted.
 */
function reaches(src: string, scripts: Scripts, tables: Tables, seen: ReadonlySet<string>): boolean {
  const closed = new Set<string>([
    ...tables.steps.flatMap((r) => (r.run !== undefined ? [r.run] : [])),
    ...Object.values(tables.scripts).filter((v): v is string => v !== undefined),
  ]);
  if (!closed.has(src)) throw new Error(`not a table value: ${JSON.stringify(src)}`);

  const expandScript = (name: string): boolean => {
    if (!CLOSED_SCRIPT_NAMES.includes(name)) throw new Error(`script outside the closed set: ${name}`);
    const body = scripts[name];
    if (body === undefined || seen.has(name)) return false;
    return reaches(body, scripts, tables, new Set([...seen, name]));
  };

  for (const part of src.split(' && ')) {
    if (NEXT_BUILD_PARTS.has(part)) return true;
    const runName = part.startsWith('npm run ') ? part.slice('npm run '.length) : null;
    const names =
      runName !== null && !runName.includes(' ')
        ? [`pre${runName}`, runName, `post${runName}`]
        : (NPM_LIFECYCLE_BY_PART[part] ?? []);
    if (names.some(expandScript)) return true;
  }
  return false;
}

/** R2 / R7: the steps of publish.yml that reach `next build`, by position. */
function nextBuildSteps(publish: Workflow, scripts: Scripts, tables: Tables = REAL_TABLES): StepRef[] {
  return stepRows(publish)
    .filter((r) => r.run !== undefined && reaches(r.run, scripts, tables, new Set()))
    .map((r) => ({ job: r.job, index: r.index, name: r.name }));
}

type Heap = { mb: number } | { missing: true } | { malformed: string };

/** R4: the cap in effect for a step: closest NODE_OPTIONS, which must be exactly one flag. */
function effectiveHeap(workflow: Workflow, jobId: string, index: number): Heap {
  const job = workflow.jobs[jobId];
  const step = job?.steps?.[index];
  const holder = [step?.env, job?.env, workflow.env].find((env) => env && 'NODE_OPTIONS' in env);
  if (!holder) return { missing: true };
  return heapOf(holder.NODE_OPTIONS);
}

/** R4: a NODE_OPTIONS value must be, in full, exactly `--max-old-space-size=<decimal>`. */
function heapOf(raw: unknown): { mb: number } | { malformed: string } {
  const value = String(raw);
  const prefix = '--max-old-space-size=';
  const digits = value.startsWith(prefix) ? value.slice(prefix.length) : '';
  if (digits === '' || ![...digits].every((c) => c >= '0' && c <= '9')) return { malformed: value };
  return { mb: Number(digits) };
}

/** R4 (L2): the shape of NODE_OPTIONS at every place L2 compares, build path or not. */
function nodeOptionsShapeViolations(publish: Workflow, ci: Workflow, ciStepIndex: number | null): Violation[] {
  const places: Array<[string, Env]> = [['publish.yml workflow', publish.env]];
  for (const [id, job] of Object.entries(publish.jobs)) {
    places.push([`publish.yml job ${id}`, job.env]);
    (job.steps ?? []).forEach((s, i) => places.push([`publish.yml ${id} step #${i}`, s.env]));
  }
  places.push(['ci-pr.yml workflow', ci.env], ['ci-pr.yml job build', ci.jobs.build?.env]);
  if (ciStepIndex !== null) {
    places.push(['ci-pr.yml build npm run build step', ci.jobs.build?.steps?.[ciStepIndex]?.env]);
  }
  return places.flatMap(([where, env]) => {
    if (!env || !('NODE_OPTIONS' in env)) return [];
    const heap = heapOf(env.NODE_OPTIONS);
    return 'malformed' in heap ? [{ rule: 'R4' as const, detail: `${where} NODE_OPTIONS: ${heap.malformed}` }] : [];
  });
}

/** R6: the position of the one step of ci-pr.yml's `build` job that runs `npm run build`. */
function ciBuildStepIndex(ci: Workflow): number | Violation {
  const at = (ci.jobs.build?.steps ?? []).flatMap((s, i) => (s.run === 'npm run build' ? [i] : []));
  if (at.length !== 1) return { rule: 'R6', detail: `ci-pr.yml build has ${at.length} steps running "npm run build"` };
  return at[0];
}

interface Verdict {
  violations: Violation[];
  steps: StepRef[] | null;
  expectedMb: number | null;
}

function verify(publish: Workflow, ci: Workflow, pkg: Pkg, root = ROOT, tables: Tables = REAL_TABLES): Verdict {
  const ciAt = ciBuildStepIndex(ci);
  const ciStepIndex = typeof ciAt === 'number' ? ciAt : null;
  const violations: Violation[] = [
    ...tableViolations(publish, tables),
    ...envViolations(publish, ci, ciStepIndex, tables),
    ...nodeOptionsShapeViolations(publish, ci, ciStepIndex),
    ...scriptViolations(pkg.scripts, tables),
    ...stepKeyViolations(publish, ci),
    ...npmConfigViolations(pkg, root),
  ];

  let expectedMb: number | null = null;
  if (typeof ciAt !== 'number') violations.push(ciAt);
  else {
    const heap = effectiveHeap(ci, 'build', ciAt);
    // A malformed value is already reported as R4 by nodeOptionsShapeViolations.
    if ('malformed' in heap) expectedMb = null;
    else if ('missing' in heap) violations.push({ rule: 'EQ', detail: 'ci-pr.yml Build has no NODE_OPTIONS' });
    else expectedMb = heap.mb;
  }

  if (expectedMb !== null && expectedMb < HEAP_FLOOR_MB) {
    violations.push({ rule: 'FLOOR', detail: `ci-pr.yml Build cap ${expectedMb} < ${HEAP_FLOOR_MB}` });
  }

  if (violations.some((v) => v.rule === 'R1' || v.rule === 'R3')) return { violations, steps: null, expectedMb };

  const steps = nextBuildSteps(publish, pkg.scripts, tables);
  for (const ref of steps) {
    const heap = effectiveHeap(publish, ref.job, ref.index);
    const where = `${ref.job} #${ref.index} ${ref.name}`;
    if ('malformed' in heap) continue; // reported as R4 by nodeOptionsShapeViolations
    if ('missing' in heap) violations.push({ rule: 'EQ', detail: `${where}: missing (ci-pr Build: ${expectedMb})` });
    else if (expectedMb !== null && heap.mb !== expectedMb) {
      violations.push({ rule: 'EQ', detail: `${where}: ${heap.mb} (ci-pr Build: ${expectedMb})` });
    }
  }
  return { violations, steps, expectedMb };
}

const rules = (v: Verdict): Rule[] => [...new Set(v.violations.map((x) => x.rule))].sort();
const eqDetails = (v: Verdict): string[] => v.violations.filter((x) => x.rule === 'EQ').map((x) => x.detail);
const clone = <T>(v: T): T => structuredClone(v);

describe('publish.yml next build heap cap (Issue #4834)', () => {
  const publish = loadWorkflow(PUBLISH_YML);
  const ci = loadWorkflow(CI_PR_YML);
  const pkg = loadPackage(PACKAGE_JSON);

  let tmp: string | null = null;
  afterEach(() => {
    if (tmp) rmSync(tmp, { recursive: true, force: true });
    tmp = null;
  });
  const tmpDir = (): string => (tmp ??= mkdtempSync(join(tmpdir(), 'publish-heap-4834-')));
  const fresh = (): string => join(tmpDir(), Math.random().toString(36).slice(2));
  /** Writes a mutated copy to a temp dir and reads it back through the same loader. */
  const viaWorkflow = (wf: Workflow): Workflow => {
    const file = `${fresh()}.yml`;
    writeFileSync(file, stringify(wf));
    return loadWorkflow(file);
  };
  const viaPackage = (p: Pkg): Pkg => {
    const file = `${fresh()}.json`;
    writeFileSync(file, JSON.stringify(p));
    return loadPackage(file);
  };
  const withScripts = (s: Scripts): Pkg => viaPackage({ ...clone(pkg), scripts: s });
  const job = (wf: Workflow): Job => wf.jobs.publish;
  const stepAt = (wf: Workflow, index: number): Step => (job(wf).steps ?? [])[index];
  const ciBuildStep = (wf: Workflow): Step => (wf.jobs.build.steps ?? []).find((s) => s.run === 'npm run build') as Step;
  const BUILD = 8;
  const PUBLISH = 12;

  describe('T1 the real files', () => {
    it('is green, with exactly Build Next.js and Publish to npm (OIDC) reaching next build', () => {
      const v = verify(publish, ci, pkg);
      expect(v.violations).toEqual([]);
      expect(v.steps).toEqual([
        { job: 'publish', index: BUILD, name: 'Build Next.js' },
        { job: 'publish', index: PUBLISH, name: 'Publish to npm (OIDC)' },
      ]);
    });

    it('caps both at the value of ci-pr.yml Build, read from the real file', () => {
      const v = verify(publish, ci, pkg);
      expect(v.expectedMb).not.toBeNull();
      for (const ref of v.steps ?? []) {
        expect(effectiveHeap(publish, ref.job, ref.index)).toEqual({ mb: v.expectedMb });
      }
    });
  });

  describe('T2 positive controls on the cap (one change to the real files)', () => {
    it('a: removing the job env leaves Publish to npm uncapped', () => {
      const wf = clone(publish);
      delete job(wf).env?.NODE_OPTIONS;
      const v = verify(viaWorkflow(wf), ci, pkg);
      expect(rules(v)).toEqual(['EQ']);
      expect(eqDetails(v)).toEqual([
        `publish #${BUILD} Build Next.js: missing (ci-pr Build: ${v.expectedMb})`,
        `publish #${PUBLISH} Publish to npm (OIDC): missing (ci-pr Build: ${v.expectedMb})`,
      ]);
    });

    it('b: lowering NODE_OPTIONS on Build Next.js makes only that step differ', () => {
      const wf = clone(publish);
      stepAt(wf, BUILD).env = { NODE_OPTIONS: '--max-old-space-size=4096' };
      const v = verify(viaWorkflow(wf), ci, pkg);
      expect(rules(v)).toEqual(['EQ']);
      expect(eqDetails(v)).toEqual([`publish #${BUILD} Build Next.js: 4096 (ci-pr Build: ${v.expectedMb})`]);
    });

    it('c: changing only ci-pr.yml Build to 8192 breaks the equality on both steps', () => {
      const wf = clone(ci);
      const step = ciBuildStep(wf);
      step.env = { ...(step.env ?? {}), NODE_OPTIONS: '--max-old-space-size=8192' };
      const v = verify(publish, viaWorkflow(wf), pkg);
      expect(v.expectedMb).toBe(8192);
      expect(rules(v)).toEqual(['EQ']);
      expect(eqDetails(v)).toHaveLength(2);
    });

    it('d: in the 8c6490d5e shape (cap on Build Next.js only), removing that cap shows Build Next.js missing', () => {
      const shape = clone(publish);
      const cap = job(shape).env?.NODE_OPTIONS;
      delete job(shape).env?.NODE_OPTIONS;
      stepAt(shape, BUILD).env = { NODE_OPTIONS: cap };
      const before = verify(viaWorkflow(shape), ci, pkg);
      expect(eqDetails(before)).toEqual([
        `publish #${PUBLISH} Publish to npm (OIDC): missing (ci-pr Build: ${before.expectedMb})`,
      ]);

      const after = clone(shape);
      delete stepAt(after, BUILD).env?.NODE_OPTIONS;
      const v = verify(viaWorkflow(after), ci, pkg);
      expect(rules(v)).toEqual(['EQ']);
      expect(eqDetails(v)).toEqual([
        `publish #${BUILD} Build Next.js: missing (ci-pr Build: ${v.expectedMb})`,
        `publish #${PUBLISH} Publish to npm (OIDC): missing (ci-pr Build: ${v.expectedMb})`,
      ]);
    });

    it('lowering both sides to 4096 keeps the equality but breaks the floor', () => {
      const p = clone(publish);
      job(p).env = { NODE_OPTIONS: '--max-old-space-size=4096' };
      const c = clone(ci);
      const step = ciBuildStep(c);
      step.env = { ...(step.env ?? {}), NODE_OPTIONS: '--max-old-space-size=4096' };
      expect(rules(verify(viaWorkflow(p), viaWorkflow(c), pkg))).toEqual(['FLOOR']);
    });
  });

  describe('ENV the envs other than NODE_OPTIONS are pinned in full', () => {
    it('NPM_CONFIG_IGNORE_SCRIPTS on the publish step', () => {
      const wf = clone(publish);
      stepAt(wf, PUBLISH).env = { NPM_CONFIG_IGNORE_SCRIPTS: 'true' };
      expect(rules(verify(viaWorkflow(wf), ci, pkg))).toEqual(['ENV']);
    });

    it('NPM_CONFIG_USERCONFIG on Build Next.js', () => {
      const wf = clone(publish);
      stepAt(wf, BUILD).env = { NPM_CONFIG_USERCONFIG: '.github/build.npmrc' };
      expect(rules(verify(viaWorkflow(wf), ci, pkg))).toEqual(['ENV']);
    });

    it('NPM_CONFIG_NODE_OPTIONS on the job', () => {
      const wf = clone(publish);
      job(wf).env = { ...(job(wf).env ?? {}), NPM_CONFIG_NODE_OPTIONS: '--max-old-space-size=4096' };
      expect(rules(verify(viaWorkflow(wf), ci, pkg))).toEqual(['ENV']);
    });

    it('any key on ci-pr.yml build job env', () => {
      const wf = clone(ci);
      wf.jobs.build.env = { ...(wf.jobs.build.env ?? {}), FOO: 'bar' };
      expect(rules(verify(publish, viaWorkflow(wf), pkg))).toEqual(['ENV']);
    });
  });

  describe('R3 scripts outside the table are red', () => {
    it('an inline NODE_OPTIONS in the build script', () => {
      const s = { ...clone(pkg.scripts), build: 'NODE_OPTIONS=--max-old-space-size=4096 NODE_ENV=production next build' };
      expect(rules(verify(publish, ci, withScripts(s)))).toEqual(['R3']);
    });

    it.each([
      ['postbuild:cli', 'npm run build'],
      ['prepare', 'npm run build'],
      ['dependencies', 'NODE_OPTIONS=--max-old-space-size=4096 npm run build'],
    ])('a new %s script', (name, body) => {
      const s = { ...clone(pkg.scripts), [name]: body };
      expect(rules(verify(publish, ci, withScripts(s)))).toEqual(['R3']);
    });

    it('removing prepublishOnly: red against the table; with the table updated, Publish leaves the list', () => {
      const s = clone(pkg.scripts);
      delete s.prepublishOnly;
      expect(rules(verify(publish, ci, withScripts(s)))).toEqual(['R3']);

      const t = { ...REAL_TABLES, scripts: { ...SCRIPTS_TABLE, prepublishOnly: undefined } };
      const v = verify(publish, ci, withScripts(s), ROOT, t);
      expect(v.violations).toEqual([]);
      expect(v.steps).toEqual([{ job: 'publish', index: BUILD, name: 'Build Next.js' }]);
    });

    it('build:all without npm run build: red against the table; with the table updated, Publish leaves the list', () => {
      const s = { ...clone(pkg.scripts), 'build:all': 'npm run build:cli && npm run build:server' };
      expect(rules(verify(publish, ci, withScripts(s)))).toEqual(['R3']);

      const t = { ...REAL_TABLES, scripts: { ...SCRIPTS_TABLE, 'build:all': s['build:all'] } };
      const v = verify(publish, ci, withScripts(s), ROOT, t);
      expect(v.violations).toEqual([]);
      expect(v.steps).toEqual([{ job: 'publish', index: BUILD, name: 'Build Next.js' }]);
    });
  });

  describe('R1 steps outside the table are red', () => {
    it.each([
      ['npm run -s build'],
      ['npm --prefix . run build'],
      ['node_modules/.bin/next build'],
      ['yarn build'],
      ['echo "Hint: \\"A && npm run build && B\\""'],
      ['echo "NODE_OPTIONS=--max-old-space-size=4096" >> "$GITHUB_ENV"'],
    ])('an added step running %s', (run) => {
      const wf = clone(publish);
      job(wf).steps?.splice(PUBLISH, 0, { name: 'Added', run });
      const v = verify(viaWorkflow(wf), ci, pkg);
      expect(rules(v)).toEqual(['R1']);
      expect(v.steps).toBeNull();
    });

    it('--ignore-scripts on npm publish', () => {
      const wf = clone(publish);
      stepAt(wf, PUBLISH).run = `${RUN_PUBLISH} --ignore-scripts`;
      expect(rules(verify(viaWorkflow(wf), ci, pkg))).toEqual(['R1']);
    });

    const withSameNamedStep = (): Workflow => {
      const wf = clone(publish);
      job(wf).steps?.splice(BUILD, 0, { name: 'Build Next.js', run: 'node -v' });
      return wf;
    };
    const shiftedTables: Tables = {
      ...REAL_TABLES,
      steps: [
        ...PUBLISH_STEPS.slice(0, BUILD),
        { job: 'publish', index: BUILD, name: 'Build Next.js', run: 'node -v' },
        ...PUBLISH_STEPS.slice(BUILD).map((r) => ({ ...r, index: r.index + 1 })),
      ],
    };

    it('①: inserting a same-named `node -v` step before Build Next.js is R1, with the hint', () => {
      const v = verify(viaWorkflow(withSameNamedStep()), ci, pkg);
      expect(rules(v)).toEqual(['R1']);
      expect(v.violations[0].detail).toContain(R1_HINT);
    });

    it('②: with the table matching that copy, lowering only the real build step is EQ at its position', () => {
      expect(verify(viaWorkflow(withSameNamedStep()), ci, pkg, ROOT, shiftedTables).violations).toEqual([]);

      const wf = withSameNamedStep();
      stepAt(wf, BUILD + 1).env = { NODE_OPTIONS: '--max-old-space-size=4096' };
      const v = verify(viaWorkflow(wf), ci, pkg, ROOT, shiftedTables);
      expect(rules(v)).toEqual(['EQ']);
      expect(v.steps?.map((r) => r.index)).toEqual([BUILD + 1, PUBLISH + 1]);
      expect(eqDetails(v)).toEqual([`publish #${BUILD + 1} Build Next.js: 4096 (ci-pr Build: ${v.expectedMb})`]);
    });

    it('with the table updated, a step running npm run build:all is enumerated', () => {
      const wf = clone(publish);
      job(wf).steps?.push({ name: 'Build all', run: 'npm run build:all' });
      const rows = [...PUBLISH_STEPS, { job: 'publish', index: PUBLISH + 1, name: 'Build all', run: 'npm run build:all' }];
      const v = verify(viaWorkflow(wf), ci, pkg, ROOT, { ...REAL_TABLES, steps: rows });
      expect(v.steps?.map((r) => r.name)).toEqual(['Build Next.js', 'Publish to npm (OIDC)', 'Build all']);
    });

    it('the expander throws on a string that is not a table value', () => {
      expect(() => reaches('npm run build ', pkg.scripts, REAL_TABLES, new Set())).toThrow(/not a table value/);
    });
  });

  describe('R4 NODE_OPTIONS shape and npm config files', () => {
    it('a percentage flag next to it', () => {
      const wf = clone(publish);
      job(wf).env = { NODE_OPTIONS: `${String(job(publish).env?.NODE_OPTIONS)} --max-old-space-size-percentage=25` };
      expect(rules(verify(viaWorkflow(wf), ci, pkg))).toEqual(['R4']);
    });

    it('a multi-flag NODE_OPTIONS on a step off the build path (Security audit)', () => {
      const wf = clone(publish);
      const SECURITY_AUDIT = 6;
      expect(stepAt(wf, SECURITY_AUDIT).name).toBe('Security audit');
      stepAt(wf, SECURITY_AUDIT).env = { NODE_OPTIONS: '--max-old-space-size=6144 --import data:text/javascript,0' };
      const v = verify(viaWorkflow(wf), ci, pkg);
      expect(rules(v)).toEqual(['R4']);
      expect(v.violations.map((x) => x.detail)).toEqual([
        `publish.yml publish step #${SECURITY_AUDIT} NODE_OPTIONS: --max-old-space-size=6144 --import data:text/javascript,0`,
      ]);
    });

    it('an .npmrc at the repo root', () => {
      const root = tmpDir();
      expect(rules(verify(publish, ci, pkg, root))).toEqual([]);
      writeFileSync(join(root, '.npmrc'), 'node-options=--max-old-space-size=4096\n');
      expect(rules(verify(publish, ci, pkg, root))).toEqual(['R4']);
    });

    it('a publishConfig in package.json', () => {
      const p = viaPackage({ ...clone(pkg), publishConfig: { 'ignore-scripts': true } });
      expect(rules(verify(publish, ci, p))).toEqual(['R4']);
    });
  });

  describe('R5 / R6', () => {
    it('working-directory on Build Next.js', () => {
      const wf = clone(publish);
      stepAt(wf, BUILD)['working-directory'] = 'sub';
      expect(rules(verify(viaWorkflow(wf), ci, pkg))).toEqual(['R5']);
    });

    it('a second `npm run build` step in ci-pr.yml build', () => {
      const wf = clone(ci);
      wf.jobs.build.steps?.push({ name: 'Build again', run: 'npm run build' });
      expect(rules(verify(publish, viaWorkflow(wf), pkg))).toEqual(['R6']);
    });
  });

  describe('T4 floor', () => {
    it(`keeps ci-pr.yml Build at or above ${HEAP_FLOOR_MB} MB`, () => {
      expect(verify(publish, ci, pkg).expectedMb).toBeGreaterThanOrEqual(HEAP_FLOOR_MB);
    });
  });
});
