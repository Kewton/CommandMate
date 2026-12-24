/**
 * A fake `git` / `gh` / `npx` for publish-pr.mjs and merge-pr.mjs (Issue #3477).
 * Nothing is pushed, opened or merged: every call is recorded and answered
 * from `state`, which a test changes between runs to play GitHub.
 */

export const HEAD_A = 'a'.repeat(40);
export const HEAD_B = 'b'.repeat(40);
export const HEAD_M = 'c'.repeat(40);
export const DEVELOP = 'd'.repeat(40);
/** The tree `git merge-tree --write-tree` answers (#4076). */
export const MERGE_TREE = '9'.repeat(40);

export type Pr = {
  number: number;
  state: 'OPEN' | 'MERGED' | 'CLOSED';
  headRefOid: string;
  url: string;
  title: string;
  headRefName: string;
  baseRefName: string;
  /** #4664 PR-2b β: the gate reads it (openPr's default false). */
  isCrossRepository?: boolean;
};
export type Check = { name: string; bucket: string; link?: string };
export type Call = { command: string; args: string[]; env?: Record<string, string>; input?: string };
export type JobStep = { name: string; conclusion: string };
/** One job of `gh api …/attempts/<n>/jobs` (#4974). */
export type Job = { id: number; name: string; conclusion: string; steps: JobStep[] };

/**
 * A job red at `stepName` (the setup steps succeed unless that is the red one): the
 * shape of an E1..E3 failure (#4974) when `stepName` is `Set up job`, `Checkout`,
 * `Setup Node.js` or `Install dependencies`, and a test failure for `Run unit tests`.
 */
export function jobWithFailedStep(id: number, name: string, stepName: string): Job {
  const steps: JobStep[] = [
    { name: 'Set up job', conclusion: stepName === 'Set up job' ? 'failure' : 'success' },
    { name: 'Checkout', conclusion: stepName === 'Checkout' ? 'failure' : 'success' },
    { name: 'Setup Node.js', conclusion: stepName === 'Setup Node.js' ? 'failure' : 'success' },
    { name: 'Install dependencies', conclusion: stepName === 'Install dependencies' ? 'failure' : 'success' },
  ];
  if (!steps.some((step) => step.name === stepName)) steps.push({ name: stepName, conclusion: 'failure' });
  return { id, name, conclusion: 'failure', steps };
}

/** The default jobs answer (#4974): one job red at `Run unit tests` — a test failure, not E1..E3. */
export function testRedJob(): Job {
  return jobWithFailedStep(1, 'Unit Tests (shard 1/12)', 'Run unit tests');
}

export interface FakeState {
  head: string;
  branch: string;
  status: string;
  /** `git log --first-parent --format=%H %P` from HEAD. */
  firstParent: string[];
  /**
   * Files a single-parent commit touches (`git diff-tree <sha>`). For a merge, the files it
   * changed itself: what `git diff-tree <merge-tree> <sha>` answers (#4076); none when absent.
   */
  commitFiles: Record<string, string[]>;
  changelogStatus: string;
  changed: string[];
  /** origin/develop is not in HEAD; `git merge` makes HEAD_M (or conflicts). */
  behind: boolean;
  mergeConflict: string[];
  markers: string;
  failCommands: string[];
  prs: Pr[];
  otherOpen: { number: number; title: string; headRefName: string; body?: string }[];
  /** One answer per `gh pr checks` call; the last repeats. */
  checks: Check[][];
  issueState: 'OPEN' | 'CLOSED';
  createdNumber: number;
  pushFails: boolean;
  /** One stderr per failing `git push`, in order (#4162); the push after them goes through. */
  pushFailures: string[];
  /** `git config` fails (#4162). */
  configFails?: boolean;
  /** The SHA `git ls-remote origin refs/heads/<branch>` answers (#4162). */
  remoteHead: string;
  /** One stderr per refused `gh run rerun`, in order (#4162). */
  rerunFailures: string[];
  /** `%s` of a commit by sha; others get the default subject. */
  subjects: Record<string, string>;
  /** `gh api repos/<repo>/issues/<N> --jq .title` (#4076 B); null answers like an Issue gh could not read. */
  issueTitle: string | null;
  /** `gh run view <id> --json status` by run id; `completed` when absent. `gh run rerun` sets `queued`. */
  runStatus: Record<string, string>;
  /** `gh run view <id> --json attempt` by run id; 1 when absent. `gh run rerun` adds 1. */
  runAttempt: Record<string, number>;
  /** `git diff --no-renames --name-only -z <base>...<head>`: the paths it lists; default `changed`. */
  rangeFiles?: string[];
  /** `gh api repos/<repo>/actions/runs/<id>` fields overriding the defaults (completed, head, ci-pr.yml, pull_request, run attempt 1). */
  runs?: Record<string, Record<string, unknown>>;
  /** `gh api repos/<repo>/actions/runs/<id>/attempts/<n>/jobs` jobs by run id; default one job red at `Run unit tests`. */
  runJobs?: Record<string, Job[]>;
  /** `total_count` of that answer by run id; default the jobs' length. */
  jobsTotalCount?: Record<string, number>;
  /** `git remote get-url origin` (#4664 PR-2b β, H1); the default is --repo's default. */
  originUrl?: string;
  /** `git remote get-url --push --all origin`, one per line; the default is [originUrl]. */
  pushUrls?: string[];
  /** `git rev-parse --verify refs/remotes/…^{commit}` (the gate's base OID); the default answers like any rev-parse: `head`. */
  baseOid?: string;
  /** The SHAs successive refreshes (`git merge`) make, in order; HEAD_M once they run out. */
  refreshHeads?: string[];
  /** `git ls-tree` lists the table's marker in HEAD: the branch acts (table-judge actsOf true). */
  markerPresent?: boolean;
}

