#!/usr/bin/env node
/**
 * `node scripts/orchestrate/run-preflight.mjs --wt <worktree id> --worktree <path> --run-dir <dir>
 *  --issues <range> --issue <N> --head <40 digits|none> --log <file to be written|none>
 *  --contract <path|none> --task <id|none> [--override base=<reason>] [--json]`
 * — the check to run right before a self check or a verification (Issue #5001): does the branch hold the
 * develop the remote has now, and are the names and places that were given the ones that are there.
 *
 *   base      HEAD of the worktree holds the develop `git ls-remote` answers with (never the ref fetched last)
 *   path      `commandmate ls` has --worktree for --wt, and it is the top of a git worktree
 *   head      --head is HEAD of the worktree
 *   run-dir   the folder is there
 *   record    --issue is in --issues, the record file can be looked at, and --log can still be made
 *   contract  the file is in the worktree, and is the one of the task
 *   task      the task is of --wt
 *
 * All seven are read and shown, whatever the others say. What cannot be read is `unreadable`, never `ok`.
 * `none` is `not-checked`, and so is what lies in the worktree when `path` could not settle on one.
 * --contract, and the contract path of the task, are read from the worktree; every other relative place from
 * where it is run.
 *
 * It is meant for `run-preflight.mjs … && <the run>`, without a pipe between them. It only reads: git,
 * `commandmate ls --json` and `commandmate task show --json`, each with a time limit. It does not fetch,
 * writes no file, starts nothing and sends nothing. No other tool calls it.
 *
 * What it cannot see: a develop that moves after it was read, a name that is there but is another one than
 * was meant and that nothing here can be held against, and uncommitted changes.
 *
 * Exit: 0 everything agrees, or `base` alone is overridden · 63 something disagrees · 61 something cannot be
 * read (also when something disagrees) · 2 usage, nothing was read · 1 unexpected.
 */
import { spawnSync as nodeSpawnSync } from 'node:child_process';
import nodeFs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { runLogPath } from './run-log.mjs';

export const EXIT_USAGE = 2;
export const EXIT_UNREADABLE = 61;
export const EXIT_MISMATCH = 63;

const GIT_CAP_MS = 10_000;
const LS_REMOTE_CAP_MS = 30_000;
const COMMANDMATE_CAP_MS = 15_000;
const MAX_BUFFER = 32 * 1024 * 1024;
const DETAIL_CHARS = 300;

/**
 * What a child is not given: with one of these git answers for another repository than the one `-C` names, or
 * for another remote or another history than that repository has.
 */
