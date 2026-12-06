/**
 * The read layer of the table contract (Issue #4664 PR-2b α; r6.5 §1-2). One call of
 * `readTableInput` reads every value the judge (table-judge.mjs judgeFacts) sees, once, and makes
 * them one value `facts` with its fingerprint `tin = sha256(canonical(facts))`:
 *
 *   { state: 'read', facts, tin } | { state: 'malformed' | 'unreadable', why }
 *
 * `facts = { item, baseRef, head, marker, history, root, changes, sidecar }`:
 *   marker   `git ls-tree -z <head> -- <marker>`: 'present' (one blob of mode 100644 / 100755) or
 *            'absent' (git exited 0 and listed nothing);
 *   history  `git rev-list --reverse --first-parent --parents <baseOid>..<head>`, one row per line
 *            (the OID and its parents' OIDs). Read whatever the marker says;
 *   root     the marker at the first own commit's parent (own: a row with one parent), or null
 *            without an own commit (not read);
 *   changes  `git diff -z --name-status --no-renames <baseOid>...<head>`: `{ path, status }`, status
 *            one of A C M T D;
 *   sidecar  `{ state: 'absent' | 'read', value }`: `<worktree>/.commandmate/tasks/table-<issue>.json`
 *            opened with O_NOFOLLOW, of table-shape.mjs SIDECAR_SHAPE (a field left out and a null
 *            read alike: withNulls).
 * The base's OID is read once (`git rev-parse --verify <baseRef>^{commit}`, or given as `baseOid`) and every range is
 * read on it; it is not in `facts` (r4.2 §2: the base moving on is not a change of the input).
 *
 * The history's lines are checked (r6.2 §6 and the chain): each line is OIDs of 40 or 64 hex
 * separated by one space; no OID twice; from the second line on, the first parent is the line
 * before's OID. Anything else is unreadable (`own-unreadable`).
 *
 * absent is only an exit 0 that lists nothing (git) or ENOENT (the sidecar); everything else that
 * is not the value is unreadable. A sidecar of another shape is malformed. No reader throws.
 * The order of the reasons is the old one (marker, changes, own commits, root, sidecar); when the
 * changes and the root cannot both be read the reason is the root's (F5).
 *
 * This module imports table-judge.mjs and table-shape.mjs only (T6): never table-contract.mjs nor
 * table-notes.mjs.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { TABLE_GATE_MARKER, sidecarShapeProblem } from './table-judge.mjs';
import { SIDECAR_SHAPE, checkShape, withNulls } from './table-shape.mjs';

/** The status letters a change may have (`--no-renames`): anything else is unreadable. */
const CHANGE_STATUSES = new Set(['A', 'C', 'M', 'T', 'D']);
/** The blob modes the marker may have; a link (120000), a tree and a gitlink are not a marker that reads. */
const MARKER_MODES = new Set(['100644', '100755']);
const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * `value` as one text whatever the order of its keys: an array in its order, an object's keys
 * sorted, everything else as JSON (`undefined` as null). The fingerprint's and the seal's form.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

/** @param {string} worktree @param {number | string} issue */
export function sidecarPath(worktree, issue) {
  return path.join(worktree, '.commandmate', 'tasks', `table-${issue}.json`);
}

