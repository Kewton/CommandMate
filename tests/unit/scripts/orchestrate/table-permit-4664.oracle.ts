/**
 * The independent expectations of table-permit-4664.test.ts (Issue #4664 PR-2b β; design
 * design-4664-pr2b-beta.md §2-4 table G, §2-5 table T, §2-6, §2-7 table C (C6), §4 H1).
 * Nothing here is imported from the product: the allowed URLs, the reads of each gate, the target of
 * each op, the checks after a write, the seal gate and the expected writes are written out by hand
 * from the design's words. The tests feed the same raw values (what git / gh / the files answer) to
 * the fake and to these functions; nothing the product computed is used on the right-hand side.
 *
 * Out of scope (design §7, A4): the same user's intended replacement (a seal written by hand, a
 * TOCTOU between the digest and the module load) and the window from each material's last read to
 * the write.
 */

export const REPO = 'Kewton/CommandMate';
export const ISSUE = 3477;
export const BRANCH = 'feature/3477-worktree';
export const BASE = 'develop';
export const BASE_REF = 'origin/develop';
export const PR_N = 4242;
export const CREATED_N = 9001;
export const TITLE = 'feat(orchestrate): publish and merge (#3477)';
/** What the fake's `git log -1 --format=%b <sha>` answers. */
export const COMMIT_BODY = 'body line\n';
/** The waiver line's words (design §2-5 「免除の行の元」, 04ed569f0:publish-pr.mjs:126-127). */
export const waiverLine = (reason: string) => `表の契約の免除（#4664）: ${reason}`;

// ----------------------------------------------------------------------------- H1 (§4)

/** The six forms of `--repo` (§4), compared as strings: nothing is parsed or normalised. */
export function allowedUrls(repo: string): string[] {
  return [
    `https://github.com/${repo}`,
    `https://github.com/${repo}.git`,
    `git@github.com:${repo}`,
    `git@github.com:${repo}.git`,
    `ssh://git@github.com/${repo}`,
    `ssh://git@github.com/${repo}.git`,
  ];
}

/** H1: the fetch URL and exactly one push URL are each one of the six strings. */
export function urlsAllowed(repo: string, fetchUrl: string, pushUrls: string[]): boolean {
  const ok = allowedUrls(repo);
  return ok.includes(fetchUrl) && pushUrls.length === 1 && ok.includes(pushUrls[0]);
}

// ----------------------------------------------------------------------------- M1 (§2-2)

export interface PrRow {
  number: number;
  state: 'OPEN' | 'MERGED' | 'CLOSED';
  baseRefName: string;
  headRefName: string;
  headRefOid: string;
  isCrossRepository: boolean;
  title?: string;
}

export type ListRead = { state: 'absent' } | { state: 'read'; pr: PrRow } | { state: 'ambiguous' } | { state: 'malformed' } | { state: 'unreadable' };

/** The list `--head <branch> --state open`: an element not OPEN is malformed; 0 absent, 1 read, 2+ ambiguous. */
export function readList(list: PrRow[] | 'unreadable'): ListRead {
  if (list === 'unreadable') return { state: 'unreadable' };
  if (list.some((pr) => pr.state !== 'OPEN')) return { state: 'malformed' };
  if (list.length === 0) return { state: 'absent' };
  if (list.length === 1) return { state: 'read', pr: list[0] };
  return { state: 'ambiguous' };
}

// ----------------------------------------------------------------------------- table T (§2-5)

/** push (publish): not ambiguous ∧ [(absent ∧ callerOpen null) ∨ (read ∧ number = callerOpen ∧ base ∧ branch ∧ ¬cross)]. */
export function publishPushTarget(a: { list: PrRow[] | 'unreadable'; callerOpen: number | null; base: string; branch: string }): boolean {
  const l = readList(a.list);
  if (l.state === 'absent') return a.callerOpen === null;
  if (l.state !== 'read') return false;
  return l.pr.number === a.callerOpen && l.pr.baseRefName === a.base && l.pr.headRefName === a.branch && l.pr.isCrossRepository === false;
}

/** create: the list absent ∧ the remote branch (ls-remote, the ref exact) read and at the head. */
export function createTarget(a: { list: PrRow[] | 'unreadable'; remote: string[] | 'unreadable'; branch: string; head: string }): boolean {
  if (readList(a.list).state !== 'absent') return false;
  if (a.remote === 'unreadable' || a.remote.length !== 1) return false;
  const [oid, ref] = a.remote[0].split('\t');
  return ref === `refs/heads/${a.branch}` && oid === a.head;
}