const DROPPED_VARIABLES = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
  'GIT_GRAFT_FILE',
  'GIT_SHALLOW_FILE',
];
/** What a child is given: no question at the terminal, nothing fetched on the way, no replaced commit. */
const GIVEN_VARIABLES = { GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1' };
/** For what is read off the history: with a commit-graph git answers without reading the commits, even for one that is gone. */
const WHOLE_HISTORY = ['-c', 'core.commitGraph=false'];

const NONE = 'none';
const VALUE_KEYS = ['wt', 'worktree', 'run-dir', 'issues', 'issue', 'head', 'log', 'contract', 'task'];
const NONE_KEYS = ['head', 'log', 'contract', 'task'];

/** `found` when nothing is there, and when something else than a folder or a file is. */
const ABSENT = 'missing';
const NOT_A_DIRECTORY = 'not a directory';
const NOT_A_FILE = 'not a file';
/** `given` of the `base` row while HEAD has not been read. */
const UNREAD_HEAD = 'HEAD';

const FULL_SHA = /^[0-9a-f]{40}$/;
const REMOTE_DEVELOP = /^([0-9a-f]{40})\trefs\/heads\/develop\n?$/;
const ISSUE = /^[1-9]\d*$/;
/** What could move the cursor or start a line of its own where the output is read. */
const CONTROLS = /[\p{Cc}\u2028\u2029]/gu;
/** What a reason must not hold: those, and what is not seen or turns the direction of the text. */
const HIDDEN = /[\p{Cc}\p{Cf}\u2028\u2029]/u;
/** What a reason needs one of. */
const VISIBLE = /[^\s\p{Default_Ignorable_Code_Point}]/u;
const NEXT_STEP = '始めない。対応は docs/orchestrate/exit-codes.md の run-preflight の節';

const USAGE = `usage: run-preflight.mjs --wt <worktree id> --worktree <path> --run-dir <dir> --issues <range> --issue <N>
         --head <40 digits|none> --log <file to be written|none> --contract <path|none> --task <id|none>
         [--override base=<reason>] [--json]`;

/** @typedef {{ wt: string, worktree: string, runDir: string, issues: string, issue: number, head: string, log: string,
 *   contract: string, task: string, override: string | null, json: boolean }} Options */
/** @typedef {{ spawnSync: Function, cwd: string, env: Record<string, string | undefined>, fs: typeof nodeFs, worktree: string }} Io */
/** @typedef {'ok' | 'mismatch' | 'unreadable' | 'not-checked'} Answer */
/** @typedef {{ answer: Answer, given: string, found: string | null, reason: string | null }} Reading */
/** @typedef {{ given?: string, found: string, why: string }} Problem */
/** @typedef {Reading & { name: string, kind: string | null, override: string | null, used: boolean }} Row */

/** Text from outside on one line of the output. Each character is replaced on its own, so a path keeps its spaces. */
const oneLine = (value) => String(value).replace(CONTROLS, ' ');
const brief = (value) => {
  const text = oneLine(value).trim();
  return text.length > DETAIL_CHARS ? `${text.slice(0, DETAIL_CHARS)}…` : text;
};
const messageOf = (err) => (err instanceof Error ? err.message : String(err));
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isText = (value) => typeof value === 'string' && value !== '';

// ---------------------------------------------------------------------------
// The arguments
// ---------------------------------------------------------------------------

/**
 * Nothing outside is read here.
 * @param {string[]} argv
 * @returns {{ options: Options } | { error: string }}
 */
export function parseArgs(argv) {
  /** @type {Map<string, string>} */
  const values = new Map();
  /** @type {string | null} */
  let override = null;
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') {
      json = true;
      continue;
    }
    const key = arg.startsWith('--') ? arg.slice(2) : '';
    if (key !== 'override' && !VALUE_KEYS.includes(key)) return { error: `unknown argument ${arg}` };
    const value = argv[++i];
    if (value === undefined || value.trim() === '' || value.startsWith('-')) return { error: `${arg} needs a value` };
    if (key === 'override') {
      if (override !== null) return { error: '--override is given twice' };
      const equals = value.indexOf('=');
      const name = equals < 0 ? value : value.slice(0, equals);
      const reason = equals < 0 ? '' : value.slice(equals + 1);
      if (name !== 'base') return { error: `--override is for base alone (${name})` };
      if (HIDDEN.test(reason)) return { error: '--override base: the reason must be one line without control or invisible characters' };
      if (!VISIBLE.test(reason)) return { error: '--override base needs a reason that can be seen' };
      override = reason.trim();
      continue;
    }
    if (values.has(key)) return { error: `${arg} is given twice` };
    if (value === NONE && !NONE_KEYS.includes(key)) return { error: `${arg} cannot be none` };
    values.set(key, value);
  }
  const absent = VALUE_KEYS.filter((key) => !values.has(key));
  if (absent.length > 0) {
    return { error: `missing ${absent.map((key) => `--${key}`).join(', ')} (${NONE_KEYS.map((key) => `--${key}`).join(', ')} may be none)` };
  }
  const of = (key) => /** @type {string} */ (values.get(key));
  if (!ISSUE.test(of('issue')) || !Number.isSafeInteger(Number(of('issue')))) {
    return { error: `--issue must be one Issue number (${of('issue')})` };
  }
  try {
    runLogPath(of('run-dir'), of('issues'));
  } catch (err) {
    return { error: messageOf(err) };
  }
  if (of('head') !== NONE && !FULL_SHA.test(of('head'))) {
    return { error: `--head must be the full 40 digits of the commit, or none (${of('head')})` };
  }
  return {
    options: {
      wt: of('wt'),
      worktree: of('worktree'),
      runDir: of('run-dir'),
      issues: of('issues'),
      issue: Number(of('issue')),
      head: of('head'),
      log: of('log'),
      contract: of('contract'),
      task: of('task'),
      override,
      json,
    },
  };
}

/** `a-b` with a <= b is a range; a longer chain, or one that goes down, is the numbers it lists. */
function holdsIssue(issues, issue) {
  return issues.split(',').some((part) => {
    const numbers = part.split('-').map(Number);
    if (numbers.length === 2 && numbers[0] <= numbers[1]) return numbers[0] <= issue && issue <= numbers[1];
    return numbers.includes(issue);
  });
}

