#!/usr/bin/env node
/**
 * `node scripts/orchestrate/flow-preflight.mjs --lane <name>:branches=N,workers=N,heavy=N,subagents=N …
 *  --until <ISO time with an offset> --urgent <#N[,#N]|none> [--override <limit>=<reason>]… [--json]`
 * — the check to run before lanes are planned or started (Issue #4368): what is there now, plus what
 * every lane is about to add, against three limits.
 *
 *   wip      the unmerged branches, counted by flow-wip.mjs itself, against the limit of flow.yaml
 *   workers  the seats running in worktrees, plus the design subagents declared, against MAX_WORKERS
 *   heavy    the minutes the verify and precheck runs need one after another, against the time left
 *
 * The lanes are added up; no lane is judged alone. Exactly the limit is `ok`. What cannot be read is
 * `unreadable`, never zero, and one limit that fails does not stop the reading of the others.
 * `--override` names one limit and lets that one pass; its answer stays `over` / `unreadable`.
 *
 * It is run from inside a worktree of the repository: when `commandmate ls` does not list the place it is
 * run from, the list is another server's (`CM_PORT`), and the seats are `unreadable`.
 *
 * It is advice, not a permit or a reservation: two runs at once can both see the same room. It only
 * reads: `flow-wip.mjs check`, `commandmate ls --json`, `tmux list-sessions` and `ps`. It writes no file,
 * starts nothing and sends nothing. No other tool calls it.
 *
 * What it cannot see: a branch without a commit (flow-wip reads it as merged, so it is declared in
 * `branches`), the subagents and the runs waiting in the queue (declared), a verify started from the
 * screen, the seats of another CommandMate server (their number is shown, not counted), and a tmux that
 * answers with nothing while the list says no seat is up (read as no seats).
 *
 * Exit: 0 every limit fits or is overridden · 60 over · 61 unreadable (also with an `over`) · 2 usage ·
 * 1 unexpected.
 */
import { spawnSync as nodeSpawnSync } from 'node:child_process';
import nodeFs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { EXIT_USAGE, EXIT_WIP_FULL, MAX_BUFFER, main as flowWipMain } from './flow-wip.mjs';
import { PS_ARGS, heavyRuns, parsePs } from './heavy-runs.mjs';

export const EXIT_OVER = 60;
export const EXIT_UNREADABLE = 61;
/** Workers and design subagents at once, over every lane (docs/orchestrate/verify-queue.md states it). */
export const MAX_WORKERS = 5;
/** What one verify or precheck is expected to take, in minutes. */
export const HEAVY_RUN_MINUTES = 30;
export const LIMITS = ['wip', 'workers', 'heavy'];

const LS_CAP_MS = 60_000;
const TMUX_CAP_MS = 10_000;
const PS_CAP_MS = 10_000;
const MS_PER_MINUTE = 60_000;
const DETAIL_CHARS = 300;

/**
 * Every id of `CLI_TOOL_IDS` (src/lib/cli-tools/types.ts), longest first: `opencode-v2` before `opencode`.
 * Exported for the test that holds the two lists together.
 */
export const TOOLS = ['claude', 'codex', 'gemini', 'vibe-local', 'opencode', 'copilot', 'antigravity', 'command-code', 'opencode-v2'].sort(
  (a, b) => b.length - a.length
);
const SESSION_PREFIX = 'mcbd-';
const NAMESPACED = /^mcbd-([0-9a-f]{8})-/;

const REQUIRED_KEYS = ['branches', 'workers', 'heavy'];
const LANE_KEYS = [...REQUIRED_KEYS, 'subagents'];
const LANE_NAME = /^[^\s:,=]+$/;
const TIME = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;
const ISSUES = /^#[1-9]\d*(?:,#[1-9]\d*)*$/;
/** What could move the cursor or start a line of its own where the output is read. */
const CONTROL = /[\p{Cc}\u2028\u2029]/u;
const NEXT_STEP = '始めない。対応は docs/orchestrate/exit-codes.md の flow-preflight の節';

const USAGE = `usage: flow-preflight.mjs --lane <name>:branches=N,workers=N,heavy=N,subagents=N [--lane …]
         --until <ISO time with an offset> --urgent <#N[,#N]|none>
         [--override <${LIMITS.join('|')}>=<reason>]… [--json]`;

