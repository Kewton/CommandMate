/**
 * The gate before publish's and merge's remote writes (Issue #4664 PR-2b β; design-4664-pr2b-beta.md
 * §2 tables G・T, §2-6, C8, §4 H1).
 *
 * `tableGate` is made once per publish and once per mergeOne call, after the pin (head, baseRef,
 * branch) is known. `gate.perform(op)` reads the materials of one try (§2-3: the body's source for
 * create → the remote M1・M2 → the local M3〜M7 once), checks table G, builds the permit (table T)
 * and writes with the permit's values only:
 *
 *   pass(op) ⇔ G1 issue / item ∧ G2 op of the gate's kind ∧ G3 (push・merge) no skipped run log line
 *     ∧ G4 (headChecked = push ∧ ¬pushCalled) HEAD = pin.head ∧ G5 the base's OID reads
 *     ∧ G6 table-seal.mjs sealGate(...) === 'pass' ∧ G7 the tin of the gate's first pass
 *     ∧ G8 target(op) (table T).
 *
 * A remote read that met GitHub's 5xx is a try started again after GH_RETRY_DELAYS_MS (every value
 * read is dropped). The gate judges nothing: whether a seal passes is table-seal.mjs's sealGate,
 * whose string alone is read here (Q3, C7). A run withGhRetry made is refused (C8): the gate takes
 * the raw run, so no read inside a try waits.
 *
 * `recoverGate` is the mouth of the merged ways (step 1's already-merged, the CI wait's
 * merged-elsewhere): it reads the PR's view only (M1) and passes MERGED on the base, same repository.
 *
 * `originUrlProblem` (H1): origin's fetch URL and its one push URL are each one of the six strings of
 * `--repo`, compared as strings.
 */
import fs from 'node:fs';
import { readRecords } from './run-log.mjs';
import { readTableInput } from './table-read.mjs';
import { SEAL_ITEM_PATTERN, readSeal, sealGate, sealPath } from './table-seal.mjs';
import {
  GH_ATTEMPTS,
  GH_RETRY_DELAYS_MS,
  RETRY_MARK,
  ghWrite,
  isTransientGhFailure,
  pushHead,
} from './pr-common.mjs';

const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const PR_FIELDS = 'number,state,title,baseRefName,headRefName,headRefOid,isCrossRepository';
const LIST_FIELDS = 'number,state,baseRefName,headRefName,headRefOid,isCrossRepository';
/** The waits before each read again of an existing PR after the push (§2-6). */
export const EXISTING_WAITS_MS = [2000, 5000, 10000];
/** The ops of each kind of gate (G2). */
const OPS = { publish: ['push', 'create'], merge: ['push', 'merge'] };

/** The words of a waiver in a PR body (#4664). */
export function waiverLine(reason) {
  return `表の契約の免除（#4664）: ${reason}`;
}

/** H1: null when origin's fetch URL and its one push URL are `--repo`'s, else the problem. */
export function originUrlProblem(run, worktree, repo) {
  const allowed = [
    `https://github.com/${repo}`,
    `https://github.com/${repo}.git`,
    `git@github.com:${repo}`,
    `git@github.com:${repo}.git`,
    `ssh://git@github.com/${repo}`,
    `ssh://git@github.com/${repo}.git`,
  ];
  const fetchUrl = run('git', ['-C', worktree, 'remote', 'get-url', 'origin']);
  const pushUrls = run('git', ['-C', worktree, 'remote', 'get-url', '--push', '--all', 'origin']);
  if (fetchUrl.status !== 0 || pushUrls.status !== 0) return `table: H1 origin's URLs of ${worktree} cannot be read — not written`;
  const fetched = String(fetchUrl.stdout).split('\n').filter((line) => line !== '');
  const pushed = String(pushUrls.stdout).split('\n').filter((line) => line !== '');
  if (fetched.length !== 1 || !allowed.includes(fetched[0])) return `table: H1 origin's fetch URL ${JSON.stringify(fetched.join(' '))} is not --repo ${repo} — not written`;
  if (pushed.length !== 1 || !allowed.includes(pushed[0])) return `table: H1 origin's push URL ${JSON.stringify(pushed.join(' '))} is not exactly one URL of --repo ${repo} — not written`;
  return null;
}