// ---------------------------------------------------------------------------
// What is outside: a child, a place
// ---------------------------------------------------------------------------

/** @param {Io} io */
function childEnv(io) {
  const env = { ...io.env, ...GIVEN_VARIABLES };
  for (const name of DROPPED_VARIABLES) delete env[name];
  return env;
}

/**
 * One child that only reads. A child that did not end by itself has no status, and is never given one.
 * @param {Io} io
 * @param {{ cmd: string, args: string[], shown: string, capMs: number, input?: string }} call
 * @returns {{ status: number, stdout: string, exit: string } | { failed: string }}
 */
function child(io, { cmd, args, shown, capMs, input }) {
  let result;
  try {
    result = io.spawnSync(cmd, args, {
      cwd: io.cwd,
      env: childEnv(io),
      timeout: capMs,
      killSignal: 'SIGKILL',
      encoding: 'utf8',
      maxBuffer: MAX_BUFFER,
      stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      ...(input === undefined ? {} : { input }),
    });
  } catch (err) {
    return { failed: `${shown}: ${brief(messageOf(err))}` };
  }
  if (result?.error) {
    const code = result.error.code ?? messageOf(result.error);
    return { failed: `${shown}: ${code === 'ETIMEDOUT' ? `時間切れ（${capMs / 1000} 秒）` : brief(code)}` };
  }
  if (result?.signal) return { failed: `${shown}: ${brief(result.signal)} で終わった` };
  if (!Number.isInteger(result?.status)) return { failed: `${shown}: 番号が無い` };
  if (typeof result.stdout !== 'string') return { failed: `${shown}: 答えが無い` };
  return { status: result.status, stdout: result.stdout, exit: `${shown}: exit ${result.status} ${brief(result.stderr ?? '')}`.trim() };
}

/**
 * @param {Io} io
 * @param {string[]} args
 * @param {{ capMs?: number, input?: string, flags?: string[] }} [options]
 */
const git = (io, args, { capMs = GIT_CAP_MS, input, flags = [] } = {}) =>
  child(io, { cmd: 'git', args: ['-C', io.worktree, ...flags, ...args], shown: `git ${args.slice(0, 2).join(' ')}`, capMs, input });

/**
 * The stdout of a child that ended 0.
 * @returns {{ text: string } | { failed: string }}
 */
function textOf(result) {
  if ('failed' in result) return result;
  return result.status === 0 ? { text: result.stdout } : { failed: result.exit };
}

/**
 * The JSON a `commandmate` command prints.
 * @param {Io} io
 * @param {string[]} args
 * @returns {{ value: any } | { failed: string }}
 */
function commandmate(io, args) {
  const shown = `commandmate ${args.filter((arg) => arg !== '--json').map(oneLine).join(' ')}`;
  const answer = textOf(child(io, { cmd: 'commandmate', args, shown, capMs: COMMANDMATE_CAP_MS }));
  if ('failed' in answer) return answer;
  try {
    return { value: JSON.parse(answer.text) };
  } catch {
    return { failed: `${shown}: 答えが JSON でない` };
  }
}

/**
 * One look at a place. Only ENOENT and ENOTDIR say that nothing is there; every other error says nothing.
 * @template T
 * @param {() => T} read
 * @param {string} at
 * @returns {{ value: T } | { absent: true } | { failed: string }}
 */
function look(read, at) {
  try {
    return { value: read() };
  } catch (err) {
    const code = /** @type {any} */ (err)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { absent: true };
    return { failed: `${oneLine(at)} を調べられない（${brief(code ?? messageOf(err))}）` };
  }
}

/** The real path, with the letters as the disk has them. */
const realOf = (io, at) => look(() => io.fs.realpathSync.native(at), at);

/**
 * What a row answers from what was found. What could not be read is stronger than what disagrees, and `ok`
 * needs the value that agreed: a reading that ends with nothing in its hands is an error, not an `ok`.
 * @param {string} given
 * @param {{ unread: string[], problems: Problem[], agreed: string | null }} seen
 * @returns {Reading}
 */