/** @typedef {{ name: string, branches: number, workers: number, heavy: number, subagents: number | null }} Lane */
/** @typedef {{ lanes: Lane[], untilMs: number, urgent: string[], overrides: Map<string, string>, json: boolean }} Options */
/** @typedef {{ tool: string, worktree: string, session: string, lsSaysStopped: boolean }} Seat */
/** @typedef {{ primary: number | null, otherServers: number | null }} NotCounted */
/** @typedef {{ name: string, now: number | null, add: number | null, limit: number | null,
 *   answer: 'ok' | 'over' | 'unreadable', reason: string | null, override: string | null, used: boolean }} Limit */

/** Text from outside on one line of the output: a line break or a control character in it could draw a line of its own. */
const oneLine = (value) => String(value).replace(/[\s\p{Cc}]+/gu, ' ').trim();
/**
 * An absolute path in words from outside (`file://` too), not a branch, a URL or `repos/Owner/Thing`.
 * Limit: a path with a space in it cannot be told from the words around it, so what follows the space stays.
 */
const ABSOLUTE_PATH = /(?:file:\/\/|(?<![A-Za-z0-9_.~/-]))(?:\/(?!\/)|(?<!:)\/{2,})[^\s'"`()（）、:]+/g;
/** Words from outside for a reason. The output is pasted into plans, so of a path only the last name is kept. */
const brief = (value) => {
  const text = oneLine(value).replace(ABSOLUTE_PATH, (found) => path.basename(found));
  return text.length > DETAIL_CHARS ? `${text.slice(0, DETAIL_CHARS)}…` : text;
};
const messageOf = (err) => (err instanceof Error ? err.message : String(err));
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isText = (value) => typeof value === 'string' && value !== '';
const sum = (values) => values.reduce((total, value) => total + value, 0);

// ---------------------------------------------------------------------------
// The arguments
// ---------------------------------------------------------------------------

/**
 * @param {string} text
 * @returns {{ lane: Lane } | { error: string }}
 */
function parseLane(text) {
  const colon = text.indexOf(':');
  const name = colon < 0 ? '' : text.slice(0, colon);
  if (!LANE_NAME.test(name) || CONTROL.test(name)) return { error: `--lane needs <name>:<key>=<number>,… (${text})` };
  const values = new Map();
  for (const part of text.slice(colon + 1).split(',')) {
    const equals = part.indexOf('=');
    const key = equals < 0 ? part : part.slice(0, equals);
    const value = equals < 0 ? '' : part.slice(equals + 1);
    if (!LANE_KEYS.includes(key)) return { error: `--lane ${name}: unknown key "${key}"` };
    if (values.has(key)) return { error: `--lane ${name}: ${key} is given twice` };
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
      return { error: `--lane ${name}: ${key} must be an integer of 0 or more` };
    }
    values.set(key, Number(value));
  }
  const absent = REQUIRED_KEYS.filter((key) => !values.has(key));
  if (absent.length > 0) return { error: `--lane ${name}: ${absent.join(', ')} is missing (write 0 when there is none)` };
  return {
    lane: {
      name,
      branches: values.get('branches'),
      workers: values.get('workers'),
      heavy: values.get('heavy'),
      subagents: values.get('subagents') ?? null,
    },
  };
}