/** A remote read: { value } | { transient } | { problem }. */
function ghRead(run, args, what) {
  let out;
  try {
    out = run('gh', args);
  } catch (error) {
    return { problem: `${what} could not run: ${error instanceof Error ? error.message : String(error)}` };
  }
  if (isTransientGhFailure(out)) return { transient: `${out.stderr || out.stdout}`.trim().split('\n')[0] };
  if (out.status !== 0) return { problem: `${what} failed: ${`${out.stderr || out.stdout}`.trim().split('\n')[0]}` };
  try {
    return { value: JSON.parse(out.stdout) };
  } catch {
    return { problem: `${what} did not answer JSON` };
  }
}

const isPr = (pr) => pr !== null && typeof pr === 'object' && !Array.isArray(pr);

/** The list `--head <branch> --state open` read: absent | read | ambiguous | malformed. */
function listState(value) {
  if (!Array.isArray(value) || value.some((pr) => !isPr(pr) || pr.state !== 'OPEN')) return { state: 'malformed' };
  if (value.length === 0) return { state: 'absent' };
  if (value.length === 1) return { state: 'read', pr: value[0] };
  return { state: 'ambiguous' };
}

function refuseMarked(run) {
  if (typeof run !== 'function' || run[RETRY_MARK] === true) throw new Error('table gate: the run must be the raw run, not one withGhRetry made (C8)');
}

/** Sleep and say why, or null after the last try. */
function retryWait(attempt, sleep, notice, what, reason) {
  if (attempt >= GH_ATTEMPTS) return false;
  const delay = GH_RETRY_DELAYS_MS[Math.min(attempt, GH_RETRY_DELAYS_MS.length) - 1];
  notice(`table gate: ${what}: ${reason} — the try starts again in ${delay / 1000}s (attempt ${attempt + 1}/${GH_ATTEMPTS})`);
  sleep(delay);
  return true;
}

/**
 * @param {{ run: Function, sleep: (ms: number) => void, notice: (line: string) => void, worktree: string,
 *   runDir: string, issues: string, repo: string, kind: 'publish' | 'merge',
 *   pin: { issue: number, item?: string | null, head: string, baseRef: string, branch: string },
 *   target: { base: string, callerOpen?: number | null, title?: string | null, label?: string | null,
 *     bodyFile?: string | null, prNumber?: number } }} args
 */