/** push (merge): the view read, number n, OPEN, base, ¬cross, headRefName = pin.branch ∧ the list by headRefName is one PR, n. */
export function mergePushTarget(a: { view: PrRow | 'unreadable'; list: PrRow[] | 'unreadable'; n: number; base: string; branch: string }): boolean {
  if (a.view === 'unreadable') return false;
  const v = a.view;
  if (!(v.number === a.n && v.state === 'OPEN' && v.baseRefName === a.base && v.isCrossRepository === false && v.headRefName === a.branch)) return false;
  const l = readList(a.list);
  return l.state === 'read' && l.pr.number === a.n;
}

/** merge: the view read, number n, OPEN, base, ¬cross, headRefOid = pin.head. */
export function mergeTarget(a: { view: PrRow | 'unreadable'; n: number; base: string; head: string }): boolean {
  if (a.view === 'unreadable') return false;
  const v = a.view;
  return v.number === a.n && v.state === 'OPEN' && v.baseRefName === a.base && v.isCrossRepository === false && v.headRefOid === a.head;
}

/** recover: the view read, MERGED, base, ¬cross. */
export function recoverTarget(a: { view: PrRow | 'unreadable'; base: string }): boolean {
  if (a.view === 'unreadable') return false;
  return a.view.state === 'MERGED' && a.view.baseRefName === a.base && a.view.isCrossRepository === false;
}

// ----------------------------------------------------------------------------- after the write (§2-6)

/** create: the view of the opened PR. */
export function createdOk(v: PrRow, a: { base: string; branch: string; head: string }): boolean {
  return v.baseRefName === a.base && v.headRefName === a.branch && v.headRefOid === a.head && v.isCrossRepository === false;
}

/** create's 5xx: the list exactly one, base, head → its number; anything else null. */
export function created5xx(list: PrRow[] | 'unreadable', a: { base: string; head: string }): number | null {
  if (list === 'unreadable' || list.length !== 1) return null;
  return list[0].baseRefName === a.base && list[0].headRefOid === a.head ? list[0].number : null;
}

/** An existing PR after the push: ok, only the head stale (read again), or stop. */
export function existingAfterPush(list: PrRow[] | 'unreadable', a: { n: number; base: string; head: string }): 'ok' | 'stale' | 'stop' {
  if (list === 'unreadable' || list.length !== 1) return 'stop';
  const p = list[0];
  if (p.number !== a.n || p.state !== 'OPEN' || p.baseRefName !== a.base) return 'stop';
  return p.headRefOid === a.head ? 'ok' : 'stale';
}
/** The waits before each read again (§2-6): 2, 5, 10 s, at most 3 times. */
export const EXISTING_WAITS_MS = [2000, 5000, 10000];

/** merge: after the merge (or its confirm), MERGED ∧ headRefOid = pin.head ∧ base. */
export function mergedOk(v: PrRow | 'unreadable', a: { head: string; base: string }): boolean {
  if (v === 'unreadable') return false;
  return v.state === 'MERGED' && v.headRefOid === a.head && v.baseRefName === a.base;
}

// ----------------------------------------------------------------------------- C6 (§2-7): the seal gate

export type GateInput = 'read' | 'unreadable' | 'malformed';
export type GateJudge = 'now' | 'other' | 'null';
/**
 * The seal on disk: absent, unreadable, the acceptance itself (`match`), the acceptance with one field
 * of another value, the rejection of the head, the acceptance of another version of the code.
 */
export type GateSeal = 'absent' | 'unreadable' | 'match' | 'issue' | 'item' | 'head' | 'baseRef' | 'tin' | 'newline' | 'rejected' | 'other-judge';
export type GateActs = true | false | 'unknown' | 'throws';

export interface GateRow {
  input: GateInput;
  judge: GateJudge;
  seal: GateSeal;
  acts: GateActs;
}

/**
 * sealGate (C6): stop ⇔ the input not read ∨ no judge ∨ ¬[(seal read ∧ its bytes are the acceptance
 * of this issue / item / head / baseRef / tin / judge) ∨ (seal absent ∧ actsOf(facts) === false)].
 * `actsOf` is asked only when the seal is absent; a throw is a stop. The seal `match` is the
 * acceptance with the judge the gate is given (`judge` now or other), `other-judge` is one with a
 * judge that is neither.
 */