/** The epoch ms of an ISO time that names its offset, or null (a day the month does not have included). */
function parseUntil(text) {
  const match = TIME.exec(text);
  if (!match) return null;
  const [year, month, day] = match.slice(1, 4).map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * @param {string[]} argv
 * @returns {{ options: Options } | { error: string }}
 */
export function parseArgs(argv) {
  /** @type {Lane[]} */
  const lanes = [];
  /** @type {Map<string, string>} */
  const overrides = new Map();
  /** @type {number | null} */
  let untilMs = null;
  /** @type {string[] | null} */
  let urgent = null;
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (!['--lane', '--until', '--urgent', '--override'].includes(arg)) return { error: `unknown argument ${arg}` };
    const value = argv[++i];
    if (value === undefined || value === '' || value.startsWith('--')) return { error: `${arg} needs a value` };
    if (arg === '--lane') {
      const parsed = parseLane(value);
      if ('error' in parsed) return parsed;
      if (lanes.some((lane) => lane.name === parsed.lane.name)) return { error: `--lane ${parsed.lane.name} is given twice` };
      lanes.push(parsed.lane);
    } else if (arg === '--until') {
      if (untilMs !== null) return { error: '--until is given twice' };
      untilMs = parseUntil(value);
      if (untilMs === null) return { error: `--until needs an ISO time with an offset, like 2026-12-27T18:00:00+09:00 (${value})` };
    } else if (arg === '--urgent') {
      if (urgent !== null) return { error: '--urgent is given twice' };
      if (value !== 'none' && !ISSUES.test(value)) return { error: `--urgent needs #N[,#N] or none (${value})` };
      urgent = value === 'none' ? [] : value.split(',');
    } else {
      const equals = value.indexOf('=');
      const name = equals < 0 ? value : value.slice(0, equals);
      const reason = equals < 0 ? '' : value.slice(equals + 1);
      if (!LIMITS.includes(name)) return { error: `--override names one of ${LIMITS.join(', ')} (${name})` };
      if (overrides.has(name)) return { error: `--override ${name} is given twice` };
      if (reason.trim() === '') return { error: `--override ${name} needs a reason` };
      if (CONTROL.test(reason)) return { error: `--override ${name}: the reason must be one line without control characters` };
      overrides.set(name, reason.trim());
    }
  }
  if (lanes.length === 0) return { error: '--lane is needed, one for every lane' };
  if (untilMs === null) return { error: '--until is needed' };
  if (urgent === null) return { error: '--urgent is needed (none when there is no urgent Issue)' };
  return { options: { lanes, untilMs, urgent, overrides, json } };
}

// ---------------------------------------------------------------------------
// The readings
// ---------------------------------------------------------------------------

/**
 * One read-only child. Anything but a clean exit 0 is a failure with its cause.
 * @param {{ spawnSync: Function, cwd: string }} io
 * @param {string} cmd
 * @param {string[]} args
 * @param {number} capMs
 * @returns {{ ok: true, text: string } | { ok: false, reason: string }}
 */
