/**
 * Every step of publish.yml that ends up running `next build` must run it under
 * the same heap cap as ci-pr.yml's Build (Issue #4834).
 *
 * Scope: steps, `run:` texts, scripts and NODE_OPTIONS flags outside the tables
 * below are not interpreted — they are red. Deliberate hiding (building the value
 * from variables, etc.) is for review, not for this test.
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
 * - R1: every step of publish.yml is pinned, by job id and position, to the table
 *   `PUBLISH_STEPS` — the full `run:` text (or `uses` + `with`). Any added,
 *   removed, reordered or edited step is red before anything is enumerated.
 * - R3: every package.json script npm may run on the way (the closed name set
 *   `CLOSED_SCRIPT_NAMES`) must equal `SCRIPTS_TABLE` in full, or be undefined.
 * - R2: the steps that reach `next build` are derived only from those two closed
 *   tables: `npm run X` expands scripts[X] (with preX / postX), the npm commands
 *   in `NPM_LIFECYCLE_BY_PART` expand the lifecycle scripts npm runs for them.
 *   The expander throws on any string that is not exactly a table value, so it
 *   never interprets unknown input. Splitting on `' && '` is allowed only because
 *   the input is closed: if it changes, R1 / R3 are red first.
 * - R4: NODE_OPTIONS must be, in full, `--max-old-space-size=<n>` (step > job >
 *   workflow env, the closest wins); any other shape is red. No env may set
 *   `NPM_CONFIG_NODE_OPTIONS` and there must be no `.npmrc` at the repo root.
 * - R5: no `working-directory` / `shell` on the steps, no `defaults`.
 * - R6: ci-pr.yml's `build` job has exactly one step whose run is `npm run build`;
 *   its cap (read with R4's strictness) is the expected value. Rewriting
 *   `$GITHUB_ENV` from another step of that job is out of scope.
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

interface StepRow {
  job: string;
  index: number;
  name?: string;
  run?: string;
  uses?: string;
  with?: Record<string, unknown>;
}

interface StepRef {
  job: string;
  index: number;
  name: string | undefined;
}

type Rule = 'R1' | 'R3' | 'R4' | 'R5' | 'R6' | 'EQ' | 'FLOOR';

interface Violation {
  rule: Rule;
  detail: string;
}

interface Tables {
  steps: StepRow[];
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

/** R1: every step of publish.yml, in order, with its full run (or uses + with). */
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
  },
  { job: 'publish', index: 8, name: 'Build Next.js', run: 'npm run build' },
  { job: 'publish', index: 9, name: 'Build CLI', run: 'npm run build:cli' },
  { job: 'publish', index: 10, name: 'Build server', run: 'npm run build:server' },
  { job: 'publish', index: 11, name: 'Check package size', run: RUN_CHECK_PACKAGE_SIZE },
  { job: 'publish', index: 12, name: 'Publish to npm (OIDC)', run: RUN_PUBLISH },
];

/**
 * R3: the scripts npm can run from the steps above — the ones `npm run` reaches
 * (with their pre / post) and the lifecycle scripts of `npm ci` / `npm pack` /
 * `npm publish` (docs.npmjs.com/cli/v11/using-npm/scripts, "Life Cycle Operation
 * Order").
 */
const CLOSED_SCRIPT_NAMES = [
  'build',
  'build:cli',
  'build:server',
  'build:all',
  'prebuild',
  'postbuild',
  'prebuild:cli',
  'postbuild:cli',
  'prebuild:server',
  'postbuild:server',
  'prebuild:all',
  'postbuild:all',
  'preinstall',
  'install',
  'postinstall',
  'preprepare',
  'prepare',
  'postprepare',
  'prepack',
  'postpack',
  'prepublish',
  'prepublishOnly',
  'publish',
  'postpublish',
] as const;

/** R3: the full value of each closed name (absent = must be undefined). */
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
  [RUN_NPM_CI]: ['preinstall', 'install', 'postinstall', 'prepublish', 'preprepare', 'prepare', 'postprepare'],
  [RUN_CHECK_PACKAGE_SIZE]: ['prepack', 'prepare', 'postpack'],
  [RUN_PUBLISH]: ['prepublishOnly', 'prepack', 'prepare', 'postpack', 'publish', 'postpublish'],
};