function defaultRun(command, args, { cwd } = {}) {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (result.error) throw result.error;
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

const why = (error) => (error instanceof Error ? error.message : String(error));
const unreadable = (reason) => ({ state: 'unreadable', why: reason });

/** git in `worktree` through `run`, as a read of its stdout: exit 0 only is read; it never answers absent. */
function readGit(run, worktree, args) {
  const what = `git ${args.join(' ')}`;
  let out;
  try {
    out = run('git', ['-C', worktree, ...args]);
  } catch (error) {
    return unreadable(`${what} could not run: ${why(error)}`);
  }
  if (!out || out.status !== 0) {
    const status = out?.status === null || out?.status === undefined ? 'a signal' : `exit ${out.status}`;
    return unreadable(`${what} ended with ${status}: ${String(out?.stderr ?? '').trim().split('\n')[0]}`);
  }
  return { state: 'read', value: String(out.stdout ?? '') };
}

/**
 * `rev`'s marker by `git ls-tree -z <rev> -- <marker>`: absent when git exits 0 and lists nothing;
 * 'present' for one blob of mode 100644 / 100755 at the marker's path; unreadable for anything else.
 */
function readMarkerAt(run, worktree, rev) {
  const listed = readGit(run, worktree, ['ls-tree', '-z', rev, '--', TABLE_GATE_MARKER]);
  if (listed.state !== 'read') return listed;
  if (listed.value === '') return { state: 'read', value: 'absent' };
  const entries = listed.value.split('\0').filter((entry) => entry !== '');
  if (entries.length !== 1) return unreadable(`git ls-tree ${rev} lists ${entries.length} entries for ${TABLE_GATE_MARKER}`);
  const entry = /^(\d{6}) (\w+) ([0-9a-f]{40,64})\t([\s\S]*)$/.exec(entries[0]);
  if (!entry) return unreadable(`git ls-tree ${rev}: a line that does not parse (${JSON.stringify(entries[0].slice(0, 80))})`);
  const [, mode, type, , file] = entry;
  if (file !== TABLE_GATE_MARKER) return unreadable(`git ls-tree ${rev} lists ${file}, not ${TABLE_GATE_MARKER}`);
  if (type !== 'blob' || !MARKER_MODES.has(mode)) return unreadable(`${TABLE_GATE_MARKER} at ${rev} is ${type} ${mode}, not a file`);
  return { state: 'read', value: 'present' };
}

/** The changes `<base>...<head>` as `{ path, status }` NUL pairs. */
function readChanges(run, worktree, base, head) {
  const out = readGit(run, worktree, ['-c', 'core.quotePath=false', 'diff', '-z', '--name-status', '--no-renames', `${base}...${head}`]);
  if (out.state !== 'read') return out;
  if (out.value === '') return { state: 'read', value: [] };
  if (!out.value.endsWith('\0')) return unreadable('git diff -z: the list does not end with NUL');
  const parts = out.value.slice(0, -1).split('\0');
  if (parts.length % 2 !== 0) return unreadable(`git diff -z: ${parts.length} fields do not pair as <status> <path>`);
  const changes = [];
  for (let i = 0; i < parts.length; i += 2) {
    const [status, file] = [parts[i], parts[i + 1]];
    if (!CHANGE_STATUSES.has(status)) return unreadable(`git diff -z: status ${JSON.stringify(status)} is not one of A C M T D`);
    if (file === '') return unreadable(`git diff -z: an empty path for status ${status}`);
    changes.push({ path: file, status });
  }
  return { state: 'read', value: changes };
}

/**
 * The history `<base>..<head>` with each row's parents, oldest first, checked: OIDs only, none twice,
 * and from the second row on the first parent is the row before.
 */
function readHistory(run, worktree, base, head) {
  const out = readGit(run, worktree, ['rev-list', '--reverse', '--first-parent', '--parents', `${base}..${head}`]);
  if (out.state !== 'read') return out;
  const text = out.value.endsWith('\n') ? out.value.slice(0, -1) : out.value;
  if (text === '') return { state: 'read', value: [] };
  const rows = [];
  const seen = new Set();
  for (const line of text.split('\n')) {
    const row = line.split(' ');
    if (row.some((oid) => !OID.test(oid))) return unreadable(`git rev-list --parents: a line that is not OIDs (${JSON.stringify(line.slice(0, 100))})`);
    if (seen.has(row[0])) return unreadable(`git rev-list --parents: ${row[0]} twice`);
    seen.add(row[0]);
    if (rows.length > 0 && row[1] !== rows[rows.length - 1][0]) {
      return unreadable(`git rev-list --parents: ${row[0]}'s first parent is not ${rows[rows.length - 1][0]} (the chain breaks)`);
    }
    rows.push(row);
  }
  return { state: 'read', value: rows };
}

/** lstat of `full`: absent on ENOENT (and on nothing else), unreadable on any other error. */
function readStat(fsx, full) {
  try {
    return { state: 'read', value: fsx.lstatSync(full) };
  } catch (error) {
    if (error !== null && typeof error === 'object' && error.code === 'ENOENT') return { state: 'absent' };
    return unreadable(`lstat ${full}: ${why(error)}`);
  }
}

/**
 * `<worktree>/.commandmate/tasks/table-<issue>.json`: absent (ENOENT on a component or the file);
 * read (a regular file opened with O_NOFOLLOW, JSON of SIDECAR_SHAPE, this issue, a meaning the
 * judge accepts); malformed (JSON of another shape); unreadable (a link, not a directory / a regular
 * file, an error, text that is not JSON).
 *
 * @param {string} worktree
 * @param {number | string} issue
 * @param {{ fs?: typeof fs }} [deps]
 */
export function readSidecarFile(worktree, issue, deps = {}) {
  const fsx = deps.fs ?? fs;
  const file = sidecarPath(worktree, issue);
  for (const dir of [path.join(worktree, '.commandmate'), path.dirname(file)]) {
    const stat = readStat(fsx, dir);
    if (stat.state !== 'read') return stat;
    if (stat.value.isSymbolicLink()) return unreadable(`${dir} is a link — the sidecar is read only from a directory of the worktree`);
    if (!stat.value.isDirectory()) return unreadable(`${dir} is not a directory`);
  }
  const stat = readStat(fsx, file);
  if (stat.state !== 'read') return stat;
  if (stat.value.isSymbolicLink()) return unreadable(`${file} is a link (contract.mjs writes a regular file)`);
  if (!stat.value.isFile()) return unreadable(`${file} is not a regular file`);
  let text;
  try {
    const fd = fsx.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
      if (!fsx.fstatSync(fd).isFile()) throw new Error('not a regular file once opened');
      text = fsx.readFileSync(fd, 'utf8');
    } finally {
      fsx.closeSync(fd);
    }
  } catch (error) {
    return unreadable(`${file} cannot be read: ${why(error)}`);
  }
  let value;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return unreadable(`${file} is not JSON: ${why(error)}`);
  }
  const problem = checkShape(SIDECAR_SHAPE, value) ?? (value.issue !== Number(issue) ? `issue is ${JSON.stringify(value.issue)}, not ${issue}` : null) ?? sidecarShapeProblem(value);
  if (problem !== null) return { state: 'malformed', why: `${file}: ${problem}` };
  return { state: 'read', value: withNulls(SIDECAR_SHAPE, value) };
}

