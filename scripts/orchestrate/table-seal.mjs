/**
 * The table seal (Issue #4664 PR-2b α; r6.5 §1-3, §1-4, and the rule table C1・C3〜C5 of the brief).
 *
 * precheck's table stage reads the table's input once (table-read.mjs readTableInput), asks
 * `sealFor` what to leave, and leaves it with `applySeal` at
 * `<runDir>/table-seal/<issue>[-<item>]-<head>`:
 *
 *   | the result                                         | the seal                                   |
 *   | the input is not read, verdict fail, acts unknown  | the rejection `canonical({ v: 1, issue, item, head, rejected: true })` |
 *   | not a fail and acts true (not-applicable included) | the acceptance `canonical({ v: 1, issue, item, head, baseRef, tin, judge })` |
 *   | not a fail and acts false                          | no file (ENOENT is a success)              |
 *
 * The kinds of seal, their bytes and whether a seal on disk matches are decided here and nowhere
 * else: precheck's reuse calls `sealAllows`, merge-pr's step 4 calls `sealStep4`; neither branches
 * on `acts` or `verdict`.
 *
 * - `sealStep4` judges nothing (Q3): it compares the seal's bytes with the acceptance built here from
 *   the issue, item, head, baseRef, the input's `tin` and `judge` — never `judgeFacts`, `sealFor`
 *   nor `sealAllows`. The builder of the acceptance is not exported.
 * - `sealGate` (#4664 PR-2b β, C6) is the gate before publish's and merge's writes: it compares the
 *   seal's bytes with the acceptance as sealStep4 does, and only when no seal is there it asks
 *   table-judge.mjs `actsOf` whether the branch acts (K7: the one place a gate reads a fact). It never
 *   calls `judgeFacts`, `sealFor` nor `sealAllows`.
 * - `judge` is the digest of the judging code: the sha256 of the (name, sha256 of the bytes) of
 *   JUDGE_FILES, read once from this version's files when the module loads (`JUDGE`). A file that
 *   cannot be read leaves it null: then sealFor writes the rejection, sealAllows is false and no seal
 *   is the acceptance (C3). A seal of another version of the code never matches (J: precheck is run
 *   again by hand).
 * - A seal is read in three states: absent (open's ENOENT only), read (a regular file opened with
 *   O_NOFOLLOW and fstat; its bytes as a Buffer), unreadable (a link, a directory, anything else).
 *   It is written to `<path>.<pid>.<random>` opened exclusively and renamed; a failed rename removes
 *   the temporary file. Readers never look at the temporary file.
 *
 * Its closure (T6) is table-judge.mjs, table-read.mjs (for `canonical`), table-shape.mjs and
 * glob-path.mjs. The item's form is copied from execution-key.mjs ITEM_PATTERN (a guard holds the
 * two equal) so the closure stays within the digest.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { actsOf, judgeFacts } from './table-judge.mjs';
import { canonical } from './table-read.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** execution-key.mjs ITEM_PATTERN, copied (tests/unit/guards/table-seal-closure-4664.test.ts holds the two equal). */
export const SEAL_ITEM_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;

/** The judging code the digest covers (r6.5 §1-3; T6: the closure of the three entry modules). */
export const JUDGE_FILES = Object.freeze(['table-judge.mjs', 'table-read.mjs', 'table-shape.mjs', 'table-seal.mjs', 'glob-path.mjs']);

const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');

/**
 * The digest of the judging code, or null when one of JUDGE_FILES cannot be read. `readFile` is the
 * mouth a test puts its faults in; the default reads this version's files.
 *
 * @param {(name: string) => Buffer | string} [readFile]
 * @returns {string | null}
 */
export function judgeDigest(readFile = (name) => fs.readFileSync(path.join(HERE, name))) {
  try {
    return sha256(canonical(JUDGE_FILES.map((name) => [name, sha256(readFile(name))])));
  } catch {
    return null;
  }
}

/** The digest of this version's judging code, read once when the module loads. */
export const JUDGE = judgeDigest();

/**
 * `<runDir>/table-seal/<issue>[-<item>]-<head>`. Throws on an issue that is not a positive integer,
 * an item not of the pattern, a head that is not an OID (the path is never parsed back).
 *
 * @param {string} runDir
 * @param {{ issue: number, item?: string | null, head: string }} key
 */
