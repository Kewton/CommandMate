/**
 * #4559 PR-3c-1 (I-E3, I-E4): the lock's scenes take the environment's values from the harness's mouth only.
 *
 * PR-3b's tests went red twice on a machine whose environment chose another branch: a scene read its own process
 * group (in a container every process is in group 1) and the machine's clock (BSD date has no milliseconds). So in
 * every file of tests/unit/verification/*4559*, outside comments, these forms are refused:
 *   ps-pgid       a real `ps -o pgid=` (the group is the env harness's fake ps, lock-env-axes-4559-harness.ts)
 *   pid-as-group  process.pid used as a group (`pgid: process.pid`, `-process.pid`): the test process leads no group
 *   os-hostname   os.hostname() — but the harness's one `HOST` (lock-env-axes-4559-harness.ts)
 *   lock-now-ms   a record with another lstart written by a file that runs the real lock_now_ms (neither redefines it
 *                 nor takes the env harness's fake date): the identity's etime branch then reads the machine's clock
 *   getuid        process.getuid / geteuid, and every read (the syntax tree's) of a uid flag imported from a relative
 *                 module — a name it exports whose declaration reads getuid: lock-4288-harness's `isRoot`, by name or
 *                 through a namespace (`h.isRoot`) — in skipIf / if, && / ||, a ternary, an alias (a row skipped as
 *                 root is a row that never runs)
 *   git-object    a test reading git's objects or running git (`execFileSync('git', …)`, `git show|cat-file|ls-tree|
 *                 log`): CI clones at depth 1, and the repository's state is not the scene's
 *   (lock-now-ms is exempt only inside the function — the scene — that redefines lock_now_ms in its script or calls
 *   envFor: a call node, never an `envFor(` in a comment or a string)
 * and (#4559 PR-3c-2 r2) the time windows — a time standing in for an order or for "it did not happen":
 *   fixed-sleep    R1 a bare `sleep <n>` (each match: a poll's `do sleep n` and a kept `sleep n &` are not hits)
 *   js-sleep       R2 an awaited `setTimeout(r, <n>)`, a sync spawn of sleep, outside any loop; Atomics.wait anywhere
 *   clock-deadline R3 `$(( $(date +%s|lock_now_sec|lock_now_ms) + X ))` with X not a number or under FAR (3600 s)
 *   scene-budget   R4 a product's `<NAME>_SEC=<n>` (quoted too) or lock_wait_head's budget, above 0 and under FAR,
 *                  in a scene; a `CM_VERIFY_TEST_<NAME>_SEC: 'n'` of a test's env (r3 N4)
 *   wait-discarded R5 `await until(…)` / `await untilOr(…)` as a statement (what it waited for thrown away)
 *   fixed-hold     R6 `holdMs: <n>` under 60 s (the outer timeout: a longer hold is held until the test stops it)
 *   (R3 and R4 are exempt in a scene — the string — with its own clock: lock_now_ms / lock_now_sec / date redefined
 *   in it, or a const of the file that does taken into it — r3 N1: only the clock the knob is read against, KNOB_CLOCKS)
 * The hits there were when this guard came are the ALLOWED list, each with its reason; its size is fixed, and it is
 * matched per key (file, kind, line's text) by count: a new hit is red, the same allowed line twice is red, and so is
 * an entry no longer hit. Controls: a copy with each refused form added alone is red, once, as its kind; the same
 * forms in comments are not hits.
 *
 * Out of scope: a form built from strings at run time (a static guard reads the text).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';

const REPO = path.resolve(__dirname, '../../..');
const DIR = 'tests/unit/verification';
const HARNESS = `${DIR}/lock-env-axes-4559-harness.ts`;
const FR = 'lock-bash-fault-rows-4559.ts';

type Kind =
  | 'ps-pgid'
  | 'pid-as-group'
  | 'os-hostname'
  | 'lock-now-ms'
  | 'getuid'
  | 'git-object'
  | 'fixed-sleep'
  | 'clock-deadline'
  | 'scene-budget'
  | 'js-sleep'
  | 'wait-discarded'
  | 'fixed-hold';

/**
 * #4559 PR-3c-2 r2: the time windows. FAR — a deadline or a budget this far is an upper bound only (longer than any
 * scene's outer timeout): it never stands in for an order. Seconds for `date +%s` / lock_now_sec / the `_SEC` knobs and
 * lock_wait_head's budget; milliseconds for lock_now_ms.
 */
