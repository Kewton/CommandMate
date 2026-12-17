/**
 * Every step of publish.yml that ends up running `next build` must run it under
 * the same heap cap as ci-pr.yml's Build (Issue #4834).
 *
 * ## What happened
 *
 * #4807 put `NODE_OPTIONS=--max-old-space-size=6144` on ci-pr.yml's Build only.
 * The npm publish of v0.62.0 then died with a JS heap OOM inside publish.yml's
 * `Build Next.js` (#4830 / #4831 added the cap there), and v0.62.1 died the same
 * way one step later: `npm publish` runs `prepublishOnly` (`npm run build:all`),
 * which runs `next build` a second time, in a step that had no cap. The cap was
 * patched step by step and missed twice in a row.
 *
 * ## What is asserted
 *
 * 1. The steps of publish.yml that reach `next build` are found by expanding the
 *    commands of each `run:` through package.json's scripts (`npm run <s>`, and
 *    the lifecycle scripts `npm publish` / `npm pack` / `npm ci` run), never by
 *    searching the `run:` text for the words `next build`.
 * 2. In every one of them the effective `NODE_OPTIONS` (step > job > workflow
 *    `env`) carries `--max-old-space-size=<n>` and `n` equals the value ci-pr.yml's
 *    Build runs `next build` with — compared as numbers, read from the real file.
 * 3. That ci-pr.yml value itself does not drop below a floor (T4).
 *
 * Positive controls feed the SAME functions a copy of the real files with exactly
 * one thing changed, written to a temp dir and loaded the same way.
 *
 * ## Scope
 *
 * This catches careless changes (a step added, an `env` removed, one side's value
 * changed). It does not try to see through deliberate hiding — building
 * NODE_OPTIONS from variables, `eval`, scripts that call `next` from a file, etc.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { parse, stringify } from 'yaml';

type Env = Record<string, unknown> | undefined;

interface Step {
  name?: string;
  uses?: string;
  run?: string;
  env?: Env;
}

interface Job {
  name?: string;
  env?: Env;
  steps?: Step[];
}

interface Workflow {
  env?: Env;
  jobs: Record<string, Job>;
}

type Scripts = Record<string, string>;

interface StepRef {
  job: string;
  step: string;
}

const ROOT = join(__dirname, '..', '..', '..');
const PUBLISH_YML = join(ROOT, '.github', 'workflows', 'publish.yml');
const CI_PR_YML = join(ROOT, '.github', 'workflows', 'ci-pr.yml');
const PACKAGE_JSON = join(ROOT, 'package.json');

function loadWorkflow(path: string): Workflow {
  return parse(readFileSync(path, 'utf-8')) as Workflow;
}

function loadScripts(path: string): Scripts {
  return (JSON.parse(readFileSync(path, 'utf-8')) as { scripts?: Scripts }).scripts ?? {};
}

/**
 * Splits a shell snippet into simple commands (lists of words). Commands are
 * separated by unquoted newlines, `&&`, `||`, `;` and `|`. Quoted text stays
 * inside one word, so `echo 'npm run build'` is the command `echo` with one
 * argument — never the command `npm run build`.
 */
function splitCommands(src: string): string[][] {
  const commands: string[][] = [];
  let words: string[] = [];
  let word = '';
  let inWord = false;
  let quote: '"' | "'" | null = null;

  const endWord = (): void => {
    if (inWord) words.push(word);
    word = '';
    inWord = false;
  };
  const endCommand = (): void => {
    endWord();
    if (words.length > 0) commands.push(words);
    words = [];
  };

  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quote) {
      if (c === quote) quote = null;
      else word += c;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      inWord = true;
    } else if (c === '\\' && src[i + 1] === '\n') {
      i++; // line continuation
      endWord();
    } else if (c === '#' && !inWord) {
      while (i + 1 < src.length && src[i + 1] !== '\n') i++; // comment
    } else if (c === '\n' || c === ';') {
      endCommand();
    } else if ((c === '&' || c === '|') && src[i + 1] === c) {
      i++;
      endCommand();
    } else if (c === '|') {
      endCommand();
    } else if (c === ' ' || c === '\t') {
      endWord();
    } else {
      word += c;
      inWord = true;
    }
  }
  endCommand();
  return commands;
}

/** npm lifecycle scripts each npm subcommand runs on its own. */
const LIFECYCLE: Record<string, string[]> = {
  publish: ['prepublishOnly', 'prepack', 'prepare'],
  pack: ['prepack', 'prepare'],
  ci: ['prepare'],
  install: ['prepare'],
  i: ['prepare'],
};

