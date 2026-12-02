/**
 * milestone-check.mjs — the read-only Milestone consistency check (Issue #4642 PR-1,
 * docs/design/milestone-check-4642.md §2・§3・§4・§5・§6).
 *
 * Every `git` / `gh` answer is the raw text the real command prints, fed through a fake
 * spawnSync; nothing reaches GitHub, no worktree is created, and the only files are under
 * `os.tmpdir()`. The tool is imported inside each test (`await tool()`), so the first commit
 * of this file is red with `Cannot find module …/milestone-check.mjs` for every case.
 *
 * Table of cases (brief T1〜T8):
 *  - T1 the judgement table: 2 states × 5 milestones × 7 evidence kinds = 70 rows
 *  - T2 each read × { ok, fail, timeout, limit, unreadable JSON, shape } → exit 61
 *  - T3 the allow table and the recorded calls (nothing outside it is called)
 *  - T4 keys from directories, branches, PR bodies/titles and plan items; keyless rows
 *  - T5 settings (current missing / not a milestone / closed / bad shape) → exit 2
 *  - T6 the summary --md text, verbatim
 *  - T7 today's Sprint 12/13 drift (plan-4642.md (5)) as a fixture
 *  - T8 the deadline: a result that comes back after it is not used → exit 61
 *
 * @vitest-environment node
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const MODULE = '../../../../scripts/orchestrate/milestone-check.mjs';
const REPO = 'Owner/Thing';
const BASE = 'develop';
const MERGED_FROM = '2026-11-13';
const WALL_NOW = Date.parse('2026-11-27T12:00:00Z');

type Tool = typeof import('../../../../scripts/orchestrate/milestone-check.mjs');
let cached: Tool | undefined;
/** The tool, imported lazily: a missing module (the test-first commit) makes every test red. */
async function tool(): Promise<Tool> {
  if (cached === undefined) cached = (await import(MODULE)) as Tool;
  return cached;
}

// ---------------------------------------------------------------------------
// The fake world
// ---------------------------------------------------------------------------

interface Call {
  cmd: string;
  args: string[];
  cwd?: string;
  timeout?: number;
}
interface Answer {
  status: number | null;
  stdout?: string;
  stderr?: string;
  error?: { code?: string };
}
interface Ms {
  title: string;
  state: 'open' | 'closed';
  open: number;
  closed?: number;
}
interface IssueRow {
  number: number;
  state: 'OPEN' | 'CLOSED';
  title?: string;
  milestone: string | null;
  labels?: string[];
}
interface Wt {
  path: string;
  branch: string | null;
}
interface PrRow {
  number: number;
  head: string;
  title?: string;
  body?: string;
  state: 'open' | 'merged';
  mergedAt?: string;
}
type ReadName = 'worktrees' | 'revParse' | 'revList' | 'milestones' | 'issueList' | 'openPrs' | 'mergedPrs' | 'timeline' | 'roadmap';

interface World {
  root: string;
  milestones: Ms[];
  issues: IssueRow[];
  worktrees: Wt[];
  prs: PrRow[];
  /** per branch rev-list count; 'fail' / 'timeout' allowed. */
  revList?: Record<string, number | 'fail' | 'timeout'>;
  /** REST shape, as `gh api …/timeline` prints it: the time is `created_at` (#4642 r2). */
  timeline?: Record<number, Array<{ event: string; created_at?: string; milestone?: string }> | 'fail'>;
  roadmapComments?: string[] | 'fail';
  /** `gh issue view <N> --json number,state,milestone,labels` per hidden key (r1). */
  issueViews?: Record<number, { state: 'OPEN' | 'CLOSED'; milestone?: string | null; labels?: string[] } | 'fail' | 'timeout' | 'unparsable'>;
  /** A read that fails wholesale (status / error / raw stdout). */
  fail?: Partial<Record<ReadName, Answer>>;
  /** Override one exact `cmd args` answer. */
  override?: Record<string, Answer>;
  plan?: string | null;
}

const DEFAULT_YAML = 'version: 1\nrepo: Owner/Thing\nbase: develop\nmilestone:\n  current: "Sprint 13"\n  roadmapIssue: 4461\n  mergedWindowDays: 14\n';

const temps: string[] = [];
let savedHome: string | undefined;
let savedLockRoot: string | undefined;
let home: string;
let lockRoot: string;

beforeEach(() => {
  savedHome = process.env.HOME;
  savedLockRoot = process.env.CM_VERIFY_LOCK_ROOT;
  home = mkTemp('milestone-4642-home-');
  lockRoot = mkTemp('milestone-4642-lock-');
  process.env.HOME = home;
  process.env.CM_VERIFY_LOCK_ROOT = lockRoot;
});
afterEach(() => {
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
  if (savedLockRoot === undefined) delete process.env.CM_VERIFY_LOCK_ROOT;
  else process.env.CM_VERIFY_LOCK_ROOT = savedLockRoot;
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  cached = undefined;
});

function mkTemp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

function repoWith(yaml: string | null): string {
  const root = mkTemp('milestone-4642-repo-');
  if (yaml !== null) {
    fs.mkdirSync(path.join(root, '.commandmate'));
    fs.writeFileSync(path.join(root, '.commandmate', 'flow.yaml'), yaml);
  }
  return root;
}

