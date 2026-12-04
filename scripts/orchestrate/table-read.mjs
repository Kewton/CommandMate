/**
 * The read layer of the table gate (Issue #4664 PR-2b r3, human decision 12-02 (b);
 * design-4664-pr2b-r3-readlayer.md §1, §2, r3.1, r3.2). Every input of the table judgement is read
 * here and nowhere else, as one of three values:
 *
 *   absent      git exited 0 and listed nothing, or lstat said ENOENT — these two only;
 *   read        the value, checked (a blob of mode 100644 / 100755; NUL pairs of A C M T D; a regular
 *               file that is JSON of the sidecar's shape);
 *   unreadable  everything else: an exit that is not 0, a signal, a spawn that throws, a link (even
 *               one that reads), a tree, a gitlink, two entries, a status git should not give, a
 *               directory, an lstat error other than ENOENT on any component, JSON that does not
 *               parse. The sidecar has a fourth answer, `malformed`: JSON of another shape.
 *
 * No reader throws. git comes in through `run` (a test puts its faults in); the sidecar's file
 * system through `deps.fs`. Every git read names the OIDs of a pin (`{ head, baseOid, baseRef }`,
 * resolved once by the command: pr-common.mjs resolvePin), never the symbolic HEAD (r4.2 §1).
 * `readTableInput` reads the table's input once and decides its three values (read with the
 * fingerprint `tin`, malformed, unreadable); `judgeTableAt` (re-exported by precheck.mjs, R1 only)
 * judges those values — `judgeTable(…, { through: 'contract' })` for the verdict (steps 1〜6),
 * `tableNotes` for the table check (step 7), a note and never the verdict. merge-pr (R2) and
 * publish-pr (R6) judge nothing: pr-common.mjs assertTableInput compares the fingerprint at each
 * operation with the one the precheck recorded (r4 §3).
 * tests/unit/guards/table-read-only-4664.test.ts holds the judging functions to reading through here.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { TABLE_GATE_MARKER, areasOf, importClosure, judgeTable, sidecarHash, sidecarPath, sidecarShapeProblem, tableNotes, valueSpecifiers } from './table-contract.mjs';
import { SIDECAR_SHAPE, checkShape, withNulls } from './table-shape.mjs';

/** @template T @typedef {{ state: 'absent' } | { state: 'read', value: T } | { state: 'unreadable', why: string }} Read */

/** The status letters `git diff --name-status --no-renames` gives for a change (§1): anything else is unreadable. */
const CHANGE_STATUSES = new Set(['A', 'C', 'M', 'T', 'D']);
/** The blob modes the marker may have; a link (120000), a tree and a gitlink are not a marker that reads. */
const MARKER_MODES = new Set(['100644', '100755']);

/** Where the import graph is read (precheck.mjs estimateRelatedTests and valueImportsOf too). */
export const GRAPH_ROOTS = ['src', 'scripts', 'tests'];
export const GRAPH_SKIP_DIRS = new Set(['node_modules', '.next', 'dist', 'e2e', 'fixtures']);
const CODE_FILE = /\.(?:[cm]?js|jsx|tsx?)$/;
const RESOLVE_SUFFIXES = ['', '.ts', '.tsx', '.js', '.mjs', '.cjs', '.jsx', '/index.ts', '/index.tsx', '/index.js', '/index.mjs'];
/** The tsconfig `paths` (and vitest `alias`) of this repository. */
const PATH_ALIASES = [
  ['@/', 'src/'],
  ['@tests/', 'tests/'],
];