export function tableGate({ run, sleep, notice, worktree, runDir, issues, repo, kind, pin, target }) {
  refuseMarked(run);
  const issue = pin.issue;
  const item = pin.item ?? null;
  let pushCalled = false;
  let firstTin = null;
  let stopped = null;
  const stop = (problem) => {
    stopped = problem;
    return { problem };
  };

  /** One try's materials and the check of table G; { problem } | { transient } | { permit, facts }. */
  const tryOnce = (op, headChecked) => {
    if (!(Number.isInteger(issue) && issue > 0) || !(item === null || SEAL_ITEM_PATTERN.test(String(item)))) {
      return { problem: `table: G1 the issue ${JSON.stringify(issue)} or the item ${JSON.stringify(item)} is not of the form` };
    }
    // The body's source (create): a value written, read inside the try.
    let source = null;
    if (op === 'create') {
      try {
        if (target.bodyFile) source = { file: fs.readFileSync(target.bodyFile, 'utf8') };
        else {
          const log = run('git', ['-C', worktree, 'log', '-1', '--format=%b', pin.head]);
          if (log.status !== 0) return { problem: `table: create: git log of ${pin.head.slice(0, 7)} failed: ${String(log.stderr).trim()}` };
          source = { commit: String(log.stdout) };
        }
      } catch (error) {
        return { problem: `table: create: the body cannot be read: ${error instanceof Error ? error.message : String(error)}` };
      }
    }
    // The remote (M1, M2).
    const n = target.prNumber;
    let view = null;
    let list = null;
    if (kind === 'merge') {
      const read = ghRead(run, ['pr', 'view', String(n), '--repo', repo, '--json', PR_FIELDS], `gh pr view ${n}`);
      if (!('value' in read)) return read.transient ? { transient: read.transient, what: `gh pr view ${n}` } : { problem: `table: G8 ${read.problem}` };
      view = read.value;
    }
    if (op !== 'merge') {
      const branch = kind === 'merge' ? (isPr(view) ? view.headRefName : null) : pin.branch;
      if (kind === 'merge' && branch !== pin.branch) {
        return { problem: `table: G8 #${n}'s branch ${JSON.stringify(branch)} is not the worktree's ${pin.branch}` };
      }
      const read = ghRead(run, ['pr', 'list', '--repo', repo, '--head', branch, '--state', 'open', '--json', LIST_FIELDS], `gh pr list --head ${branch}`);
      if (!('value' in read)) return read.transient ? { transient: read.transient, what: `gh pr list --head ${branch}` } : { problem: `table: G8 ${read.problem}` };
      list = listState(read.value);
    }
    let remoteHead = null;
    if (op === 'create') {
      const out = run('git', ['-C', worktree, 'ls-remote', 'origin', `refs/heads/${pin.branch}`]);
      const rows = out.status === 0 ? String(out.stdout).split('\n').filter((line) => line !== '') : null;
      if (rows && rows.length === 1) {
        const [oid, ref] = rows[0].split('\t');
        if (ref === `refs/heads/${pin.branch}` && OID.test(oid)) remoteHead = oid;
      }
    }
    // The local reads, once (M3〜M7).
    let skipped;
    try {
      skipped = readRecords(runDir, issues).skipped;
    } catch (error) {
      return { problem: `table: G3 the run log cannot be read: ${error instanceof Error ? error.message : String(error)}` };
    }
    const headNow = headChecked ? run('git', ['-C', worktree, 'rev-parse', '--verify', 'HEAD^{commit}']) : null;
    const baseRead = run('git', ['-C', worktree, 'rev-parse', '--verify', `refs/remotes/${pin.baseRef}^{commit}`]);
    const baseOid = baseRead.status === 0 ? String(baseRead.stdout).trim() : '';
    const input = OID.test(baseOid)
      ? readTableInput({ run, worktree, base: pin.baseRef, baseOid, head: pin.head, issue, item })
      : { state: 'unreadable', why: 'base-unreadable' };
    let seal;
    try {
      seal = readSeal(sealPath(runDir, { issue, item, head: pin.head }));
    } catch (error) {
      seal = { state: 'unreadable', why: error instanceof Error ? error.message : String(error) };
    }

    // Table G, the first false named.
    if (!OPS[kind]?.includes(op)) return { problem: `table: G2 ${JSON.stringify(op)} is not an op of the ${kind} gate` };
    if ((op === 'push' || op === 'merge') && skipped.length > 0) {
      return { problem: `table: G3 the run log has lines that do not read (${skipped.join(', ')}) — not written` };
    }
    if (headChecked) {
      const head = headNow.status === 0 ? String(headNow.stdout).trim() : null;
      if (head !== pin.head) return { problem: `table: G4 HEAD is ${head === null ? 'unreadable' : head.slice(0, 7)}, not ${pin.head.slice(0, 7)} that was checked — not written` };
    }
    if (!OID.test(baseOid)) return { problem: `table: G5 refs/remotes/${pin.baseRef} does not read as an OID — not written` };
    if (sealGate({ input, issue, item, head: pin.head, baseRef: pin.baseRef, seal }) !== 'pass') {
      return { problem: `table: G6 the table seal of ${pin.head.slice(0, 7)} on ${pin.baseRef} does not pass (no acceptance of this input, or the branch acts with no seal) — run precheck.mjs on this HEAD` };
    }
    if (firstTin !== null && input.tin !== firstTin) return { problem: `table: G7 the table's input changed since this gate first passed — not written` };
    const g8 = (why) => ({ problem: `table: G8 ${why} — not written` });
    let permit;
    if (op === 'push' && kind === 'publish') {
      const callerOpen = target.callerOpen ?? null;
      if (list.state === 'absent' && callerOpen === null) {
        permit = { op, branch: pin.branch, refspec: `${pin.head}:refs/heads/${pin.branch}`, head: pin.head, existingPr: null, tin: input.tin };
      } else if (list.state === 'read' && list.pr.number === callerOpen && list.pr.baseRefName === target.base && list.pr.headRefName === pin.branch && list.pr.isCrossRepository === false) {
        permit = { op, branch: pin.branch, refspec: `${pin.head}:refs/heads/${pin.branch}`, head: pin.head, existingPr: list.pr.number, tin: input.tin };
      } else return g8(`the open PRs of ${pin.branch} (${list.state}) are not the ones read before (#${callerOpen ?? '-'})`);
    } else if (op === 'create') {
      if (list.state !== 'absent') return g8(`${pin.branch} has open PRs (${list.state})`);
      if (remoteHead !== pin.head) return g8(`origin's ${pin.branch} is ${remoteHead === null ? 'not one ref' : remoteHead.slice(0, 7)}, not ${pin.head.slice(0, 7)}`);
      const commitBody = source.file ?? null;
      let body = commitBody !== null ? commitBody : defaultBody(source.commit, issue);
      const sidecar = input.facts.sidecar;
      const none = sidecar.state === 'read' && isPr(sidecar.value.risk) && typeof sidecar.value.risk.none === 'string' ? sidecar.value.risk.none.trim() : '';
      if (none !== '') body = `${body === '' || body.endsWith('\n') ? body : `${body}\n`}${waiverLine(none)}\n`;
      permit = { op, repo, base: target.base, headRef: pin.branch, head: pin.head, title: target.title, label: target.label ?? null, body, tin: input.tin };
    } else {
      const v = view;
      const common = isPr(v) && v.number === n && v.state === 'OPEN' && v.baseRefName === target.base && v.isCrossRepository === false;
      if (op === 'push') {
        if (!(common && v.headRefName === pin.branch && list.state === 'read' && list.pr.number === n)) return g8(`#${n} is not the one open PR of ${pin.branch} on ${target.base}`);
        permit = { op, branch: v.headRefName, refspec: `${pin.head}:refs/heads/${v.headRefName}`, head: pin.head, prNumber: n, tin: input.tin };
      } else {
        if (!(common && v.headRefOid === pin.head)) return g8(`#${n} is not open on ${target.base} at ${pin.head.slice(0, 7)}`);
        permit = { op, repo, prNumber: n, head: pin.head, base: target.base, subject: squash(v.title, n), tin: input.tin };
      }
    }
    return { permit };
  };

  /** Tries until one is not a transient failure (§2-3). */
  const check = (op, headChecked) => {
    for (let attempt = 1; ; attempt++) {
      const out = tryOnce(op, headChecked);
      if (!('transient' in out)) return out;
      if (!retryWait(attempt, sleep, notice, out.what, out.transient)) return { problem: `table: ${out.what}: ${out.transient} — not written` };
    }
  };

  const listOf = (branch) => ghRead(run, ['pr', 'list', '--repo', repo, '--head', branch, '--state', 'open', '--json', `${LIST_FIELDS},url`], `gh pr list --head ${branch}`);
  const viewOf = (number) => ghRead(run, ['pr', 'view', String(number), '--repo', repo, '--json', PR_FIELDS], `gh pr view ${number}`);

  return {
    perform(op) {
      if (stopped !== null) return { problem: stopped };
      if (!OPS[kind]?.includes(op)) return stop(`table: G2 ${JSON.stringify(op)} is not an op of the ${kind} gate`);
      const headChecked = op === 'push' && !pushCalled;
      const first = check(op, headChecked);
      if ('problem' in first) return stop(first.problem);
      const permit = first.permit;
      if (firstTin === null) firstTin = permit.tin;

      if (op === 'push') {
        pushCalled = true;
        // Equal on every input (each field comes from pin / target, tin is held by G7 first): the stop before a retry is check()'s.
        const same = (a, b) => ['branch', 'head', 'refspec', 'existingPr', 'prNumber', 'tin'].every((key) => a[key] === b[key]);
        const beforeRetry = () => {
          const again = check('push', false);
          if ('problem' in again) return again.problem;
          return same(again.permit, permit) ? null : `table: R6 the permit before the retry is not the first one — not sent again`;
        };
        const out = pushHead(run, worktree, { branch: permit.branch, head: permit.head, sleep, notice, beforeRetry });
        if (out.stopped) return stop(out.stderr);
        if (out.status !== 0) {
          stopped = 'the push failed';
          return { failed: { op, status: out.status, stderr: `${out.stderr || out.stdout}`.trim() } };
        }
        if (kind === 'publish' && permit.existingPr !== null) {
          for (let read = 0; ; read++) {
            const again = listOf(pin.branch);
            const rows = 'value' in again ? again.value : null;
            const pr = Array.isArray(rows) && rows.length === 1 && isPr(rows[0]) ? rows[0] : null;
            const fits = pr !== null && pr.number === permit.existingPr && pr.state === 'OPEN' && pr.baseRefName === target.base;
            if (fits && pr.headRefOid === pin.head) break;
            if (!fits || read >= EXISTING_WAITS_MS.length) {
              return stop(`table: A3 pushed ${pin.head.slice(0, 7)} to ${pin.branch}, but #${permit.existingPr} does not read open on ${target.base} at it — not recorded`);
            }
            sleep(EXISTING_WAITS_MS[read]);
          }
        }
        return { done: true, permit };
      }

      if (op === 'create') {
        const out = ghWrite(run, [
          'pr', 'create', '--repo', permit.repo, '--base', permit.base, '--head', permit.headRef, '--title', permit.title, '--body-file', '-',
          ...(permit.label ? ['--label', permit.label] : []),
        ], {
          notice,
          input: permit.body,
          confirm: () => {
            const read = listOf(permit.headRef);
            if (!('value' in read)) throw new Error(read.problem ?? read.transient);
            const rows = read.value;
            if (!Array.isArray(rows) || rows.length !== 1 || !isPr(rows[0])) return null;
            return rows[0].baseRefName === permit.base && rows[0].headRefOid === permit.head ? `${rows[0].url}\n` : null;
          },
        });
        const match = out.status === 0 ? /\/pull\/(\d+)\s*$/.exec(String(out.stdout).trim()) : null;
        if (!match) {
          stopped = 'create failed';
          return { failed: { op, status: out.status, stderr: `${out.stderr || out.stdout}`.trim() } };
        }
        const number = Number(match[1]);
        const read = viewOf(number);
        const v = 'value' in read ? read.value : null;
        if (!(isPr(v) && v.baseRefName === permit.base && v.headRefName === permit.headRef && v.headRefOid === permit.head && v.isCrossRepository === false)) {
          return stop(`table: A3 #${number} was opened (${String(out.stdout).trim()}) but does not read on ${permit.base} from ${permit.headRef} at ${permit.head.slice(0, 7)} in this repository — not recorded`);
        }
        return { done: true, permit, number, url: String(out.stdout).trim() };
      }

      // merge
      const out = ghWrite(run, [
        'pr', 'merge', String(permit.prNumber), '--repo', permit.repo, '--squash', '--match-head-commit', permit.head,
        ...(permit.subject ? ['--subject', permit.subject] : []),
      ], {
        notice,
        confirm: () => {
          const read = viewOf(permit.prNumber);
          if (!('value' in read)) throw new Error(read.problem ?? read.transient);
          return isPr(read.value) && read.value.state === 'MERGED' && read.value.headRefOid === permit.head ? '' : null;
        },
      });
      if (out.status !== 0) {
        stopped = 'merge failed';
        return { failed: { op, status: out.status, stderr: `${out.stderr || out.stdout}`.trim() } };
      }
      const read = viewOf(permit.prNumber);
      const v = 'value' in read ? read.value : null;
      if (!(isPr(v) && v.state === 'MERGED' && v.headRefOid === permit.head && v.baseRefName === permit.base)) {
        return stop(`table: A3 gh pr merge ${permit.prNumber} answered, but #${permit.prNumber} does not read merged at ${permit.head.slice(0, 7)} on ${permit.base} — not recorded`);
      }
      return { done: true, permit };
    },
  };
}