function readCommand(io, cmd, args, capMs) {
  const shown = `${cmd} ${args[0]}`;
  let result;
  try {
    result = io.spawnSync(cmd, args, {
      cwd: io.cwd,
      timeout: capMs,
      killSignal: 'SIGKILL',
      encoding: 'utf8',
      maxBuffer: MAX_BUFFER,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    return { ok: false, reason: `${shown}: ${brief(messageOf(err))}` };
  }
  if (result?.error) return { ok: false, reason: `${shown}: ${brief(result.error.code ?? messageOf(result.error))}` };
  if (result?.signal) return { ok: false, reason: `${shown}: ${brief(result.signal)}` };
  if (result?.status !== 0) return { ok: false, reason: `${shown}: exit ${result?.status ?? '?'} ${brief(result?.stderr ?? '')}`.trim() };
  if (typeof result.stdout !== 'string') return { ok: false, reason: `${shown}: no output` };
  return { ok: true, text: result.stdout };
}

/**
 * The unmerged branches and their limit, as flow-wip.mjs counts them. Its own verdict is not used: 60 is
 * "no room for one more", and here what is added is known.
 * @param {Record<string, any>} deps
 * @returns {{ unmerged: string[], total: number } | { reason: string }}
 */
function readWip(deps) {
  /** @type {string[]} */
  const out = [];
  /** @type {string[]} */
  const said = [];
  const code = flowWipMain(['check', '--json'], {
    spawnSync: deps.spawnSync,
    monoNow: deps.monoNow,
    wallNow: deps.wallNow,
    cwd: deps.cwd,
    env: deps.env,
    fs: deps.fs,
    stdout: (line) => out.push(line),
    stderr: (line) => said.push(line),
  });
  if (code !== 0 && code !== EXIT_WIP_FULL) return { reason: `flow-wip exit ${code}: ${brief(said.join(' '))}` };
  let answer;
  try {
    answer = JSON.parse(out.join('\n'));
  } catch {
    return { reason: 'flow-wip: 答えが JSON でない' };
  }
  if (!isObject(answer)) return { reason: 'flow-wip: 答えの形が違う' };
  if (answer.verdict === 'off') return { reason: 'flow-wip: 上限の設定が無い（off）' };
  if (answer.complete !== true) return { reason: 'flow-wip: 数え切れていない（complete が true でない）' };
  const { unmerged, total } = answer;
  if (!Array.isArray(unmerged) || !unmerged.every(isText) || !Number.isInteger(total) || total < 1) {
    return { reason: 'flow-wip: 答えの形が違う' };
  }
  return { unmerged, total };
}

/** The tool a name (without `mcbd-` and the namespace) starts with, or null. */
const toolOf = (body) => TOOLS.find((tool) => body.startsWith(`${tool}-`) && body.length > tool.length + 1) ?? null;

/** The names tmux may have an instance under: with the namespace, and the old one without it. */
function sessionNames(namespace, tool, worktree, instance) {
  const suffix = instance.startsWith(`${tool}-`) ? instance.slice(tool.length + 1) : instance;
  const rest = `${tool}-${worktree}${instance === tool || suffix === '' ? '' : `-${suffix}`}`;
  return [`${SESSION_PREFIX}${namespace}-${rest}`, `${SESSION_PREFIX}${rest}`];
}

/** The tool of an instance: the roster's, else read from its id (`claude`, `claude-2`), else null. */
function instanceTool(row, instance) {
  const listed = Array.isArray(row.agentInstances) ? row.agentInstances.find((entry) => entry?.id === instance)?.cliTool : undefined;
  if (listed !== undefined) return TOOLS.includes(listed) ? listed : null;
  return TOOLS.find((tool) => instance === tool || instance.startsWith(`${tool}-`)) ?? null;
}

/** @typedef {{ id: string, primary: boolean, instances: { names: string[], running: boolean }[] }} Place */

/**
 * The worktrees of `commandmate ls --json` by their place, and the namespace of this server's sessions.
 * A failure still names the namespace when it was read before it.
 * @param {string} text
 * @returns {{ namespace: string, places: Map<string, Place> } | { namespace: string | null, reason: string }}
 */
function parseWorktrees(text) {
  /** @type {string | null} */
  let read = null;
  const bad = (what) => ({ namespace: read, reason: `commandmate ls: ${what}` });
  let rows;
  try {
    rows = JSON.parse(text);
  } catch {
    return bad('答えが JSON でない');
  }
  if (!Array.isArray(rows)) return bad('答えが一覧でない');
  if (rows.length === 0) return bad('作業木の一覧が空');
  const namespaces = new Set();
  for (const row of rows) {
    if (!isObject(row) || ![row.id, row.path, row.repositoryPath, row.tmuxSession].every(isText)) {
      return bad(`id・path・repositoryPath・tmuxSession のどれかが字でない行が在る（${brief(row?.id ?? '?')}）`);
    }
    namespaces.add(NAMESPACED.exec(row.tmuxSession)?.[1] ?? null);
  }
  const [namespace] = namespaces;
  if (namespaces.size !== 1 || namespace === null) return bad('席の名の名前空間が 1 つに決まらない');
  read = namespace;

  /** @type {Map<string, Place>} */
  const places = new Map();
  for (const row of rows) {
    if (!isObject(row.sessionStatusByInstance)) return bad(`席の状態が無い行が在る（${brief(row.id)}）`);
    if (places.has(row.path)) return bad(`同じ場所の作業木が 2 つ在る（${brief(path.basename(row.path))}）`);
    const instances = [];
    for (const [instance, status] of Object.entries(row.sessionStatusByInstance)) {
      const running = status?.isRunning;
      if (typeof running !== 'boolean') return bad(`isRunning が真偽でない席が在る（${brief(row.id)} ${brief(instance)}）`);
      const tool = instanceTool(row, instance);
      if (tool !== null) instances.push({ names: sessionNames(namespace, tool, row.id, instance), running });
      else if (running) return bad(`起きている席の道具が分からない（${brief(row.id)} ${brief(instance)}）`);
    }
    places.set(row.path, { id: row.id, primary: row.path === row.repositoryPath, instances });
  }
  return { namespace, places };
}

/**
 * The seats tmux has, each tied to a worktree by its place and never by its name.
 * @param {string} text
 * @param {{ namespace: string, places: Map<string, Place> }} worktrees
 * @returns {{ seats: Seat[], notCounted: NotCounted } | { reason: string }}
 */
function countSeats(text, { namespace, places }) {
  /** @type {Seat[]} */
  const seats = [];
  const notCounted = { primary: 0, otherServers: 0 };
  /** @type {string[]} */
  const problems = [];
  /** @type {Map<Place, Set<string>>} */
  const found = new Map();
  for (const line of text.split('\n')) {
    if (!line.startsWith(SESSION_PREFIX)) continue;
    // A session name holds no colon; the place after the first one may.
    const colon = line.indexOf(':');
    const session = colon < 0 ? line : line.slice(0, colon);
    const own = NAMESPACED.exec(session)?.[1] ?? null;
    if (own !== null && own !== namespace) {
      notCounted.otherServers += 1;
      continue;
    }
    const place = colon < 0 ? undefined : places.get(line.slice(colon + 1));
    if (place === undefined) {
      problems.push(`席 ${brief(session)} の場所がどの作業木とも合わない`);
      continue;
    }
    const tool = toolOf(session.slice(own === null ? SESSION_PREFIX.length : SESSION_PREFIX.length + own.length + 1));
    if (tool === null) {
      problems.push(`席 ${brief(session)} の名から道具を読めない`);
      continue;
    }
    found.set(place, (found.get(place) ?? new Set()).add(session));
    if (place.primary) {
      notCounted.primary += 1;
      continue;
    }
    const known = place.instances.filter((instance) => instance.names.includes(session));
    const lsSaysStopped = known.length > 0 && known.every((instance) => !instance.running);
    seats.push({ tool, worktree: place.id, session, lsSaysStopped });
  }
  for (const place of places.values()) {
    for (const { names, running } of place.instances) {
      if (running && !names.some((name) => found.get(place)?.has(name))) {
        problems.push(`ls が起きていると言う席 ${brief(names[0])} が tmux に無い`);
      }
    }
  }
  return problems.length > 0 ? { reason: problems.join('、') } : { seats, notCounted };
}

/**
 * Why `cwd` is in no worktree of the list, or null when it is in one. The real path and each folder above
 * it are compared whole with the places. Only the last name is said: the output is pasted into plans.
 * @param {{ cwd: string, fs: typeof nodeFs }} io
 * @param {Map<string, Place>} places
 * @returns {string | null}
 */
function strayFrom(io, places) {
  let at;
  try {
    at = io.fs.realpathSync(io.cwd);
  } catch (err) {
    return `流した場所（${brief(path.basename(io.cwd))}）の実体の道を読めない: ${brief(err?.code ?? 'error')}`;
  }
  const name = path.basename(at) || at;
  for (;;) {
    if (places.has(at)) return null;
    const parent = path.dirname(at);
    if (parent === at) break;
    at = parent;
  }
  return `流した場所（${brief(name)}）が \`commandmate ls\` の作業木に無い。別のサーバーを読んでいないか（\`CM_PORT\`）`;
}

/**
 * @param {{ spawnSync: Function, cwd: string, fs: typeof nodeFs }} io
 * @returns {{ namespace: string, seats: Seat[], notCounted: NotCounted } | { namespace: string | null, reason: string }}
 */
function readSeats(io) {
  const ls = readCommand(io, 'commandmate', ['ls', '--json'], LS_CAP_MS);
  const tmux = readCommand(io, 'tmux', ['list-sessions', '-F', '#{session_name}:#{session_path}'], TMUX_CAP_MS);
  const worktrees = ls.ok ? parseWorktrees(ls.text) : { namespace: null, reason: ls.reason };
  const { namespace } = worktrees;
  // The seats of a list that is not ours are not worth naming: where it was run from is the cause.
  const problem = 'reason' in worktrees ? worktrees.reason : strayFrom(io, worktrees.places);
  if (problem !== null) return { namespace, reason: tmux.ok ? problem : `${problem}、${tmux.reason}` };
  return { namespace, ...(tmux.ok ? countSeats(tmux.text, worktrees) : { reason: tmux.reason }) };
}

/**
 * Whether a heavy run is on this machine: 1 or 0, since they run one at a time and one run is many rows.
 * @param {{ spawnSync: Function, cwd: string }} io
 * @param {number} selfPid
 * @returns {{ running: 0 | 1 } | { reason: string }}
 */
function readRunning(io, selfPid) {
  const ps = readCommand(io, 'ps', PS_ARGS, PS_CAP_MS);
  if (!ps.ok) return { reason: ps.reason };
  // A table without this very process is not the table: an empty one would read as "nothing runs".
  if (!parsePs(ps.text).some((row) => row.pid === selfPid)) return { reason: 'ps: 答えに自分の pid が無い' };
  return { running: heavyRuns(ps.text, { selfPid }).length > 0 ? 1 : 0 };
}

// ---------------------------------------------------------------------------
// The judgement
// ---------------------------------------------------------------------------

/**
 * @param {string} name
 * @param {{ now: number | null, add: number | null, limit: number | null, over: boolean, unreadable: string | null, why: string }} reading
 * @param {Map<string, string>} overrides
 * @returns {Limit}
 */
function judge(name, { now, add, limit, over, unreadable, why }, overrides) {
  const answer = unreadable !== null ? 'unreadable' : over ? 'over' : 'ok';
  const override = overrides.get(name) ?? null;
  return {
    name,
    now,
    add,
    limit,
    answer,
    reason: unreadable ?? (over ? why : null),
    override,
    used: override !== null && answer !== 'ok',
  };
}

/** 61 before 60: what could not be read may be over as well. */
function exitOf(limits) {
  const left = limits.filter((limit) => !limit.used).map((limit) => limit.answer);
  if (left.includes('unreadable')) return EXIT_UNREADABLE;
  return left.includes('over') ? EXIT_OVER : 0;
}

/** Minutes for people, cut and not rounded: 119.996 must not read as 120. */
const minutesText = (minutes) => String(Math.floor(minutes * 100) / 100);

// ---------------------------------------------------------------------------
// The output
// ---------------------------------------------------------------------------

const numberText = (value) => (value === null ? '読めない' : String(value));

/** What follows the numbers of every limit: the answer, its reason, and what became of an override. */
function answerText({ name, answer, reason, override, used }) {
  const parts = [`→ ${answer}`];
  if (reason !== null) parts.push(`理由: ${reason}`);
  if (override !== null) parts.push(used ? `overridden: ${override}` : `${name} の上書きは使われなかった（${override}）`);
  return parts.join(' / ');
}

const seatText = ({ tool, worktree, session, lsSaysStopped }) =>
  `${tool} ${oneLine(worktree)}（${oneLine(session)}）${lsSaysStopped ? ' `ls` は止まっていると言う' : ''}`;

/** The lines for people, to be pasted into the plan. */
function reportLines({ exit, limits, namespace, seats, notCounted, unmerged, heavy, lanes, urgent }) {
  const [wip, workers, heavyLimit] = limits;
  const counts = ({ now, add, limit }) => `今 ${numberText(now)}・足す分 ${numberText(add)}・上限 ${numberText(limit)}`;
  const skipped = (count) => (count === null ? '不明' : String(count));
  const seatList = seats === null ? '読めない' : seats.map(seatText).join('、') || '無し';
  const branchList = unmerged === null ? '読めない' : unmerged.map(oneLine).join('、') || '無し';
  return [
    'flow-preflight: 着手前の検査（全レーンの合計）。助言で、許可・予約ではない',
    `wip: ${counts(wip)} ${answerText(wip)} / コミットの無い枝は今の数に入らない。branches に入れて申告する / 数えた枝: ${branchList}`,
    `workers: ${counts(workers)} ${answerText(workers)} / 数えた席: ${seatList}` +
      ` / 別のサーバーの席 ${skipped(notCounted.otherServers)}（数えていない）・primary の席 ${skipped(notCounted.primary)}（数えていない）` +
      ` / 数えた名前空間 ${namespace ?? '不明'}`,
    `heavy: 今 ${numberText(heavy.running)}・足す分 ${heavy.planned}・上限 残り ${minutesText(heavy.left)} 分 ${answerText(heavyLimit)} / 式: ${heavy.formula}`,
    `急ぐ Issue: ${urgent.join('、') || '無し'}（出すだけで、番号に効かない）`,
    ...lanes.map(
      (lane) =>
        `レーン ${lane.name}: branches ${lane.branches}・workers ${lane.workers}・heavy ${lane.heavy}・subagents ${lane.subagents ?? '申告なし'}`
    ),
    `flow-preflight: exit ${exit}`,
    ...(exit === 0 ? [] : [NEXT_STEP]),
  ];
}

/**
 * The CLI. `deps` replaces the process: `spawnSync`, `monoNow`, `wallNow`, `cwd`, `env`, `fs`, `selfPid`,
 * `stdout` and `stderr` (one line a call).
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
    stderr(`flow-preflight: unexpected error: ${brief(messageOf(err))}`);
    return 1;
  }
}

function runMain(argv, deps, stdout, stderr) {
  const parsed = parseArgs(argv);
  if ('error' in parsed) {
    stderr(`flow-preflight: ${oneLine(parsed.error)}\n${USAGE}`);
    return EXIT_USAGE;
  }
  const { lanes, untilMs, urgent, overrides, json } = parsed.options;
  const io = { spawnSync: deps.spawnSync ?? nodeSpawnSync, cwd: deps.cwd ?? process.cwd(), fs: deps.fs ?? nodeFs };

  // All three are read before any is judged.
  const wipRead = readWip(deps);
  const seatsRead = readSeats(io);
  const runningRead = readRunning(io, deps.selfPid ?? process.pid);
  const left = Math.max(0, (untilMs - (deps.wallNow ?? Date.now)()) / MS_PER_MINUTE);

  const branches = sum(lanes.map((lane) => lane.branches));
  const names = 'reason' in wipRead ? null : wipRead.unmerged;
  const unmerged = names === null ? null : names.length;
  const total = 'reason' in wipRead ? null : wipRead.total;
  const wip = judge(
    'wip',
    {
      now: unmerged,
      add: branches,
      limit: total,
      over: unmerged !== null && total !== null && unmerged + branches > total,
      unreadable: 'reason' in wipRead ? wipRead.reason : null,
      why: `${unmerged} + ${branches} > ${total}`,
    },
    overrides
  );

  const seats = 'reason' in seatsRead ? null : seatsRead.seats;
  const notCounted = 'reason' in seatsRead ? { primary: null, otherServers: null } : seatsRead.notCounted;
  const undeclared = lanes.filter((lane) => lane.subagents === null).map((lane) => lane.name);
  const joining = undeclared.length > 0 ? null : sum(lanes.map((lane) => lane.workers + (lane.subagents ?? 0)));
  const workersProblems = [
    ...('reason' in seatsRead ? [seatsRead.reason] : []),
    ...(undeclared.length > 0 ? [`subagents の申告が無いレーン: ${undeclared.join('、')}`] : []),
  ];
  const workers = judge(
    'workers',
    {
      now: seats === null ? null : seats.length,
      add: joining,
      limit: MAX_WORKERS,
      over: seats !== null && joining !== null && seats.length + joining > MAX_WORKERS,
      unreadable: workersProblems.length > 0 ? workersProblems.join('、') : null,
      why: `${seats?.length} + ${joining} > ${MAX_WORKERS}`,
    },
    overrides
  );

  const planned = sum(lanes.map((lane) => lane.heavy));
  const running = 'reason' in runningRead ? null : runningRead.running;
  const needed = running === null ? null : (running + planned) * HEAVY_RUN_MINUTES;
  const late = needed !== null && needed > left;
  const formula =
    `(${numberText(running)} 走行中 + ${planned}) × ${HEAVY_RUN_MINUTES} 分` +
    (needed === null ? `、残り ${minutesText(left)} 分` : ` = ${needed} 分 ${late ? '>' : '<='} 残り ${minutesText(left)} 分`);
  const heavy = judge(
    'heavy',
    {
      now: running,
      add: planned,
      limit: left,
      over: late,
      unreadable: 'reason' in runningRead ? runningRead.reason : null,
      why: '残りの時間に収まらない',
    },
    overrides
  );

  const limits = [wip, workers, heavy];
  const report = {
    exit: exitOf(limits),
    limits,
    namespace: seatsRead.namespace,
    seats,
    notCounted,
    unmerged: names,
    heavy: { running, planned, minutesEach: HEAVY_RUN_MINUTES, needed, left, formula },
    lanes,
    urgent,
  };
  for (const line of reportLines(report)) stderr(line);
  if (json) stdout(JSON.stringify(report));
  return report.exit;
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