export function fakeGit(overrides: Partial<FakeState> = {}) {
  const state: FakeState = {
    head: HEAD_A,
    branch: 'feature/3477-worktree',
    status: '',
    firstParent: [`${HEAD_A} ${DEVELOP}`],
    commitFiles: { [HEAD_A]: ['scripts/orchestrate/merge-pr.mjs', 'changelog.d/3477.md'] },
    changelogStatus: 'A\tchangelog.d/3477.md',
    changed: ['scripts/orchestrate/merge-pr.mjs', 'tests/unit/scripts/orchestrate/merge-pr.test.ts', 'changelog.d/3477.md'],
    behind: false,
    mergeConflict: [],
    markers: '',
    failCommands: [],
    prs: [],
    otherOpen: [],
    checks: [[]],
    issueState: 'OPEN',
    createdNumber: 9001,
    pushFails: false,
    pushFailures: [],
    remoteHead: DEVELOP,
    rerunFailures: [],
    subjects: {},
    issueTitle: 'feat(orchestrate): publish and merge',
    runStatus: {},
    runAttempt: {},
    ...overrides,
  };
  const calls: Call[] = [];
  const unexpected: string[] = [];
  let checksIndex = 0;
  const ok = (stdout = '') => ({ status: 0, stdout, stderr: '' });
  const failed = (stderr: string, status = 1) => ({ status, stdout: '', stderr });

  let pushed: string | null = null;

  const run = (command: string, args: string[], opts: { cwd?: string; env?: Record<string, string>; input?: string } = {}) => {
    calls.push({ command, args, env: opts.env, ...(opts.input !== undefined ? { input: opts.input } : {}) });
    if (command === 'git') {
      const sub = args.slice(2);
      const [verb] = sub;
      if (verb === 'remote' && sub[1] === 'get-url') {
        const origin = state.originUrl ?? 'https://github.com/Kewton/CommandMate.git';
        return ok(`${sub.includes('--push') ? (state.pushUrls ?? [origin]).join('\n') : origin}\n`);
      }
      if (verb === 'rev-parse' && state.baseOid !== undefined && String(sub[sub.length - 1]).startsWith('refs/remotes/')) return ok(`${state.baseOid}\n`);
      if (verb === 'rev-parse') return ok(sub.includes('--abbrev-ref') ? `${state.branch}\n` : `${state.head}\n`);
      // dirty-tree reads `status --porcelain -z` (#4406): the fixture is written line by line and sent NUL-terminated.
      if (verb === 'status') return ok(sub.includes('-z') ? state.status.replace(/\n/g, '\0') : state.status);
      if (verb === 'log' && sub.includes('--first-parent')) return ok(state.firstParent.join('\n'));
      if (verb === 'log') return ok(sub.includes('--format=%s') ? `${state.subjects[sub[sub.length - 1]] ?? 'feat(orchestrate): publish and merge (#3477)'}\n` : 'body line\n');
      // The automatic merge of a merge's parents (#4076): diff-tree of it against the merge answers commitFiles[merge].
      if (verb === 'merge-tree') return ok(`${MERGE_TREE}\n`);
      if (verb === 'diff-tree') return ok((state.commitFiles[sub[sub.length - 1]] ?? []).join('\n'));
      if (verb === 'diff' && sub.includes('--name-status')) return ok(state.changelogStatus);
      if (verb === 'diff' && sub.includes('--diff-filter=U')) return ok(state.mergeConflict.join('\n'));
      if (verb === 'diff' && sub.includes('--diff-filter=ACMR')) return ok(state.changed.join('\n'));
      if (verb === 'diff' && sub.includes('--diff-filter=D')) return ok('');
      if (verb === 'diff' && sub.includes('--unified=0')) return ok('');
      // #4974: the PR's diff against the fixed head, NUL-separated paths (`--no-renames` already).
      if (verb === 'diff' && sub.includes('--name-only') && sub.includes('-z') && sub.includes('--no-renames')) {
        return ok((state.rangeFiles ?? state.changed).map((file) => `${file}\0`).join(''));
      }
      if (verb === 'fetch') return ok();
      if (verb === 'merge-base') return state.behind ? failed('', 1) : ok();
      if (verb === 'merge' && sub.includes('--abort')) return ok();
      if (verb === 'merge') {
        if (state.mergeConflict.length > 0) return failed('CONFLICT');
        const made = state.refreshHeads?.shift() ?? HEAD_M;
        state.firstParent = [`${made} ${state.refreshHeads === undefined ? HEAD_A : state.head} ${DEVELOP}`, ...state.firstParent];
        state.head = made;
        state.behind = false;
        return ok();
      }
      if (verb === 'grep') return state.markers ? ok(state.markers) : failed('', 1);
      if (verb === 'push') {
        if (state.pushFails) return failed('rejected');
        const failure = state.pushFailures.shift();
        if (failure !== undefined) return failed(failure);
        // What the refspec names, not what HEAD has become (#4162).
        pushed = sub[sub.length - 1].split(':')[0];
        for (const pr of state.prs) if (pr.state === 'OPEN' && pr.headRefName === state.branch) pr.headRefOid = pushed;
        // The remote branch is where the push put it (#4664 PR-2b β: create's gate reads it, M2).
        state.remoteHead = pushed;
        return ok();
      }
      if (verb === 'config') return state.configFails ? failed('error: could not lock config file') : ok();
      if (verb === 'ls-remote') return ok(`${state.remoteHead}\t${sub[sub.length - 1]}\n`);
      // The table's read layer (#4664 PR-2b α): no marker in HEAD (ls-tree lists nothing), the branch's
      // changes as `diff -z --name-status` NUL pairs, and no history of its own (the stage does not act).
      if (verb === 'ls-tree') return ok(state.markerPresent ? `100644 blob ${'1'.repeat(40)}\tscripts/orchestrate/table-gate.json\0` : '');
      if (verb === '-c' && sub.includes('diff') && sub.includes('-z') && sub.includes('--name-status')) {
        return ok(state.changed.map((file) => `M\0${file}\0`).join(''));
      }
      if (verb === 'rev-list' && sub.includes('--parents')) return ok('');
      const unexpectedGit = `unexpected git ${sub.join(' ')}`;
      unexpected.push(unexpectedGit);
      throw new Error(unexpectedGit);
    }
    if (command === 'gh') {
      const key = args.slice(0, 2).join(' ');
      if (key === 'pr list' && args.includes('--head')) {
        const branch = args[args.indexOf('--head') + 1];
        // `--state open` answers the open ones only, like gh (#4664 PR-2b β); `--state all` every one.
        const open = args[args.indexOf('--state') + 1] === 'open';
        return ok(JSON.stringify(state.prs.filter((pr) => pr.headRefName === branch && (!open || pr.state === 'OPEN'))));
      }
      if (key === 'pr list') return ok(JSON.stringify(state.otherOpen));
      if (key === 'pr create') {
        const pr: Pr = {
          number: state.createdNumber,
          state: 'OPEN',
          headRefOid: pushed ?? state.head,
          isCrossRepository: false,
          url: `https://github.com/Kewton/CommandMate/pull/${state.createdNumber}`,
          title: args[args.indexOf('--title') + 1],
          headRefName: args[args.indexOf('--head') + 1],
          baseRefName: args[args.indexOf('--base') + 1],
        };
        state.prs.push(pr);
        return ok(`${pr.url}\n`);
      }
      if (key === 'pr view') {
        const pr = state.prs.find((p) => String(p.number) === args[2]);
        if (!pr) return failed('no pull requests found');
        // Only the fields that were asked for, like gh.
        const asked = (args[args.indexOf('--json') + 1] ?? '').split(',').filter(Boolean);
        const picked = asked.length ? Object.fromEntries(asked.map((k) => [k, (pr as Record<string, unknown>)[k]])) : pr;
        return ok(JSON.stringify(picked));
      }
      if (key === 'pr checks') {
        const answer = state.checks[Math.min(checksIndex++, state.checks.length - 1)];
        const pending = answer.some((c) => c.bucket === 'pending');
        return { status: pending ? 8 : 0, stdout: JSON.stringify(answer), stderr: '' };
      }
      if (args[0] === 'api') {
        const apiPath = String(args[1] ?? '');
        // #4974: the run's metadata and its attempt's jobs (the first attempt is what is judged).
        const runMatch = /^repos\/[^/]+\/[^/]+\/actions\/runs\/(\d+)$/.exec(apiPath);
        if (runMatch) {
          const id = runMatch[1];
          return ok(JSON.stringify({
            id: Number(id),
            status: state.runStatus[id] ?? 'completed',
            head_sha: state.head,
            path: '.github/workflows/ci-pr.yml',
            event: 'pull_request',
            run_attempt: state.runAttempt[id] ?? 1,
            ...(state.runs?.[id] ?? {}),
          }));
        }
        const jobsMatch = /^repos\/[^/]+\/[^/]+\/actions\/runs\/(\d+)\/attempts\/(\d+)\/jobs(?:\?.*)?$/.exec(apiPath);
        if (jobsMatch) {
          if (Number(jobsMatch[2]) !== 1) {
            const unexpectedGh = `unexpected gh ${args.join(' ')}`;
            unexpected.push(unexpectedGh);
            throw new Error(unexpectedGh);
          }
          const id = jobsMatch[1];
          const jobs = state.runJobs?.[id] ?? [testRedJob()];
          return ok(JSON.stringify({ total_count: state.jobsTotalCount?.[id] ?? jobs.length, jobs }));
        }
      }
      if (key === 'run rerun') {
        const refusal = state.rerunFailures.shift();
        if (refusal !== undefined) return failed(refusal);
        state.runStatus[args[2]] = 'queued';
        state.runAttempt[args[2]] = (state.runAttempt[args[2]] ?? 1) + 1;
        return ok();
      }
      if (key === 'run view') {
        return ok(JSON.stringify({ status: state.runStatus[args[2]] ?? 'completed', attempt: state.runAttempt[args[2]] ?? 1 }));
      }
      if (key === 'pr merge') {
        if (state.failCommands.includes('gh pr merge')) return failed('merge refused');
        const pr = state.prs.find((p) => String(p.number) === args[2]);
        if (pr) pr.state = 'MERGED';
        return ok();
      }
      if (args[0] === 'api' && /^repos\/[^/]+\/[^/]+\/issues\/\d+$/.test(args[1] ?? '') && args.includes('.title')) {
        return state.issueTitle === null ? failed('gh: Not Found (HTTP 404)') : ok(`${state.issueTitle}\n`);
      }
      if (key === 'issue view') return ok(JSON.stringify({ state: state.issueState }));
      if (key === 'issue close') {
        state.issueState = 'CLOSED';
        return ok();
      }
      const unexpectedGh = `unexpected gh ${args.join(' ')}`;
      unexpected.push(unexpectedGh);
      throw new Error(unexpectedGh);
    }
    const name = `${command} ${args.slice(0, 2).join(' ')}`;
    return state.failCommands.some((f) => name.includes(f)) ? failed(`${name} failed`) : ok(`${name} ok\n`);
  };

  const ghCalls = (prefix: string) => calls.filter((c) => c.command === 'gh' && c.args.join(' ').startsWith(prefix));
  const gitCalls = (verb: string) => calls.filter((c) => c.command === 'git' && c.args[2] === verb);
  return { state, calls, run, ghCalls, gitCalls, unexpected };
}

export function openPr(overrides: Partial<Pr> = {}): Pr {
  return {
    number: 4242,
    state: 'OPEN',
    headRefOid: HEAD_A,
    url: 'https://github.com/Kewton/CommandMate/pull/4242',
    title: 'feat(orchestrate): publish and merge (#3477)',
    headRefName: 'feature/3477-worktree',
    baseRefName: 'develop',
    isCrossRepository: false,
    ...overrides,
  };
}