export function sealPath(runDir, { issue, item = null, head }) {
  if (!Number.isInteger(issue) || issue <= 0) throw new Error(`table seal: the issue is not a positive integer (${JSON.stringify(issue)})`);
  if (item !== null && !SEAL_ITEM_PATTERN.test(String(item))) throw new Error(`table seal: the item does not match ${SEAL_ITEM_PATTERN} (${JSON.stringify(item)})`);
  if (!OID.test(String(head))) throw new Error(`table seal: the head is not an OID (${JSON.stringify(head)})`);
  return path.join(runDir, 'table-seal', `${issue}${item === null ? '' : `-${item}`}-${head}`);
}

/** The acceptance, or null without a judge (C3). Not exported (C4). */
function acceptance({ issue, item, head, baseRef, tin, judge }) {
  if (typeof judge !== 'string' || judge === '') return null;
  return canonical({ v: 1, issue, item: item ?? null, head, baseRef, tin, judge });
}

function rejection({ issue, item, head }) {
  return canonical({ v: 1, issue, item: item ?? null, head, rejected: true });
}

/**
 * What precheck's table stage leaves for the input (the table above). `input` is readTableInput's
 * answer; a read one is judged here (`judgeFacts`, which may throw on facts that do not read).
 *
 * @param {{ issue: number, item?: string | null, head: string, baseRef: string,
 *   input: { state: string, facts?: Record<string, any>, tin?: string, why?: string }, judge?: string | null }} args
 * @returns {{ judged: ReturnType<typeof judgeFacts> | null, write: { kind: 'accept' | 'reject' | 'delete', bytes: string | null } }}
 */
export function sealFor({ issue, item = null, head, baseRef, input, judge = JUDGE }) {
  const reject = (judged) => ({ judged, write: { kind: 'reject', bytes: rejection({ issue, item, head }) } });
  if (input?.state !== 'read') return reject(null);
  const judged = judgeFacts(input.facts);
  const accept = acceptance({ issue, item, head, baseRef, tin: input.tin, judge });
  if (accept === null || judged.verdict === 'fail' || judged.acts === 'unknown') return reject(judged);
  if (judged.acts === false) return { judged, write: { kind: 'delete', bytes: null } };
  return { judged, write: { kind: 'accept', bytes: accept } };
}

/**
 * Whether the seal on disk is the one `sealed` (sealFor's answer now) asks for (C4):
 * (accept ∧ the seal's bytes are the write's) ∨ (delete ∧ no seal). A rejection is never allowed.
 *
 * @param {{ write: { kind: string, bytes: string | null } }} sealed
 * @param {{ state: 'absent' } | { state: 'read', bytes: Buffer } | { state: 'unreadable', why: string }} seal
 */
export function sealAllows(sealed, seal) {
  const { kind, bytes } = sealed.write;
  if (kind === 'accept') return seal.state === 'read' && typeof bytes === 'string' && Buffer.from(bytes, 'utf8').equals(seal.bytes);
  if (kind === 'delete') return seal.state === 'absent';
  return false;
}

/**
 * merge-pr's step 4 after the wait (C1; r6.5 §1-4 (c)(d)): 'stop' ⇔ the input is not read ∨ the
 * latest precheck of the HEAD says table=fail ∨ (a seal is there ∧ its bytes are not the acceptance
 * built from the issue, item, head, baseRef, the input's tin and judge). It judges nothing: the
 * input's facts are never read.
 *
 * @param {{ input: { state: string, tin?: string }, issue: number, item?: string | null, head: string,
 *   baseRef: string, judge?: string | null, seal: { state: string, bytes?: Buffer }, tableFail: boolean }} args
 * @returns {'run' | 'stop'}
 */
export function sealStep4({ input, issue, item = null, head, baseRef, judge = JUDGE, seal, tableFail }) {
  if (input?.state !== 'read') return 'stop';
  if (tableFail === true) return 'stop';
  if (seal.state === 'absent') return 'run';
  const expected = acceptance({ issue, item, head, baseRef, tin: input.tin, judge });
  if (expected === null || seal.state !== 'read') return 'stop';
  return Buffer.from(expected, 'utf8').equals(seal.bytes) ? 'run' : 'stop';
}