const FAR_SEC = 3600;
const FAR_MS = FAR_SEC * 1000;
/** A hold (`holdMs`) the test ends itself: one at least the scenes' outer timeout (60 s) holds until it is stopped. */
const HOLD_FAR_MS = 60_000;
/** A scene's own clock: lock_now_ms / lock_now_sec / date redefined as a shell function in its text. */
const CLOCK_DEFINED = /\b(?:lock_now_ms|lock_now_sec|date)\(\)\s*\{/;
/** The clocks a text redefines. */
const clocksIn = (text: string): Set<string> => new Set([...text.matchAll(/\b(lock_now_ms|lock_now_sec|date)\(\)\s*\{/g)].map((m) => m[1]));
/**
 * r3 N1: the clock each knob is read against in the product — only that clock redefined frees the knob:
 * lock_wait_head's budget against lock_now_ms (its deadline in ms), HANDOFF_SETTLE_SEC against run-lock.sh's
 * `date +%s`, the drain's KILL_GRACE_SEC / LOCK_KILL_WAIT_SEC against lock_now_sec (itself `date +%s`). A knob not in
 * the table has no clock here: it is never freed. R3's deadlines are read against their own clock.
 */
const KNOB_CLOCKS: Readonly<Record<string, readonly string[]>> = {
  lock_wait_head: ['lock_now_ms'],
  HANDOFF_SETTLE_SEC: ['date'],
  KILL_GRACE_SEC: ['lock_now_sec', 'date'],
  LOCK_KILL_WAIT_SEC: ['lock_now_sec', 'date'],
};
const DEADLINE_CLOCKS: Readonly<Record<string, readonly string[]>> = {
  'date +%s': ['date'],
  lock_now_sec: ['lock_now_sec', 'date'],
  lock_now_ms: ['lock_now_ms'],
};
/**
 * R1: a bare fixed `sleep <n>` in a scene — not a poll's body (`do sleep n`) nor a process kept alive (`sleep n &`, its
 * redirections before the `&` too).
 */
const FIXED_SLEEP = /(?<!\bdo\s+)(?<![\w.-])sleep\s+\d+(?:\.\d+)?(?![\d.])(?!(?:\s*\d?>\S*)*\s*&(?!&))/g;
/** R2 (in any text: a child's source in a string too): Atomics.wait, a fixed wait of the thread. */
const ATOMICS_WAIT = /\bAtomics\s*\.\s*wait\s*\(/g;
/** R3: a deadline `$(( $(<clock>) + X ))`. */
const CLOCK_DEADLINE = /\$\(\(\s*\$\((date \+%s|lock_now_ms|lock_now_sec)\)\s*\+\s*([^)\s]+)\s*\)\)/g;
/**
 * R4: a product's time knob (`<NAME>_SEC=<n>`, the value quoted or not: r3 N4) or lock_wait_head's budget set in a
 * scene, and (r3 N4) a knob handed through the env of a test (`CM_VERIFY_TEST_<NAME>_SEC: 'n'` — never freed: the
 * product reads it against its real clock) — above 0 (a budget of 0 runs out at its first check whatever the clock
 * does: it stands in for no order). Group 1 the knob, 2 the value.
 */
const SCENE_BUDGET = /\b([A-Z][A-Z0-9_]*_SEC)=(?:"(\d+)"|'(\d+)'|(\d+)\b)|\b(lock_wait_head)\s+\S+\s+(\d+)\b/g;
const ENV_BUDGET = /\b(CM_VERIFY_TEST_[A-Z0-9_]*_SEC)['"]?\s*:\s*(?:'(\d+)'|"(\d+)"|`(\d+)`|(\d+)\b)/g;
/** R6: a fixed hold. */
const FIXED_HOLD = /\bholdMs\s*:\s*([\d_]+)/g;
const num = (t: string): number | null => (/^\d[\d_]*$/.test(t) ? Number(t.replace(/_/g, '')) : null);

const LSTART_WRITTEN = /lstart=(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\b|lstart:\s*['"`](?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\b/g;
/** The bash scene's own clock: lock_now_ms redefined in the scene's script text. */
const LOCK_NOW_MS_DEFINED = /lock_now_ms\(\)\s*\{/;
/** Review r2 (4): a call of envFor in the function's code (a call node: never a comment's or a string's `envFor(`). */
const callsEnvFor = (fn: ts.Node): boolean => {
  let found = false;
  const visit = (n: ts.Node): void => {
    if (found) return;
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'envFor') found = true;
    else n.forEachChild(visit);
  };
  visit(fn);
  return found;
};

/**
 * The rules, read over a file's whole text without its comments (a form split over lines is one match; it is hit on
 * the line it starts on). review r1 (3): `ps` with a `pgid` word after it before a `|` / `;` (any option order, a
 * spawn's argument list), `.hostname(` of any receiver (`require('node:os').hostname()`), `os['hostname']()`, a
 * `hostname` imported from os (renamed or not), and a git call split over lines.
 */
const RULES: { kind: Kind; re: RegExp }[] = [
  // ps with a pgid word after it on its line; and (review r2 (1)) an argument list `'-o', 'pgid='` on a line of its own
  { kind: 'ps-pgid', re: /(?<![\w.$-])ps(?:\s+|['"`]\s*,\s*\[)[^|;\n]*\bpgid\b|['"`]-o['"`]\s*,\s*['"`]pgid=/g },
  { kind: 'pid-as-group', re: /\b(?:pgid|pgrp|group)\b['"]?\s*[:=]\s*process\.pid\b|-\s*process\.pid\b/g },
  {
    kind: 'os-hostname',
    re: /\.\s*hostname\s*\(|\[\s*['"`]hostname['"`]\s*\]\s*\(|(?<![.\w])hostname\s*\(\s*\)|\bimport\s*\{[^}]*\bhostname\b[^}]*\}\s*from\s*['"](?:node:)?os['"]/g,
  },
  { kind: 'getuid', re: /\bprocess\s*(?:\.\s*gete?uid\b|\[\s*['"`]gete?uid)/g },
  { kind: 'git-object', re: /\b(?:execFileSync|execFile|spawnSync|spawn|execSync|exec)\s*\(\s*['"`]git['"`\s]|\bgit\s+(?:show|cat-file|ls-tree|log)\b/g },
];

/** The ALLOWED hits: file, kind, the line's text (trimmed) and why it stays. */
export const ALLOWED: readonly { file: string; kind: Kind; text: string; reason: string }[] = [
  {
    file: 'lock-bash-fault-kv-4559.test.ts',
    kind: 'os-hostname',
    text: "host: { bashVar: 'LPO_HOST', ts: (r) => (r.host === os.hostname() ? '<self>' : r.host), bash: (v) => v },",
    reason: "the kv codec's field table (the TS side names this host <self>); a codec round trip, no lock is judged — moved to the harness's HOST with the codec's tests (outside 3c-1's scope)",
  },
  {
    file: 'lock-bash-fault-kv-4559.test.ts',
    kind: 'lock-now-ms',
    text: "for (const tomb of ['', '1']) for (const extra of ['', 'label=uat\\nlstart=Mon Dec  7 10:00:00 2026\\nrun_dir=/r']) combos.push({ pgid, g, tomb, extra });",
    reason: 'the kv codec round trip writes an lstart and parses it back: no identity is judged, no clock is read',
  },
  {
    file: 'lock-bash-fault-kv-4559.test.ts',
    kind: 'lock-now-ms',
    text: "if (c.extra) Object.assign(record, { label: 'uat', runDir: '/r', lstart: 'Mon Dec  7 10:00:00 2026' });",
    reason: 'the same round trip on the TS side: formatted and parsed, no clock is read',
  },
  {
    file: 'lock-generation-4559-harness.ts',
    kind: 'os-hostname',
    text: 'export const HOST = os.hostname();',
    reason: "PR-2's JS / TS generation harness (its records' host, the machine's: the JS reads os.hostname() itself); outside 3c-1's scope",
  },
  {
    file: 'machine-lock-generation-bash-4559.rows.ts',
    kind: 'os-hostname',
    text: "mkBeacon(path.join(p.root, 'x.lock'), `${JSON.stringify({ pid: ALIVE, host: os.hostname(), token: 'B', acquiredAt: 0, v: 1, g: 'x' })}\\n`);",
    reason: "a T row's beacon with a malformed g, on the machine's own hostname (the bash's real hostname); outside 3c-1's scope",
  },
  {
    file: 'release-as-head-self-4559.test.ts',
    kind: 'os-hostname',
    text: 'const HOST = os.hostname();',
    reason: "the self rows' host (the JS core reads os.hostname() itself: the record must be this host's); outside 3c-1's scope",
  },
  {
    file: 'release-as-head-self-4559.test.ts',
    kind: 'os-hostname',
    text: "const record = { pid: process.pid, pgid: process.pid, host: os.hostname(), token: 'T', acquiredAt: 0, v: 1, ...(gen === 'gen' ? { g: 1 } : {}) };",
    reason: "the child's own record (a node child spawned detached), its host read by the child as the core reads it",
  },
  {
    file: 'release-as-head-self-4559.test.ts',
    kind: 'pid-as-group',
    text: "const record = { pid: process.pid, pgid: process.pid, host: os.hostname(), token: 'T', acquiredAt: 0, v: 1, ...(gen === 'gen' ? { g: 1 } : {}) };",
    reason: "the child's process.pid: the child is spawned detached and leads its own group (it checks kill -0 -pid), so pid = pgid is true there",
  },
  {
    file: 'release-as-head-self-4559.test.ts',
    kind: 'pid-as-group',
    text: 'try { process.kill(-process.pid, 0); groupLed = true; } catch {}',
    reason: "the child's check that it leads its own group (kill -0 -pid): the row reads that answer, it does not assume it",
  },
  {
    file: 'lock-harness-root-4559.test.ts',
    kind: 'pid-as-group',
    text: "writeOwner(lockOf(root, name), { pid: process.pid, pgid: process.pid, host: HOST, token: 'HELD-4559', acquiredAt: Date.now() });",
    reason: "PR-3a's refused row: a live holder by hand, answered `held by` on its pid; the group's value is not what the row reads (outside 3c-1's scope)",
  },
  {
    file: 'lock-harness-root-4559.test.ts',
    kind: 'getuid',
    text: 'if (isRoot) skippedRows += eaccesRows.length;',
    reason: 'root は 0555 に書けるので EACCES の行は作れない。skippedRows で数える（:230 の skip の行数を数える側。isRoot は lock-4288-harness.ts の export）',
  },
  {
    file: 'lock-harness-root-4559.test.ts',
    kind: 'getuid',
    text: "it.skipIf(isRoot).each(eaccesRows.map((r) => [r.id, r] as const))('%s', async (_id, row) => runRow(row), REAL_SHELL_TEST_TIMEOUT_MS);",
    reason: 'root は 0555 に書けるので EACCES の行は作れない。skippedRows で数える',
  },
  // #4559 PR-3c-2 r2: the time windows already on develop (D1–D5, D7, D8 of the sweep) and the hits of a file outside
  // the contract's scope — each to be fixed with its tracked issue (追跡の下書き 行 28), not in this PR
  {
    file: 'lock-bash-fault-reap-4559.test.ts',
    kind: 'js-sleep',
    text: 'await new Promise((r) => setTimeout(r, 100));',
    reason: "develop (D2): a fixed 100 ms for the spawned child to be seen with its cwd; outside this PR's scope to change — 追跡の下書き 行 28",
  },
  {
    file: 'lock-bash-fault-ticket-list-4559.test.ts',
    kind: 'fixed-sleep',
    text: 'sleep 0.3',
    reason: "develop (D3, PR-3b): the hold that widens the two shells' overlap (a race tried by time, not by an event); its fix is the tracked one — 追跡の下書き 行 28",
  },
  {
    file: 'lock-bash-generation-table-4559.test.ts',
    kind: 'wait-discarded',
    text: "await untilOr(b, () => fs.existsSync(path.join(namedChain(q, 'x'), G(1), 'owner')), 5000);",
    reason: "develop (D8, S15): the TERM after the owner is written, its wait's answer not read (an upper bound of 5 s); 追跡の下書き 行 28",
  },
  {
    file: 'lock-bash-handoff-bytes-4559.test.ts',
    kind: 'clock-deadline',
    text: 'deadline=$(($(date +%s) + 10))',
    reason: "develop (D1): the child's deadline of 10 s, an upper bound for the go of run_lock_set_pid; to go far (or a scene clock) in the tracked fix — 追跡の下書き 行 28",
  },
  {
    file: 'machine-lock-generation-4559.test.ts',
    kind: 'wait-discarded',
    text: 'await until(() => bExited || b.reached(`${seam}#1`), CROSS[seam]?.crossed ? 8000 : 1000);',
    reason: "develop (D4): a crossed:false row decides that B does not stop by 1 s of its absence; the wait's answer is not read — 追跡の下書き 行 28",
  },
  {
    file: 'machine-lock-generation-4559.test.ts',
    kind: 'wait-discarded',
    text: 'await until(() => aExited || bExited, 3000);',
    reason: "develop (D5): A's end awaited 3 s before B is let go (the order by time); the wait's answer is not read — 追跡の下書き 行 28",
  },
  {
    file: 'machine-lock-generation-4559.test.ts',
    kind: 'fixed-hold',
    text: "const a = startActor(root, 'A', { holdMs: 1500, timeoutMs: 2000 });",
    reason: "develop (D7): A holds 1.5 s for B to judge while it holds (B's start under that stands in for the order) — 追跡の下書き 行 28",
  },
  {
    file: 'machine-lock-generation-bash-4559.rows.ts',
    kind: 'js-sleep',
    text: "try { fs.mkdirSync(process.env.INSIDE); fs.appendFileSync(process.env.LOG, 'in js\\\\n'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200); fs.rmdirSync(process.env.INSIDE); }",
    reason: "outside the contract's scope (PR-2's rows): the JS taker holds 200 ms inside to show an overlap; 追跡の下書き 行 28",
  },
  {
    file: 'machine-lock-generation-bash-4559.rows.ts',
    kind: 'fixed-sleep',
    text: 'if mkdir "$INSIDE" 2>/dev/null; then echo "in $$" >> "$LOG"; sleep 0.2; rmdir "$INSIDE"; else echo "OVERLAP $$" >> "$LOG"; fi',
    reason: "outside the contract's scope (PR-2's rows): the bash taker holds 0.2 s inside to show an overlap; 追跡の下書き 行 28",
  },
  {
    file: 'machine-lock-generation-bash-4559.rows.ts',
    kind: 'wait-discarded',
    text: 'await untilOr(b, () => outVars(b.out()).C !== undefined, 5000);',
    reason: "outside the contract's scope (PR-2's rows): C's line awaited 5 s, the answer not read; 追跡の下書き 行 28",
  },
  {
    file: 'machine-lock-generation-bash-4559.rows.ts',
    kind: 'fixed-sleep',
    text: 'kill -s KILL -- "-${grp}" 2>/dev/null; sleep 0.3',
    reason: "outside the contract's scope (PR-2's rows): 0.3 s after the group's KILL for it to be gone; 追跡の下書き 行 28",
  },
];
export const ALLOWED_COUNT = 23;

/** The one sanctioned os.hostname(): the env harness's HOST. */
const SANCTIONED = { file: path.basename(HARNESS), kind: 'os-hostname' as Kind, text: 'export const HOST = os.hostname();' };

/** A TS text with its comments blanked (newlines kept), read by TypeScript's parser (strings and templates intact). */
export function blankComments(text: string, fileName = 'x.ts'): string {
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
  const ranges = new Map<number, number>();
  const take = (rs: ts.CommentRange[] | undefined): void => {
    for (const r of rs ?? []) ranges.set(r.pos, r.end);
  };
  const visit = (n: ts.Node): void => {
    take(ts.getLeadingCommentRanges(text, n.pos));
    take(ts.getTrailingCommentRanges(text, n.end));
    for (const c of n.getChildren(sf)) visit(c);
  };
  visit(sf);
  const chars = text.split('');
  for (const [a, b] of ranges) for (let i = a; i < b; i++) if (chars[i] !== '\n') chars[i] = ' ';
  return chars.join('');
}

export interface Hit {
  file: string;
  kind: Kind;
  line: number;
  text: string;
}

const isFunctionLike = (n: ts.Node): boolean =>
  ts.isArrowFunction(n) || ts.isFunctionExpression(n) || ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n);

/** The innermost function around `pos` (its text), or null at the top level. */
function enclosingFunction(sf: ts.SourceFile, pos: number): ts.Node | null {
  let found: ts.Node | null = null;
  const visit = (n: ts.Node): void => {
    if (pos < n.getStart(sf) || pos >= n.getEnd()) return;
    if (isFunctionLike(n)) found = n;
    n.forEachChild(visit);
  };
  visit(sf);
  return found;
}

/** The module a relative specifier of `dir`'s file names (the copy's own, else the repository's). */
function moduleFile(dir: string, spec: string): string | null {
  for (const base of [dir, path.join(REPO, DIR)]) {
    for (const ext of ['', '.ts', '.mts', '.js']) {
      const f = path.resolve(base, spec + ext);
      if (fs.existsSync(f) && fs.statSync(f).isFile()) return f;
    }
  }
  return null;
}

/** The names a module exports whose own declaration reads process.getuid / geteuid (a uid flag: `isRoot`). */
export function uidExportsOf(file: string): string[] {
  const text = fs.readFileSync(file, 'utf8');
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const names: string[] = [];
  const exported = (n: ts.Node): boolean => ts.canHaveModifiers(n) && (ts.getModifiers(n) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
  for (const st of sf.statements) {
    if (!exported(st)) continue;
    if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) if (ts.isIdentifier(d.name) && /\bgete?uid\b/.test(d.getText(sf))) names.push(d.name.text);
    } else if (ts.isFunctionDeclaration(st) && st.name && /\bgete?uid\b/.test(st.getText(sf))) names.push(st.name.text);
  }
  return names;
}

/**
 * I-E3 review r1 (1), r2 (3): the uid flags a file imports from a relative module that exports them — by name
 * (`import { isRoot as r }`: local `r`) or through a namespace (`import * as h`: local `h`, read as `h.isRoot`).
 */
export function uidFlagsImported(dir: string, file: string, text: string): { local: string; from: string; name: string; ns?: true }[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const out: { local: string; from: string; name: string; ns?: true }[] = [];
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier) || !st.moduleSpecifier.text.startsWith('.')) continue;
    const named = st.importClause?.namedBindings;
    if (!named) continue;
    const mod = moduleFile(dir, st.moduleSpecifier.text);
    if (!mod) continue;
    const flags = uidExportsOf(mod);
    if (ts.isNamespaceImport(named)) {
      for (const name of flags) out.push({ local: named.name.text, from: path.basename(mod), name, ns: true });
      continue;
    }
    for (const el of named.elements) {
      const name = (el.propertyName ?? el.name).text;
      if (flags.includes(name)) out.push({ local: el.name.text, from: path.basename(mod), name });
    }
  }
  return out;
}

/**
 * Review r2 (3): every read of an imported uid flag outside its import — in a skipIf / if, inside `&&` / `||`, a
 * ternary (`isRoot ? it.skip : it`), or an alias (`const root = isRoot`, hit where the alias reads it) — as the
 * positions of the code (the syntax tree: a comment's or a string's name is not a read).
 */
export function uidFlagReads(dir: string, file: string, code: string): number[] {
  const flags = uidFlagsImported(dir, file, code);
  if (flags.length === 0) return [];
  const sf = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const plain = new Set(flags.filter((f) => !f.ns).map((f) => f.local));
  const ns = flags.filter((f) => f.ns);
  const out: number[] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isImportDeclaration(n)) return;
    if (ts.isPropertyAccessExpression(n) && ts.isIdentifier(n.expression) && ns.some((f) => f.local === (n.expression as ts.Identifier).text && f.name === n.name.text)) {
      out.push(n.getStart(sf));
      return;
    }
    if (ts.isElementAccessExpression(n) && ts.isIdentifier(n.expression) && ts.isStringLiteralLike(n.argumentExpression)) {
      const arg = n.argumentExpression.text;
      if (ns.some((f) => f.local === (n.expression as ts.Identifier).text && f.name === arg)) {
        out.push(n.getStart(sf));
        return;
      }
    }
    if (ts.isIdentifier(n) && plain.has(n.text) && !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n)) {
      out.push(n.getStart(sf));
      return;
    }
    n.forEachChild(visit);
  };
  visit(sf);
  return out;
}

const isStringNode = (n: ts.Node): boolean => ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateExpression(n);

/**
 * R3 / R4: the clocks the string (template) around `pos` redefines — in its text, or through a const of the file it
 * takes whose value does (`${COUNTED_CLOCK}`). r3 N1: the caller frees a knob only when its own clock is among them.
 */
function clocksAt(sf: ts.SourceFile): (pos: number) => Set<string> {
  const clockConsts = new Map<string, Set<string>>();
  const collect = (n: ts.Node): void => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer && CLOCK_DEFINED.test(n.initializer.getText(sf)))
      clockConsts.set(n.name.text, clocksIn(n.initializer.getText(sf)));
    n.forEachChild(collect);
  };
  collect(sf);
  return (pos: number): Set<string> => {
    let str: ts.Node | null = null;
    const visit = (n: ts.Node): void => {
      if (pos < n.getStart(sf) || pos >= n.getEnd()) return;
      if (isStringNode(n)) str = n;
      n.forEachChild(visit);
    };
    visit(sf);
    const s = str as ts.Node | null;
    if (!s) return new Set();
    const out = clocksIn(s.getText(sf));
    if (ts.isTemplateExpression(s))
      for (const t of s.templateSpans) if (ts.isIdentifier(t.expression)) for (const c of clockConsts.get(t.expression.text) ?? []) out.add(c);
    return out;
  };
}

const isLoop = (n: ts.Node): boolean =>
  ts.isWhileStatement(n) || ts.isDoStatement(n) || ts.isForStatement(n) || ts.isForOfStatement(n) || ts.isForInStatement(n);

/**
 * R2: a fixed wait in the JS — a `setTimeout` of a number inside a `new Promise` (an awaited sleep), a spawned `sleep` —
 * outside any loop of its function (a poll's body is the loop's: what it waits for is the loop's exit). A helper that
 * takes its delay (`sleep(ms)`) is not read through: out of scope, as a form built at run time is.
 */
function jsSleeps(sf: ts.SourceFile): number[] {
  const out: number[] = [];
  const callee = (c: ts.CallExpression): string => c.expression.getText(sf).replace(/\s+/g, '');
  const visit = (n: ts.Node, inPromise: boolean, inLoop: boolean): void => {
    if (isFunctionLike(n) && !inPromise) inLoop = false;
    if (isLoop(n)) inLoop = true;
    if (ts.isNewExpression(n) && n.expression.getText(sf) === 'Promise') inPromise = true;
    if (ts.isCallExpression(n) && !inLoop) {
      const f = callee(n);
      const a0 = n.arguments[0];
      // a sync spawn waits; an async spawn of sleep is a process kept alive (a fixture), not a wait
      const spawnsSleep = /(?:^|\.)(?:spawnSync|execSync|execFileSync)$/.test(f) && a0 !== undefined && ts.isStringLiteralLike(a0) && /^(?:\/bin\/)?sleep\b/.test(a0.text);
      const fixedTimeout = f === 'setTimeout' && inPromise && n.arguments[1] !== undefined && ts.isNumericLiteral(n.arguments[1]);
      if (fixedTimeout || spawnsSleep) out.push(n.getStart(sf));
    }
    n.forEachChild((c) => visit(c, inPromise, inLoop));
  };
  visit(sf, false, false);
  return out;
}

/** R5: `await until(…)` / `await untilOr(…)` as a statement of its own — what it waited for is thrown away. */
function waitsDiscarded(sf: ts.SourceFile): number[] {
  const out: number[] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isExpressionStatement(n) && ts.isAwaitExpression(n.expression) && ts.isCallExpression(n.expression.expression)) {
      const f = n.expression.expression.expression;
      const name = ts.isIdentifier(f) ? f.text : ts.isPropertyAccessExpression(f) ? f.name.text : '';
      if (name === 'until' || name === 'untilOr') out.push(n.getStart(sf));
    }
    n.forEachChild(visit);
  };
  visit(sf);
  return out;
}

/** The refused forms in the *4559* files of `dir` (outside comments). */
export function scan(dir: string): Hit[] {
  const hits: Hit[] = [];
  for (const file of fs.readdirSync(dir).filter((f) => f.includes('4559')).sort()) {
    const full = path.join(dir, file);
    if (!fs.statSync(full).isFile()) continue;
    const raw = fs.readFileSync(full, 'utf8');
    const isTs = /\.[cm]?tsx?$/.test(file);
    const code = isTs ? blankComments(raw, file) : raw;
    const rawLines = raw.split('\n');
    const lineOf = (pos: number): number => code.slice(0, pos).split('\n').length;
    const seen = new Set<string>();
    const hit = (kind: Kind, pos: number): void => {
      const line = lineOf(pos);
      if (seen.has(`${kind} ${line}`)) return;
      seen.add(`${kind} ${line}`);
      hits.push({ file, kind, line, text: rawLines[line - 1].trim() });
    };
    /** r2: the time windows are hit per match (two on one line are two hits) */
    const hitEach = (kind: Kind, pos: number): void => {
      const line = lineOf(pos);
      hits.push({ file, kind, line, text: rawLines[line - 1].trim() });
    };
    for (const r of RULES) for (const m of code.matchAll(r.re)) hit(r.kind, m.index ?? 0);
    // lock-now-ms (review r1 (7)): a written lstart is exempt only inside a function (the scene) that fixes the clock
    const sf = isTs ? ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS) : null;
    for (const m of code.matchAll(LSTART_WRITTEN)) {
      const fn = sf ? enclosingFunction(sf, m.index ?? 0) : null;
      if (!fn || !(LOCK_NOW_MS_DEFINED.test(fn.getText(sf ?? undefined)) || callsEnvFor(fn))) hit('lock-now-ms', m.index ?? 0);
    }
    // getuid (review r1 (1), r2 (3)): every read of a uid flag imported (`isRoot`, `h.isRoot`)
    if (isTs) for (const pos of uidFlagReads(dir, file, code)) hit('getuid', pos);
    // #4559 PR-3c-2 r2: the time windows — each match judged alone (R1: one line may hold a poll's sleep and a bare one)
    const clocksOf = sf ? clocksAt(sf) : (): Set<string> => clocksIn(code);
    /** r3 N1: freed only by one of the clocks the knob is read against */
    const clocked = (pos: number, clocks: readonly string[] | undefined): boolean => {
      const have = clocksOf(pos);
      return (clocks ?? []).some((c) => have.has(c));
    };
    for (const m of code.matchAll(FIXED_SLEEP)) hitEach('fixed-sleep', m.index ?? 0);
    for (const m of code.matchAll(CLOCK_DEADLINE)) {
      const x = num(m[2]);
      const far = m[1] === 'lock_now_ms' ? FAR_MS : FAR_SEC;
      if ((x === null || x < far) && !clocked(m.index ?? 0, DEADLINE_CLOCKS[m[1]])) hitEach('clock-deadline', m.index ?? 0);
    }
    for (const m of code.matchAll(SCENE_BUDGET)) {
      const knob = m[1] ?? m[5];
      const x = Number(m[2] ?? m[3] ?? m[4] ?? m[6]);
      if (x > 0 && x < FAR_SEC && !clocked(m.index ?? 0, KNOB_CLOCKS[knob])) hitEach('scene-budget', m.index ?? 0);
    }
    for (const m of code.matchAll(ENV_BUDGET)) {
      const x = Number(m[2] ?? m[3] ?? m[4] ?? m[5]);
      if (x > 0 && x < FAR_SEC) hitEach('scene-budget', m.index ?? 0);
    }
    for (const m of code.matchAll(ATOMICS_WAIT)) hitEach('js-sleep', m.index ?? 0);
    for (const m of code.matchAll(FIXED_HOLD)) if ((num(m[1]) ?? 0) < HOLD_FAR_MS) hitEach('fixed-hold', m.index ?? 0);
    if (sf) {
      for (const pos of jsSleeps(sf)) hitEach('js-sleep', pos);
      for (const pos of waitsDiscarded(sf)) hitEach('wait-discarded', pos);
    }
  }
  return hits.sort((x, y) => (x.file === y.file ? x.line - y.line : x.file < y.file ? -1 : 1));
}

const key = (h: { file: string; kind: Kind; text: string }): string => `${h.file} ${h.kind} ${h.text}`;

/**
 * The hits beyond what the ALLOWED list (and the sanctioned HOST) holds for their key — counted per key (review r1 (2):
 * the same allowed line twice is red) — and the allowed entries no longer hit.
 */
export function judge(hits: Hit[]): { refused: string[]; stale: string[] } {
  const room = new Map<string, number>();
  for (const a of [...ALLOWED, SANCTIONED]) room.set(key(a), (room.get(key(a)) ?? 0) + 1);
  const seen = new Map<string, number>();
  const refused: string[] = [];
  for (const h of hits) {
    const k = key(h);
    seen.set(k, (seen.get(k) ?? 0) + 1);
    if ((seen.get(k) ?? 0) > (room.get(k) ?? 0)) refused.push(`${h.file}:${h.line} ${h.kind}: ${h.text}`);
  }
  return { refused, stale: ALLOWED.filter((a) => !seen.has(key(a))).map(key) };
}

let tmp = '';
afterEach(() => {
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  tmp = '';
});

/** The *4559* files copied under a private directory (the controls change the copy, never the repository). */
function copyDir(): string {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lock-scene-env-4559-'));
  for (const f of fs.readdirSync(path.join(REPO, DIR)).filter((n) => n.includes('4559'))) fs.copyFileSync(path.join(REPO, DIR, f), path.join(tmp, f));
  return tmp;
}

describe('#4559 PR-3c-1 (I-E3, I-E4): the lock’s scenes take the environment’s values from the harness only', () => {
  it('no refused form outside the ALLOWED list, every entry still hit, and the list’s size is fixed', () => {
    expect(ALLOWED.length).toBe(ALLOWED_COUNT);
    expect(ALLOWED.every((a) => a.reason.trim().length > 0)).toBe(true);
    const { refused, stale } = judge(scan(path.join(REPO, DIR)));
    expect(refused).toEqual([]);
    expect(stale).toEqual([]);
  });

  it('the harness’s HOST is the one sanctioned os.hostname(), and it is there', () => {
    const hits = scan(path.join(REPO, DIR)).filter((h) => key(h) === key(SANCTIONED));
    expect(hits.length).toBe(1);
  });

  /** Every form a rule holds, each alone in its own added text (review r1 (3)): each is red, as its kind, once. */
  /** `at`: the added text's line the hit is on (default: its first line that is not an import, or 0 for an import's own rule). */
  const ADDED: { kind: Kind; file: string; line: string; at?: number }[] = [
    { kind: 'ps-pgid', file: FR, line: "export const g1_4559 = (): string => require('node:child_process').execSync('ps -o pgid= -p $$', { encoding: 'utf8' });" },
    { kind: 'ps-pgid', file: FR, line: "export const g2_4559 = 'ps -p $$ -o pgid=';" },
    { kind: 'ps-pgid', file: FR, line: "export const g3_4559 = 'ps -o pid=,pgid= -p 1';" },
    { kind: 'ps-pgid', file: FR, line: "export const g4_4559 = 'ps -o pid= -o pgid= -p 1';" },
    { kind: 'ps-pgid', file: FR, line: "export const g5_4559 = \"ps -o 'pgid=' -p 1\";" },
    { kind: 'ps-pgid', file: FR, line: "export const g6_4559 = 'ps -eo pgid,pid';" },
    { kind: 'ps-pgid', file: FR, line: "export const g7_4559 = 'ps -A -o pid=,pgid=';" },
    { kind: 'ps-pgid', file: FR, line: "export const g8_4559 = (): unknown => require('node:child_process').spawnSync('ps', ['-o', 'pgid=', '-p', '1']);" },
    // review r2 (1): the argument list alone, and a ps call whose arguments are on the next lines
    { kind: 'ps-pgid', file: FR, line: "export const ownGroupArgs4559 = ['-o', 'pgid=', '-p', '1'];" },
    { kind: 'ps-pgid', file: FR, line: "export const g9_4559 = (): unknown => require('node:child_process').spawnSync('ps', [\n  '-o', 'pgid=',\n  '-p', '1',\n]);", at: 1 },
    { kind: 'ps-pgid', file: FR, line: "export const g10_4559 = (): unknown => require('node:child_process').execFileSync(\n  'ps',\n  ['-o', 'pgid=', '-p', '1'],\n);", at: 1 }, // one hit, where `'ps',` starts the match
    { kind: 'pid-as-group', file: 'lock-bash-generation-bench-4559.ts', line: 'export const ownRecord4559 = { pid: 1, pgid: process.pid };' },
    { kind: 'pid-as-group', file: 'lock-bash-generation-bench-4559.ts', line: 'export const killOwn4559 = (): void => process.kill(-process.pid, 0);' },
    { kind: 'os-hostname', file: FR, line: "export const h1_4559 = require('node:os').hostname();" },
    { kind: 'os-hostname', file: FR, line: 'export const h2_4559 = os.hostname();' },
    { kind: 'os-hostname', file: FR, line: "export const h3_4559 = os['hostname']();" },
    { kind: 'os-hostname', file: FR, line: "import { hostname as h4_4559 } from 'node:os';" },
    { kind: 'os-hostname', file: FR, line: "import {\n  hostname,\n} from 'os';" },
    { kind: 'lock-now-ms', file: FR, line: "export const reused4559 = 'pid=1\\nlstart=Thu Jan  1 00:00:00 1970\\n';" },
    // the env harness's fake clock in one scene does not free another function of the same file (review r1 (7))
    { kind: 'lock-now-ms', file: 'lock-env-axes-4559.test.ts', line: "export const other4559 = (): string => 'lstart=Thu Jan  1 00:00:00 1970';" },
    // review r2 (4): an `envFor(` in a comment or a string is no call — no exemption
    { kind: 'lock-now-ms', file: FR, line: "export const c4559 = (): string => {\n  // envFor(p, arms, bin)\n  return 'lstart=Thu Jan  1 00:00:00 1970';\n};", at: 2 },
    { kind: 'lock-now-ms', file: FR, line: "export const s4559 = (): string[] => ['envFor(p, arms, bin)', 'lstart=Thu Jan  1 00:00:00 1970'];" },
    { kind: 'getuid', file: FR, line: 'export const root4559 = process.getuid?.() === 0;' },
    { kind: 'getuid', file: FR, line: "export const root4559b = process['geteuid']?.() === 0;" },
    { kind: 'getuid', file: FR, line: "import { isRoot as r4559 } from './lock-4288-harness';\nexport const skip4559 = (): unknown => it.skipIf(r4559);" },
    { kind: 'getuid', file: FR, line: "import { isRoot } from './lock-4288-harness';\nexport const n4559 = (): number => { if (isRoot) return 1; return 0; };" },
    // review r2 (3): a namespace import, inside && / ||, a ternary, an alias
    { kind: 'getuid', file: FR, line: "import * as h4559 from './lock-4288-harness';\nexport const ns4559 = (): unknown => it.skipIf(h4559.isRoot);" },
    { kind: 'getuid', file: FR, line: "import * as h4559 from './lock-4288-harness';\nexport const ns4559b = (): boolean => h4559['isRoot'];" },
    { kind: 'getuid', file: FR, line: "import { isRoot } from './lock-4288-harness';\nexport const and4559 = (x: boolean): boolean => x && isRoot;" },
    { kind: 'getuid', file: FR, line: "import { isRoot } from './lock-4288-harness';\nexport const or4559 = (x: boolean): boolean => isRoot || x;" },
    { kind: 'getuid', file: FR, line: "import { isRoot } from './lock-4288-harness';\nexport const t4559 = (): unknown => (isRoot ? it.skip : it);" },
    { kind: 'getuid', file: FR, line: "import { isRoot } from './lock-4288-harness';\nexport const d4559 = (): unknown => (isRoot ? describe.skip : describe);" },
    { kind: 'getuid', file: FR, line: "import { isRoot } from './lock-4288-harness';\nconst root4559 = isRoot;\nexport const alias4559 = (): unknown => it.skipIf(root4559);" },
    { kind: 'git-object', file: FR, line: "export const show4559 = (): string => execFileSync('git', ['show', 'HEAD:x'], { encoding: 'utf8' });" },
    { kind: 'git-object', file: FR, line: "export const log4559 = 'git log --oneline -1';" },
    { kind: 'git-object', file: FR, line: "export const cat4559 = (): string => execFileSync(\n  'git',\n  ['cat-file', '-p', 'HEAD'],\n  { encoding: 'utf8' },\n);" },
    // #4559 PR-3c-2 r2: the time windows, each form alone (R1 per match: a poll's sleep on the line is not the hit)
    { kind: 'fixed-sleep', file: FR, line: "export const s1_4559 = 'sleep 0.3; echo x';" },
    { kind: 'fixed-sleep', file: FR, line: "export const s2_4559 = 'while [ ! -e f ]; do sleep 0.05; done; sleep 0.3';" },
    { kind: 'fixed-sleep', file: FR, line: "export const s3_4559 = 'kill $P; /bin/sleep 1 && echo x';" },
    { kind: 'js-sleep', file: FR, line: 'export const w1_4559 = async (): Promise<void> => { await new Promise((r) => setTimeout(r, 100)); };' },
    { kind: 'js-sleep', file: FR, line: "export const w2_4559 = 'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200)';" },
    { kind: 'js-sleep', file: FR, line: "export const w3_4559 = (): unknown => require('node:child_process').spawnSync('/bin/sleep', ['1']);" },
    { kind: 'clock-deadline', file: FR, line: "export const d1_4559 = 'lock_child_wait g a $(( $(date +%s) + 1 )) $$';" },
    { kind: 'clock-deadline', file: FR, line: 'export const d2_4559 = (d: number): string => `lock_handoff_wait g a $(( $(date +%s) + ${d} ))`;' },
    { kind: 'clock-deadline', file: FR, line: "export const d3_4559 = 'deadline=$(( $(lock_now_ms) + 600000 ))';" },
    { kind: 'clock-deadline', file: FR, line: "export const d4_4559 = 'end=$(( $(lock_now_sec) + 5 ))';" },
    { kind: 'scene-budget', file: FR, line: "export const b1_4559 = 'HANDOFF_SETTLE_SEC=5; run_lock_abort_settle $C a';" },
    { kind: 'scene-budget', file: FR, line: "export const b2_4559 = 'KILL_GRACE_SEC=1; rga_handoff_fail signal $P';" },
    { kind: 'scene-budget', file: FR, line: "export const b3_4559 = 'lock_wait_head \"$R/q\" 2 || :';" },
    // a clock redefined in another string frees no other scene
    { kind: 'scene-budget', file: FR, line: "export const b4_4559 = ['lock_now_sec() { echo 1; }', 'LOCK_KILL_WAIT_SEC=2; lock_drain_group 1 0'];" },
    // r3 N1: a clock redefined that the knob does not read frees nothing (the review's two forms)
    { kind: 'scene-budget', file: FR, line: "export const b5_4559 = 'date() { echo 1; }; lock_wait_head \"$R/q\" 2 || :';" },
    { kind: 'scene-budget', file: FR, line: "export const b6_4559 = 'lock_now_ms() { echo 1; }; HANDOFF_SETTLE_SEC=5; run_lock_abort_settle $C a';" },
    { kind: 'clock-deadline', file: FR, line: "export const d5_4559 = 'lock_now_sec() { echo 1; }; end=$(( $(lock_now_ms) + 5000 ))';" },
    // r3 N4: the knob quoted, and through a test's env
    { kind: 'scene-budget', file: FR, line: "export const b7_4559 = 'KILL_GRACE_SEC=\"1\"; lock_drain_group 1 0';" },
    { kind: 'scene-budget', file: FR, line: "export const b8_4559 = \"LOCK_KILL_WAIT_SEC='2'; lock_drain_group 1 0\";" },
    { kind: 'scene-budget', file: FR, line: "export const b9_4559 = { CM_VERIFY_TEST_KILL_GRACE_SEC: '1' };" },
    { kind: 'scene-budget', file: FR, line: "export const b10_4559 = { 'CM_VERIFY_TEST_KILL_WAIT_SEC': 2 };" },
    { kind: 'wait-discarded', file: FR, line: 'export const u1_4559 = async (): Promise<void> => { await until(() => true, 1000); };' },
    { kind: 'wait-discarded', file: FR, line: 'export const u2_4559 = async (b: unknown): Promise<void> => { await untilOr(b, () => true, 5000); };' },
    { kind: 'fixed-hold', file: FR, line: 'export const o1_4559 = { holdMs: 1500, timeoutMs: 2000 };' },
  ];
  for (const a of ADDED) {
    it(`control: a copy with ${a.kind} added (${a.line.replace(/\n/g, ' ').slice(0, 56)}…) is red, once`, () => {
      const dir = copyDir();
      const before = fs.readFileSync(path.join(dir, a.file), 'utf8').split('\n').length;
      fs.appendFileSync(path.join(dir, a.file), `\n${a.line}\n`);
      const { refused, stale } = judge(scan(dir));
      const at = a.at ?? a.line.split('\n').findIndex((l) => !l.startsWith('import ') || a.kind === 'os-hostname');
      expect(refused).toEqual([expect.stringMatching(new RegExp(`^${a.file.replace(/\./g, '\\.')}:${before + 1 + at} ${a.kind}: `))]);
      expect(stale).toEqual([]);
    });
  }

  it('control (r2): the allowed forms of time are not hits — a poll, a kept process, a far deadline or budget, a zero budget, a scene with its own clock, a hold held until stopped', () => {
    const dir = copyDir();
    const ok = [
      "export const k1_4559 = 'while [ ! -e f ] && [ $i -lt 9 ]; do sleep 0.05; i=$((i+1)); done';",
      "export const k2_4559 = 'sleep 30 & S=$!; set -m; sleep 300 >/dev/null 2>&1 & echo x';",
      "export const k3_4559 = 'lock_child_wait g a $(( $(date +%s) + 3600 )) $$; x=$(( $(lock_now_ms) + 3600000 ))';",
      "export const k4_4559 = 'HANDOFF_SETTLE_SEC=3600; lock_wait_head q 0; PRODUCT_LOCK_GUARD_BUDGET_SEC=0';",
      "export const k5_4559 = 'lock_now_sec() { echo 1; }; KILL_GRACE_SEC=2; end=$(( $(lock_now_sec) + 5 ))';",
      "export const k12_4559 = 'lock_now_ms() { echo 1; }; lock_wait_head q 2; date() { echo 1; }; HANDOFF_SETTLE_SEC=5';",
      "export const k13_4559 = { CM_VERIFY_TEST_KILL_GRACE_SEC: '0', CM_VERIFY_TEST_KILL_WAIT_SEC: '3600' };",
      "const CLK_4559 = 'date() { echo 1; }';",
      'export const k6_4559 = `${CLK_4559} lock_child_wait g a $(( $(date +%s) + 1 )) $$; LOCK_KILL_WAIT_SEC=2`;',
      'export const k7_4559 = { holdMs: 60_000 };',
      'export const k8_4559 = async (x: () => boolean): Promise<void> => { for (;;) { if (x()) break; await new Promise((r) => setTimeout(r, 50)); } };',
      'export const k9_4559 = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));',
      'export const k10_4559 = async (): Promise<boolean> => { const ok = await until(() => true, 1000); return ok; };',
      "export const k11_4559 = (): unknown => require('node:child_process').spawn('sleep', ['30'], { detached: true });",
    ];
    fs.appendFileSync(path.join(dir, FR), `\n${ok.join('\n')}\n`);
    expect(judge(scan(dir))).toEqual({ refused: [], stale: [] });
  });

  it('control: the same forms in comments are not hits', () => {
    const dir = copyDir();
    const commented = ADDED.map((a) => `// ${a.line.replace(/\n/g, ' ')}\n/* ${a.line} */`).join('\n');
    fs.appendFileSync(path.join(dir, FR), `\n${commented}\n`);
    expect(judge(scan(dir))).toEqual({ refused: [], stale: [] });
  });

  it('control: an allowed line added a second time in the same file is red (counted per key, review r1 (2))', () => {
    const dir = copyDir();
    const f = path.join(dir, 'release-as-head-self-4559.test.ts');
    fs.appendFileSync(f, '\nconst HOST = os.hostname();\n');
    expect(judge(scan(dir)).refused).toEqual([expect.stringMatching(/^release-as-head-self-4559\.test\.ts:\d+ os-hostname: const HOST = os\.hostname\(\);$/)]);
  });

  it('the uid flags are read from the imported module: lock-harness-root-4559 imports isRoot from lock-4288-harness', () => {
    expect(uidExportsOf(path.join(REPO, DIR, 'lock-4288-harness.ts'))).toEqual(['isRoot']);
    const f = 'lock-harness-root-4559.test.ts';
    expect(uidFlagsImported(path.join(REPO, DIR), f, fs.readFileSync(path.join(REPO, DIR, f), 'utf8'))).toEqual([{ local: 'isRoot', from: 'lock-4288-harness.ts', name: 'isRoot' }]);
  });

  it('control: an allowed line added a second time elsewhere is red (the list is per line, not per kind)', () => {
    const dir = copyDir();
    fs.appendFileSync(path.join(dir, 'lock-bash-fault-rows-4559.ts'), '\nexport const HOST2 = os.hostname();\n');
    expect(judge(scan(dir)).refused).toEqual([expect.stringMatching(/^lock-bash-fault-rows-4559\.ts:\d+ os-hostname: /)]);
  });

  it('control (#4559 PR-3c-3): an R1 form in a G1 scene (the guard reads the new scenes) is red, there', () => {
    const dir = copyDir();
    const f = path.join(dir, FR);
    const before = fs.readFileSync(f, 'utf8');
    const scene = 'fault_on; lock_child_wait "$G" "$A" $(( $(date +%s) + 3600 )) ${DEAD}; ${RC}';
    expect(before.split(scene).length - 1).toBe(1);
    fs.writeFileSync(f, before.replace(scene, `sleep 1; ${scene}`));
    const line = before.slice(0, before.indexOf(scene)).split('\n').length;
    expect(judge(scan(dir))).toEqual({ refused: [expect.stringMatching(new RegExp(`^${FR.replace(/\./g, '\\.')}:${line} fixed-sleep: `))], stale: [] });
  });

  it('control: a copy where an allowed hit is gone reports the entry as stale', () => {
    const dir = copyDir();
    // #4559 PR-3c-2: the uid line of machine-lock-generation-4559 is no longer allowed (root is red there): another allowed hit
    const f = path.join(dir, 'lock-harness-root-4559.test.ts');
    const before = fs.readFileSync(f, 'utf8');
    fs.writeFileSync(f, before.replace('if (isRoot) skippedRows += eaccesRows.length;', 'skippedRows += 0;'));
    expect(fs.readFileSync(f, 'utf8')).not.toBe(before);
    expect(judge(scan(dir)).stale).toEqual([expect.stringContaining('lock-harness-root-4559.test.ts getuid')]);
  });
});