function settle(given, { unread, problems, agreed }) {
  if (unread.length > 0) {
    return { answer: 'unreadable', given, found: null, reason: [...unread, ...problems.map(({ why }) => why)].join('、') };
  }
  if (problems.length > 0) {
    const [first] = problems;
    return { answer: 'mismatch', given: first.given ?? given, found: first.found, reason: problems.map(({ why }) => why).join('、') };
  }
  if (agreed === null) throw new Error(`no answer for ${given}`);
  return { answer: 'ok', given, found: agreed, reason: null };
}

/** @returns {Reading} */
const notChecked = (given, reason) => ({ answer: 'not-checked', given, found: null, reason });
const givenNone = () => notChecked(NONE, 'none を渡した');
const noPlace = (given) => notChecked(given, 'path が決まらないので、作業木の中を見ていない');

// ---------------------------------------------------------------------------
// The readings
// ---------------------------------------------------------------------------

/**
 * The place `commandmate ls` has for the id; null when it does not have the id.
 * @param {Io} io
 * @param {string} wt
 * @returns {{ listed: string | null } | { failed: string }}
 */
function readListed(io, wt) {
  const answer = commandmate(io, ['ls', '--json']);
  if ('failed' in answer) return answer;
  const rows = Array.isArray(answer.value) ? answer.value : answer.value?.worktrees;
  if (!Array.isArray(rows)) return { failed: 'commandmate ls: 答えが一覧でない' };
  const row = rows.find((entry) => entry?.id === wt);
  if (row === undefined) return { listed: null };
  if (!isText(row.path) || !path.isAbsolute(row.path)) return { failed: `commandmate ls: ${oneLine(wt)} の path が絶対の道でない` };
  return { listed: row.path };
}

/**
 * The `path` row, and the real path of the worktree when git can be asked there (else null).
 * @param {Io} io
 * @param {string} wt
 * @returns {{ reading: Reading, root: string | null }}
 */
function readPlace(io, wt) {
  const at = io.worktree;
  /** @type {string[]} */
  const unread = [];
  /** @type {Problem[]} */
  const problems = [];
  /** @type {string | null} */
  let root = null;

  const real = realOf(io, at);
  const kind = 'value' in real ? look(() => io.fs.statSync(real.value).isDirectory(), at) : real;
  if ('failed' in kind) unread.push(kind.failed);
  else if ('absent' in kind) problems.push({ found: ABSENT, why: 'フォルダーが無い。--worktree の道を直す' });
  else if (!kind.value) problems.push({ found: NOT_A_DIRECTORY, why: 'フォルダーでない。--worktree の道を直す' });
  else {
    const top = textOf(git(io, ['rev-parse', '--show-toplevel']));
    const topPath = 'text' in top ? top.text.replace(/\n$/, '') : '';
    const topReal = 'text' in top ? realOf(io, topPath) : top;
    if ('failed' in topReal) unread.push(topReal.failed);
    else if ('absent' in topReal) unread.push('git rev-parse --show-toplevel: 答えの道が無い');
    else if ('value' in real && topReal.value === real.value) root = real.value;
    else problems.push({ found: topPath, why: `git の一番上でない（一番上は ${oneLine(topPath)}）。--worktree をそこにする` });
  }

  const list = readListed(io, wt);
  /** @type {string | null} */
  let agreed = null;
  if ('failed' in list) unread.push(list.failed);
  else if (list.listed === null) {
    problems.push({
      found: ABSENT,
      why: `一覧に ${oneLine(wt)} が無い。一覧の遅れ（\`commandmate sync\`）か、別のサーバーを読んでいる（\`CM_PORT\`）`,
    });
  } else {
    const { listed } = list;
    const other = { found: listed, why: `一覧の ${oneLine(wt)} の道は ${oneLine(listed)}。--wt か --worktree を直す` };
    const listedReal = realOf(io, listed);
    if ('failed' in listedReal) unread.push(listedReal.failed);
    else if ('value' in real) {
      if ('value' in listedReal && listedReal.value === real.value) agreed = listed;
      else problems.push(other);
    } else if (listed !== at) problems.push(other);
  }
  return { reading: settle(at, { unread, problems, agreed: root === null ? null : agreed }), root };
}

/**
 * @param {Io} io
 * @returns {{ sha: string } | { failed: string }}
 */
function readHead(io) {
  const answer = textOf(git(io, ['rev-parse', 'HEAD']));
  if ('failed' in answer) return answer;
  const sha = answer.text.trim();
  return FULL_SHA.test(sha) ? { sha } : { failed: `git rev-parse HEAD: 答えが 40 桁でない（${brief(sha)}）` };
}