export function sealGateOracle(tableRow: Record<string, unknown>): 'pass' | 'stop' {
  const row = tableRow as unknown as GateRow;
  if (row.input !== 'read') return 'stop';
  if (row.judge === 'null') return 'stop';
  if (row.seal === 'absent') return row.acts === false ? 'pass' : 'stop';
  return row.seal === 'match' ? 'pass' : 'stop';
}

// ----------------------------------------------------------------------------- the reads of a gate (§2-2, §2-3)

/**
 * The reads of one try, in the order of §2-3: (create) the body's source → the remote (M1, M2) →
 * the local reads once (M3 the run log, M4 HEAD for a headChecked gate only, M5 the base's OID fully
 * qualified, M6 the table's input on that OID — marker, changes, history, then the sidecar — M7 the
 * seal). Written as the test's recorder names them.
 */
export function gateReads(op: 'publish-push' | 'create' | 'merge-push' | 'merge', a: { headChecked: boolean; branch: string; n?: number }): string[] {
  const view = `gh pr view ${a.n}`;
  const list = `gh pr list --head ${a.branch} --state open`;
  const remote: Record<typeof op, string[]> = {
    'publish-push': [list],
    create: [list, `git ls-remote origin refs/heads/${a.branch}`],
    'merge-push': [view, list],
    merge: [view],
  };
  return [
    ...(op === 'create' ? ['git log -1 --format=%b'] : []),
    ...remote[op],
    'fs runlog',
    ...(a.headChecked ? ['git rev-parse --verify HEAD^{commit}'] : []),
    `git rev-parse --verify refs/remotes/${BASE_REF}^{commit}`,
    'git ls-tree',
    'git diff',
    'git rev-list',
    'fs sidecar',
    'fs seal',
  ];
}

// ----------------------------------------------------------------------------- the writes and the ledger

export const pushWrite = (head: string, branch = BRANCH) => `git push origin ${head}:refs/heads/${branch}`;
export const createWrite = (a: { body: string; repo?: string; base?: string; branch?: string; title?: string; label?: string }) =>
  `gh pr create --repo ${a.repo ?? REPO} --base ${a.base ?? BASE} --head ${a.branch ?? BRANCH} --title ${a.title ?? TITLE} --body-file -${a.label ? ` --label ${a.label}` : ''} <<${a.body}`;
export const mergeWrite = (a: { n?: number; head: string; subject?: string; repo?: string }) =>
  `gh pr merge ${a.n ?? PR_N} --repo ${a.repo ?? REPO} --squash --match-head-commit ${a.head}${a.subject ? ` --subject ${a.subject}` : ''}`;
export const closeWrite = (issue = ISSUE) => `gh issue close ${issue}`;
export const prUrl = (n: number, repo = REPO) => `https://github.com/${repo}/pull/${n}`;

/** The default body (publish-pr defaultBody, by hand): the commit body, a blank line, `Refs #N`; the waiver line last. */
export function bodyOf(commitBody: string, waiver: string | null = null, issue = ISSUE): string {
  const base = `${commitBody.trim()}\n\nRefs #${issue}\n`.replace(/^\n+/, '');
  return waiver === null ? base : `${base}${waiverLine(waiver)}\n`;
}

/** The squash subject: the title ending in `(#n)` once. */
export const subjectOf = (title: string, n: number) => (title.endsWith(`(#${n})`) ? title : `${title} (#${n})`);

export interface Observation {
  code: number;
  writes: string[];
  /** The `pr` / `merge` lines of the run record: `<stage> <result> <head> <note>`. */
  ledger: string[];
  /** The last line on stderr starts with `table:` (a gate's stop). */
  table: boolean;
}

export const STOPPED_AT_GATE = (writes: string[] = [], ledger: string[] = []): Observation => ({ code: 1, writes, ledger, table: true });

/**
 * publish, the whole run, from the raw answers (the design's order: H1 → the push gate → push → the
 * existing PR's check | the create gate → create → the check of the opened PR).
 */