const dirOf = (root: string) => path.dirname(root);
/** A sibling worktree path whose basename is the real name, so the directory key is exercised too. */
const wtPath = (root: string, name: string) => path.join(dirOf(root), name.replace(/\//g, '-'));

function porcelain(w: World): string {
  const blocks = [`worktree ${w.root}\nHEAD ${'a'.repeat(40)}\nbranch refs/heads/${BASE}\n`];
  for (const wt of w.worktrees) {
    if (wt.branch === null) blocks.push(`worktree ${wt.path}\nHEAD ${'d'.repeat(40)}\ndetached\n`);
    else blocks.push(`worktree ${wt.path}\nHEAD ${'b'.repeat(40)}\nbranch refs/heads/${wt.branch}\n`);
  }
  return blocks.join('\n');
}

const milestoneJson = (w: World) =>
  JSON.stringify(w.milestones.map((m, i) => ({ number: i + 1, title: m.title, state: m.state, open_issues: m.open, closed_issues: m.closed ?? 0 })));

const issueJson = (rows: IssueRow[]) =>
  JSON.stringify(rows.map((r) => ({ number: r.number, state: r.state, title: r.title ?? `issue ${r.number}`, labels: (r.labels ?? []).map((name) => ({ name })), closedAt: null })));

const prJson = (rows: PrRow[], kind: 'open' | 'merged') =>
  JSON.stringify(
    rows
      .filter((p) => p.state === kind)
      .map((p) => ({
        number: p.number,
        headRefName: p.head,
        title: p.title ?? `pr ${p.number}`,
        body: p.body ?? '',
        ...(kind === 'merged' ? { mergedAt: p.mergedAt ?? '2026-11-20T10:00:00Z' } : {}),
      })),
  );

const branchOf = (arg: string): string => {
  const m = /^refs\/remotes\/origin\/[^.]+\.\.refs\/heads\/(.+)$/.exec(arg);
  return m ? m[1] : '';
};

/** A spawnSync that answers from `w`, recording each call. */
function fakeSpawn(w: World, calls: Call[], hooks: { before?: (c: Call) => void } = {}) {
  return (cmd: string, args: string[], options: { cwd?: string; timeout?: number }): Answer => {
    const call: Call = { cmd, args: [...args], cwd: options?.cwd, timeout: options?.timeout };
    calls.push(call);
    hooks.before?.(call);
    const key = `${cmd} ${args.join(' ')}`;
    if (w.override?.[key]) return w.override[key];
    const ok = (stdout: string): Answer => ({ status: 0, stdout, stderr: '' });
    const fail = (name: ReadName): Answer | undefined => w.fail?.[name];
    if (cmd === 'git') {
      if (key === 'git rev-parse --path-format=absolute --git-common-dir') return fail('revParse') ?? ok(`${w.root}/.git\n`);
      if (key === 'git worktree list --porcelain') return fail('worktrees') ?? ok(porcelain(w));
      if (args[0] === 'rev-list') {
        const f = fail('revList');
        if (f) return f;
        const branch = branchOf(args[2]);
        const v = w.revList?.[branch] ?? 0;
        if (v === 'fail') return { status: 1, stdout: '', stderr: 'boom' };
        if (v === 'timeout') return { status: null, error: { code: 'ETIMEDOUT' } };
        return ok(`${v}\n`);
      }
      if (key === 'git remote get-url origin') return ok('git@github.com:Owner/Thing.git\n');
      if (key === 'git rev-parse --verify refs/remotes/origin/develop') return ok(`${'c'.repeat(40)}\n`);
      return { status: 1, stdout: '', stderr: `unexpected git ${key}` };
    }
    if (cmd === 'gh') {
      if (args[0] === 'api' && args[1] && args[1].includes('/milestones')) return fail('milestones') ?? ok(milestoneJson(w));
      if (args[0] === 'api' && args.includes('--paginate')) {
        const f = fail('timeline');
        if (f) return f;
        const n = Number(/\/issues\/(\d+)\/timeline/.exec(args[args.length - 1])?.[1]);
        const events = w.timeline?.[n] ?? [];
        if (events === 'fail') return { status: 1, stdout: '', stderr: 'boom' };
        // The REST shape: `created_at`, and a non-milestone event has no time at all.
        return ok(JSON.stringify(events.map((e) => ({ event: e.event, ...(e.created_at === undefined ? {} : { created_at: e.created_at }), milestone: e.milestone ? { title: e.milestone } : null }))));
      }
      if (args[0] === 'issue' && args[1] === 'list') {
        const f = fail('issueList');
        if (f) return f;
        const title = args[args.indexOf('--milestone') + 1];
        return ok(issueJson(w.issues.filter((i) => i.milestone === title)));
      }
      if (args[0] === 'issue' && args[1] === 'view') {
        const fields = args[args.indexOf('--json') + 1];
        const n = Number(args[2]);
        if (fields === 'number,state,milestone,labels') {
          const v = w.issueViews?.[n];
          if (v === undefined) return ok(JSON.stringify({ number: n, state: 'OPEN', milestone: null, labels: [] }));
          if (v === 'fail') return { status: 1, stdout: '', stderr: 'boom' };
          if (v === 'timeout') return { status: null, error: { code: 'ETIMEDOUT' } };
          if (v === 'unparsable') return ok('{"state":');
          return ok(JSON.stringify({ number: n, state: v.state, milestone: v.milestone ? { title: v.milestone } : null, labels: (v.labels ?? []).map((name) => ({ name })) }));
        }
        const f = fail('roadmap');
        if (f) return f;
        const comments = w.roadmapComments === undefined ? [] : w.roadmapComments;
        if (comments === 'fail') return { status: 1, stdout: '', stderr: 'boom' };
        return ok(JSON.stringify({ comments: comments.map((createdAt) => ({ createdAt })) }));
      }
      if (args[0] === 'pr' && args[1] === 'list') {
        const state = args[args.indexOf('--state') + 1];
        const f = fail(state === 'open' ? 'openPrs' : 'mergedPrs');
        if (f) return f;
        return ok(prJson(w.prs, state as 'open' | 'merged'));
      }
      return { status: 127, stdout: '', stderr: `unexpected gh ${key}` };
    }
    return { status: 127, stdout: '', stderr: 'not found' };
  };
}

interface RunOptions {
  monoNow?: () => number;
  hooks?: { before?: (c: Call) => void };
  deadlineMono?: number;
}

async function runCli(w: World, argv: string[], extra: RunOptions = {}) {
  const { main } = await tool();
  const calls: Call[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const code = main(argv, {
    spawnSync: fakeSpawn(w, calls, extra.hooks ?? {}),
    monoNow: extra.monoNow ?? (() => 0),
    wallNow: () => WALL_NOW,
    cwd: w.root,
    env: {},
    stdout: (l: string) => out.push(l),
    stderr: (l: string) => err.push(l),
    ...(extra.deadlineMono !== undefined ? { deadlineMono: extra.deadlineMono } : {}),
  });
  const json = out.length > 0 && out[0].trim().startsWith('{') ? JSON.parse(out[0]) : null;
  return { code, calls, out, err: err.join('\n'), stdout: out.join('\n'), json };
}

function world(root: string, partial: Partial<World> = {}): World {
  return {
    root,
    milestones: [
      { title: 'Sprint 13', state: 'open', open: 0 },
      { title: 'Sprint 12', state: 'open', open: 0 },
      { title: 'Sprint 14', state: 'open', open: 0 },
      { title: 'Sprint 7', state: 'closed', open: 0 },
    ],
    issues: [],
    worktrees: [],
    prs: [],
    ...partial,
  };
}

/** A world with a written flow.yaml from `yaml` (its .commandmate lives under root). */
function worldWith(yaml: string | null, partial: Partial<World> = {}): World {
  const root = repoWith(yaml);
  return world(root, partial);
}

// ---------------------------------------------------------------------------
// T1: the judgement table (2 × 5 × 7 = 70)
// ---------------------------------------------------------------------------

type Evidence = 'unmerged' | 'fresh' | 'merged-worktree' | 'open-pr' | 'plan-item' | 'merged-pr-closes' | 'none';
type State = 'OPEN' | 'CLOSED';
type MilestoneAxis = 'current' | 'prev' | 'later' | 'none' | 'closed';

const EVIDENCE: Evidence[] = ['unmerged', 'fresh', 'merged-worktree', 'open-pr', 'plan-item', 'merged-pr-closes', 'none'];
const STATES: State[] = ['OPEN', 'CLOSED'];
const MILESTONES: MilestoneAxis[] = ['current', 'prev', 'later', 'none', 'closed'];

const KIND_ORDER = [
  'M1',
  'M1b',
  'M2-residue',
  'M2-planned',
  'M2-no-evidence',
  'M3-closing-forgotten',
  'M3-awaiting-accept',
  'M4-previous-sprint',
  'M5-closed-leftover',
  'M5-count-mismatch',
  'M5-empty-previous',
  'M6-unrecorded-move',
];

interface Triple {
  kind: string;
  severity: string;
  issue: number | null;
}

/**
 * The independent expectation of T1. It restates the rules of docs/design §2 and never calls
 * the implementation.
 *
 * A key no read list holds is read with `gh issue view` (design §2.4), so `state` is observable
 * on every axis: a CLOSED hidden key produces no row.
 */
function expectedTriples(state: State, milestone: MilestoneAxis, evidence: Evidence): Triple[] {
  const rows: Triple[] = [];
  // Work already on disk (a branch with or without commits, an open PR) is "started"; a plan
  // lane is an assignment, evidence for M1 and the 未着手/残留 split of M2 (design §2.2・§3.2).
  const started = evidence === 'unmerged' || evidence === 'fresh' || evidence === 'open-pr';
  const assigned = evidence === 'plan-item';
  const hasWork = started || assigned;
  const mergedWorktree = evidence === 'merged-worktree';
  const isCurrent = milestone === 'current';
  const planGiven = assigned;
  if (state === 'OPEN') {
    if (!isCurrent) {
      if (hasWork) rows.push({ kind: 'M1', severity: 'drift', issue: 500 });
      else if (mergedWorktree) rows.push({ kind: 'M1b', severity: 'info', issue: 500 });
    }
    if (isCurrent && !started) {
      if (!planGiven) rows.push({ kind: 'M2-no-evidence', severity: 'info', issue: 500 });
      else rows.push({ kind: 'M2-planned', severity: 'info', issue: 500 });
    }
    if (evidence === 'merged-pr-closes') rows.push({ kind: 'M3-closing-forgotten', severity: 'drift', issue: 500 });
    if (milestone === 'prev') rows.push({ kind: 'M4-previous-sprint', severity: 'drift', issue: 500 });
  }
  const prevOpen = state === 'OPEN' && milestone === 'prev' ? 1 : 0;
  if (prevOpen === 0) rows.push({ kind: 'M5-empty-previous', severity: 'info', issue: null });
  if (milestone === 'closed') rows.push({ kind: 'M5-closed-leftover', severity: 'drift', issue: null });
  return rows.sort(compareTriples);
}

function compareTriples(a: Triple, b: Triple): number {
  const ai = a.issue ?? Number.MAX_SAFE_INTEGER;
  const bi = b.issue ?? Number.MAX_SAFE_INTEGER;
  if (ai !== bi) return ai - bi;
  const ak = KIND_ORDER.indexOf(a.kind);
  const bk = KIND_ORDER.indexOf(b.kind);
  return ak === bk ? a.kind.localeCompare(b.kind) : ak - bk;
}

/** The world for one T1 cell: issue #500 in the given state / milestone and one evidence. */
function t1World(state: State, milestone: MilestoneAxis, evidence: Evidence): World {
  const root = repoWith(DEFAULT_YAML);
  const inCurrent = milestone === 'current';
  const inPrev = milestone === 'prev';
  const inLater = milestone === 'later';
  const inClosed = milestone === 'closed';
  const title = inCurrent ? 'Sprint 13' : inPrev ? 'Sprint 12' : inLater ? 'Sprint 14' : inClosed ? 'Sprint 7' : null;
  const issues: IssueRow[] = [{ number: 500, state, title: 'five hundred', milestone: title }];
  // A closed Milestone with an open issue is read so M5 can be judged (design §3.5).
  // Since #4642 PR-1b the list decides, so the count column matches the OPEN rows the
  // list really holds (the subject #500 when OPEN, plus #997).
  const closedIssues: IssueRow[] = inClosed ? [{ number: 997, state: 'OPEN', title: 'stays open', milestone: 'Sprint 7' }] : [];
  const closedOpen = inClosed ? (state === 'OPEN' ? 2 : 1) : 0;
  const worktrees: Wt[] = [];
  const prs: PrRow[] = [];
  const revList: Record<string, number | 'fail' | 'timeout'> = {};
  let plan: string | null = null;
  const target = 'feature/500-a';
  if (evidence === 'unmerged') {
    worktrees.push({ path: wtPath(root, 'commandmate-issue-500-a'), branch: target });
    revList[target] = 2;
  } else if (evidence === 'fresh') {
    worktrees.push({ path: wtPath(root, 'commandmate-issue-500-a'), branch: target });
    revList[target] = 0;
  } else if (evidence === 'merged-worktree') {
    // Matched by its head (the branch above), so the body names no Issue of its own.
    worktrees.push({ path: wtPath(root, 'commandmate-issue-500-a'), branch: target });
    prs.push({ number: 900, head: target, state: 'merged', body: '' });
  } else if (evidence === 'open-pr') {
    prs.push({ number: 901, head: target, state: 'open', body: 'Closes #500' });
  } else if (evidence === 'plan-item') {
    plan = 'version: 1\nwaves: [{ id: "1", items: ["500-a1"] }]\nitems:\n  - { id: "500-a1", gates: [lint] }\n';
  } else if (evidence === 'merged-pr-closes') {
    prs.push({ number: 902, head: target, state: 'merged', body: 'Closes #500' });
  }
  return world(root, {
    issueViews: { 500: { state, milestone: null } },
    milestones: [
      { title: 'Sprint 13', state: 'open', open: inCurrent && state === 'OPEN' ? 1 : 0 },
      { title: 'Sprint 12', state: 'open', open: inPrev && state === 'OPEN' ? 1 : 0 },
      { title: 'Sprint 14', state: 'open', open: inLater && state === 'OPEN' ? 1 : 0 },
      { title: 'Sprint 7', state: 'closed', open: closedOpen },
    ],
    issues: [...issues, ...closedIssues],
    worktrees,
    prs,
    revList,
    plan,
  });
}

/** One T1 cell: run the CLI and compare the (kind, severity, issue) triples and the exit. */
async function t1Row(state: State, milestone: MilestoneAxis, evidence: Evidence) {
  const w = t1World(state, milestone, evidence);
  const argv = ['check', '--json', '--no-history'];
  if (typeof w.plan === 'string') {
    const file = path.join(w.root, 'plan.yaml');
    fs.writeFileSync(file, w.plan);
    argv.push('--plan', file);
  }
  const r = await runCli(w, argv);
  const triples = (r.json.rows as Triple[]).map((row) => ({ kind: row.kind, severity: row.severity, issue: row.issue })).sort(compareTriples);
  const expected = expectedTriples(state, milestone, evidence).map((t) => ({ ...t }));
  return { r, triples, expected };
}

describe('T1 the judgement table (2 states × 5 milestones × 7 evidence = 70)', () => {
  const combos = STATES.flatMap((state) => MILESTONES.flatMap((milestone) => EVIDENCE.map((evidence) => ({ state, milestone, evidence }))));

  it('generates 70 rows', () => {
    expect(combos).toHaveLength(70);
  });

  it.each(combos.map((c) => [`${c.state} / ${c.milestone} / ${c.evidence}`, c] as const))('%s', async (_name, combo) => {
    const { r, triples, expected } = await t1Row(combo.state, combo.milestone, combo.evidence);
    expect(triples).toEqual(expected);
    const drift = expected.some((t) => t.severity === 'drift');
    expect(r.code).toBe(drift ? 62 : 0);
    expect(r.json.complete).toBe(true);
  });
});

describe('T1 supplements: M2 planned / residue', () => {
  it('a current OPEN issue in the plan and with no work evidence is M2-planned (info), exit 0', async () => {
    const w = t1World('OPEN', 'current', 'none');
    const file = path.join(w.root, 'plan.yaml');
    fs.writeFileSync(file, 'version: 1\nitems:\n  - { id: "500-a1", gates: [lint] }\n');
    const r = await runCli(w, ['check', '--json', '--plan', file, '--no-history']);
    expect((r.json.rows as Triple[]).filter((x) => x.issue === 500).map((x) => x.kind)).toEqual(['M2-planned']);
    expect(r.code).toBe(0);
  });

  it('a current OPEN issue absent from the plan and with no work evidence is M2-residue (drift), exit 62', async () => {
    const w = t1World('OPEN', 'current', 'none');
    const file = path.join(w.root, 'plan.yaml');
    fs.writeFileSync(file, 'version: 1\nitems:\n  - { id: "777-a1", gates: [lint] }\n');
    const r = await runCli(w, ['check', '--json', '--plan', file, '--no-history']);
    expect((r.json.rows as Triple[]).filter((x) => x.issue === 500).map((x) => x.kind)).toEqual(['M2-residue']);
    expect(r.code).toBe(62);
  });

  it('M3 waiting for acceptance (label merged-awaiting-accept) is info, exit 0', async () => {
    const w = t1World('OPEN', 'current', 'merged-pr-closes');
    w.issues = [{ number: 500, state: 'OPEN', title: 'x', milestone: 'Sprint 13', labels: ['merged-awaiting-accept'] }];
    const r = await runCli(w, ['check', '--json', '--no-history']);
    const kinds = (r.json.rows as Triple[]).filter((x) => x.issue === 500).map((x) => [x.kind, x.severity]);
    expect(kinds).toContainEqual(['M3-awaiting-accept', 'info']);
    expect(kinds.some(([kind]) => kind === 'M3-closing-forgotten')).toBe(false);
    expect(r.code).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// T2: each read × its failure modes → exit 61, complete false, the read named
// ---------------------------------------------------------------------------

type Mode = 'fail' | 'timeout' | 'limit' | 'unparsable' | 'shape';
interface ReadDef {
  name: string;
  /** The substring the unknown[] entry must carry. */
  unknown: string;
  modes: Mode[];
  /** The read only happens with history on (timeline / roadmap comment). */
  history?: boolean;
  apply(w: World, mode: Mode): void;
}

const TIMEOUT: Answer = { status: null, error: { code: 'ETIMEDOUT' } };
const manyMilestones = (n: number): Ms[] => Array.from({ length: n }, (_, i) => ({ title: i === 0 ? 'Sprint 13' : `M${i}`, state: 'open' as const, open: 0 }));
const manyIssues = (n: number): IssueRow[] => Array.from({ length: n }, (_, i) => ({ number: 9000 + i, state: 'OPEN' as const, title: 'x', milestone: 'Sprint 13' }));
const manyPrs = (n: number, state: 'open' | 'merged'): PrRow[] => Array.from({ length: n }, (_, i) => ({ number: 9000 + i, head: `feature/${i}-x`, state }));

const READS: ReadDef[] = [
  {
    name: 'git worktree list',
    unknown: 'git worktree list',
    modes: ['fail', 'timeout', 'shape'],
    apply: (w, mode) => {
      if (mode === 'shape') w.override = { 'git worktree list --porcelain': { status: 0, stdout: 'HEAD abc\nbranch refs/heads/x\n' } };
      else w.fail = { ...w.fail, worktrees: mode === 'fail' ? { status: 128, stdout: '', stderr: 'fatal' } : TIMEOUT };
    },
  },
  {
    name: 'git rev-list',
    unknown: 'git rev-list feature/11-a',
    modes: ['fail', 'timeout'],
    apply: (w, mode) => {
      w.worktrees = [{ path: wtPath(w.root, 'commandmate-issue-11-a'), branch: 'feature/11-a' }];
      w.issues = [{ number: 11, state: 'OPEN', title: 'wip', milestone: 'Sprint 13' }];
      w.revList = { 'feature/11-a': mode === 'fail' ? 'fail' : 'timeout' };
    },
  },
  {
    name: 'gh api milestones',
    unknown: 'gh api milestones',
    modes: ['fail', 'timeout', 'limit', 'unparsable', 'shape'],
    apply: (w, mode) => {
      if (mode === 'limit') w.milestones = manyMilestones(100);
      else if (mode === 'unparsable') w.override = { [`gh api repos/${REPO}/milestones?state=all&per_page=100`]: { status: 0, stdout: '[{"title"' } };
      else if (mode === 'shape') w.override = { [`gh api repos/${REPO}/milestones?state=all&per_page=100`]: { status: 0, stdout: '[{"title":"Sprint 13","state":"open"}]' } };
      else w.fail = { ...w.fail, milestones: mode === 'fail' ? { status: 1, stdout: '', stderr: 'HTTP 502' } : TIMEOUT };
    },
  },
  {
    name: 'gh issue list',
    unknown: 'gh issue list Sprint 13',
    modes: ['fail', 'timeout', 'limit', 'unparsable'],
    apply: (w, mode) => {
      if (mode === 'limit') w.issues = manyIssues(1000);
      else if (mode === 'unparsable') w.override = { [`gh issue list --repo ${REPO} --milestone Sprint 13 --state all --json number,state,title,labels,closedAt --limit 1000`]: { status: 0, stdout: 'not json' } };
      else w.fail = { ...w.fail, issueList: mode === 'fail' ? { status: 1, stdout: '', stderr: 'boom' } : TIMEOUT };
    },
  },
  {
    name: 'gh pr list --state open',
    unknown: 'gh pr list --state open',
    modes: ['fail', 'timeout', 'limit', 'unparsable'],
    apply: (w, mode) => {
      if (mode === 'limit') w.prs = manyPrs(1000, 'open');
      else if (mode === 'unparsable') w.override = { [`gh pr list --repo ${REPO} --state open --base develop --limit 1000 --json number,headRefName,title,body`]: { status: 0, stdout: '[]x' } };
      else w.fail = { ...w.fail, openPrs: mode === 'fail' ? { status: 1, stdout: '', stderr: 'boom' } : TIMEOUT };
    },
  },
  {
    name: 'gh pr list --state merged',
    unknown: 'gh pr list --state merged',
    modes: ['fail', 'timeout', 'limit', 'unparsable'],
    apply: (w, mode) => {
      if (mode === 'limit') w.prs = manyPrs(300, 'merged');
      else if (mode === 'unparsable') w.override = { [`gh pr list --repo ${REPO} --state merged --base develop --search merged:>=${MERGED_FROM} --json number,headRefName,title,body,mergedAt --limit 300`]: { status: 0, stdout: 'nope' } };
      else w.fail = { ...w.fail, mergedPrs: mode === 'fail' ? { status: 1, stdout: '', stderr: 'boom' } : TIMEOUT };
    },
  },
  {
    name: 'gh api timeline',
    unknown: 'gh api timeline #11',
    modes: ['fail', 'timeout', 'unparsable'],
    history: true,
    apply: (w, mode) => {
      w.issues = [{ number: 11, state: 'OPEN', title: 'wip', milestone: 'Sprint 13' }];
      w.roadmapComments = ['2026-11-26T00:00:00Z'];
      if (mode === 'unparsable') w.override = { [`gh api --paginate repos/${REPO}/issues/11/timeline?per_page=100`]: { status: 0, stdout: '{bad' } };
      else w.timeline = { 11: mode === 'fail' ? 'fail' : [] };
      if (mode === 'timeout') w.override = { [`gh api --paginate repos/${REPO}/issues/11/timeline?per_page=100`]: TIMEOUT };
    },
  },
  {
    name: 'gh issue view roadmap comments',
    unknown: 'gh issue view roadmap comments',
    modes: ['fail', 'timeout', 'unparsable'],
    history: true,
    apply: (w, mode) => {
      w.issues = [{ number: 11, state: 'OPEN', title: 'wip', milestone: 'Sprint 13' }];
      if (mode === 'unparsable') w.override = { [`gh issue view 4461 --repo ${REPO} --json comments`]: { status: 0, stdout: '{"comments":' } };
      else if (mode === 'timeout') w.override = { [`gh issue view 4461 --repo ${REPO} --json comments`]: TIMEOUT };
      else w.fail = { ...w.fail, roadmap: { status: 1, stdout: '', stderr: 'boom' } };
    },
  },
];

describe('T2 each read, each failure mode: judge nothing (exit 61, complete false)', () => {
  it('(positive control) the clean world of the same shape is complete', async () => {
    const w = worldWith(DEFAULT_YAML, {
      issues: [{ number: 11, state: 'OPEN', title: 'wip', milestone: 'Sprint 13' }],
      roadmapComments: ['2026-11-26T00:00:00Z'],
    });
    const r = await runCli(w, ['check', '--json']);
    expect(r.code).toBe(0);
    expect(r.json.complete).toBe(true);
  });

  const cases = READS.flatMap((read) => read.modes.map((mode) => [`${read.name} / ${mode}`, read, mode] as const));

  it.each(cases)('%s', async (_name, read, mode) => {
    const w = worldWith(DEFAULT_YAML, { issues: [], roadmapComments: [] });
    read.apply(w, mode);
    const r = await runCli(w, read.history ? ['check', '--json'] : ['check', '--json', '--no-history']);
    expect(r.code).toBe(61);
    expect(r.json.complete).toBe(false);
    expect(r.json.unknown.some((u: string) => u.includes(read.unknown))).toBe(true);
    // A drift-free input must not turn into exit 0.
    expect(r.code).not.toBe(0);
  });
});

// ---------------------------------------------------------------------------
// T3: the allow table and the recorded calls
// ---------------------------------------------------------------------------

describe('T3 the allowed calls (isAllowedMilestoneCall)', () => {
  it('accepts every read in the table', async () => {
    const { isAllowedMilestoneCall } = await tool();
    const allowed: Array<[string, string[]]> = [
      ['git', ['worktree', 'list', '--porcelain']],
      ['git', ['rev-parse', '--path-format=absolute', '--git-common-dir']],
      ['git', ['rev-list', '--count', 'refs/remotes/origin/develop..refs/heads/feature/1-a']],
      ['gh', ['api', `repos/${REPO}/milestones?state=all&per_page=100`]],
      ['gh', ['issue', 'list', '--repo', REPO, '--milestone', 'Sprint 13', '--state', 'all', '--json', 'number,state,title,labels,closedAt', '--limit', '1000']],
      ['gh', ['pr', 'list', '--repo', REPO, '--state', 'open', '--base', BASE, '--limit', '1000', '--json', 'number,headRefName,title,body']],
      ['gh', ['pr', 'list', '--repo', REPO, '--state', 'merged', '--base', BASE, '--search', 'merged:>=2026-11-13', '--json', 'number,headRefName,title,body,mergedAt', '--limit', '300']],
      ['gh', ['api', '--paginate', `repos/${REPO}/issues/4604/timeline?per_page=100`]],
      ['gh', ['issue', 'view', '4461', '--repo', REPO, '--json', 'comments']],
      ['gh', ['issue', 'view', '12', '--repo', REPO, '--json', 'number,state,milestone,labels']],
      ['gh', ['api', `repos/${REPO}/milestones?state=all&per_page=100`]],
    ];
    for (const [cmd, args] of allowed) {
      expect(isAllowedMilestoneCall(cmd, args), `${cmd} ${args.join(' ')}`).toBe(true);
    }
  });

  it('refuses everything outside the table', async () => {
    const { isAllowedMilestoneCall } = await tool();
    const refused: Array<[string, string[]]> = [
      ['gh', ['issue', 'edit', '1', '--milestone', 'x']],
      ['gh', ['issue', 'view', '12', '--repo', REPO, '--json', 'body']],
      ['gh', ['issue', 'view', 'abc', '--repo', REPO, '--json', 'number,state,milestone,labels']],
      ['gh', ['issue', 'edit', '12', '--repo', REPO, '--json', 'number,state,milestone,labels']],
      ['gh', ['api', '-X', 'PATCH', `repos/${REPO}/milestones/1`]],
      ['gh', ['api', `repos/${REPO}/issues`, '-f', 'title=x']],
      ['gh', ['label', 'create', 'x']],
      ['git', ['checkout', 'x']],
      ['git', ['rev-list', '--count', 'a..b']],
      ['git', ['rev-list', '--count', 'refs/remotes/origin/develop..refs/heads/a..b']],
      ['git', ['push', 'origin', 'x']],
      ['gh', ['pr', 'merge', '1', '--squash']],
      ['gh', ['api', `repos/${REPO}/issues/1/timeline?per_page=100`]],
      ['gh', ['api', '--paginate', `repos/${REPO}/issues/1/timeline?per_page=50`]],
    ];
    for (const [cmd, args] of refused) {
      expect(isAllowedMilestoneCall(cmd, args), `${cmd} ${args.join(' ')}`).toBe(false);
    }
  });

  it('the recorded calls contain nothing outside the table, and every gh is a read', async () => {
    const { isGhRead } = await import('../../../../scripts/orchestrate/pr-common.mjs');
    const w = t7World();
    const r = await runCli(w, ['check', '--json']);
    const refused = /issue edit|--method|(^|\s)-X(\s|$)|(^|\s)-[fF](\s|$)|label create|checkout|worktree add|\bpush\b|pr merge|pr create/;
    for (const c of r.calls) {
      expect(c.cmd === 'git' || c.cmd === 'gh').toBe(true);
      expect(refused.test(c.args.join(' ')), `${c.cmd} ${c.args.join(' ')}`).toBe(false);
      if (c.cmd === 'gh') expect(isGhRead(c.args)).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// T4: keys, keyless rows, exclusions
// ---------------------------------------------------------------------------

describe('T4 the keys', () => {
  it('takes the number from a worktree directory name', async () => {
    const { keyFromWorktreePath } = await tool();
    expect(keyFromWorktreePath('/w/commandmate-issue-4604-s13')).toBe(4604);
    expect(keyFromWorktreePath('/w/commandmate-issue-4594-back')).toBe(4594);
    expect(keyFromWorktreePath('/w/commandmate-accept-s12t-j')).toBeNull();
    expect(keyFromWorktreePath('/w/commandmate-issue-')).toBeNull();
  });

  it.each([
    ['fix/4621-4636-lock-test-flakes', [4621, 4636]],
    ['docs/4432a-verify-priority-design', [4432]],
    ['fix/4604-one-value', [4604]],
    ['feature/4642-milestone-check', [4642]],
    ['docs/s13-retro-measures', []],
    ['feature/1-a', [1]],
    ['develop', []],
  ])('branch %s → %j', async (branch, keys) => {
    const { keysFromBranch } = await tool();
    expect(keysFromBranch(branch)).toEqual(keys);
  });

  it('takes PR keys from the body (Closes/Fixes/Resolves, Refs) and the title, else the branch', async () => {
    const { prKeys, closingIssuesOf } = await tool();
    expect(closingIssuesOf({ body: 'Closes #4604\nFixes #4606' })).toEqual([4604, 4606]);
    expect(closingIssuesOf({ body: 'Refs #4594' })).toEqual([]);
    expect(prKeys({ headRefName: 'feature/1-a', title: 'x', body: 'Closes #4604\nRefs #4594' })).toEqual([4594, 4604]);
    expect(prKeys({ headRefName: 'hotfix', title: 'thing (#1234)', body: '' })).toEqual([1234]);
    expect(prKeys({ headRefName: 'feature/77-a', title: 'no ref', body: '' })).toEqual([77]);
    expect(prKeys({ headRefName: 'hotfix', title: 'no ref', body: 'nothing' })).toEqual([]);
  });

  it('takes the leading number of a plan item id', async () => {
    const { keysFromPlanItem } = await tool();
    expect(keysFromPlanItem('4642-a1')).toBe(4642);
    expect(keysFromPlanItem('3882')).toBe(3882);
    expect(keysFromPlanItem('abc')).toBeNull();
  });

  it('puts keyless worktrees and open PRs in `keyless`, never in a silent drop', async () => {
    const root = repoWith(DEFAULT_YAML);
    const w = world(root, {
      issues: [{ number: 11, state: 'OPEN', title: 'wip', milestone: 'Sprint 13' }],
      worktrees: [
        { path: wtPath(root, 'commandmate-accept-s12t-j'), branch: null },
        { path: wtPath(root, 'docs-s13'), branch: 'docs/s13-retro-measures' },
      ],
      prs: [{ number: 777, head: 'hotfix', state: 'open', title: 'no number', body: '' }],
      roadmapComments: [],
    });
    const r = await runCli(w, ['check', '--json', '--no-history']);
    const keyless = r.json.keyless as Array<{ path: string | null; branch: string | null; pr: number | null }>;
    expect(keyless).toHaveLength(3);
    expect(keyless.some((k) => k.path?.includes('commandmate-accept-s12t-j'))).toBe(true);
    expect(keyless.some((k) => k.branch === 'docs/s13-retro-measures')).toBe(true);
    expect(keyless.some((k) => k.pr === 777)).toBe(true);
  });

  it('does not report the primary checkout or excluded branches', async () => {
    const root = repoWith(`${DEFAULT_YAML}exclude: [agent-health-runner]\n`);
    const w = world(root, {
      issues: [{ number: 11, state: 'OPEN', title: 'wip', milestone: 'Sprint 13' }],
      worktrees: [
        { path: root, branch: null },
        { path: wtPath(root, 'develop'), branch: 'develop' },
        { path: wtPath(root, 'ah'), branch: 'agent-health-runner' },
      ],
      roadmapComments: [],
    });
    const r = await runCli(w, ['check', '--json', '--no-history']);
    expect(r.json.keyless).toEqual([]);
    expect((r.json.rows as Triple[]).map((x) => x.issue)).not.toContain(0);
  });
});

// ---------------------------------------------------------------------------
// T4b: evidence keys no list held are read with gh issue view (#4642 r1)
// ---------------------------------------------------------------------------

type IssueView = NonNullable<World['issueViews']>[number];
/** A world whose only evidence is a worktree on Issue 990, which no read list holds. */
function hiddenKeyWorld(view: IssueView) {
  const root = repoWith(DEFAULT_YAML);
  const w = world(root, {
    issues: [{ number: 11, state: 'OPEN', title: 'wip', milestone: 'Sprint 13' }],
    worktrees: [{ path: wtPath(root, 'commandmate-issue-990-a'), branch: 'feature/990-a' }],
    revList: { 'feature/990-a': 2 },
    issueViews: { 990: view },
    roadmapComments: [],
  });
  return w;
}

describe('T4b hidden keys: gh issue view decides state and Milestone (#4642 r1)', () => {
  it('a CLOSED hidden key with a leftover worktree is no row (and no M1)', async () => {
    const r = await runCli(hiddenKeyWorld({ state: 'CLOSED', milestone: null }), ['check', '--json', '--no-history']);
    expect((r.json.rows as Triple[]).filter((x) => x.issue === 990)).toEqual([]);
    expect(r.code).toBe(0);
    expect(r.json.complete).toBe(true);
  });

  it('an OPEN hidden key with no Milestone is M1', async () => {
    const r = await runCli(hiddenKeyWorld({ state: 'OPEN', milestone: null }), ['check', '--json', '--no-history']);
    expect((r.json.rows as Triple[]).filter((x) => x.issue === 990).map((x) => [x.kind, x.severity])).toEqual([['M1', 'drift']]);
    expect(r.code).toBe(62);
  });

  it('an OPEN hidden key in the current Milestone is not M1 (the summary counts it)', async () => {
    const r = await runCli(hiddenKeyWorld({ state: 'OPEN', milestone: 'Sprint 13' }), ['check', '--json', '--no-history']);
    expect((r.json.rows as Triple[]).filter((x) => x.issue === 990 && x.kind === 'M1')).toEqual([]);
  });

  it.each(['fail', 'timeout', 'unparsable'] as const)('a view that is %s: exit 61, complete false, the key named', async (mode) => {
    const r = await runCli(hiddenKeyWorld(mode), ['check', '--json', '--no-history']);
    expect(r.code).toBe(61);
    expect(r.json.complete).toBe(false);
    expect(r.json.unknown.some((u: string) => u.includes('gh issue view #990'))).toBe(true);
  });

  it('one view per hidden key, and no view for a key a read list already holds', async () => {
    const root = repoWith(DEFAULT_YAML);
    const w = world(root, {
      issues: [{ number: 11, state: 'OPEN', title: 'listed', milestone: 'Sprint 13' }],
      worktrees: [
        { path: wtPath(root, 'commandmate-issue-11-a'), branch: 'feature/11-a' },
        { path: wtPath(root, 'commandmate-issue-990-a'), branch: 'feature/990-a' },
        { path: wtPath(root, 'commandmate-issue-991-a'), branch: 'feature/991-a' },
      ],
      revList: { 'feature/11-a': 1, 'feature/990-a': 1, 'feature/991-a': 1 },
      issueViews: { 990: { state: 'OPEN' }, 991: { state: 'OPEN' } },
      roadmapComments: [],
    });
    const r = await runCli(w, ['check', '--json', '--no-history']);
    const views = r.calls.filter((c) => c.cmd === 'gh' && c.args[0] === 'issue' && c.args[1] === 'view' && c.args.includes('number,state,milestone,labels'));
    expect(views.map((c) => c.args[2])).toEqual(['990', '991']);
  });
});

// ---------------------------------------------------------------------------
// T5: settings → exit 2
// ---------------------------------------------------------------------------

describe('T5 settings', () => {
  it.each([
    ['no milestone section', 'version: 1\nrepo: Owner/Thing\nbase: develop\n'],
    ['current missing', 'version: 1\nrepo: Owner/Thing\nbase: develop\nmilestone:\n  roadmapIssue: 4461\n'],
    ['current not a string', 'version: 1\nrepo: Owner/Thing\nbase: develop\nmilestone:\n  current: 13\n'],
    ['current empty', 'version: 1\nrepo: Owner/Thing\nbase: develop\nmilestone:\n  current: "  "\n'],
    ['unknown key', 'version: 1\nrepo: Owner/Thing\nbase: develop\nmilestone:\n  current: "Sprint 13"\n  other: 1\n'],
    ['roadmapIssue not an integer', 'version: 1\nrepo: Owner/Thing\nbase: develop\nmilestone:\n  current: "Sprint 13"\n  roadmapIssue: "4461"\n'],
    ['mergedWindowDays 0', 'version: 1\nrepo: Owner/Thing\nbase: develop\nmilestone:\n  current: "Sprint 13"\n  mergedWindowDays: 0\n'],
    ['mergedWindowDays 1.5', 'version: 1\nrepo: Owner/Thing\nbase: develop\nmilestone:\n  current: "Sprint 13"\n  mergedWindowDays: 1.5\n'],
    ['a list', 'version: 1\nrepo: Owner/Thing\nbase: develop\nmilestone: [x]\n'],
  ])('%s: exit 2 before any gh call', async (_name, yaml) => {
    const w = worldWith(yaml);
    const r = await runCli(w, ['check', '--json']);
    expect(r.code).toBe(2);
    expect(r.calls.filter((c) => c.cmd === 'gh')).toEqual([]);
  });

  it('current names a milestone that does not exist: exit 2', async () => {
    const w = worldWith(DEFAULT_YAML.replace('Sprint 13', 'Sprint 99'), { milestones: [{ title: 'Sprint 13', state: 'open', open: 1 }] });
    const r = await runCli(w, ['check', '--json']);
    expect(r.code).toBe(2);
  });

  it('current names a closed milestone: exit 2', async () => {
    const w = worldWith(DEFAULT_YAML, { milestones: [{ title: 'Sprint 13', state: 'closed', open: 0 }] });
    const r = await runCli(w, ['check', '--json']);
    expect(r.code).toBe(2);
  });

  it('the section is read from flow.yaml with defaults for the optional keys', async () => {
    const { readRawFlowConfig } = await import('../../../../scripts/flow/config.mjs');
    const root = repoWith('version: 1\nrepo: Owner/Thing\nbase: develop\nmilestone:\n  current: "Sprint 13"\n');
    const raw = readRawFlowConfig(root) as { settings?: { milestone?: { current?: string; roadmapIssue?: number; mergedWindowDays?: number } } };
    expect(raw.settings?.milestone).toEqual({ current: 'Sprint 13' });
  });

  it('a milestone section with every key is accepted', async () => {
    const { readRawFlowConfig } = await import('../../../../scripts/flow/config.mjs');
    const root = repoWith(DEFAULT_YAML);
    const raw = readRawFlowConfig(root) as { settings?: { milestone?: unknown } };
    expect(raw.settings?.milestone).toEqual({ current: 'Sprint 13', roadmapIssue: 4461, mergedWindowDays: 14 });
  });

  it('a flow.yaml without a milestone section still reads as before (negative control)', async () => {
    const { readRawFlowConfig } = await import('../../../../scripts/flow/config.mjs');
    const root = repoWith('version: 1\nwip:\n  total: 8\n');
    expect(readRawFlowConfig(root)).toMatchObject({ wip: { total: 8 } });
  });
});

describe('T5b --plan that cannot be read as a plan is exit 2, never an empty plan (#4642 r2)', () => {
  it.each([
    ['the file does not exist', null],
    ['not YAML', 'items: [unclosed\n'],
    ['items is not a list', 'version: 1\nitems: 5\n'],
    ['no items key', 'version: 1\nwaves: []\n'],
    ['an item that is not a mapping', 'version: 1\nitems: [3]\n'],
    ['an item without a string id', 'version: 1\nitems:\n  - { gates: [lint] }\n'],
    ['an item id that is a number', 'version: 1\nitems:\n  - { id: 4642 }\n'],
  ])('%s: exit 2 and no gh call', async (_name, text) => {
    const w = t1World('OPEN', 'current', 'none');
    const file = path.join(w.root, 'plan.yaml');
    if (text !== null) fs.writeFileSync(file, text);
    const r = await runCli(w, ['check', '--json', '--plan', file, '--no-history']);
    expect(r.code).toBe(2);
    expect(r.calls.filter((c) => c.cmd === 'gh')).toEqual([]);
  });

  it('(negative control) a well-formed plan is read and the Issue in it is M2-planned', async () => {
    const w = t1World('OPEN', 'current', 'none');
    const file = path.join(w.root, 'plan.yaml');
    fs.writeFileSync(file, 'version: 1\nitems:\n  - { id: "500-a1", gates: [lint] }\n');
    const r = await runCli(w, ['check', '--json', '--plan', file, '--no-history']);
    expect(r.code).toBe(0);
    expect((r.json.rows as Triple[]).filter((x) => x.issue === 500).map((x) => x.kind)).toEqual(['M2-planned']);
  });
});

// ---------------------------------------------------------------------------
// T6: summary --md, verbatim
// ---------------------------------------------------------------------------

function t6World(): World {
  const w = worldWith(DEFAULT_YAML, {
    milestones: [
      { title: 'Sprint 13', state: 'open', open: 2 },
      { title: 'Sprint 12', state: 'open', open: 0 },
      { title: 'Sprint 14', state: 'open', open: 1 },
    ],
    issues: [
      { number: 10, state: 'CLOSED', title: 'Finished', milestone: 'Sprint 13' },
      { number: 11, state: 'OPEN', title: 'wip', milestone: 'Sprint 13' },
      { number: 12, state: 'OPEN', title: 'todo', milestone: 'Sprint 13' },
      { number: 14, state: 'OPEN', title: 'stray', milestone: 'Sprint 14' },
    ],
    worktrees: [
      { path: 'WT11', branch: 'feature/11-a' },
      { path: 'WT14', branch: 'feature/14-a' },
    ],
    roadmapComments: [],
  });
  w.worktrees = [
    { path: wtPath(w.root, 'commandmate-issue-11-a'), branch: 'feature/11-a' },
    { path: wtPath(w.root, 'commandmate-issue-14-a'), branch: 'feature/14-a' },
  ];
  return w;
}

describe('T6 summary --md (the fixed five headings, in order)', () => {
  it('prints the first line, the five headings and one line per issue', async () => {
    const w = t6World();
    const r = await runCli(w, ['summary', '--md', '--no-history']);
    const here11 = w.worktrees[0].path;
    const here14 = w.worktrees[1].path;
    const expected = [
      '## Milestone Sprint 13（1/3 完了）',
      '### 完了（1）',
      '- #10 Finished — —',
      '### 進行中（1）',
      `- #11 wip — ${here11}`,
      '### 残り（1）',
      '- #12 todo — —',
      '### 先送り（-）',
      '- （履歴を読んでいない）',
      '### ずれ（1）',
      `- drift M1 #14 — Milestone Sprint 14; worktree ${here14}`,
    ].join('\n');
    expect(r.stdout).toBe(expected);
    expect(r.code).toBe(0);
  });

  it('puts > 不完全: right after the first line and exits 61', async () => {
    const w = t6World();
    w.fail = { openPrs: { status: 1, stdout: '', stderr: 'boom' } };
    const r = await runCli(w, ['summary', '--md', '--no-history']);
    expect(r.code).toBe(61);
    const lines = r.stdout.split('\n');
    expect(lines[0]).toBe('## Milestone Sprint 13（1/3 完了）');
    expect(lines[1]).toBe('> 不完全: gh pr list --state open (fail)');
  });

  it('the five headings appear in this order even when empty', async () => {
    const w = worldWith(DEFAULT_YAML, { milestones: [{ title: 'Sprint 13', state: 'open', open: 0 }], issues: [], roadmapComments: [] });
    const r = await runCli(w, ['summary', '--md', '--no-history']);
    expect(r.stdout.split('\n').filter((l) => l.startsWith('### '))).toEqual([
      '### 完了（0）',
      '### 進行中（0）',
      '### 残り（0）',
      '### 先送り（-）',
      '### ずれ（0）',
    ]);
  });

  it('summary --json adds the five groups to the check shape', async () => {
    const w = t6World();
    const r = await runCli(w, ['summary', '--json', '--no-history']);
    expect(r.json).toMatchObject({ ok: true, complete: true });
    expect(r.json.summary).toMatchObject({ done: [{ issue: 10 }], inProgress: [{ issue: 11 }], remaining: [{ issue: 12 }] });
    expect(Array.isArray(r.json.summary.drift)).toBe(true);
    expect(r.json.summary.deferred).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// T7: today's Sprint 12/13 drift (plan-4642.md (5))
// ---------------------------------------------------------------------------

/** Sprint 12's ten open issues, one of them #4604. */
const S12_OPEN = [4540, 4541, 4542, 4543, 4544, 4545, 4546, 4547, 4548, 4604];

function t7World(current = 'Sprint 13'): World {
  const root = repoWith(DEFAULT_YAML.replace(/current: "[^"]+"/, `current: "${current}"`));
  const s12: IssueRow[] = S12_OPEN.map((n) => ({ number: n, state: 'OPEN', title: `s12 ${n}`, milestone: 'Sprint 12' }));
  const s13: IssueRow[] = [
    { number: 4610, state: 'CLOSED', title: 'done', milestone: 'Sprint 13' },
    { number: 4621, state: 'OPEN', title: 'lane 4621', milestone: 'Sprint 13' },
    { number: 4631, state: 'OPEN', title: 'lane 4631', milestone: 'Sprint 13' },
    { number: 4632, state: 'OPEN', title: 'lane 4632', milestone: 'Sprint 13' },
    { number: 4640, state: 'OPEN', title: 'lane 4640', milestone: 'Sprint 13' },
    { number: 4650, state: 'OPEN', title: 'unstarted', milestone: 'Sprint 13' },
  ];
  const s14: IssueRow[] = [{ number: 4594, state: 'OPEN', title: 'accepted', milestone: 'Sprint 14' }];
  // Sprint 7 is the real shape: it is closed, its `open_issues` column says 1, but its
  // issue list has no OPEN issue (the 1 is an open PR, which `gh issue list` does not
  // return). The list decides, so this is a count mismatch, not a leftover (#4642 PR-1b).
  const worktrees: Wt[] = [
    // #4604: fresh branch under Sprint 12 (lane A)
    { path: wtPath(root, 'commandmate-issue-4604-s13'), branch: 'fix/4604-one-value' },
    // #4546: unmerged, in Sprint 12
    { path: wtPath(root, 'commandmate-issue-4546-pr3'), branch: 'feature/4546-pr3' },
    // the current lanes
    { path: wtPath(root, 'commandmate-issue-4621'), branch: 'fix/4621-single' },
    { path: wtPath(root, 'commandmate-issue-4631'), branch: 'fix/4631-x' },
    { path: wtPath(root, 'commandmate-issue-4632'), branch: 'fix/4632-x' },
    { path: wtPath(root, 'commandmate-issue-4640'), branch: 'fix/4640-x' },
    // #4594: merged (residue), in Sprint 14
    { path: wtPath(root, 'commandmate-issue-4594'), branch: 'feature/4594-x' },
  ];
  const prs: PrRow[] = [{ number: 4639, head: 'feature/4594-x', state: 'merged', title: 'accept 4594', body: 'Refs #4594' }];
  return world(root, {
    milestones: [
      { title: 'Sprint 11', state: 'open', open: 0 },
      { title: 'Sprint 12', state: 'open', open: 10 },
      { title: 'Sprint 13', state: 'open', open: 5 },
      { title: 'Sprint 14', state: 'open', open: 1 },
      { title: 'Sprint 15', state: 'open', open: 0 },
      { title: 'Sprint 7', state: 'closed', open: 1 },
    ],
    issues: [...s12, ...s13, ...s14],
    worktrees,
    prs,
    revList: { 'feature/4546-pr3': 3, 'fix/4604-one-value': 0 },
    // The real #4604 move out of Sprint 12 and into the current Sprint 13: two events,
    // one move. Later Sprint issues are read too since #4642 PR-1b.
    timeline: { 4604: [
      { event: 'demilestoned', created_at: '2026-11-27T15:34:00Z', milestone: 'Sprint 12' },
      { event: 'milestoned', created_at: '2026-11-27T15:34:00Z', milestone: 'Sprint 13' },
    ] },
    roadmapComments: ['2026-11-27T15:43:00Z'],
  });
}

describe('T7 today’s drift (Sprint 12/13 fixture)', () => {
  it('#4604 is M1 (fresh worktree, Sprint 12) and M4; Sprint 12’s 10 open issues are M4', async () => {
    const r = await runCli(t7World(), ['check', '--json', '--no-history']);
    const rows = r.json.rows as Array<Triple & { detail: string }>;
    expect(rows.some((x) => x.kind === 'M1' && x.issue === 4604)).toBe(true);
    expect(rows.filter((x) => x.kind === 'M4-previous-sprint').map((x) => x.issue).sort((a, b) => (a ?? 0) - (b ?? 0))).toEqual([...S12_OPEN].sort((a, b) => a - b));
    expect(r.code).toBe(62);
  });

  it('#4546 is M1 (unmerged) and M4', async () => {
    const r = await runCli(t7World(), ['check', '--json', '--no-history']);
    const rows = r.json.rows as Triple[];
    expect(rows.some((x) => x.kind === 'M1' && x.issue === 4546)).toBe(true);
    expect(rows.some((x) => x.kind === 'M4-previous-sprint' && x.issue === 4546)).toBe(true);
  });

  it('Sprint 7 (closed) with one open issue is M5-closed-leftover', async () => {
    // The name is the original row; since #4642 PR-1b the list decides, and the real
    // Sprint 7 shape (count 1, list 0) is a count mismatch, not a leftover.
    const r = await runCli(t7World(), ['check', '--json', '--no-history']);
    const rows = r.json.rows as Array<Triple & { detail: string }>;
    const m5 = rows.find((x) => x.kind === 'M5-count-mismatch');
    expect(m5).toBeDefined();
    expect(m5?.severity).toBe('info');
    expect(m5?.detail).toContain('Sprint 7');
    expect(m5?.detail).toContain('1');
    expect(rows.some((x) => x.kind === 'M5-closed-leftover')).toBe(false);
  });

  it('#4594 is M1b (merged residue, Sprint 14), not M3', async () => {
    const r = await runCli(t7World(), ['check', '--json', '--no-history']);
    const rows = r.json.rows as Triple[];
    expect(rows.some((x) => x.kind === 'M1b' && x.issue === 4594 && x.severity === 'info')).toBe(true);
    expect(rows.some((x) => x.kind === 'M1' && x.issue === 4594)).toBe(false);
    expect(rows.some((x) => x.kind.startsWith('M3') && x.issue === 4594)).toBe(false);
  });

  it('the current milestone swapped to Sprint 12: the Sprint 13 lanes are M1', async () => {
    const r = await runCli(t7World('Sprint 12'), ['check', '--json', '--no-history']);
    const m1 = (r.json.rows as Triple[]).filter((x) => x.kind === 'M1').map((x) => x.issue).sort((a, b) => (a ?? 0) - (b ?? 0));
    expect(m1).toEqual([4621, 4631, 4632, 4640]);
  });

  it('M6 (real REST shape, copied from #4604): the time is `created_at`, so the record date decides', async () => {
    // The lines the leader read from the real timeline of #4604 (2026-11-27): a move into
    // Sprint 12, then out of it. #4604 is now in Sprint 13, so the move into the current
    // Sprint closes the pair (`demilestoned` + `milestoned`); the fake answers the same
    // REST shape. Since #4642 PR-1b M6 pairs the two events into one move.
    const realLines = [
      { event: 'milestoned', created_at: '2026-11-26T15:52:44Z', milestone: { title: 'Sprint 12' } },
      { event: 'demilestoned', created_at: '2026-11-27T15:34:28Z', milestone: { title: 'Sprint 12' } },
      { event: 'milestoned', created_at: '2026-11-27T15:34:28Z', milestone: { title: 'Sprint 13' } },
    ];
    // #4604 sits in the current Sprint, so its timeline is read (M6's range, design §3).
    const sprints = () => ({ milestones: [
      { title: 'Sprint 13', state: 'open' as const, open: 1 },
      { title: 'Sprint 12', state: 'open' as const, open: 1 },
      { title: 'Sprint 7', state: 'closed' as const, open: 0 },
    ], issues: [
      { number: 4604, state: 'OPEN' as const, title: 'move', milestone: 'Sprint 13' },
    ] });
    // The move at 15:34:28 is before this record → not M6; that proves `created_at` is read.
    const before = worldWith(DEFAULT_YAML, sprints());
    before.roadmapComments = ['2026-11-27T15:43:00Z'];
    before.override = { [`gh api --paginate repos/${REPO}/issues/4604/timeline?per_page=100`]: { status: 0, stdout: JSON.stringify(realLines) } };
    const r1 = await runCli(before, ['check', '--json']);
    expect((r1.json.rows as Triple[]).some((x) => x.kind === 'M6-unrecorded-move')).toBe(false);
    // The same move against an earlier record → M6, with the time it carried (never `(no time)`).
    const after = worldWith(DEFAULT_YAML, sprints());
    after.roadmapComments = ['2026-11-27T15:30:00Z'];
    after.override = { [`gh api --paginate repos/${REPO}/issues/4604/timeline?per_page=100`]: { status: 0, stdout: JSON.stringify(realLines) } };
    const r2 = await runCli(after, ['check', '--json']);
    const m6 = (r2.json.rows as Array<Triple & { detail: string }>).find((x) => x.kind === 'M6-unrecorded-move');
    expect(m6?.detail).toContain('2026-11-27T15:34:28Z');
    expect(m6?.detail).not.toContain('(no time)');
  });

  it('M6 (two pages): a `--paginate` answer of two concatenated arrays reads as one list', async () => {
    const w = t7World();
    w.roadmapComments = ['2026-11-27T15:30:00Z'];
    // A move into the current Sprint needs both events (the pair is one move, #4642 PR-1b).
    const page1 = JSON.stringify([
      { event: 'labeled' },
      { event: 'demilestoned', created_at: '2026-11-27T15:34:00Z', milestone: { title: 'Sprint 12' } },
    ]);
    const page2 = JSON.stringify([{ event: 'milestoned', created_at: '2026-11-27T15:34:00Z', milestone: { title: 'Sprint 13' } }]);
    w.override = { [`gh api --paginate repos/${REPO}/issues/4604/timeline?per_page=100`]: { status: 0, stdout: `${page1}${page2}` } };
    const r = await runCli(w, ['check', '--json']);
    expect(r.json.unknown.some((u: string) => u.includes('timeline'))).toBe(false);
    const m6 = (r.json.rows as Array<Triple & { detail: string }>).find((x) => x.kind === 'M6-unrecorded-move' && x.issue === 4604);
    expect(m6?.detail).toContain('milestoned');
  });

  it('M6 (the original lone `milestoned <current>` shape): again one move into current (review P2-1)', async () => {
    const w = t7World();
    w.roadmapComments = ['2026-11-27T15:30:00Z'];
    // The shape this file used before #4642 PR-1b: one `milestoned` into the current
    // Sprint with no `demilestoned` before it. It is a move from no Milestone and is
    // reported again (the pair shapes above stay as the real #4604 timeline).
    w.timeline = { 4604: [{ event: 'milestoned', created_at: '2026-11-27T15:34:00Z', milestone: 'Sprint 13' }] };
    const r = await runCli(w, ['check', '--json']);
    const m6 = (r.json.rows as Array<Triple & { detail: string }>).find((x) => x.kind === 'M6-unrecorded-move' && x.issue === 4604);
    expect(m6).toBeDefined();
    expect(m6?.detail).toContain('milestoned Sprint 13');
  });

  it('M6: a move before #4461’s last comment is not reported; a comment after it makes it M6', async () => {
    const before = await runCli(t7World(), ['check', '--json']);
    expect((before.json.rows as Triple[]).some((x) => x.kind === 'M6-unrecorded-move')).toBe(false);

    const w = t7World();
    w.roadmapComments = ['2026-11-27T15:30:00Z'];
    const after = await runCli(w, ['check', '--json']);
    const m6 = (after.json.rows as Array<Triple & { detail: string }>).find((x) => x.kind === 'M6-unrecorded-move');
    expect(m6).toBeDefined();
    expect(m6?.issue).toBe(4604);
    expect(m6?.detail).toContain('milestoned');
    expect(after.code).toBe(62);
  });

  it('--no-history reads no timeline and no roadmap comment', async () => {
    const r = await runCli(t7World(), ['check', '--json', '--no-history']);
    expect(r.calls.some((c) => c.args.includes('--paginate'))).toBe(false);
    expect(r.calls.some((c) => c.cmd === 'gh' && c.args[0] === 'issue' && c.args[1] === 'view')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// T8: the deadline
// ---------------------------------------------------------------------------

describe('T8 the deadline', () => {
  it('a read that cannot finish within the deadline is a timeout, and the run is 61 (not 0/62)', async () => {
    let now = 0;
    const w = t7World();
    // The clock passes the deadline while the worktree read runs: every later gh call is
    // refused a budget, and the milestones read cannot be judged.
    const r = await runCli(w, ['check', '--json'], {
      monoNow: () => now,
      hooks: {
        before: (c) => {
          if (c.cmd === 'gh') now = 120_001;
        },
      },
    });
    expect(r.code).toBe(61);
    expect(r.json.complete).toBe(false);
    expect(r.json.unknown.some((u: string) => u.includes('gh'))).toBe(true);
  });

  it('many calls at 5 s each stop at the deadline: no call starts after it (r1)', async () => {
    // 30 issues in the current Sprint, so the timeline loop alone asks GitHub 30 times; a fake
    // clock charges 5 s per gh call. Once the 120 s deadline passes, no call is started.
    const root = repoWith(DEFAULT_YAML);
    const issues: IssueRow[] = Array.from({ length: 30 }, (_, i) => ({ number: 5000 + i, state: 'OPEN', title: `t ${i}`, milestone: 'Sprint 13' }));
    const timeline: World['timeline'] = {};
    for (const issue of issues) timeline[issue.number] = [];
    const w = world(root, { milestones: [{ title: 'Sprint 13', state: 'open', open: 30 }], issues, timeline, roadmapComments: [] });
    let now = 0;
    const calls: Call[] = [];
    const { main } = await tool();
    const out: string[] = [];
    const code = main(['check', '--json'], {
      spawnSync: (cmd: string, args: string[], options: { cwd?: string; timeout?: number }) => {
        calls.push({ cmd, args: [...args], cwd: options?.cwd, timeout: options?.timeout });
        if (cmd === 'gh') now += 5_000;
        return fakeSpawn(w, [])(cmd, args, options);
      },
      monoNow: () => now,
      wallNow: () => WALL_NOW,
      cwd: root,
      env: {},
      stdout: (l: string) => out.push(l),
      stderr: () => undefined,
    });
    expect(code).toBe(61);
    const startedAfterDeadline = calls.filter((c) => c.timeout !== undefined && c.timeout < 1);
    expect(startedAfterDeadline).toEqual([]);
    // The calls stop at the deadline: well under the 30 the loop would ask for.
    expect(calls.filter((c) => c.args.includes('--paginate')).length).toBeLessThan(30);
  });

  it('a call started with no time left is not started', async () => {
    const w = t7World();
    const r = await runCli(w, ['check', '--json'], {
      monoNow: () => 0,
      hooks: { before: () => undefined },
      deadlineMono: 0,
    });
    expect(r.code).toBe(61);
    expect(r.json.complete).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// T9: M5 judges the list; the count column only corroborates (#4642 PR-1b, K12 4-3)
// ---------------------------------------------------------------------------

type M5Kind = 'M5-closed-leftover' | 'M5-count-mismatch';

/** current Sprint 13, previous Sprint 12, and a closed Sprint 7 with `count` / `listOpen`. */
function m5World(count: number, listOpen: number): World {
  const root = repoWith(DEFAULT_YAML);
  const issues: IssueRow[] = Array.from({ length: listOpen }, (_, i) => ({
    number: 700 + i,
    state: 'OPEN' as const,
    title: `sprint 7 open ${i}`,
    milestone: 'Sprint 7',
  }));
  return world(root, {
    milestones: [
      { title: 'Sprint 13', state: 'open', open: 0 },
      { title: 'Sprint 12', state: 'open', open: 0 },
      { title: 'Sprint 7', state: 'closed', open: count },
    ],
    issues,
    roadmapComments: [],
  });
}

/** The two M5 kinds of a closed Milestone, in the design table's order (M5-empty-previous excluded). */
function m5Rows(rows: Triple[]): Array<[M5Kind, string]> {
  return (rows as Array<Triple & { kind: M5Kind }>)
    .filter((x) => x.kind === 'M5-closed-leftover' || x.kind === 'M5-count-mismatch')
    .map((x) => [x.kind, x.severity]);
}

describe('T9 M5: the list decides, the count only corroborates (#4642 PR-1b)', () => {
  // closed Milestone × the count column (0 / 1) × the list's OPEN issues (0 / 1).
  const cells: Array<[string, number, number, Array<[M5Kind, string]>, number]> = [
    ['count 0 / list OPEN 0', 0, 0, [], 0],
    ['count 0 / list OPEN 1', 0, 1, [['M5-closed-leftover', 'drift'], ['M5-count-mismatch', 'info']], 62],
    ['count 1 / list OPEN 0', 1, 0, [['M5-count-mismatch', 'info']], 0],
    ['count 1 / list OPEN 1', 1, 1, [['M5-closed-leftover', 'drift']], 62],
  ];

  it('has the four rows of the table (anti-vacuity)', () => {
    expect(cells).toHaveLength(4);
  });

  it.each(cells)('%s', async (_name, count, listOpen, expected, exit) => {
    const r = await runCli(m5World(count, listOpen), ['check', '--json', '--no-history']);
    expect(m5Rows(r.json.rows)).toEqual(expected);
    expect(r.code).toBe(exit);
  });

  it('the mismatch row carries both the count column and the list count', async () => {
    const r = await runCli(m5World(1, 0), ['check', '--json', '--no-history']);
    const mismatch = (r.json.rows as Array<Triple & { detail: string }>).find((x) => x.kind === 'M5-count-mismatch');
    expect(mismatch?.severity).toBe('info');
    expect(mismatch?.detail).toContain('open_issues 1');
    expect(mismatch?.detail).toContain('0 open issue(s) listed');
  });

  it('a closed Milestone with an OPEN issue in its list is M5-closed-leftover (drift), counted from the list', async () => {
    const r = await runCli(m5World(1, 1), ['check', '--json', '--no-history']);
    const leftover = (r.json.rows as Array<Triple & { detail: string }>).find((x) => x.kind === 'M5-closed-leftover');
    expect(leftover?.severity).toBe('drift');
    expect(leftover?.detail).toContain('Sprint 7');
    expect(leftover?.detail).toContain('1 open issue(s)');
  });

  it('the real Sprint 7 shape (count 1, list 0) is not drift', async () => {
    const r = await runCli(m5World(1, 0), ['check', '--json', '--no-history']);
    expect((r.json.rows as Triple[]).some((x) => x.kind === 'M5-closed-leftover')).toBe(false);
    expect(r.code).toBe(0);
  });
});

/** current Sprint 13 and the previous Sprint 12 (count column 0) with `listOpen` OPEN issues. */
function prevSprintWorld(listOpen: number): World {
  const root = repoWith(DEFAULT_YAML);
  const issues: IssueRow[] = Array.from({ length: listOpen }, (_, i) => ({
    number: 800 + i,
    state: 'OPEN' as const,
    title: `sprint 12 open ${i}`,
    milestone: 'Sprint 12',
  }));
  return world(root, {
    milestones: [
      { title: 'Sprint 13', state: 'open', open: 0 },
      { title: 'Sprint 12', state: 'open', open: 0 },
      { title: 'Sprint 7', state: 'closed', open: 0 },
    ],
    issues,
    roadmapComments: [],
  });
}

describe('T9b M5-empty-previous is judged by the list too (#4642 PR-1b, Y2)', () => {
  it('list OPEN 0 → info; list OPEN 1 → no row', async () => {
    const empty = await runCli(prevSprintWorld(0), ['check', '--json', '--no-history']);
    const rows = (empty.json.rows as Triple[]).filter((x) => x.kind === 'M5-empty-previous');
    expect(rows).toHaveLength(1);
    expect(rows[0].severity).toBe('info');

    // The count column says 0, but the list has an OPEN issue: the list wins (Y2).
    const busy = await runCli(prevSprintWorld(1), ['check', '--json', '--no-history']);
    expect((busy.json.rows as Triple[]).some((x) => x.kind === 'M5-empty-previous')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// T10: M6 reports the moves that touch the current Sprint (#4642 PR-1b, F4)
// ---------------------------------------------------------------------------

type MoveDirection =
  | 'prev-to-current'
  | 'later-to-current'
  | 'current-to-prev'
  | 'current-to-later'
  | 'current-to-none'
  | 'none-to-current'
  | 'prev-to-prev'
  | 'later-to-later';

interface MoveCell {
  direction: MoveDirection;
  /** The Issue's Milestone now; null is no Milestone. */
  final: string | null;
  /** The timeline, in order: a `demilestoned` + the next `milestoned` is one move. */
  events: Array<{ event: 'milestoned' | 'demilestoned'; created_at: string; milestone: string }>;
  /** M6 rows expected when the move is after the roadmap's last comment. */
  expected: 0 | 1;
  /** The substring the one row's detail must carry. */
  facing?: string;
}

const MOVED_AT = '2026-11-27T15:34:00Z';
/** The move (15:34) is after the record when the last comment is earlier. */
const AFTER_RECORD = '2026-11-27T15:30:00Z';
const BEFORE_RECORD = '2026-11-27T15:43:00Z';

const MOVE_CELLS: MoveCell[] = [
  {
    direction: 'prev-to-current',
    final: 'Sprint 13',
    expected: 1,
    facing: 'milestoned Sprint 13',
    events: [
      { event: 'demilestoned', created_at: MOVED_AT, milestone: 'Sprint 12' },
      { event: 'milestoned', created_at: MOVED_AT, milestone: 'Sprint 13' },
    ],
  },
  {
    direction: 'later-to-current',
    final: 'Sprint 13',
    expected: 1,
    facing: 'milestoned Sprint 13',
    events: [
      { event: 'demilestoned', created_at: MOVED_AT, milestone: 'Sprint 14' },
      { event: 'milestoned', created_at: MOVED_AT, milestone: 'Sprint 13' },
    ],
  },
  {
    direction: 'current-to-prev',
    final: 'Sprint 12',
    expected: 1,
    facing: 'demilestoned Sprint 13',
    events: [
      { event: 'demilestoned', created_at: MOVED_AT, milestone: 'Sprint 13' },
      { event: 'milestoned', created_at: MOVED_AT, milestone: 'Sprint 12' },
    ],
  },
  {
    direction: 'current-to-later',
    final: 'Sprint 14',
    expected: 1,
    facing: 'demilestoned Sprint 13',
    events: [
      { event: 'demilestoned', created_at: MOVED_AT, milestone: 'Sprint 13' },
      { event: 'milestoned', created_at: MOVED_AT, milestone: 'Sprint 14' },
    ],
  },
  {
    // A move to no Milestone leaves the Issue in no read list; its timeline is never read.
    direction: 'current-to-none',
    final: null,
    expected: 0,
    events: [{ event: 'demilestoned', created_at: MOVED_AT, milestone: 'Sprint 13' }],
  },
  {
    // A lone `milestoned current` is the most common unrecorded scope change: the Issue
    // was created (or picked up) right into the current Sprint. The Issue is in current's
    // list, so its timeline is read and the move is reported (review P2-1, K12 Q1 keeps
    // only current→none as the known limitation).
    direction: 'none-to-current',
    final: 'Sprint 13',
    expected: 1,
    facing: 'milestoned Sprint 13',
    events: [{ event: 'milestoned', created_at: MOVED_AT, milestone: 'Sprint 13' }],
  },
  {
    // A move that does not touch the current Sprint is not reported.
    direction: 'prev-to-prev',
    final: 'Sprint 12',
    expected: 0,
    events: [
      { event: 'demilestoned', created_at: MOVED_AT, milestone: 'Sprint 11' },
      { event: 'milestoned', created_at: MOVED_AT, milestone: 'Sprint 12' },
    ],
  },
  {
    direction: 'later-to-later',
    final: 'Sprint 14',
    expected: 0,
    events: [
      { event: 'demilestoned', created_at: MOVED_AT, milestone: 'Sprint 15' },
      { event: 'milestoned', created_at: MOVED_AT, milestone: 'Sprint 14' },
    ],
  },
];

/** current Sprint 13, the open previous 11/12 and later 14/15, one Issue #700 moving. */
function m6World(cell: MoveCell, commentAt: string): World {
  const root = repoWith(DEFAULT_YAML);
  const issues: IssueRow[] = cell.final === null
    ? []
    : [{ number: 700, state: 'OPEN', title: 'moved', milestone: cell.final }];
  const countOf = (title: string) => issues.filter((i) => i.milestone === title).length;
  return world(root, {
    milestones: ['Sprint 11', 'Sprint 12', 'Sprint 13', 'Sprint 14', 'Sprint 15'].map((title) => ({
      title,
      state: 'open' as const,
      open: countOf(title),
    })),
    issues,
    timeline: { 700: cell.events },
    roadmapComments: [commentAt],
  });
}

function m6Rows(rows: Array<Triple & { detail: string }>): Array<Triple & { detail: string }> {
  return rows.filter((x) => x.kind === 'M6-unrecorded-move');
}

function moveCellOf(direction: MoveDirection): MoveCell {
  const found = MOVE_CELLS.find((c) => c.direction === direction);
  if (found === undefined) throw new Error(`no move cell for ${direction}`);
  return found;
}

describe('T10 M6: only the moves that touch the current Sprint are reported (#4642 PR-1b, F4)', () => {
  const cases: Array<[string, MoveCell, string]> = [];
  for (const cell of MOVE_CELLS) {
    cases.push([`${cell.direction} / after the record`, cell, AFTER_RECORD]);
    cases.push([`${cell.direction} / before the record`, cell, BEFORE_RECORD]);
  }

  it('has every direction of the table (anti-vacuity)', () => {
    expect(new Set(MOVE_CELLS.map((c) => c.direction)).size).toBe(8);
  });

  it.each(cases)('%s', async (_name, cell, commentAt) => {
    const r = await runCli(m6World(cell, commentAt), ['check', '--json']);
    const m6 = m6Rows(r.json.rows);
    const expected = commentAt === AFTER_RECORD ? cell.expected : 0;
    expect(m6).toHaveLength(expected);
    if (expected === 0) return;
    expect(m6[0].issue).toBe(700);
    expect(m6[0].severity).toBe('drift');
    expect(m6[0].detail).toContain(cell.facing ?? '');
    expect(m6[0].detail).toContain(MOVED_AT);
    expect(r.code).toBe(62);
  });

  it('same created_at: a demilestoned returned after its milestoned is read demilestoned-first (review P3-1)', async () => {
    const w = m6World(moveCellOf('current-to-prev'), AFTER_RECORD);
    // Both events of one move carry the same time; the API may return them in either
    // order. Left as is, the lone `milestoned Sprint 12` would be read as a move into a
    // previous Sprint (neither end is current) and the pair would be lost.
    w.timeline = { 700: [
      { event: 'milestoned', created_at: MOVED_AT, milestone: 'Sprint 12' },
      { event: 'demilestoned', created_at: MOVED_AT, milestone: 'Sprint 13' },
    ] };
    const r = await runCli(w, ['check', '--json']);
    const m6 = m6Rows(r.json.rows);
    expect(m6).toHaveLength(1);
    expect(m6[0].issue).toBe(700);
    expect(m6[0].detail).toContain('demilestoned Sprint 13');
  });
});

describe('T10b summary 先送り: a current→later Sprint move (#4642 PR-1b, F2)', () => {
  it('a current→later move is 先送り; a current→prev move is not', async () => {
    const later = await runCli(m6World(moveCellOf('current-to-later'), AFTER_RECORD), ['summary', '--json']);
    const deferred = later.json.summary.deferred as Array<{ issue: number; at: string }>;
    expect(deferred.map((x) => x.issue)).toEqual([700]);
    expect(deferred[0].at).toBe(MOVED_AT);

    const prev = await runCli(m6World(moveCellOf('current-to-prev'), AFTER_RECORD), ['summary', '--json']);
    expect(prev.json.summary.deferred).toEqual([]);
  });

  it('a move before the record is not 先送り', async () => {
    const before = await runCli(m6World(moveCellOf('current-to-later'), BEFORE_RECORD), ['summary', '--json']);
    expect(before.json.summary.deferred).toEqual([]);
  });

  it('an Issue moved current→later→current is not 先送り (it is in current now) (review P3-2)', async () => {
    const root = repoWith(DEFAULT_YAML);
    const returnedAt = '2026-11-27T16:00:00Z';
    const w = world(root, {
      milestones: ['Sprint 11', 'Sprint 12', 'Sprint 13', 'Sprint 14', 'Sprint 15'].map((title) => ({
        title,
        state: 'open' as const,
        open: title === 'Sprint 13' ? 1 : 0,
      })),
      issues: [{ number: 700, state: 'OPEN', title: 'back', milestone: 'Sprint 13' }],
      timeline: { 700: [
        { event: 'demilestoned', created_at: MOVED_AT, milestone: 'Sprint 13' },
        { event: 'milestoned', created_at: MOVED_AT, milestone: 'Sprint 14' },
        { event: 'demilestoned', created_at: returnedAt, milestone: 'Sprint 14' },
        { event: 'milestoned', created_at: returnedAt, milestone: 'Sprint 13' },
      ] },
      roadmapComments: [AFTER_RECORD],
    });
    const r = await runCli(w, ['summary', '--json']);
    // The current→later move is still an unrecorded move (M6), but the Issue is back in
    // current, so it is not something sent to a later Sprint.
    expect(r.json.summary.deferred).toEqual([]);
  });
});

describe('T10c moves that touch no Milestone: out is the known limitation, in is reported (#4642 PR-1b, review P2-1)', () => {
  it('current→none: the Issue is in no list, so its timeline is not even read', async () => {
    const r = await runCli(m6World(moveCellOf('current-to-none'), AFTER_RECORD), ['check', '--json']);
    expect(m6Rows(r.json.rows)).toEqual([]);
    expect(r.calls.some((c) => c.args.join(' ').includes('/issues/700/timeline'))).toBe(false);
  });

  it('none→current: a lone milestoned current is one move into current', async () => {
    const r = await runCli(m6World(moveCellOf('none-to-current'), AFTER_RECORD), ['check', '--json']);
    const m6 = m6Rows(r.json.rows);
    expect(m6).toHaveLength(1);
    expect(m6[0].issue).toBe(700);
    expect(m6[0].detail).toContain('milestoned Sprint 13');
    // The timeline is read (the Issue is in the current Sprint), which is why it is seen.
    expect(r.calls.some((c) => c.args.join(' ').includes('/issues/700/timeline'))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// T11: summary --md keeps its shape when a read fails (#4642 PR-1b, F3)
// ---------------------------------------------------------------------------

describe('T11 summary --md with a failed milestones read (#4642 PR-1b, F3)', () => {
  function failedMilestonesWorld(): World {
    const w = worldWith(DEFAULT_YAML, { milestones: [{ title: 'Sprint 13', state: 'open', open: 0 }], issues: [], roadmapComments: [] });
    w.fail = { milestones: { status: 1, stdout: '', stderr: 'HTTP 502' } };
    return w;
  }

  it('prints the first line, > 不完全: and the five headings in order, then exits 61', async () => {
    const r = await runCli(failedMilestonesWorld(), ['summary', '--md', '--no-history']);
    expect(r.code).toBe(61);
    const lines = r.stdout.split('\n');
    expect(lines[0]).toBe('## Milestone Sprint 13（-/- 完了）');
    expect(lines[1]).toBe('> 不完全: gh api milestones (fail)');
    expect(lines.filter((l) => l.startsWith('### '))).toEqual([
      '### 完了（-）',
      '### 進行中（-）',
      '### 残り（-）',
      '### 先送り（-）',
      '### ずれ（-）',
    ]);
  });

  it('with history on the 先送り heading is present too', async () => {
    const r = await runCli(failedMilestonesWorld(), ['summary', '--md']);
    expect(r.code).toBe(61);
    expect(r.stdout.split('\n').filter((l) => l.startsWith('### '))).toContain('### 先送り（-）');
  });
});

// ---------------------------------------------------------------------------
// T12: the deadline covers the later Sprint timelines (#4642 PR-1b, F2)
// ---------------------------------------------------------------------------

describe('T12 the deadline covers the later Sprint timelines (#4642 PR-1b, F2)', () => {
  it('a later Sprint timeline read that cannot finish within the deadline leaves the run unknown (61)', async () => {
    const root = repoWith(DEFAULT_YAML);
    const issues: IssueRow[] = [
      { number: 500, state: 'OPEN', title: 'current', milestone: 'Sprint 13' },
      ...Array.from({ length: 40 }, (_, i) => ({ number: 700 + i, state: 'OPEN' as const, title: `later ${i}`, milestone: 'Sprint 14' })),
    ];
    const timeline: World['timeline'] = {};
    for (const issue of issues) timeline[issue.number] = [];
    const w = world(root, {
      milestones: [
        { title: 'Sprint 13', state: 'open', open: 1 },
        { title: 'Sprint 12', state: 'open', open: 0 },
        { title: 'Sprint 14', state: 'open', open: 40 },
      ],
      issues,
      timeline,
      roadmapComments: [],
    });
    let now = 0;
    const calls: Call[] = [];
    const { main } = await tool();
    const out: string[] = [];
    const code = main(['check', '--json'], {
      spawnSync: (cmd: string, args: string[], options: { cwd?: string; timeout?: number }) => {
        calls.push({ cmd, args: [...args], cwd: options?.cwd, timeout: options?.timeout });
        if (cmd === 'gh') now += 5_000;
        return fakeSpawn(w, [])(cmd, args, options);
      },
      monoNow: () => now,
      wallNow: () => WALL_NOW,
      cwd: root,
      env: {},
      stdout: (l: string) => out.push(l),
      stderr: () => undefined,
    });
    const json = JSON.parse(out[0]);
    expect(code).toBe(61);
    expect(json.complete).toBe(false);
    expect(json.unknown.some((u: string) => u.includes('timeline') && u.includes('(timeout)'))).toBe(true);
    // The later Sprint's timeline really was attempted before the deadline.
    expect(calls.some((c) => /\/issues\/7\d\d\/timeline/.test(c.args.join(' ')))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// T13: the 先送り count is `-` when it is not known (#4642 B4, O1)
// ---------------------------------------------------------------------------

describe('T13 the 先送り count is - when it is not known (#4642 B4, O1)', () => {
  function failedMilestonesWorld(): World {
    const w = worldWith(DEFAULT_YAML, { milestones: [{ title: 'Sprint 13', state: 'open', open: 0 }], issues: [], roadmapComments: [] });
    w.fail = { milestones: { status: 1, stdout: '', stderr: 'HTTP 502' } };
    return w;
  }
  function deferredLines(stdout: string): string[] {
    const lines = stdout.split('\n');
    const at = lines.findIndex((l) => l.startsWith('### 先送り'));
    return at < 0 ? [] : lines.slice(at, at + 2);
  }
  const shapes: Array<{ name: string; world: () => World; argv: string[]; code: number; expected: string[] }> = [
    {
      name: 'skeleton x --no-history',
      world: failedMilestonesWorld,
      argv: ['summary', '--md', '--no-history'],
      code: 61,
      expected: ['### 先送り（-）', '- （履歴を読んでいない）'],
    },
    {
      name: 'skeleton x history',
      world: failedMilestonesWorld,
      argv: ['summary', '--md'],
      code: 61,
      expected: ['### 先送り（-）', '- （読めていない）'],
    },
    {
      name: 'success x --no-history',
      world: t6World,
      argv: ['summary', '--md', '--no-history'],
      code: 0,
      expected: ['### 先送り（-）', '- （履歴を読んでいない）'],
    },
  ];
  for (const shape of shapes) {
    it(`${shape.name}: the 先送り heading says -, never 0`, async () => {
      const r = await runCli(shape.world(), shape.argv);
      expect(r.code).toBe(shape.code);
      expect(deferredLines(r.stdout)).toEqual(shape.expected);
      expect(r.stdout).not.toContain('### 先送り（0）');
    });
  }

  it('summary --json still reports deferred as [] with --no-history (shape unchanged)', async () => {
    const r = await runCli(t6World(), ['summary', '--json', '--no-history']);
    expect(r.code).toBe(0);
    expect(r.json.summary.deferred).toEqual([]);
  });
});