/**
 * The gate before publish's and merge's writes (#4664 PR-2b β, C6): 'stop' ⇔ the input is not read ∨
 * no judge (null, empty) ∨ ¬[(a seal is read ∧ its bytes are the acceptance built from the issue,
 * item, head, baseRef, the input's tin and judge) ∨ (no seal ∧ actsOf(input.facts) === false)].
 * `actsOf` is asked only when the seal is absent (K7, Q3's one exception); a seal that reads or does
 * not read is compared and the facts are not touched. An `actsOf` that throws is a stop.
 *
 * @param {{ input: { state: string, facts?: Record<string, any>, tin?: string }, issue: number,
 *   item?: string | null, head: string, baseRef: string, judge?: string | null,
 *   seal: { state: string, bytes?: Buffer } }} args
 * @returns {'pass' | 'stop'}
 */
export function sealGate({ input, issue, item = null, head, baseRef, judge = JUDGE, seal }) {
  if (input?.state !== 'read') return 'stop';
  if (typeof judge !== 'string' || judge === '') return 'stop';
  if (seal.state === 'absent') {
    try {
      return actsOf(input.facts) === false ? 'pass' : 'stop';
    } catch {
      return 'stop';
    }
  }
  if (seal.state !== 'read') return 'stop';
  const expected = acceptance({ issue, item, head, baseRef, tin: input.tin, judge });
  return expected !== null && Buffer.from(expected, 'utf8').equals(seal.bytes) ? 'pass' : 'stop';
}

/**
 * The seal at `file` in three states (see the header). Never throws.
 *
 * @param {string} file
 * @param {{ fs?: typeof fs }} [deps]
 * @returns {{ state: 'absent' } | { state: 'read', bytes: Buffer } | { state: 'unreadable', why: string }}
 */
export function readSeal(file, deps = {}) {
  const fsx = deps.fs ?? fs;
  let fd;
  try {
    fd = fsx.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  } catch (error) {
    if (error !== null && typeof error === 'object' && error.code === 'ENOENT') return { state: 'absent' };
    return { state: 'unreadable', why: `open ${file}: ${error instanceof Error ? error.message : String(error)}` };
  }
  try {
    if (!fsx.fstatSync(fd).isFile()) return { state: 'unreadable', why: `${file} is not a regular file` };
    return { state: 'read', bytes: fsx.readFileSync(fd) };
  } catch (error) {
    return { state: 'unreadable', why: `read ${file}: ${error instanceof Error ? error.message : String(error)}` };
  } finally {
    try {
      fsx.closeSync(fd);
    } catch {
      // closing a descriptor that read is not a verdict
    }
  }
}

/**
 * Leave what `sealed` asks for at `file`, and say what precheck records: `step` the table step
 * (`ok` for an acceptance written, `fail` for a rejection or a write / removal that failed, null for
 * a removal — no table step), `tin` the fingerprint for the note when the step is there and the
 * input read, `lines` for the log.
 *
 * @param {{ file: string, sealed: ReturnType<typeof sealFor>, input: { state: string, tin?: string, why?: string }, fs?: typeof fs }} args
 * @returns {{ step: 'ok' | 'fail' | null, tin: string | null, lines: string[] }}
 */
export function applySeal({ file, sealed, input, fs: fsx = fs }) {
  const { kind, bytes } = sealed.write;
  const judged = sealed.judged;
  const lines = [
    input?.state === 'read'
      ? `verdict ${judged?.verdict} acts ${String(judged?.acts)} areas ${(judged?.areas ?? []).join(',') || '-'}${judged?.waived !== undefined && judged?.waived !== null ? ` waived: ${judged.waived}` : ''}`
      : `input ${input?.state}: ${input?.why ?? '-'}`,
    ...(judged?.reasons ?? []).map((reason) => `${reason.code}: ${reason.message}`),
  ];
  const tin = kind !== 'delete' && input?.state === 'read' ? input.tin : null;
  try {
    if (kind === 'delete') {
      fsx.rmSync(file, { force: true });
      lines.push(`seal: removed ${file} (the table's stage does not act)`);
      return { step: null, tin, lines };
    }
    fsx.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
    fsx.writeFileSync(tmp, bytes, { flag: 'wx' });
    try {
      fsx.renameSync(tmp, file);
    } catch (error) {
      fsx.rmSync(tmp, { force: true });
      throw error;
    }
  } catch (error) {
    lines.push(`seal: could not ${kind === 'delete' ? 'remove' : 'write'} ${file}: ${error instanceof Error ? error.message : String(error)}`);
    return { step: 'fail', tin, lines };
  }
  lines.push(`seal: ${kind === 'accept' ? 'the acceptance' : 'the rejection'} at ${file}`);
  return { step: kind === 'accept' ? 'ok' : 'fail', tin, lines };
}