export interface PublishRaw {
  repo?: string;
  fetchUrl?: string;
  pushUrls?: string[];
  head: string;
  branch?: string;
  /** The open PR the caller read before the gate (prsOfBranch), or null. */
  callerOpen: PrRow | null;
  /** Each push gate's answers, the first and one per retry: the list, M4 (only the first reads it), whether the seal gate passes, skipped lines, the tin. */
  pushGates: Array<{ list: PrRow[] | 'unreadable'; headRead?: string; seal: 'pass' | 'stop'; skipped?: boolean; tin: string; baseUnreadable?: boolean }>;
  /** Each send of the push: ok, transient (tried again), or refused. */
  sends: Array<'ok' | 'transient' | 'refused'>;
  /** The existing PR's reads after the push. */
  existingReads?: Array<PrRow[] | 'unreadable'>;
  /** `baseUnreadable`: M5 does not read as an OID (G5). */
  createGate?: { list: PrRow[] | 'unreadable'; remote: string[] | 'unreadable'; seal: 'pass' | 'stop'; tin: string; baseUnreadable?: boolean };
  create?: { status: 'ok' } | { status: '5xx'; list: PrRow[] | 'unreadable' };
  createdView?: PrRow;
  body?: string;
}

export function publishOracle(r: PublishRaw): Observation {
  const repo = r.repo ?? REPO;
  const branch = r.branch ?? BRANCH;
  const url = `https://github.com/${repo}.git`;
  if (!urlsAllowed(repo, r.fetchUrl ?? url, r.pushUrls ?? [url])) return STOPPED_AT_GATE();
  const writes: string[] = [];
  const ledger: string[] = [];
  const callerOpen = r.callerOpen?.number ?? null;
  const pushPermit = (g: PublishRaw['pushGates'][number], first: boolean, firstTin: string | null) => {
    if (g.skipped) return null;
    if (first && g.headRead !== r.head) return null;
    if (g.baseUnreadable) return null;
    if (g.seal !== 'pass') return null;
    if (firstTin !== null && g.tin !== firstTin) return null;
    if (!publishPushTarget({ list: g.list, callerOpen, base: BASE, branch })) return null;
    const l = readList(g.list);
    return { existing: l.state === 'read' ? l.pr.number : null, tin: g.tin };
  };
  const first = pushPermit(r.pushGates[0], true, null);
  if (first === null) return STOPPED_AT_GATE();
  let sent = 0;
  for (;;) {
    writes.push(pushWrite(r.head, branch));
    const answer = r.sends[sent++];
    if (answer === 'ok') break;
    if (answer === 'refused' || sent >= 4) return { code: 1, writes, ledger, table: false };
    const again = pushPermit(r.pushGates[sent], false, first.tin);
    if (again === null || again.existing !== first.existing) return STOPPED_AT_GATE(writes);
  }
  if (r.callerOpen !== null) {
    const reads = r.existingReads ?? [];
    for (let i = 0; i < 4; i++) {
      const state = existingAfterPush(reads[i] ?? 'unreadable', { n: callerOpen as number, base: BASE, head: r.head });
      if (state === 'ok') {
        ledger.push(`pr ok ${r.head} pr=#${callerOpen} existing ${prUrl(callerOpen as number, repo)}`);
        return { code: 0, writes, ledger, table: false };
      }
      if (state === 'stop' || i === 3) return STOPPED_AT_GATE(writes);
    }
  }
  const g = r.createGate;
  if (!g || g.baseUnreadable || g.seal !== 'pass' || g.tin !== first.tin || !createTarget({ list: g.list, remote: g.remote, branch, head: r.head })) return STOPPED_AT_GATE(writes);
  writes.push(createWrite({ body: r.body ?? bodyOf(COMMIT_BODY), repo, branch }));
  let n: number | null = CREATED_N;
  if (r.create?.status === '5xx') n = created5xx(r.create.list, { base: BASE, head: r.head });
  if (n === null) return { code: 1, writes, ledger, table: false };
  const view = r.createdView ?? { number: n, state: 'OPEN', baseRefName: BASE, headRefName: branch, headRefOid: r.head, isCrossRepository: false };
  if (!createdOk(view, { base: BASE, branch, head: r.head })) return STOPPED_AT_GATE(writes);
  ledger.push(`pr ok ${r.head} pr=#${n} created ${prUrl(n, repo)}`);
  return { code: 0, writes, ledger, table: false };
}

/**
 * merge (one call of mergeOne), from the raw answers: H1 (not for worktree `-`) → step 1 (MERGED →
 * recover) → the push gate (when the PR's head is not pin.head) → push → the merge gate → merge →
 * the check after it → the record and the close.
 */