/**
 * The table's input, read once (r6.5 §1-2).
 *
 * `baseOid` (#4664 PR-2b β, C10): the base's OID the caller already read; then `base` is not read
 * again (it is still the facts' `baseRef`), and the OID is checked the same way.
 *
 * @param {{ run?: typeof defaultRun, worktree: string, base: string, baseOid?: string, head: string, issue: number,
 *   item?: string | null, fs?: typeof fs }} input
 * @returns {{ state: 'read', facts: Record<string, any>, tin: string } | { state: 'malformed' | 'unreadable', why: string }}
 */
export function readTableInput({ run = defaultRun, worktree, base, baseOid: givenOid, head, issue, item = null, fs: fsx }) {
  if (!OID.test(String(head))) return unreadable(`pin-unreadable: the head is not an OID (${JSON.stringify(head)})`);
  if (typeof base !== 'string' || base === '') return unreadable(`pin-unreadable: no base (${JSON.stringify(base)})`);
  let baseOid;
  if (givenOid !== undefined) {
    // The OID the caller read (#4664 PR-2b β, C10: the gate's fully qualified refs/remotes/<base>).
    baseOid = String(givenOid);
  } else {
    const baseRead = readGit(run, worktree, ['rev-parse', '--verify', `${base}^{commit}`]);
    if (baseRead.state !== 'read') return unreadable(`base-unreadable: ${baseRead.why}`);
    baseOid = baseRead.value.trim();
  }
  if (!OID.test(baseOid)) return unreadable(`base-unreadable: git rev-parse ${base} answered ${JSON.stringify(baseOid.slice(0, 80))}`);

  const marker = readMarkerAt(run, worktree, head);
  const changes = readChanges(run, worktree, baseOid, head);
  const history = readHistory(run, worktree, baseOid, head);
  const own = history.state === 'read' ? history.value.filter((row) => row.length === 2) : [];
  const root = history.state === 'read' && own.length > 0 ? readMarkerAt(run, worktree, own[0][1]) : null;
  const sidecar = readSidecarFile(worktree, issue, fsx ? { fs: fsx } : {});

  if (marker.state !== 'read') return unreadable(`marker-unreadable: ${marker.why}`);
  if (changes.state !== 'read') {
    if (root !== null && root.state !== 'read') return unreadable(`root-unreadable: ${root.why}`);
    return unreadable(`diff-unreadable: ${changes.why}`);
  }
  if (history.state !== 'read') return unreadable(`own-unreadable: ${history.why}`);
  if (root !== null && root.state !== 'read') return unreadable(`root-unreadable: ${root.why}`);
  if (sidecar.state === 'unreadable') return unreadable(`sidecar-unreadable: ${sidecar.why}`);
  if (sidecar.state === 'malformed') return { state: 'malformed', why: `sidecar-malformed: ${sidecar.why}` };

  const facts = {
    item: item ?? null,
    baseRef: base,
    head,
    marker: marker.value,
    history: history.value,
    root: root === null ? null : root.value,
    changes: changes.value,
    sidecar: sidecar.state === 'read' ? { state: 'read', value: sidecar.value } : { state: 'absent', value: null },
  };
  return { state: 'read', facts, tin: sha256(canonical(facts)) };
}