/** The repo file `specifier` (written in `from`) names, or null for a package or a file outside `known`. */
export function resolveModule(from, specifier, known) {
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

function defaultRun(command, args, { cwd } = {}) {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (result.error) throw result.error;
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

const why = (error) => (error instanceof Error ? error.message : String(error));

/** @returns {{ state: 'unreadable', why: string }} */
function unreadable(reason) {
  return { state: 'unreadable', why: reason };
}

/** git in `worktree` through `run`, as a Read of its stdout: exit 0 only is read; it never answers absent. */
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

/** The lines of a git listing (newline separated), as a Read. */
function readGitLines(run, worktree, args) {
  const out = readGit(run, worktree, args);
  if (out.state !== 'read') return out;
  return { state: 'read', value: out.value.split('\n').map((line) => line.trim()).filter(Boolean) };
}

/** The entries of a `-z` git listing, as a Read. */
function readGitEntries(run, worktree, args) {
  const out = readGit(run, worktree, args);
  if (out.state !== 'read') return out;
  return { state: 'read', value: out.value.split('\0').filter(Boolean) };
}

/**
 * `rev`'s marker by `git ls-tree -z <rev> -- table-gate.json` (§1): absent when git exits 0 and
 * lists nothing; read (`'blob'`) for one blob of mode 100644 / 100755 at the marker's path;
 * unreadable for anything else — a link (120000, dangling or not), a tree, a gitlink, two entries,
 * another path, a line that does not parse, an exit that is not 0, a signal, a spawn that throws.
 *
 * @returns {Read<'blob'>}
 */
export function readMarkerAt(run, worktree, rev) {
  const listed = readGit(run, worktree, ['ls-tree', '-z', rev, '--', TABLE_GATE_MARKER]);
  if (listed.state !== 'read') return listed;
  const stdout = listed.value;
  if (stdout === '') return { state: 'absent' };
  const entries = stdout.split('\0').filter((entry) => entry !== '');
  if (entries.length !== 1) return unreadable(`git ls-tree ${rev} lists ${entries.length} entries for ${TABLE_GATE_MARKER}`);
  const entry = /^(\d{6}) (\w+) ([0-9a-f]{40,64})\t([\s\S]*)$/.exec(entries[0]);
  if (!entry) return unreadable(`git ls-tree ${rev}: a line that does not parse (${JSON.stringify(entries[0].slice(0, 80))})`);
  const [, mode, type, , file] = entry;
  if (file !== TABLE_GATE_MARKER) return unreadable(`git ls-tree ${rev} lists ${file}, not ${TABLE_GATE_MARKER}`);
  if (type !== 'blob' || !MARKER_MODES.has(mode)) {
    const kind = mode === '120000' ? 'a link' : type === 'tree' ? 'a directory' : type === 'commit' ? 'a gitlink' : `${type} ${mode}`;
    return unreadable(`${TABLE_GATE_MARKER} at ${rev} is ${kind} (mode ${mode}), not a file`);
  }
  return { state: 'read', value: 'blob' };
}

/**
 * The branch's own commits, oldest first: `git rev-list --reverse --first-parent --no-merges
 * <base>..<head>`, both OIDs of the pin (r4.2 §1: never the symbolic HEAD). None is read `[]`
 * (no-own-commit is the judge's), never absent.
 *
 * @returns {Read<string[]>}
 */
export function readOwnCommits(run, worktree, base, head) {
  return readGitLines(run, worktree, ['rev-list', '--reverse', '--first-parent', '--no-merges', `${base}..${head}`]);
}

/**
 * The branch's changes: `git -c core.quotePath=false diff -z --name-status --no-renames
 * <base>...<head>` on the pin's OIDs (r4.2 §1). read: the NUL pairs `<status>\0<path>`, status one of A C M T D, the path as git wrote
 * it (no quoting with -z); nothing changed is read `[]`. unreadable: an exit that is not 0, a list
 * that does not pair, another status (U X B R…), an empty path.
 *
 * @returns {Read<Array<{ path: string, status: string }>>}
 */
export function readBranchChanges(run, worktree, base, head) {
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
 * What is wrong with a sidecar read as JSON (r4 §2.3), or null: the one declaration
 * (table-shape.mjs SIDECAR_SHAPE, which the writer is held to as well), this Issue's number, and the
 * meaning the judge needs before it runs a path or a pattern (table-contract.mjs sidecarShapeProblem).
 */
function sidecarProblem(value, issue) {
  const shape = checkShape(SIDECAR_SHAPE, value);
  if (shape !== null) return shape;
  if (value.issue !== Number(issue)) return `issue is ${JSON.stringify(value.issue)}, not ${issue}`;
  return sidecarShapeProblem(value);
}

/**
 * `<worktree>/.commandmate/tasks/table-<issue>.json` (§1, r3.1 P2-4, P3-2, P3):
 *
 *   absent      lstat says ENOENT on `.commandmate`, `tasks` or the file;
 *   read        a regular file (opened with O_NOFOLLOW and fstat) that is JSON of the declared shape
 *               (table-shape.mjs SIDECAR_SHAPE); `item`, `risk`, `table` and `table.writers` left out
 *               are handed back as null (r4.2 §3);
 *   malformed   JSON of another shape: `null`, a list, `{}`, a required key missing or null, a value of
 *               another type, a key the declaration does not name (at any depth), another issue, the
 *               meaning judgeTable refuses;
 *   unreadable  any other lstat error, a component or the file that is a link (dangling or not) or not
 *               a directory / not a regular file, an open or a read that fails, text that is not JSON.
 *
 * @param {string} worktree
 * @param {number | string} issue
 * @param {{ fs?: typeof fs }} [deps]
 * @returns {Read<Record<string, any>> | { state: 'malformed', why: string }}
 */
export function readSidecarFile(worktree, issue, deps = {}) {
  const fsx = deps.fs ?? fs;
  const file = sidecarPath(worktree, issue);
  for (const dir of [path.join(worktree, '.commandmate'), path.dirname(file)]) {
    const stat = readStat(fsx, dir);
    if (stat.state !== 'read') return stat;
    if (stat.value.isSymbolicLink()) return unreadable(`${dir} is a link — the sidecar is read only from a directory of the worktree; remove the link (link を消してから生成し直す)`);
    if (!stat.value.isDirectory()) return unreadable(`${dir} is not a directory`);
  }
  const stat = readStat(fsx, file);
  if (stat.state !== 'read') return stat;
  if (stat.value.isSymbolicLink()) {
    return unreadable(`${file} is a link (contract.mjs writes a regular file) — link を消してから生成し直す (contract.mjs --worktree)`);
  }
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
  const problem = sidecarProblem(value, issue);
  if (problem !== null) return { state: 'malformed', why: `${file}: ${problem}` };
  return { state: 'read', value: withNulls(SIDECAR_SHAPE, value) };
}

/** A file of the working tree (HEAD: precheck refuses a dirty tree) as text: absent only by lstat's ENOENT. */
function readTreeText(worktree, file) {
  const full = path.join(worktree, file);
  const stat = readStat(fs, full);
  if (stat.state !== 'read') return stat;
  try {
    return { state: 'read', value: fs.readFileSync(full, 'utf8') };
  } catch (error) {
    return unreadable(`${file} cannot be read: ${why(error)}`);
  }
}

/**
 * The oracle and the tests/ files it loads (table-contract.mjs valueSpecifiers: a value import, an
 * `export … from`, `import()` / `require` of a literal; I-B), resolved against the tracked code files.
 * An oracle not in HEAD is its own closure; a file of it that cannot be read makes it unreadable.
 *
 * @returns {Read<string[]>}
 */
function readClosure(run, worktree, oracle, oracleText) {
  if (oracleText.state === 'absent') return { state: 'read', value: [oracle] };
  if (oracleText.state !== 'read') return oracleText;
  const tracked = readGitEntries(run, worktree, ['ls-files', '-z', '--', ...GRAPH_ROOTS]);
  if (tracked.state !== 'read') return tracked;
  const known = new Set(tracked.value.filter((file) => CODE_FILE.test(file) && !file.split('/').some((part) => GRAPH_SKIP_DIRS.has(part))));
  const edgesOf = (file) => {
    const text = file === oracle ? oracleText : readTreeText(worktree, file);
    if (text.state !== 'read') throw new Error(text.state === 'absent' ? `${file} is not in the working tree` : text.why);
    const edges = [];
    for (const specifier of valueSpecifiers(file, text.value)) {
      const target = resolveModule(file, specifier, known);
      if (target !== null && target !== file && !edges.includes(target)) edges.push(target);
    }
    return edges;
  };
  try {
    return { state: 'read', value: importClosure(oracle, edgesOf) };
  } catch (error) {
    return unreadable(`the closure of ${oracle} cannot be read: ${why(error)}`);
  }
}

/** Each sha with its commit message (`git log -1 --format=%B`), as a Read. */
function readBodies(run, worktree, shas) {
  const found = [];
  for (const sha of shas) {
    const body = readGit(run, worktree, ['log', '-1', '--format=%B', sha]);
    if (body.state !== 'read') return body;
    found.push({ sha, body: body.value });
  }
  return { state: 'read', value: found };
}

/** The blob of each file of `files` at `rev` (`git ls-tree -z`); a file not there is null. */
function readBlobs(run, worktree, rev, files) {
  const listed = readGitEntries(run, worktree, ['ls-tree', '-z', rev, '--', ...files]);
  if (listed.state !== 'read') return listed;
  const blobs = new Map(files.map((file) => [file, null]));
  for (const entry of listed.value) {
    const match = /^\d{6} \w+ ([0-9a-f]+)\t([\s\S]*)$/.exec(entry);
    if (!match) return unreadable(`git ls-tree ${rev}: a line that does not parse`);
    blobs.set(match[2], match[1]);
  }
  return { state: 'read', value: blobs };
}

/** The first-parent merges after `first` whose closure differs from both parents, with their bodies. */
function readEditedMerges(run, worktree, first, head, closure) {
  const merges = readGitLines(run, worktree, ['rev-list', '--first-parent', '--merges', `${first}..${head}`]);
  if (merges.state !== 'read') return merges;
  const edited = [];
  for (const merge of merges.value) {
    const [own, left, right] = [merge, `${merge}^1`, `${merge}^2`].map((rev) => readBlobs(run, worktree, rev, closure));
    for (const blobs of [own, left, right]) if (blobs.state !== 'read') return blobs;
    if (closure.some((file) => own.value.get(file) !== left.value.get(file) && own.value.get(file) !== right.value.get(file))) edited.push(merge);
  }
  return readBodies(run, worktree, edited);
}

/** The files writers.grep hits under writers.under, and the tracked files (only when there is a hit). */
function readWriters(run, worktree, writers) {
  const under = writers.under === '' || writers.under === '.' ? [] : [writers.under];
  const files = readGitEntries(run, worktree, ['ls-files', '-z', '--', ...under]);
  if (files.state !== 'read') return files;
  const pattern = new RegExp(writers.grep);
  const hits = [];
  for (const file of files.value) {
    const text = readTreeText(worktree, file);
    if (text.state === 'unreadable') return text;
    if (text.state === 'read' && pattern.test(text.value)) hits.push(file);
  }
  if (hits.length === 0) return { state: 'read', value: { hits, tracked: [] } };
  const tracked = readGitEntries(run, worktree, ['ls-files', '-z']);
  if (tracked.state !== 'read') return tracked;
  return { state: 'read', value: { hits, tracked: tracked.value } };
}

/**
 * The facts of the table check (step 7; table-contract.mjs TableFacts), each a Read: the test and
 * the oracle in the working tree (precheck refuses a dirty one), the history up to the pin's head, the first commit's files, the closure, the commits and merges that changed it
 * with their bodies, the writers. A fact that cannot be read is unreadable: its note is `unknown`.
 */
function readTableFacts(run, worktree, table, first, head) {
  const test = readTreeText(worktree, table.test);
  const oracle = readTreeText(worktree, table.oracle);
  const firstFiles = readGitEntries(run, worktree, ['diff-tree', '-z', '--no-commit-id', '--name-only', '-r', first]);
  const closure = readClosure(run, worktree, table.oracle, oracle);
  let changers = closure;
  let merges = closure;
  if (closure.state === 'read') {
    const shas = readGitLines(run, worktree, ['log', '--first-parent', '--no-merges', '--format=%H', `${first}..${head}`, '--', ...closure.value]);
    changers = shas.state === 'read' ? readBodies(run, worktree, shas.value) : shas;
    merges = readEditedMerges(run, worktree, first, head, closure.value);
  }
  const writers = table.writers ? readWriters(run, worktree, table.writers) : null;
  return { table, first, test, oracle, firstFiles, closure, changers, merges, writers };
}

/** The options token's value for a sidecar read (precheck.mjs `,table:<value>`): its hash, `unreadable`, `malformed`, or null without one. */
function sidecarToken(sidecar) {
  if (sidecar.state === 'read') return sidecarHash(sidecar.value);
  if (sidecar.state === 'absent') return null;
  return sidecar.state;
}

/** The verdict of steps 1〜6 on values, as a Read: a judge that throws is unreadable (judge-error), never an exception. */
function judgeSafely(input) {
  try {
    return { state: 'read', value: judgeTable(input, { through: 'contract' }) };
  } catch (error) {
    return unreadable(`the judge threw: ${why(error)}`);
  }
}

/** `value` as one text whatever the order of its keys (the fingerprint's input). */
function canonical(value) {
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

/** Whether `pin` names two commit OIDs and the ref the base was resolved from. */
const isPin = (pin) =>
  pin !== null && typeof pin === 'object' && /^[0-9a-f]{40,64}$/.test(String(pin.head)) && /^[0-9a-f]{40,64}$/.test(String(pin.baseOid)) &&
  typeof pin.baseRef === 'string' && pin.baseRef !== '';

/**
 * The table's input on the pin (#4664 PR-2b r4 §3, r4.1 P1-1, r4.2 §1〜§4): every value steps 1〜6
 * read, read once, on the pin's OIDs — `pin.head`'s marker, the changes `<baseOid>...<head>`, the
 * sidecar, and with the marker in `pin.head` the own commits `<baseOid>..<head>` and the root's
 * marker (`<own[0]>^`). Its answer is one of three, decided here and nowhere else:
 *
 *   read        every read read; `tin` is the fingerprint (sha256) of the item, `pin.baseRef`,
 *               `pin.head`, the two markers' states, the own commits, the changes `{ path, status }`
 *               and the sidecar's state with the digest of its whole value — not the base's OID
 *               (r4.2 §2: the base moving on is not a change of the input while the changes and the
 *               own commits stay). Two reads with one `tin` are judged alike (the judge is a pure
 *               function of these values and the item);
 *   malformed   the sidecar is of another shape (no `tin`);
 *   unreadable  any read that is not absent or read (no `tin`).
 *
 * `reads` holds each Read whatever the answer (judgeTableAt names the one that failed); `sidecar`
 * the sidecar's value when it read, else null; `marks` (read only) the marker's states in `pin.head`
 * and at the root and whether the branch deletes it — for pr-common.mjs tableActs, the one
 * compatibility branch of a record without `tin`, never the verdict. Without the marker in `pin.head` the own commits and
 * the root are not read (`null` in `reads`): the judge needs them only with it.
 *
 * @param {{ run?: typeof defaultRun, worktree: string, pin: { head: string, baseOid: string, baseRef: string },
 *   issue: number, item?: string | null }} input
 */
export function readTableInput({ run = defaultRun, worktree, pin, issue, item = null }) {
  const empty = { marker: null, changes: null, sidecar: null, own: null, root: null };
  if (!isPin(pin)) return { ...unreadable(`the table is read on a pin of two commit OIDs and the base's ref, not ${JSON.stringify(pin)}`), reads: empty, sidecar: null };
  const marker = readMarkerAt(run, worktree, pin.head);
  const changes = readBranchChanges(run, worktree, pin.baseOid, pin.head);
  const sidecar = readSidecarFile(worktree, issue);
  const own = marker.state === 'read' ? readOwnCommits(run, worktree, pin.baseOid, pin.head) : null;
  const root = own !== null && own.state === 'read' && own.value.length > 0 ? readMarkerAt(run, worktree, `${own.value[0]}^`) : null;
  const reads = { marker, changes, sidecar, own, root };
  const value = sidecar.state === 'read' ? sidecar.value : null;
  const named = [
    [`the marker at ${pin.head.slice(0, 7)}`, marker],
    ['the changes', changes],
    ['the own commits', own],
    ['the root\'s marker', root],
    [`the sidecar of #${issue}`, sidecar],
  ];
  const failed = named.find(([, one]) => one !== null && one.state === 'unreadable');
  if (failed) return { state: 'unreadable', why: `${failed[0]}: ${failed[1].why}`, reads, sidecar: value };
  if (sidecar.state === 'malformed') return { state: 'malformed', why: `the sidecar of #${issue}: ${sidecar.why}`, reads, sidecar: value };
  const tin = sha256(
    canonical({
      item: item ?? null,
      baseRef: pin.baseRef,
      head: pin.head,
      marker: marker.state,
      root: root === null ? null : root.state,
      own: own === null ? null : own.value,
      changes: changes.value,
      sidecar: sidecar.state === 'read' ? sha256(canonical(sidecar.value)) : sidecar.state,
    })
  );
  const deleted = changes.value.some((change) => change.path === TABLE_GATE_MARKER && (change.status === 'D' || change.status === 'T'));
  return { state: 'read', tin, reads, sidecar: value, marks: { head: marker.state, root: root === null ? null : root.state, deleted } };
}

/**
 * The table contract judged on `worktree` at `pin` (#4664 PR-2b r3, r4.2 §4). It never throws. The
 * inputs are readTableInput's (one read, the same values the fingerprint is made of):
 *
 *   1. `pin.head`'s marker or the changes unreadable → fail `marker-unreadable` / `diff-unreadable`
 *      — `root-unreadable` when the root git cannot read is why the changes cannot be read (a
 *      shallow boundary breaks base...head too: F5).
 *   2. The marker absent in `pin.head` and a D (or T) of it among the changes → fail `marker-deleted`.
 *   3. The sidecar unreadable / malformed → fail `sidecar-unreadable` / `sidecar-malformed`, whatever
 *      the marker and the areas say (r4.2 §4, Q6: before any not-applicable).
 *   4. The marker absent → not-applicable (I4) — reached only when git said there is none. A change
 *      in no area with nothing declared (no sidecar, or one with neither risk nor table) is
 *      not-applicable here (step 1, I1).
 *   5. The own commits unreadable → fail `own-unreadable`; none → `no-own-commit`. The root
 *      (`own[0]^`)'s marker unreadable → fail `root-unreadable`; absent (a branch from before the
 *      gate) → not-applicable. With it, judgeTable steps 1〜6 on the values (`judge-error` if it throws).
 *   6. On a verdict ok with a table (not a waiver), `notes`: the table check (step 7) as tableNotes —
 *      ok / ng / unknown, never the verdict.
 *
 * `hash` is the options token's value of the sidecar now (sidecarToken), `tin` the fingerprint
 * (null when the input is not read) and `input` readTableInput's answer, whatever the verdict.
 *
 * @param {{ run?: typeof defaultRun, worktree: string, base?: string, pin: { head: string, baseOid: string, baseRef: string },
 *   issue: number, item: string | null }} input
 * @returns {{ verdict: 'not-applicable' | 'ok' | 'fail', reasons: Array<{ code: string, message: string }>,
 *   areas: string[], hash: string | null, tin: string | null, input: object, waived?: string,
 *   notes: Array<{ code: string, state: 'ok' | 'ng' | 'unknown', details: string[] }> }}
 */
export function judgeTableAt({ run = defaultRun, worktree, base, pin, issue, item = null }) {
  const input = readTableInput({ run, worktree, pin, issue, item });
  const range = `${pin?.baseRef ?? base}...${String(pin?.head ?? '?').slice(0, 7)}`;
  const { marker, changes, sidecar, own } = input.reads;
  const hash = sidecar === null ? null : sidecarToken(sidecar);
  const tin = input.state === 'read' ? input.tin : null;
  const listed = changes !== null && changes.state === 'read' ? changes.value : [];
  const changed = listed.filter((change) => change.status !== 'D').map((change) => change.path);
  const deleted = listed.filter((change) => change.status === 'D').map((change) => change.path);
  const areas = [...areasOf([...changed, ...deleted]).keys()];
  const answer = (verdict, reasons = [], extra = {}) => ({ verdict, reasons, areas, hash, tin, input, notes: [], ...extra });
  const failed = (code, message) => answer('fail', [{ code, message }]);
  const rootUnreadable = (first, root) => failed('root-unreadable', `枝の根 ${first}^ を git が読めない（shallow など）。根の印を確かめられない: ${root.why}`);

  if (marker === null) return failed('pin-unreadable', `表の入力を読む pin が無い（${input.why}）`);
  if (marker.state === 'unreadable') return failed('marker-unreadable', `${String(pin.head).slice(0, 7)} の ${TABLE_GATE_MARKER} を git で読めない（${marker.why}）`);
  if (changes.state === 'unreadable') {
    // A shallow boundary at the branch's root breaks base...head too: the root names the cause (F5).
    const ownCommits = own ?? readOwnCommits(run, worktree, pin.baseOid, pin.head);
    const rootMarker = ownCommits.state === 'read' && ownCommits.value.length > 0 ? readMarkerAt(run, worktree, `${ownCommits.value[0]}^`) : null;
    if (rootMarker !== null && rootMarker.state === 'unreadable') return rootUnreadable(ownCommits.value[0], rootMarker);
    return failed('diff-unreadable', `${range} の変更を git で読めない（${changes.why}）`);
  }
  if (marker.state === 'absent' && listed.some((change) => change.path === TABLE_GATE_MARKER && (change.status === 'D' || change.status === 'T'))) {
    return failed('marker-deleted', `${TABLE_GATE_MARKER} を消している（表の契約の照合の印。ゲートの定義の変更）`);
  }
  // r4.2 §4 (Q6): a sidecar that cannot be read or is of another shape fails whatever the marker and the areas say.
  if (sidecar.state === 'unreadable') return failed('sidecar-unreadable', `#${issue} の sidecar を読めない: ${sidecar.why}`);
  if (sidecar.state === 'malformed') return failed('sidecar-malformed', `#${issue} の sidecar の形が違う（${sidecar.why}）。設定から --worktree つきで生成し直す`);
  if (marker.state === 'absent') return answer('not-applicable');
  const declares = sidecar.state === 'read' && Boolean(sidecar.value.risk || sidecar.value.table);
  if (areas.length === 0 && !declares) return answer('not-applicable');

  if (own.state !== 'read') return failed('own-unreadable', `${pin.baseRef}..${String(pin.head).slice(0, 7)} のコミットを git で読めない（${own.state === 'unreadable' ? own.why : own.state}）`);
  if (own.value.length === 0) {
    return failed('no-own-commit', `${pin.baseRef}..${String(pin.head).slice(0, 7)} に first-parent の merge でないコミットが無い（枝の根を決められない）。作業は枝に直にコミットする`);
  }
  const first = own.value[0];
  const root = input.reads.root;
  if (root.state === 'unreadable') return rootUnreadable(first, root);
  if (root.state === 'absent') return answer('not-applicable');

  const judged = judgeSafely({ changed, deleted, item, sidecar: sidecar.state === 'read' ? sidecar.value : null });
  if (judged.state !== 'read') return failed('judge-error', judged.why);
  const { verdict, reasons, waived } = judged.value;
  const extra = waived === undefined ? {} : { waived };
  const table = sidecar.state === 'read' ? sidecar.value.table : null;
  if (verdict !== 'ok' || waived !== undefined || !table) return answer(verdict, reasons, extra);
  return answer(verdict, reasons, { ...extra, notes: tableNotes(readTableFacts(run, worktree, table, first, pin.head)) });
}