/**
 * The develop of the remote now, asked of the remote itself.
 * @param {Io} io
 * @returns {{ sha: string } | { failed: string }}
 */
function readRemote(io) {
  const answer = textOf(git(io, ['ls-remote', '--exit-code', 'origin', 'refs/heads/develop'], { capMs: LS_REMOTE_CAP_MS }));
  if ('failed' in answer) return answer;
  const match = REMOTE_DEVELOP.exec(answer.text);
  return match ? { sha: match[1] } : { failed: `git ls-remote: 答えが develop の 1 行でない（${brief(answer.text) || '空'}）` };
}

/**
 * Whether `ancestor` is in the history of `of`. Any status but 0 and 1 is a failure.
 * @param {Io} io
 * @returns {{ held: boolean } | { failed: string }}
 */
function isAncestor(io, ancestor, of) {
  const result = git(io, ['merge-base', '--is-ancestor', ancestor, of], { flags: WHOLE_HISTORY });
  if ('failed' in result) return result;
  if (result.status !== 0 && result.status !== 1) return { failed: result.exit };
  return { held: result.status === 0 };
}

/**
 * How the branch stands to the remote's develop. `head` is the commit that was read and is shown: HEAD may
 * have moved since.
 * @param {Io} io
 * @param {string} head
 * @param {string} develop
 * @returns {{ kind: 'contains' | 'behind' | 'diverged' | 'not-contained' } | { failed: string }}
 */
function compareWithDevelop(io, head, develop) {
  const object = textOf(git(io, ['cat-file', '--batch-check'], { input: `${develop}\n` }));
  if ('failed' in object) return object;
  // By the words alone: the status is 0 for a commit that is not here too.
  const here = new RegExp(`^${develop} commit \\d+\\n$`).test(object.text);
  if (!here && object.text !== `${develop} missing\n`) return { failed: `git cat-file: 知らない答え（${brief(object.text) || '空'}）` };

  if (here) {
    const contains = isAncestor(io, develop, head);
    if ('failed' in contains) return contains;
    if (contains.held) return { kind: 'contains' };
  }

  // Where the history was cut, "not in it" cannot be said.
  const shallow = textOf(git(io, ['rev-parse', '--is-shallow-repository']));
  if ('failed' in shallow) return shallow;
  if (shallow.text.trim() === 'true') return { failed: '浅い clone で、履歴が途中で切れている（`git fetch --unshallow`）' };
  if (shallow.text.trim() !== 'false') return { failed: `git rev-parse --is-shallow-repository: 知らない答え（${brief(shallow.text) || '空'}）` };

  if (here) {
    const behind = isAncestor(io, head, develop);
    if ('failed' in behind) return behind;
    return { kind: behind.held ? 'behind' : 'diverged' };
  }
  // The commit is not here. The branch does not hold it only if the history can be read to its end.
  const count = textOf(git(io, ['rev-list', '--count', head], { flags: WHOLE_HISTORY }));
  if ('failed' in count) return count;
  return /^\d+\n?$/.test(count.text) ? { kind: 'not-contained' } : { failed: `git rev-list: 知らない答え（${brief(count.text) || '空'}）` };
}

const TAKE_IN = '作業木で `git fetch origin develop` をして取り込む。取り込むと HEAD が変わるので、次は `--head` も新しくする';
const BASE_ADVICE = {
  behind: `develop が先に進んでいる（枝に自分のコミットは無い）。${TAKE_IN}`,
  diverged: `develop と枝が分かれている。${TAKE_IN}`,
  'not-contained': `今の develop が手元に無い。先に${TAKE_IN}。分かれているかはまだ言えない`,
};

/**
 * The `base` row. `passable` says whether an override may let it pass: only a branch that does not hold
 * develop, and a remote that cannot be read.
 * @param {Io} io
 * @param {{ sha: string } | { failed: string }} head
 * @returns {{ reading: Reading, kind: string | null, develop: string | null, passable: boolean }}
 */