/**
 * The floor for ci-pr.yml's Build cap. #4807 (ci-pr Build) and #4830 (publish)
 * both OOM'd under Node's default ~4 GB heap, and tsc was measured at ~4.6 GB
 * (#4807). Equality alone would follow ci-pr.yml down, so the floor is pinned
 * here, in this one place.
 */
const HEAP_FLOOR_MB = 6144;

const REAL_TABLES: Tables = { steps: PUBLISH_STEPS, scripts: SCRIPTS_TABLE };

function loadWorkflow(path: string): Workflow {
  return parse(readFileSync(path, 'utf-8')) as Workflow;
}

function loadScripts(path: string): Scripts {
  return (JSON.parse(readFileSync(path, 'utf-8')) as { scripts?: Scripts }).scripts ?? {};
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

/** R1 */
function tableViolations(publish: Workflow, tables: Tables): Violation[] {
  const actual = stepRows(publish);
  if (isDeepStrictEqual(actual, tables.steps)) return [];
  const n = Math.max(actual.length, tables.steps.length);
  for (let i = 0; i < n; i++) {
    if (!isDeepStrictEqual(actual[i], tables.steps[i])) {
      return [{ rule: 'R1', detail: `step #${i}: ${JSON.stringify(actual[i])} is not ${JSON.stringify(tables.steps[i])}` }];
    }
  }
  return [{ rule: 'R1', detail: 'steps differ from PUBLISH_STEPS' }];
}

/** R3 */
function scriptViolations(scripts: Scripts, tables: Tables): Violation[] {
  return CLOSED_SCRIPT_NAMES.filter((name) => scripts[name] !== tables.scripts[name]).map((name) => ({
    rule: 'R3' as const,
    detail: `scripts["${name}"] is ${JSON.stringify(scripts[name])}, expected ${JSON.stringify(tables.scripts[name])}`,
  }));
}

/** R5 */
function stepKeyViolations(publish: Workflow, ci: Workflow): Violation[] {
  const out: Violation[] = [];
  const checkSteps = (label: string, steps: Step[]): void => {
    steps.forEach((s, i) => {
      if (s['working-directory'] !== undefined || s.shell !== undefined) {
        out.push({ rule: 'R5', detail: `${label} step #${i} sets working-directory/shell` });
      }
    });
  };
  for (const [label, wf, jobIds] of [
    ['publish.yml', publish, Object.keys(publish.jobs)],
    ['ci-pr.yml', ci, ['build']],
  ] as const) {
    if (wf.defaults !== undefined) out.push({ rule: 'R5', detail: `${label} sets workflow defaults` });
    for (const id of jobIds) {
      const job = wf.jobs[id];
      if (job?.defaults !== undefined) out.push({ rule: 'R5', detail: `${label} job ${id} sets defaults` });
      checkSteps(`${label} ${id}`, label === 'ci-pr.yml' ? (job?.steps ?? []).filter((s) => s.run === 'npm run build') : (job?.steps ?? []));
    }
  }
  return out;
}

function isNpmConfigNodeOptions(key: string): boolean {
  return key.toLowerCase().split('-').join('_') === 'npm_config_node_options';
}

/** R4 (env keys and .npmrc) */
function npmConfigViolations(publish: Workflow, ci: Workflow, root: string): Violation[] {
  const envs: Array<[string, Env]> = [['publish.yml workflow', publish.env]];
  for (const [id, job] of Object.entries(publish.jobs)) {
    envs.push([`publish.yml job ${id}`, job.env]);
    (job.steps ?? []).forEach((s, i) => envs.push([`publish.yml ${id} step #${i}`, s.env]));
  }
  envs.push(['ci-pr.yml workflow', ci.env], ['ci-pr.yml job build', ci.jobs.build?.env]);
  (ci.jobs.build?.steps ?? []).forEach((s, i) => envs.push([`ci-pr.yml build step #${i}`, s.env]));

  const out: Violation[] = envs
    .filter(([, env]) => env && Object.keys(env).some(isNpmConfigNodeOptions))
    .map(([where]) => ({ rule: 'R4' as const, detail: `${where} sets NPM_CONFIG_NODE_OPTIONS` }));
  if (existsSync(join(root, '.npmrc'))) out.push({ rule: 'R4', detail: '.npmrc exists at the repo root' });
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
    if (!(CLOSED_SCRIPT_NAMES as readonly string[]).includes(name)) throw new Error(`script outside the closed set: ${name}`);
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
  const value = String(holder.NODE_OPTIONS);
  const prefix = '--max-old-space-size=';
  const digits = value.startsWith(prefix) ? value.slice(prefix.length) : '';
  if (digits === '' || ![...digits].every((c) => c >= '0' && c <= '9')) return { malformed: value };
  return { mb: Number(digits) };
}

/** R6: the cap ci-pr.yml's `build` job runs `npm run build` with. */
function ciBuildHeap(ci: Workflow): { heap: Heap } | { violation: Violation } {
  const steps = ci.jobs.build?.steps ?? [];
  const at = steps.flatMap((s, i) => (s.run === 'npm run build' ? [i] : []));
  if (at.length !== 1) {
    return { violation: { rule: 'R6', detail: `ci-pr.yml build has ${at.length} steps running "npm run build"` } };
  }
  return { heap: effectiveHeap(ci, 'build', at[0]) };
}

interface Verdict {
  violations: Violation[];
  steps: StepRef[] | null;
  expectedMb: number | null;
}

function verify(publish: Workflow, ci: Workflow, scripts: Scripts, root = ROOT, tables: Tables = REAL_TABLES): Verdict {
  const violations: Violation[] = [
    ...tableViolations(publish, tables),
    ...scriptViolations(scripts, tables),
    ...stepKeyViolations(publish, ci),
    ...npmConfigViolations(publish, ci, root),
  ];

  let expectedMb: number | null = null;
  const ciHeap = ciBuildHeap(ci);
  if ('violation' in ciHeap) violations.push(ciHeap.violation);
  else if ('malformed' in ciHeap.heap) violations.push({ rule: 'R4', detail: `ci-pr.yml Build NODE_OPTIONS: ${ciHeap.heap.malformed}` });
  else if ('missing' in ciHeap.heap) violations.push({ rule: 'EQ', detail: 'ci-pr.yml Build has no NODE_OPTIONS' });
  else expectedMb = ciHeap.heap.mb;

  if (expectedMb !== null && expectedMb < HEAP_FLOOR_MB) {
    violations.push({ rule: 'FLOOR', detail: `ci-pr.yml Build cap ${expectedMb} < ${HEAP_FLOOR_MB}` });
  }

  if (violations.some((v) => v.rule === 'R1' || v.rule === 'R3')) return { violations, steps: null, expectedMb };

  const steps = nextBuildSteps(publish, scripts, tables);
  for (const ref of steps) {
    const heap = effectiveHeap(publish, ref.job, ref.index);
    const where = `${ref.job} #${ref.index} ${ref.name}`;
    if ('malformed' in heap) violations.push({ rule: 'R4', detail: `${where}: NODE_OPTIONS ${heap.malformed}` });
    else if ('missing' in heap) violations.push({ rule: 'EQ', detail: `${where}: missing (ci-pr Build: ${expectedMb})` });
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
  const scripts = loadScripts(PACKAGE_JSON);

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
  const viaScripts = (s: Scripts): Scripts => {
    const file = `${fresh()}.json`;
    writeFileSync(file, JSON.stringify({ scripts: s }));
    return loadScripts(file);
  };
  const job = (wf: Workflow): Job => wf.jobs.publish;
  const stepAt = (wf: Workflow, index: number): Step => (job(wf).steps ?? [])[index];
  const BUILD = 8;
  const PUBLISH = 12;

  describe('T1 the real files', () => {
    it('is green, with exactly Build Next.js and Publish to npm (OIDC) reaching next build', () => {
      const v = verify(publish, ci, scripts);
      expect(v.violations).toEqual([]);
      expect(v.steps).toEqual([
        { job: 'publish', index: BUILD, name: 'Build Next.js' },
        { job: 'publish', index: PUBLISH, name: 'Publish to npm (OIDC)' },
      ]);
    });

    it('caps both at the value of ci-pr.yml Build, read from the real file', () => {
      const v = verify(publish, ci, scripts);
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
      const v = verify(viaWorkflow(wf), ci, scripts);
      expect(rules(v)).toEqual(['EQ']);
      expect(eqDetails(v)).toEqual([
        `publish #${BUILD} Build Next.js: missing (ci-pr Build: ${v.expectedMb})`,
        `publish #${PUBLISH} Publish to npm (OIDC): missing (ci-pr Build: ${v.expectedMb})`,
      ]);
    });

    it('b: lowering NODE_OPTIONS on Build Next.js makes only that step differ', () => {
      const wf = clone(publish);
      stepAt(wf, BUILD).env = { NODE_OPTIONS: '--max-old-space-size=4096' };
      const v = verify(viaWorkflow(wf), ci, scripts);
      expect(rules(v)).toEqual(['EQ']);
      expect(eqDetails(v)).toEqual([`publish #${BUILD} Build Next.js: 4096 (ci-pr Build: ${v.expectedMb})`]);
    });

    it('c: changing only ci-pr.yml Build to 8192 breaks the equality on both steps', () => {
      const wf = clone(ci);
      const step = (wf.jobs.build.steps ?? []).find((s) => s.run === 'npm run build') as Step;
      step.env = { ...(step.env ?? {}), NODE_OPTIONS: '--max-old-space-size=8192' };
      const v = verify(publish, viaWorkflow(wf), scripts);
      expect(v.expectedMb).toBe(8192);
      expect(rules(v)).toEqual(['EQ']);
      expect(eqDetails(v)).toHaveLength(2);
    });

    it('d: in the 8c6490d5e shape (cap on Build Next.js only), removing that cap shows Build Next.js missing', () => {
      const shape = clone(publish);
      const cap = job(shape).env?.NODE_OPTIONS;
      delete job(shape).env?.NODE_OPTIONS;
      stepAt(shape, BUILD).env = { NODE_OPTIONS: cap };
      const before = verify(viaWorkflow(shape), ci, scripts);
      expect(eqDetails(before)).toEqual([
        `publish #${PUBLISH} Publish to npm (OIDC): missing (ci-pr Build: ${before.expectedMb})`,
      ]);

      const after = clone(shape);
      delete stepAt(after, BUILD).env?.NODE_OPTIONS;
      const v = verify(viaWorkflow(after), ci, scripts);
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
      const step = (c.jobs.build.steps ?? []).find((s) => s.run === 'npm run build') as Step;
      step.env = { ...(step.env ?? {}), NODE_OPTIONS: '--max-old-space-size=4096' };
      expect(rules(verify(viaWorkflow(p), viaWorkflow(c), scripts))).toEqual(['FLOOR']);
    });
  });

  describe('R3 scripts outside the table are red', () => {
    it('an inline NODE_OPTIONS in the build script', () => {
      const s = { ...clone(scripts), build: 'NODE_OPTIONS=--max-old-space-size=4096 NODE_ENV=production next build' };
      expect(rules(verify(publish, ci, viaScripts(s)))).toEqual(['R3']);
    });

    it.each([['postbuild:cli'], ['prepare']])('a new %s script', (name) => {
      const s = { ...clone(scripts), [name]: 'npm run build' };
      expect(rules(verify(publish, ci, viaScripts(s)))).toEqual(['R3']);
    });

    it('removing prepublishOnly: red against the table; with the table updated, Publish leaves the list', () => {
      const s = clone(scripts);
      delete s.prepublishOnly;
      expect(rules(verify(publish, ci, viaScripts(s)))).toEqual(['R3']);

      const t = { ...REAL_TABLES, scripts: { ...SCRIPTS_TABLE, prepublishOnly: undefined } };
      const v = verify(publish, ci, viaScripts(s), ROOT, t);
      expect(v.violations).toEqual([]);
      expect(v.steps).toEqual([{ job: 'publish', index: BUILD, name: 'Build Next.js' }]);
    });

    it('build:all without npm run build: red against the table; with the table updated, Publish leaves the list', () => {
      const s = { ...clone(scripts), 'build:all': 'npm run build:cli && npm run build:server' };
      expect(rules(verify(publish, ci, viaScripts(s)))).toEqual(['R3']);

      const t = { ...REAL_TABLES, scripts: { ...SCRIPTS_TABLE, 'build:all': s['build:all'] } };
      const v = verify(publish, ci, viaScripts(s), ROOT, t);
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
      const v = verify(viaWorkflow(wf), ci, scripts);
      expect(rules(v)).toEqual(['R1']);
      expect(v.steps).toBeNull();
    });

    it('--ignore-scripts on npm publish', () => {
      const wf = clone(publish);
      stepAt(wf, PUBLISH).run = `${RUN_PUBLISH} --ignore-scripts`;
      expect(rules(verify(viaWorkflow(wf), ci, scripts))).toEqual(['R1']);
    });

    it('a same-named `node -v` step before Build Next.js: red; with the table updated, the cap is read by position', () => {
      const wf = clone(publish);
      job(wf).steps?.splice(BUILD, 0, { name: 'Build Next.js', run: 'node -v' });
      stepAt(wf, BUILD + 1).env = { NODE_OPTIONS: '--max-old-space-size=4096' };
      const mutated = viaWorkflow(wf);
      expect(rules(verify(mutated, ci, scripts))).toEqual(['R1']);

      const rows = [
        ...PUBLISH_STEPS.slice(0, BUILD),
        { job: 'publish', index: BUILD, name: 'Build Next.js', run: 'node -v' },
        ...PUBLISH_STEPS.slice(BUILD).map((r) => ({ ...r, index: r.index + 1 })),
      ];
      const v = verify(mutated, ci, scripts, ROOT, { ...REAL_TABLES, steps: rows });
      expect(v.steps?.map((r) => r.index)).toEqual([BUILD + 1, PUBLISH + 1]);
      expect(eqDetails(v)).toEqual([`publish #${BUILD + 1} Build Next.js: 4096 (ci-pr Build: ${v.expectedMb})`]);
    });

    it('with the table updated, a step running npm run build:all is enumerated', () => {
      const wf = clone(publish);
      job(wf).steps?.push({ name: 'Build all', run: 'npm run build:all' });
      const rows = [...PUBLISH_STEPS, { job: 'publish', index: PUBLISH + 1, name: 'Build all', run: 'npm run build:all' }];
      const v = verify(viaWorkflow(wf), ci, scripts, ROOT, { ...REAL_TABLES, steps: rows });
      expect(v.steps?.map((r) => r.name)).toEqual(['Build Next.js', 'Publish to npm (OIDC)', 'Build all']);
    });

    it('the expander throws on a string that is not a table value', () => {
      expect(() => reaches('npm run build ', scripts, REAL_TABLES, new Set())).toThrow(/not a table value/);
    });
  });

  describe('R4 NODE_OPTIONS must be exactly one --max-old-space-size', () => {
    it('a percentage flag next to it', () => {
      const wf = clone(publish);
      job(wf).env = { NODE_OPTIONS: `${String(job(publish).env?.NODE_OPTIONS)} --max-old-space-size-percentage=25` };
      expect(rules(verify(viaWorkflow(wf), ci, scripts))).toEqual(['R4']);
    });

    it.each([['NPM_CONFIG_NODE_OPTIONS'], ['npm-config-node-options']])('%s in an env', (key) => {
      const wf = clone(publish);
      job(wf).env = { ...(job(wf).env ?? {}), [key]: '--max-old-space-size=4096' };
      expect(rules(verify(viaWorkflow(wf), ci, scripts))).toEqual(['R4']);
    });

    it('an .npmrc at the repo root', () => {
      const root = tmpDir();
      expect(rules(verify(publish, ci, scripts, root))).toEqual([]);
      writeFileSync(join(root, '.npmrc'), 'node-options=--max-old-space-size=4096\n');
      expect(rules(verify(publish, ci, scripts, root))).toEqual(['R4']);
    });
  });

  describe('R5 / R6', () => {
    it('working-directory on Build Next.js', () => {
      const wf = clone(publish);
      stepAt(wf, BUILD)['working-directory'] = 'sub';
      expect(rules(verify(viaWorkflow(wf), ci, scripts))).toEqual(['R5']);
    });

    it('a second `npm run build` step in ci-pr.yml build', () => {
      const wf = clone(ci);
      wf.jobs.build.steps?.push({ name: 'Build again', run: 'npm run build' });
      expect(rules(verify(publish, viaWorkflow(wf), scripts))).toEqual(['R6']);
    });
  });

  describe('T4 floor', () => {
    it(`keeps ci-pr.yml Build at or above ${HEAP_FLOOR_MB} MB`, () => {
      expect(verify(publish, ci, scripts).expectedMb).toBeGreaterThanOrEqual(HEAP_FLOOR_MB);
    });
  });
});