function reachesNextBuild(src: string, scripts: Scripts, seen: Set<string>): boolean {
  for (const raw of splitCommands(src)) {
    const start = raw.findIndex((w) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)); // skip `VAR=value` prefixes
    if (start < 0) continue;
    const words = raw.slice(start);
    const [cmd, ...args] = words[0] === 'npx' ? words.slice(1) : words;

    if (cmd === 'next' && args[0] === 'build') return true;
    if (cmd !== 'npm') continue;

    const sub = args[0];
    const targets =
      sub === 'run' || sub === 'run-script'
        ? args[1] !== undefined
          ? [args[1]]
          : []
        : (LIFECYCLE[sub] ?? []);
    for (const name of targets) {
      const body = scripts[name];
      if (body === undefined || seen.has(name)) continue;
      if (reachesNextBuild(body, scripts, new Set([...seen, name]))) return true;
    }
  }
  return false;
}

/** Part 1: every step of every job whose `run` reaches `next build`. */
function nextBuildSteps(workflow: Workflow, scripts: Scripts): StepRef[] {
  const found: StepRef[] = [];
  for (const [jobId, job] of Object.entries(workflow.jobs)) {
    for (const step of job.steps ?? []) {
      if (typeof step.run === 'string' && reachesNextBuild(step.run, scripts, new Set())) {
        found.push({ job: jobId, step: step.name ?? step.run });
      }
    }
  }
  return found;
}

/**
 * Part 2: the `--max-old-space-size` in effect for a step, as a number. The
 * closest `NODE_OPTIONS` wins (step > job > workflow) and replaces the outer one
 * entirely, so a step-level NODE_OPTIONS without the flag yields null.
 */
function effectiveHeapMb(workflow: Workflow, jobId: string, step: Step): number | null {
  const job = workflow.jobs[jobId];
  const levels = [step.env, job?.env, workflow.env];
  const holder = levels.find((env) => env !== undefined && env !== null && 'NODE_OPTIONS' in env);
  if (!holder) return null;
  const m = /(?:^|\s)--max-old-space-size=(\d+)(?:\s|$)/.exec(String(holder.NODE_OPTIONS));
  return m ? Number(m[1]) : null;
}

function findStep(workflow: Workflow, ref: StepRef): Step {
  const step = (workflow.jobs[ref.job]?.steps ?? []).find((s) => (s.name ?? s.run) === ref.step);
  if (!step) throw new Error(`step not found: ${ref.job} / ${ref.step}`);
  return step;
}

/** Part 3: the cap ci-pr.yml's Build job runs `next build` under. */
function ciBuildHeapMb(ci: Workflow, scripts: Scripts): number | null {
  const buildJobs = Object.entries(ci.jobs).filter(([, job]) => job.name === 'Build');
  if (buildJobs.length !== 1) throw new Error(`expected one job named Build, got ${buildJobs.length}`);
  const [jobId, job] = buildJobs[0];
  const refs = nextBuildSteps({ env: ci.env, jobs: { [jobId]: job } }, scripts);
  if (refs.length !== 1) throw new Error(`expected one next build step in Build, got ${refs.length}`);
  return effectiveHeapMb(ci, jobId, findStep(ci, refs[0]));
}

/** Steps whose cap is missing or differs from ci-pr.yml's Build. Empty = green. */
function heapMismatches(publish: Workflow, ci: Workflow, scripts: Scripts): string[] {
  const expected = ciBuildHeapMb(ci, scripts);
  return nextBuildSteps(publish, scripts)
    .map((ref) => ({ ref, mb: effectiveHeapMb(publish, ref.job, findStep(publish, ref)) }))
    .filter(({ mb }) => expected === null || mb !== expected)
    .map(({ ref, mb }) => `${ref.job} / ${ref.step}: ${mb} (ci-pr Build: ${expected})`);
}

/**
 * The floor for ci-pr.yml's Build cap. #4807 (ci-pr Build) and #4830 (publish)
 * both OOM'd under Node's default ~4 GB heap, and tsc was measured at ~4.6 GB
 * (#4807). The equality check alone would follow ci-pr.yml down if someone
 * lowered it there, so the floor is pinned here, in this one place.
 */