function readBase(io, head) {
  const remote = readRemote(io);
  const develop = 'sha' in remote ? remote.sha : null;
  const given = 'sha' in head ? head.sha : UNREAD_HEAD;
  const unreadable = (unread, passable) => ({
    reading: settle(given, { unread, problems: [], agreed: null }),
    kind: null,
    develop,
    passable,
  });
  if ('failed' in head) return unreadable([head.failed, ...('failed' in remote ? [remote.failed] : [])], false);
  if ('failed' in remote) return unreadable([remote.failed], true);

  const compared = compareWithDevelop(io, head.sha, remote.sha);
  if ('failed' in compared) return unreadable([compared.failed], false);
  const { kind } = compared;
  if (kind === 'contains') {
    return { reading: settle(given, { unread: [], problems: [], agreed: remote.sha }), kind, develop, passable: false };
  }
  const problems = [{ found: remote.sha, why: BASE_ADVICE[kind] }];
  return { reading: settle(given, { unread: [], problems, agreed: null }), kind, develop, passable: true };
}

/**
 * @param {string} given
 * @param {{ sha: string } | { failed: string }} head
 */
function judgeHead(given, head) {
  if ('failed' in head) return settle(given, { unread: [head.failed], problems: [], agreed: null });
  if (head.sha === given) return settle(given, { unread: [], problems: [], agreed: head.sha });
  const why = '作業木の HEAD と違う。--head を直すか、作業木を確かめる';
  return settle(given, { unread: [], problems: [{ found: head.sha, why }], agreed: null });
}

/** What is wrong with a folder that has to be there. */
function folderProblem(io, at, words, advice) {
  const folder = look(() => io.fs.statSync(at).isDirectory(), at);
  if ('failed' in folder) return { unread: [folder.failed], problems: [] };
  if ('absent' in folder) return { unread: [], problems: [{ found: ABSENT, why: `${words}が無い。${advice}` }] };
  return { unread: [], problems: folder.value ? [] : [{ found: NOT_A_DIRECTORY, why: `${words}がフォルダーでない。${advice}` }] };
}

/** @param {Io} io */
function readRunDir(io, runDir) {
  return settle(runDir, { ...folderProblem(io, runDir, '記録のフォルダー', '--run-dir を直す'), agreed: runDir });
}

/**
 * The `record` row. `fresh` says that the record file is not there: before the first record that is usual, and
 * is for people only.
 * @param {Io} io
 * @param {{ runDir: string, issues: string, issue: number, log: string | null }} asked
 * @returns {{ reading: Reading, fresh: boolean }}
 */
function readRecord(io, { runDir, issues, issue, log }) {
  /** @type {string[]} */
  const unread = [];
  /** @type {Problem[]} */
  const problems = [];
  if (!holdsIssue(issues, issue)) {
    problems.push({ given: String(issue), found: issues, why: `範囲 ${issues} に #${issue} が無い。--issues か --issue を直す` });
  }
  const file = runLogPath(runDir, issues);
  const record = look(() => io.fs.statSync(file).isFile(), file);
  if ('failed' in record) unread.push(record.failed);
  else if ('value' in record && !record.value) {
    problems.push({ given: file, found: NOT_A_FILE, why: `記録のファイル ${oneLine(path.basename(file))} の名の所に、ファイルでない物が在る` });
  }
  const fresh = 'absent' in record;
  if (log !== null) {
    // The link itself: one that leads nowhere is there too, and the log cannot be made over it.
    const there = look(() => io.fs.lstatSync(log), log);
    if ('failed' in there) unread.push(there.failed);
    else if ('value' in there) problems.push({ given: log, found: log, why: 'ログが既に在る。新しい名を渡す' });
    else {
      const parent = folderProblem(io, path.dirname(log), 'ログを置く所', '先に作るか、--log を直す');
      unread.push(...parent.unread);
      problems.push(...parent.problems.map((problem) => ({ given: log, ...problem })));
    }
  }
  if (log === null && unread.length === 0 && problems.length === 0) return { reading: givenNone(), fresh };
  return { reading: settle(log ?? NONE, { unread, problems, agreed: ABSENT }), fresh };
}

/** @typedef {{ id: string, worktreeId: string, contractPath: string | null }} Task */

/**
 * @param {Io} io
 * @param {string} id
 * @returns {{ task: Task } | { failed: string }}
 */
function readTask(io, id) {
  const answer = commandmate(io, ['task', 'show', id, '--json']);
  if ('failed' in answer) return answer;
  const task = answer.value?.task;
  if (!isObject(task) || !isText(task.id) || !isText(task.worktreeId)) return { failed: 'commandmate task show: 答えの形が違う' };
  if (task.id !== id) return { failed: `commandmate task show: 別の task を答えた（${brief(task.id)}）` };
  return { task: { id: task.id, worktreeId: task.worktreeId, contractPath: isText(task.contractPath) ? task.contractPath : null } };
}