/** recover (step 1's already-merged, the CI wait's merged-elsewhere): { problem } | { ok }. */
export function recoverGate({ run, sleep, notice, repo, issue, item = null, prNumber, base, op = 'recover' }) {
  refuseMarked(run);
  if (!(Number.isInteger(issue) && issue > 0) || !(item === null || item === undefined || SEAL_ITEM_PATTERN.test(String(item)))) {
    return { problem: `table: G1 the issue ${JSON.stringify(issue)} or the item ${JSON.stringify(item)} is not of the form` };
  }
  if (op !== 'recover') return { problem: `table: G2 ${JSON.stringify(op)} is not the recover gate's op` };
  for (let attempt = 1; ; attempt++) {
    const read = ghRead(run, ['pr', 'view', String(prNumber), '--repo', repo, '--json', PR_FIELDS], `gh pr view ${prNumber}`);
    if (read.transient) {
      if (retryWait(attempt, sleep, notice, `gh pr view ${prNumber}`, read.transient)) continue;
      return { problem: `table: gh pr view ${prNumber}: ${read.transient} — not recorded` };
    }
    if (read.problem) return { problem: `table: G8 ${read.problem} — not recorded` };
    const v = read.value;
    if (isPr(v) && v.state === 'MERGED' && v.baseRefName === base && v.isCrossRepository === false) return { ok: true };
    return { problem: `table: G8 #${prNumber} does not read merged on ${base} in this repository — not recorded, the Issue not closed` };
  }
}

/** publish-pr defaultBody's words (the commit body, a blank line, `Refs #N`). */
function defaultBody(commitBody, issue) {
  return `${String(commitBody).trim()}\n\nRefs #${issue}\n`.replace(/^\n+/, '');
}

/** merge-pr squashSubject's words. */
function squash(title, number) {
  const t = String(title ?? '').trim();
  if (!t) return '';
  return t.endsWith(`(#${number})`) ? t : `${t} (#${number})`;
}