const HEAP_FLOOR_MB = 6144;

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
  /** Writes a mutated copy to a temp dir and reads it back through the same loader. */
  const roundTrip = (wf: Workflow): Workflow => {
    tmp ??= mkdtempSync(join(tmpdir(), 'publish-heap-4834-'));
    const file = join(tmp, `wf-${Math.random().toString(36).slice(2)}.yml`);
    writeFileSync(file, stringify(wf));
    return loadWorkflow(file);
  };

  describe('T1 the real files', () => {
    it('enumerates exactly the steps that reach next build, prepublishOnly included', () => {
      expect(nextBuildSteps(publish, scripts)).toEqual([
        { job: 'publish', step: 'Build Next.js' },
        { job: 'publish', step: 'Publish to npm (OIDC)' },
      ]);
    });

    it('caps every one of them at the value of ci-pr.yml Build', () => {
      const expected = ciBuildHeapMb(ci, scripts);
      expect(expected).not.toBeNull();
      for (const ref of nextBuildSteps(publish, scripts)) {
        expect(effectiveHeapMb(publish, ref.job, findStep(publish, ref)), `${ref.job} / ${ref.step}`).toBe(expected);
      }
      expect(heapMismatches(publish, ci, scripts)).toEqual([]);
    });
  });

  describe('T2 positive controls (one change to the real files)', () => {
    it('a: removing the job env leaves Publish to npm uncapped', () => {
      const wf = clone(publish);
      delete wf.jobs.publish.env?.NODE_OPTIONS;
      const mutated = roundTrip(wf);
      const ref = { job: 'publish', step: 'Publish to npm (OIDC)' };
      expect(effectiveHeapMb(mutated, ref.job, findStep(mutated, ref))).toBeNull();
      expect(heapMismatches(mutated, ci, scripts)).toContain(
        `publish / Publish to npm (OIDC): null (ci-pr Build: ${ciBuildHeapMb(ci, scripts)})`,
      );
    });

    it('b: lowering NODE_OPTIONS on Build Next.js makes only that step differ', () => {
      const wf = clone(publish);
      const step = findStep(wf, { job: 'publish', step: 'Build Next.js' });
      step.env = { ...(step.env ?? {}), NODE_OPTIONS: '--max-old-space-size=4096' };
      const mutated = roundTrip(wf);
      expect(heapMismatches(mutated, ci, scripts)).toEqual([
        `publish / Build Next.js: 4096 (ci-pr Build: ${ciBuildHeapMb(ci, scripts)})`,
      ]);
    });

    it('b2: a step-level NODE_OPTIONS without the flag replaces the job cap', () => {
      const wf = clone(publish);
      const step = findStep(wf, { job: 'publish', step: 'Build Next.js' });
      step.env = { NODE_OPTIONS: '--enable-source-maps' };
      const mutated = roundTrip(wf);
      expect(heapMismatches(mutated, ci, scripts)).toHaveLength(1);
    });

    it('c: changing only ci-pr.yml Build to 8192 breaks the equality', () => {
      const wf = clone(ci);
      const [jobId] = Object.entries(wf.jobs).find(([, job]) => job.name === 'Build') ?? [];
      const ref = nextBuildSteps({ jobs: { [jobId as string]: wf.jobs[jobId as string] } }, scripts)[0];
      const step = findStep(wf, ref);
      step.env = { ...(step.env ?? {}), NODE_OPTIONS: '--max-old-space-size=8192' };
      const mutated = roundTrip(wf);
      expect(ciBuildHeapMb(mutated, scripts)).toBe(8192);
      expect(heapMismatches(publish, mutated, scripts)).toHaveLength(2);
    });

    it('reads the value as a number next to other flags', () => {
      const wf = clone(publish);
      const step = findStep(wf, { job: 'publish', step: 'Build Next.js' });
      step.env = { NODE_OPTIONS: `--enable-source-maps --max-old-space-size=${ciBuildHeapMb(ci, scripts)} --trace-warnings` };
      expect(heapMismatches(roundTrip(wf), ci, scripts)).toEqual([]);
    });
  });

  describe('T3 the enumeration follows scripts, not text', () => {
    it('drops Publish to npm when prepublishOnly is gone', () => {
      const s = clone(scripts);
      delete s.prepublishOnly;
      expect(nextBuildSteps(publish, s)).toEqual([{ job: 'publish', step: 'Build Next.js' }]);
    });

    it('drops Publish to npm when build:all no longer runs npm run build', () => {
      const s = clone(scripts);
      s['build:all'] = 'npm run build:cli && npm run build:server';
      expect(nextBuildSteps(publish, s)).toEqual([{ job: 'publish', step: 'Build Next.js' }]);
    });

    it('does not count quoted text as a command', () => {
      const wf = clone(publish);
      wf.jobs.publish.steps?.push({ name: 'Echo only', run: "echo 'npm run build' && echo \"next build\"" });
      expect(nextBuildSteps(wf, scripts).map((r) => r.step)).not.toContain('Echo only');
    });

    it('counts a step that runs npm run build:all directly', () => {
      const wf = clone(publish);
      wf.jobs.publish.steps?.push({ name: 'Build all', run: 'set -e\nnpm run build:all' });
      expect(nextBuildSteps(wf, scripts).map((r) => r.step)).toContain('Build all');
    });

    it('counts a prepare script that npm ci would run', () => {
      const s = { ...clone(scripts), prepare: 'npm run build' };
      expect(nextBuildSteps(publish, s).map((r) => r.step)).toContain('Install dependencies');
    });
  });

  describe('T4 floor', () => {
    it(`keeps ci-pr.yml Build at or above ${HEAP_FLOOR_MB} MB`, () => {
      expect(ciBuildHeapMb(ci, scripts)).toBeGreaterThanOrEqual(HEAP_FLOOR_MB);
    });
  });
});