/**
 * @param {string} wt
 * @param {{ task: Task } | { failed: string }} read
 */
function judgeTask(wt, read) {
  if ('failed' in read) return settle(wt, { unread: [read.failed], problems: [], agreed: null });
  const { worktreeId } = read.task;
  if (worktreeId === wt) return settle(wt, { unread: [], problems: [], agreed: worktreeId });
  const why = 'task の作業木が違う。--task か --wt を直す';
  return settle(wt, { unread: [], problems: [{ found: worktreeId, why }], agreed: null });
}

/**
 * @param {Io} io
 * @param {string} root the real path of the worktree
 * @param {string} contract absolute
 * @param {{ task: Task } | { failed: string } | null} read null when no task was given
 */
function readContract(io, root, contract, read) {
  /** @type {string[]} */
  const unread = [];
  /** @type {Problem[]} */
  const problems = [];
  const real = realOf(io, contract);
  if ('failed' in real) unread.push(real.failed);
  else if ('absent' in real) problems.push({ found: ABSENT, why: '契約のファイルが無い（相対の道は作業木から）。--contract を直す' });
  else if (real.value !== root && !real.value.startsWith(root + path.sep)) {
    problems.push({ found: real.value, why: `作業木の外に在る（${oneLine(real.value)}）。作業木の中の契約か none を渡す` });
  } else {
    const file = look(() => {
      if (!io.fs.statSync(real.value).isFile()) return false;
      io.fs.accessSync(real.value, nodeFs.constants.R_OK);
      return true;
    }, contract);
    if ('failed' in file) unread.push(file.failed);
    else if ('absent' in file) problems.push({ found: ABSENT, why: '契約のファイルが無い' });
    else if (!file.value) problems.push({ found: NOT_A_FILE, why: 'ファイルでない。--contract を直す' });
  }

  if (read !== null && 'failed' in read) unread.push('task を読めないので、task の契約と照らせない');
  else if (read !== null && read.task.contractPath === null) unread.push('task に契約の道が無いので、照らせない');
  else if (read !== null && 'value' in real) {
    const own = path.resolve(io.worktree, /** @type {string} */ (read.task.contractPath));
    const ownReal = realOf(io, own);
    if ('failed' in ownReal) unread.push(ownReal.failed);
    else if ('absent' in ownReal || ownReal.value !== real.value) {
      problems.push({ found: own, why: `task の契約は ${oneLine(own)}。--contract か --task を直す` });
    }
  }
  return settle(contract, { unread, problems, agreed: 'value' in real ? real.value : null });
}

// ---------------------------------------------------------------------------
// The judgement and the output
// ---------------------------------------------------------------------------

/**
 * @param {string} name
 * @param {Reading} reading
 * @returns {Row}
 */
const rowOf = (name, { answer, given, found, reason }, { kind = null, override = null, used = false } = {}) => ({
  name,
  answer,
  kind,
  given,
  found,
  reason,
  override,
  used,
});

/** 61 before 63: what could not be read may disagree as well. */
function exitOf(rows) {
  const left = rows.filter((row) => !row.used).map((row) => row.answer);
  if (left.includes('unreadable')) return EXIT_UNREADABLE;
  if (left.includes('mismatch')) return EXIT_MISMATCH;
  if (!left.every((answer) => answer === 'ok' || answer === 'not-checked')) throw new Error('a row without an answer');
  return 0;
}

/** The line of one row for people. */
function lineOf({ name, answer, kind, given, found, reason, override, used }, note) {
  const parts = [`${name}: ${answer}${kind === null ? '' : ` (${kind})`}`];
  // No argument gives `base` its value, so its two are called what they are.
  if (name !== 'base') parts.push(`渡した値 ${oneLine(given)}`);
  else parts.push(given === UNREAD_HEAD ? '枝の HEAD は読めていない' : `枝の HEAD ${oneLine(given)}`);
  // A log that is not there yet is what is wanted: "missing" would read as an error.
  if (name === 'record' && answer === 'ok') parts.push('まだ無い（これから書く）');
  else if (found !== null) parts.push(`${name === 'base' ? 'リモートの develop' : '在る値'} ${oneLine(found)}`);
  if (reason !== null) parts.push(oneLine(reason));
  if (note !== null) parts.push(oneLine(note));
  if (override !== null) {
    if (used) parts.push(`overridden: ${override}`);
    else parts.push(answer === 'ok' ? `上書きは使われなかった（${override}）` : `上書きは効かない（${override}）`);
  }
  return parts.join(' / ');
}