export interface MergeRaw {
  repo?: string;
  fetchUrl?: string;
  pushUrls?: string[];
  worktreeDash?: boolean;
  head: string;
  branch?: string;
  n?: number;
  /** step 1's view: its state (MERGED goes the recover way). */
  first: PrRow;
  /** The recover gate's view (step 1 MERGED). */
  recoverView?: PrRow | 'unreadable';
  pushGates?: Array<{ view: PrRow | 'unreadable'; list: PrRow[] | 'unreadable'; headRead?: string; seal: 'pass' | 'stop'; skipped?: boolean; tin: string; baseUnreadable?: boolean }>;
  sends?: Array<'ok' | 'transient' | 'refused'>;
  mergeGate?: { view: PrRow | 'unreadable'; seal: 'pass' | 'stop'; skipped?: boolean; tin: string; baseUnreadable?: boolean };
  mergedView?: PrRow | 'unreadable';
  /** The Issue is closed by this call (`--close` not `-`). */
  closes?: boolean;
  title?: string;
}

export function mergeOracle(r: MergeRaw): Observation {
  const repo = r.repo ?? REPO;
  const branch = r.branch ?? BRANCH;
  const n = r.n ?? PR_N;
  const url = `https://github.com/${repo}.git`;
  if (!r.worktreeDash && !urlsAllowed(repo, r.fetchUrl ?? url, r.pushUrls ?? [url])) return STOPPED_AT_GATE();
  const writes: string[] = [];
  const ledger: string[] = [];
  const close = () => {
    if (r.closes !== false) writes.push(closeWrite());
  };
  if (r.first.state === 'MERGED') {
    if (!recoverTarget({ view: r.recoverView ?? r.first, base: BASE })) return STOPPED_AT_GATE();
    ledger.push(`merge ok ${r.first.headRefOid} pr=#${n} already-merged`);
    close();
    return { code: 0, writes, ledger, table: false };
  }
  if (r.worktreeDash) return STOPPED_AT_GATE();
  let firstTin: string | null = null;
  if (r.first.headRefOid !== r.head) {
    const gates = r.pushGates ?? [];
    const permit = (i: number) => {
      const g = gates[i];
      if (!g || g.skipped) return false;
      if (i === 0 && g.headRead !== r.head) return false;
      if (g.baseUnreadable) return false;
      if (g.seal !== 'pass') return false;
      if (firstTin !== null && g.tin !== firstTin) return false;
      return mergePushTarget({ view: g.view, list: g.list, n, base: BASE, branch });
    };
    if (!permit(0)) return STOPPED_AT_GATE();
    firstTin = gates[0].tin;
    let sent = 0;
    for (;;) {
      writes.push(pushWrite(r.head, branch));
      const answer = (r.sends ?? ['ok'])[sent++];
      if (answer === 'ok') break;
      if (answer === 'refused' || sent >= 4) return { code: 1, writes, ledger, table: false };
      if (!permit(sent)) return STOPPED_AT_GATE(writes);
    }
  }
  const g = r.mergeGate;
  if (!g || g.skipped || g.baseUnreadable || g.seal !== 'pass' || (firstTin !== null && g.tin !== firstTin) || !mergeTarget({ view: g.view, n, base: BASE, head: r.head })) {
    return STOPPED_AT_GATE(writes);
  }
  const title = r.title ?? (g.view as PrRow).title ?? TITLE;
  writes.push(mergeWrite({ n, head: r.head, subject: subjectOf(title, n), repo }));
  if (!mergedOk(r.mergedView ?? { ...(g.view as PrRow), state: 'MERGED' }, { head: r.head, base: BASE })) return STOPPED_AT_GATE(writes);
  ledger.push(`merge ok ${r.head} pr=#${n} squash`);
  close();
  return { code: 0, writes, ledger, table: false };
}

// ----------------------------------------------------------------------------- the seal's bytes (inputs of the rows)

export interface SealFields {
  issue: number;
  item: string | null;
  head: string;
  baseRef: string;
  tin: string;
  judge: string;
}

/** `canonical({ v: 1, issue, item, head, baseRef, tin, judge })`: the keys sorted, JSON values, no spaces, no newline. */
export function acceptText(f: SealFields): string {
  const j = JSON.stringify;
  return `{"baseRef":${j(f.baseRef)},"head":${j(f.head)},"issue":${j(f.issue)},"item":${j(f.item)},"judge":${j(f.judge)},"tin":${j(f.tin)},"v":1}`;
}