/**
 * The CLI. `deps` replaces the process: `spawnSync`, `cwd`, `env`, `fs`, `stdout` and `stderr` (one line a call).
 * @param {string[]} argv
 * @param {Record<string, any>} [deps]
 * @returns {number}
 */
export function main(argv, deps = {}) {
  const stdout = deps.stdout ?? ((line) => process.stdout.write(`${line}\n`));
  const stderr = deps.stderr ?? ((line) => process.stderr.write(`${line}\n`));
  try {
    return runMain(argv, deps, stdout, stderr);
  } catch (err) {
    stderr(`run-preflight: unexpected error: ${brief(messageOf(err))}`);
    return 1;
  }
}

function runMain(argv, deps, stdout, stderr) {
  const parsed = parseArgs(argv);
  if ('error' in parsed) {
    stderr(`run-preflight: ${oneLine(parsed.error)}\n${USAGE}`);
    return EXIT_USAGE;
  }
  const { options } = parsed;
  const cwd = deps.cwd ?? process.cwd();
  const worktree = path.resolve(cwd, options.worktree);
  const runDir = path.resolve(cwd, options.runDir);
  const log = options.log === NONE ? null : path.resolve(cwd, options.log);
  const contract = options.contract === NONE ? null : path.resolve(worktree, options.contract);
  /** @type {Io} */
  const io = { spawnSync: deps.spawnSync ?? nodeSpawnSync, cwd, env: deps.env ?? process.env, fs: deps.fs ?? nodeFs, worktree };

  // Every row is read before any is judged against the others.
  const { reading: place, root } = readPlace(io, options.wt);
  const head = root === null ? null : readHead(io);
  const base = head === null ? null : readBase(io, head);
  const task = options.task === NONE ? null : readTask(io, options.task);
  const { reading: record, fresh } = readRecord(io, { runDir, issues: options.issues, issue: options.issue, log });
  const runDirRead = readRunDir(io, runDir);

  const headRow = options.head === NONE ? givenNone() : head === null ? noPlace(options.head) : judgeHead(options.head, head);
  const contractRow = contract === null ? givenNone() : root === null ? noPlace(contract) : readContract(io, root, contract, task);
  const { override } = options;
  const rows = [
    rowOf('base', base === null ? noPlace(UNREAD_HEAD) : base.reading, {
      kind: base?.kind ?? null,
      override,
      used: override !== null && base?.passable === true,
    }),
    rowOf('path', place),
    rowOf('head', headRow),
    rowOf('run-dir', runDirRead),
    rowOf('record', record),
    rowOf('contract', contractRow),
    rowOf('task', task === null ? givenNone() : judgeTask(options.wt, task)),
  ];
  const exit = exitOf(rows);

  const recordNotes = [
    ...(runDirRead.answer === 'ok' && fresh ? [`記録のファイル ${path.basename(runLogPath(runDir, options.issues))} は新しく作られる`] : []),
    ...(log !== null && record.given !== log ? [`ログ ${log}`] : []),
  ];
  /** @type {Record<string, string | null>} */
  const notes = {
    record: recordNotes.length > 0 ? recordNotes.join('、') : null,
    task: options.task === NONE ? null : `task ${options.task}`,
  };
  stderr('run-preflight: 走りの前の照らし。読むだけで、許可・予約ではない');
  for (const row of rows) stderr(lineOf(row, notes[row.name] ?? null));
  stderr(`run-preflight: exit ${exit}`);
  if (exit !== 0) stderr(NEXT_STEP);
  if (options.json) {
    stdout(JSON.stringify({ exit, develop: base?.develop ?? null, head: head !== null && 'sha' in head ? head.sha : null, rows }));
  }
  return exit;
}

/** Whether this file is what was started. By real paths: started through a symlink it must not end 0 in silence. */
function startedHere() {
  if (!process.argv[1]) return false;
  try {
    return nodeFs.realpathSync(process.argv[1]) === nodeFs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

const isMain = startedHere();
if (isMain) process.exitCode = main(process.argv.slice(2));
