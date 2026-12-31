#!/usr/bin/env node
/**
 * `node scripts/orchestrate/seat-involvement.mjs --records <folder> --seat <seat> --issue <N>
 *  [--also <name>]… [--dir <folder>]… [--json]`
 * — before a review, a search for a cause or a judgement is asked of a seat: where do the records name that seat
 * and that Issue together (Issue #5000).
 *
 *   --records  the folder that has `runs/` and `bug-rca/`. There is no default: the records are not in git, so a
 *              worktree would look at another place
 *   --seat     `<tool>` or `<tool>-<1 to 99>`, the tool being one of TOOLS
 *   --also     another name of the same seat; its case counts
 *   --dir      one more folder to look in
 *
 * It reads the `.md` and `.jsonl` files directly in each `runs/*`, in `bug-rca` and in each --dir. What it does not
 * look at is told every time. One file is one hit, of the first kind that fits:
 *
 *   line   the seat and the number are on one line
 *   name   one of them is in the name of the file, or both are
 *   weak   both are in the file, on different lines
 *
 * It only shows where to look: whether the seat was involved is decided by people. It writes nothing, starts
 * nothing and sends nothing, and no other tool calls it.
 *
 * Exit: 0 not found in the records · 65 there are hits · 61 something could not be read (also when there are
 * hits; they are all shown) · 2 usage, nothing was read · 1 unexpected.
 */
import { isUtf8 } from 'node:buffer';
import nodeFs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

export const EXIT_NOT_FOUND = 0;
export const EXIT_UNEXPECTED = 1;
export const EXIT_USAGE = 2;
export const EXIT_UNREADABLE = 61;
export const EXIT_FOUND = 65;

/**
 * Every id of `CLI_TOOL_IDS` (src/lib/cli-tools/types.ts). Exported for the test that holds the two lists together.
 */
export const TOOLS = ['claude', 'codex', 'gemini', 'vibe-local', 'opencode', 'copilot', 'antigravity', 'command-code', 'opencode-v2'];

const RECORD_EXTENSIONS = ['.md', '.jsonl'];
/** The order the hits are shown in. */
const KINDS = ['line', 'name', 'weak'];
const SHOWN_ROWS = 3;
const EXCERPT_CHARS = 160;
const CUT = '…';

const ONCE_KEYS = ['records', 'seat', 'issue'];
const MANY_KEYS = ['also', 'dir'];
const ISSUE = /^[1-9]\d*$/;
const NUMBERED_SEAT = /^(.+)-([1-9]\d?)$/;
const ALNUM_ONLY = /^[0-9A-Za-z]+$/;
/** What moves the cursor, starts a line of its own, turns the direction of the text or is not seen. */
const HIDDEN = /[\p{Cc}\p{Cf}\u2028\u2029]/u;
const HIDDEN_ALL = new RegExp(HIDDEN.source, 'gu');

const LAST_LINE = '記録に無い関わりは見つけられない。最後は席の本人の申告と PM の判断';
const NEXT_STEPS = {
  [EXIT_NOT_FOUND]: '次: 席の本人に聞いてから頼む',
  [EXIT_FOUND]: '次: 出た行を読み、関わりかを人（PM）が決める',
  [EXIT_UNREADABLE]: '次: 読めない物を直して流し直す。「見つからない」と読まない。当たりが出ていれば、その行も読む',
};
const USAGE = `usage: seat-involvement.mjs --records <workspace/orchestration の道> --seat <席> --issue <N>
         [--also <呼び名>]… [--dir <フォルダー>]… [--json]`;

/** @typedef {{ tool: string, number: number | null }} Seat */
/** @typedef {{ records: string, seat: string, parsedSeat: Seat, issue: string, also: string[], dirs: string[], json: boolean }} Options */
/** @typedef {{ start: number, end: number }} Span */
/** @typedef {{ as: string, find: (text: string) => Span[] }} SeatName */
/** @typedef {{ inText: SeatName[], inName: SeatName[], issue: (text: string) => Span[] }} Matchers */
/** @typedef {{ line: number, spans: Span[] }} Row */
/** @typedef {{ seatLine: number, issueLine: number, distance: number }} Pair */
/** @typedef {{ kind: string, seatAs: string[], seatLines: number[], issueLines: number[], pairs: Pair[], shown: string[], rest: number }} Found */

/** Text from outside as it can be shown on one line: a character that is not seen is written as its number. */
const visible = (text) =>
  String(text).replace(HIDDEN_ALL, (char) => `<U+${char.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}>`);
const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// ---------------------------------------------------------------------------
// The arguments
// ---------------------------------------------------------------------------

/** @returns {Seat | null} */
function parseSeat(text) {
  if (TOOLS.includes(text)) return { tool: text, number: null };
  const found = NUMBERED_SEAT.exec(text);
  return found !== null && TOOLS.includes(found[1]) ? { tool: found[1], number: Number(found[2]) } : null;
}

/**
 * Nothing outside is read here.
 * @param {string[]} argv
 * @returns {{ options: Options } | { error: string }}
 */
export function parseArgs(argv) {
  /** @type {Map<string, string>} */
  const once = new Map();
  /** @type {Record<string, string[]>} */
  const many = { also: [], dir: [] };
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') {
      json = true;
      continue;
    }
    const key = arg.startsWith('--') ? arg.slice(2) : '';
    if (!ONCE_KEYS.includes(key) && !MANY_KEYS.includes(key)) return { error: `unknown argument ${arg}` };
    const value = argv[++i];
    if (value === undefined || value.trim() === '' || value.startsWith('-')) return { error: `${arg} needs a value` };
    if (MANY_KEYS.includes(key)) {
      if (key === 'also' && HIDDEN.test(value)) return { error: '--also must not have control or invisible characters' };
      if (!many[key].includes(value)) many[key].push(value);
      continue;
    }
    if (once.has(key)) return { error: `${arg} is given twice` };
    once.set(key, value);
  }
  for (const key of ONCE_KEYS) if (!once.has(key)) return { error: `--${key} is needed` };
  const seat = once.get('seat');
  const parsedSeat = parseSeat(seat);
  if (parsedSeat === null) {
    return { error: `--seat ${seat}: <tool> or <tool>-<1 to 99>, the tool being one of ${TOOLS.join(', ')}` };
  }
  const issue = once.get('issue');
  if (!ISSUE.test(issue)) return { error: `--issue ${issue}: digits alone, without # and without a leading 0` };
  return { options: { records: once.get('records'), seat, parsedSeat, issue, also: many.also, dirs: many.dir, json } };
}

// ---------------------------------------------------------------------------
// How a seat and a number are written
// ---------------------------------------------------------------------------

const escaped = (text) => text.replace(/[\\^$.*+?()[\]{}|/-]/g, '\\$&');

/** @returns {(text: string) => Span[]} */
const finder =
  (pattern, keeps = () => true) =>
  (text) => {
    const spans = [];
    for (const found of text.matchAll(pattern)) {
      if (keeps(found)) spans.push({ start: found.index, end: found.index + found[0].length });
    }
    return spans;
  };

/** Whether `claude-4・5・6` or `claude-44〜48` names `number`: the first number is found[1], the others are in found[2]. */
function rowHolds(found, number) {
  let last = Number(found[1]);
  if (last === number) return true;
  for (const [, mark, digits] of found[2].matchAll(/([・/〜])(\d{1,2})/g)) {
    const next = Number(digits);
    if (next === number) return true;
    if (mark === '〜' && Math.min(last, next) <= number && number <= Math.max(last, next)) return true;
    last = next;
  }
  return false;
}

/**
 * The one place that knows how a seat is written. The name of a file differs from a text in one thing: there a
 * seat without a number may be followed by `-` and letters (`codex-review-5002.md`), while in a text that is
 * something else (`claude-opus`).
 * @param {Seat} seat
 * @param {boolean} inFileName
 */
function seatFinder({ tool, number }, inFileName) {
  const start = `(?<![0-9a-z])${escaped(tool)}`;
  if (number !== null) {
    const pattern = new RegExp(`${start}[-_ ]?(\\d{1,2})(?![0-9a-z])((?:[・/〜]\\d{1,2}(?![0-9a-z]))*)`, 'gi');
    return finder(pattern, (found) => rowHolds(found, number));
  }
  // Three digits and more are not the number of a seat: `codex-5002` is codex, about an Issue.
  const numbered = '(?![-_ ]?\\d{1,2}(?![0-9a-z]))';
  const otherTools = TOOLS.filter((other) => other !== tool && other.startsWith(tool))
    .map((other) => `(?!${escaped(other.slice(tool.length))}(?![a-z]))`)
    .join('');
  return finder(new RegExp(`${start}(?![a-z])${numbered}${otherTools}${inFileName ? '' : '(?!-[a-z])'}`, 'gi'));
}

/** Another name, as it was given: where its end is a letter or a digit, none may follow it. */
function alsoFinder(name) {
  const before = /^[0-9A-Za-z]/.test(name) ? '(?<![0-9A-Za-z])' : '';
  const after = /[0-9A-Za-z]$/.test(name) ? '(?![0-9A-Za-z])' : '';
  return finder(new RegExp(`${before}${escaped(name)}${after}`, 'g'));
}

/** @param {Options} options @returns {Matchers} */
function matchersOf({ seat, parsedSeat, also, issue }) {
  const others = also.map((name) => ({ as: name, find: alsoFinder(name) }));
  return {
    inText: [{ as: seat, find: seatFinder(parsedSeat, false) }, ...others],
    inName: [{ as: seat, find: seatFinder(parsedSeat, true) }, ...others],
    issue: finder(new RegExp(`(?<!\\d)${issue}(?!\\d)`, 'g')),
  };
}

// ---------------------------------------------------------------------------
// What is shown of a line
// ---------------------------------------------------------------------------

/** `text` around one span, in at most `budget` characters as they are shown. Only what is near the span is looked at. */
function around(text, { start, end }, budget) {
  // One character at each end is kept for the mark of a cut.
  const room = budget - 2 * CUT.length;
  let shown = visible(text.slice(start, end));
  if (shown.length > room) {
    const half = Math.floor((room - CUT.length) / 2);
    shown = `${shown.slice(0, half)}${CUT}${shown.slice(-half)}`;
  }
  let left = start;
  let right = end;
  let growsLeft = true;
  let growsRight = true;
  while (growsLeft || growsRight) {
    if (growsLeft) {
      const pair = left > 1 && text.codePointAt(left - 2) > 0xffff;
      const from = left - (pair ? 2 : 1);
      const piece = from < 0 ? '' : visible(text.slice(from, left));
      growsLeft = piece !== '' && shown.length + piece.length <= room;
      if (growsLeft) {
        shown = piece + shown;
        left = from;
      }
    }
    if (growsRight) {
      const piece = right >= text.length ? '' : visible(String.fromCodePoint(text.codePointAt(right)));
      const to = right + (right < text.length && text.codePointAt(right) > 0xffff ? 2 : 1);
      growsRight = piece !== '' && shown.length + piece.length <= room;
      if (growsRight) {
        shown += piece;
        right = to;
      }
    }
  }
  return `${left > 0 ? CUT : ''}${shown}${right < text.length ? CUT : ''}`;
}

/** At most EXCERPT_CHARS characters of `text` with every span in them; what lies between two far ones is cut. */
function excerpt(text, spans) {
  const start = Math.min(...spans.map((span) => span.start));
  const end = Math.max(...spans.map((span) => span.end));
  const room = EXCERPT_CHARS - 2 * CUT.length;
  if (spans.length === 1 || (end - start <= room && visible(text.slice(start, end)).length <= room)) {
    return around(text, { start, end }, EXCERPT_CHARS);
  }
  const share = Math.floor(EXCERPT_CHARS / spans.length);
  return [...spans]
    .sort((a, b) => a.start - b.start)
    .map((span) => around(text, span, share))
    .join('');
}

// ---------------------------------------------------------------------------
// One file
// ---------------------------------------------------------------------------

/**
 * For every line of the seat the nearest line of the number (the upper one of two as near), nearest first.
 * Both lists are in order, so each is walked once.
 * @param {number[]} seatLines
 * @param {number[]} issueLines
 * @returns {Pair[]}
 */
function nearestPairs(seatLines, issueLines) {
  let at = 0;
  const pairs = seatLines.map((seatLine) => {
    while (at + 1 < issueLines.length && Math.abs(issueLines[at + 1] - seatLine) < Math.abs(issueLines[at] - seatLine)) at++;
    return { seatLine, issueLine: issueLines[at], distance: Math.abs(issueLines[at] - seatLine) };
  });
  return pairs.sort((a, b) => a.distance - b.distance || a.seatLine - b.seatLine);
}

const gapOf = (a, b) => Math.max(a.start - b.end, b.start - a.end, 0);

/**
 * @param {string} name
 * @param {string} text
 * @param {Matchers} matchers
 * @returns {{ seat: boolean, issue: boolean, found: Found | null }}
 */
function searchFile(name, text, matchers) {
  /** @type {Set<string>} */
  const as = new Set();
  const spansOfSeat = (where, names) =>
    names.flatMap((seatName) => {
      const spans = seatName.find(where);
      if (spans.length > 0) as.add(seatName.as);
      return spans;
    });

  const seatInName = spansOfSeat(name, matchers.inName).length > 0;
  const issueInName = matchers.issue(name).length > 0;
  const lines = text.split(/\r?\n/);
  /** The first span of the seat, and of the number, by the number of the line. @type {Map<number, Span>} */
  const seatRows = new Map();
  /** @type {Map<number, Span>} */
  const issueRows = new Map();
  lines.forEach((line, index) => {
    const seats = spansOfSeat(line, matchers.inText);
    const issues = matchers.issue(line);
    if (seats.length > 0) seatRows.set(index + 1, seats[0]);
    if (issues.length === 0) return;
    const nearest = seats.length === 0 ? issues[0] : issues.reduce((a, b) => (gapOf(b, seats[0]) < gapOf(a, seats[0]) ? b : a));
    issueRows.set(index + 1, nearest);
  });

  const seatLines = [...seatRows.keys()];
  const issueLines = [...issueRows.keys()];
  const seat = seatInName || seatLines.length > 0;
  const issue = issueInName || issueLines.length > 0;
  if (!seat || !issue) return { seat, issue, found: null };

  const rowOf = (line) => {
    const spans = [seatRows.get(line), issueRows.get(line)].filter((span) => span !== undefined);
    return `${line}: ${excerpt(lines[line - 1], spans)}`;
  };
  const both = seatLines.filter((line) => issueRows.has(line));
  const kind = both.length > 0 ? 'line' : seatInName || issueInName ? 'name' : 'weak';
  const common = { kind, seatAs: matchers.inText.map((seatName) => seatName.as).filter((one) => as.has(one)), seatLines, issueLines };
  if (kind === 'weak') {
    const pairs = nearestPairs(seatLines, issueLines);
    const shown = pairs
      .slice(0, SHOWN_ROWS)
      .flatMap(({ seatLine, issueLine, distance }) => [`離れた行数 ${distance}`, `  ${rowOf(seatLine)}`, `  ${rowOf(issueLine)}`]);
    return { seat, issue, found: { ...common, pairs, shown, rest: Math.max(0, pairs.length - SHOWN_ROWS) } };
  }
  let rows = both;
  if (kind === 'name') {
    if (seatInName && issueInName) rows = [...seatLines, ...issueLines].sort((a, b) => a - b);
    else rows = issueInName ? seatLines : issueLines;
  }
  const shown = rows.length === 0 ? ['（ファイル名だけ）'] : rows.slice(0, SHOWN_ROWS).map(rowOf);
  return { seat, issue, found: { ...common, pairs: [], shown, rest: Math.max(0, rows.length - SHOWN_ROWS) } };
}

// ---------------------------------------------------------------------------
// The folders
// ---------------------------------------------------------------------------

const REASONS = { ENOENT: '無い', EACCES: '読む許しが無い', EPERM: '読む許しが無い', ELOOP: 'リンクが輪になっている' };

function reasonOf(err) {
  const code = err instanceof Error && 'code' in err ? String(err.code) : '';
  const message = err instanceof Error ? err.message : String(err);
  return code in REASONS ? `${REASONS[code]}（${code}）` : message;
}

/**
 * Everything that was asked for is looked at, whatever the rest says. What cannot be looked at is put in
 * `unreadable` with its reason; nothing is left out without a word.
 * @param {Options} options
 * @param {typeof nodeFs} fs
 * @param {string} cwd
 */
function searchRecords(options, fs, cwd) {
  const matchers = matchersOf(options);
  const records = path.resolve(cwd, options.records);
  const dirs = options.dirs.map((dir) => path.resolve(cwd, dir));
  /** Damaged text can hide a name that is not only letters and digits. */
  const damageHides = options.also.some((name) => !ALNUM_ONLY.test(name));

  const result = {
    records,
    dirs,
    runs: 0,
    files: 0,
    seatFiles: 0,
    seatOnlyFiles: 0,
    issueFiles: 0,
    issueOnlyFiles: 0,
    /** @type {(Found & { file: string })[]} */
    hits: [],
    /** @type {{ path: string, reason: string }[]} */
    unreadable: [],
    /** @type {string[]} */
    damaged: [],
  };
  /** By real path. A folder that is reached twice is searched once. @type {Set<string>} */
  const searched = new Set();
  /** Real paths of the folders below the searched ones. @type {string[]} */
  const foldersBelow = [];
  let otherFiles = 0;
  /** What lies beside the searched folders: its name from the records, and its real path. @type {{ name: string, real: string }[]} */
  const beside = [];

  const refuse = (at, reason) => {
    result.unreadable.push({ path: at, reason });
  };
  /** The answer of one look at `at`; when it fails that is written down, and there is no answer. */
  const look = (at, read) => {
    try {
      return { value: read() };
    } catch (err) {
      refuse(at, reasonOf(err));
      return null;
    }
  };

  /** The real path of a folder and the names in it, in order; links on the way to it are followed. */
  const openFolder = (at) => {
    const stats = look(at, () => fs.statSync(at));
    if (stats === null) return null;
    if (!stats.value.isDirectory()) {
      refuse(at, 'フォルダーでない');
      return null;
    }
    const opened = look(at, () => ({ real: fs.realpathSync.native(at), names: fs.readdirSync(at).sort(byText) }));
    return opened === null ? null : opened.value;
  };

  const readRecord = (file) => {
    const read = look(file, () => {
      const bytes = fs.readFileSync(file);
      return { nul: bytes.includes(0), whole: isUtf8(bytes), text: bytes.toString('utf8') };
    });
    if (read === null) return;
    const { nul, whole, text } = read.value;
    if (nul) {
      refuse(file, 'NUL を含む（UTF-8 の文でない）');
      return;
    }
    if (!whole) {
      result.damaged.push(file);
      if (damageHides) refuse(file, 'UTF-8 として壊れた字が在り、--also の呼び名を見落としうる');
    }
    const { seat, issue, found } = searchFile(path.basename(file), text, matchers);
    result.files++;
    if (seat) result.seatFiles++;
    if (issue) result.issueFiles++;
    if (seat && !issue) result.seatOnlyFiles++;
    if (issue && !seat) result.issueOnlyFiles++;
    if (found !== null) result.hits.push({ file, ...found });
  };

  /** Whether a link leads to a regular file directly in the same folder. If not, that is written down. */
  const leadsInside = (link, realFolder) => {
    const target = look(link, () => {
      const real = fs.realpathSync.native(link);
      return { real, regular: fs.lstatSync(real).isFile() };
    });
    if (target === null) return false;
    if (target.value.regular && path.dirname(target.value.real) === realFolder) return true;
    refuse(link, `リンクの先が、同じフォルダーの普通のファイルでない: ${target.value.real}`);
    return false;
  };

  const searchFolder = (folder) => {
    const opened = openFolder(folder);
    if (opened === null || searched.has(opened.real)) return;
    searched.add(opened.real);
    for (const name of opened.names) {
      const at = path.join(folder, name);
      const stats = look(at, () => fs.lstatSync(at));
      if (stats === null) continue;
      const entry = stats.value;
      if (!RECORD_EXTENSIONS.some((extension) => name.endsWith(extension))) {
        if (entry.isDirectory()) foldersBelow.push(path.join(opened.real, name));
        else otherFiles++;
      } else if (entry.isFile() || (entry.isSymbolicLink() && leadsInside(at, opened.real))) {
        readRecord(at);
      } else if (!entry.isSymbolicLink()) {
        refuse(at, '記録の名なのに、普通のファイルでない');
      }
    }
  };

  const searchRuns = (runs) => {
    const opened = openFolder(runs);
    if (opened === null) return;
    for (const name of opened.names) {
      const at = path.join(runs, name);
      const stats = look(at, () => fs.lstatSync(at));
      if (stats === null) continue;
      if (stats.value.isSymbolicLink()) {
        refuse(at, 'run のフォルダーの所にリンクが在る');
      } else if (stats.value.isDirectory()) {
        result.runs++;
        searchFolder(at);
      } else {
        beside.push({ name: `runs/${name}`, real: path.join(opened.real, name) });
      }
    }
    if (result.runs === 0) refuse(runs, 'run のフォルダーが 1 つも無い');
  };

  const top = openFolder(records);
  if (top !== null) {
    for (const name of top.names) {
      if (name !== 'runs' && name !== 'bug-rca') beside.push({ name, real: path.join(top.real, name) });
    }
    searchRuns(path.join(records, 'runs'));
    searchFolder(path.join(records, 'bug-rca'));
  }
  for (const dir of dirs) searchFolder(dir);
  if (result.files === 0 && result.unreadable.length === 0) refuse(records, '読むファイルが 1 つも無い');

  result.hits.sort((a, b) => KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind) || byText(a.file, b.file));
  const countOf = (kind) => result.hits.filter((hit) => hit.kind === kind).length;
  return {
    ...result,
    counts: { line: countOf('line'), name: countOf('name'), weak: countOf('weak') },
    notSearched: {
      // A folder that --dir names was searched after all.
      folders: foldersBelow.filter((real) => !searched.has(real)).length,
      otherFiles,
      otherEntries: beside.filter(({ real }) => !searched.has(real)).map(({ name }) => name),
    },
  };
}

// ---------------------------------------------------------------------------
// What is said
// ---------------------------------------------------------------------------

/**
 * @param {number} exit
 * @param {Options} options
 * @param {ReturnType<typeof searchRecords>} result
 * @returns {string[]}
 */
function linesOf(exit, options, result) {
  const { counts, hits, unreadable, notSearched } = result;
  const verdicts = [];
  if (hits.length === 0) verdicts.push(unreadable.length > 0 ? '読めた分では、記録に見つからない' : '記録に見つからない');
  else if (counts.line + counts.name === 0) verdicts.push('弱い当たりだけ');
  if (unreadable.length > 0) verdicts.push(`読めない物が在る（${unreadable.length}）`);
  const summary = [`line ${counts.line}・name ${counts.name}・weak ${counts.weak}`, ...verdicts].join(' — ');

  const lines = [
    summary,
    `席 ${options.seat}・Issue #${options.issue}・ほかの呼び名（--also）: ${options.also.length > 0 ? options.also.join('・') : '足していない'}`,
    `探した所: ${result.records} の runs/*（run ${result.runs}）と bug-rca`,
    ...result.dirs.map((dir) => `探した所（--dir）: ${dir}`),
    `読んだファイル ${result.files}・席が出たファイル ${result.seatFiles}（席だけ ${result.seatOnlyFiles}）・番号が出たファイル ${result.issueFiles}（番号だけ ${result.issueOnlyFiles}）`,
  ];
  if (result.seatFiles === 0) lines.push(`席 ${options.seat} は、読んだどのファイルにも出ない。打ち間違いでないかを見る`);
  if (result.issueFiles === 0) lines.push(`番号 ${options.issue} は、読んだどのファイルにも出ない。打ち間違いでないかを見る`);
  for (const { path: at, reason } of unreadable) lines.push(`読めない: ${at} — ${reason}`);
  for (const file of result.damaged) lines.push(`UTF-8 として壊れた字が在る: ${file}`);
  for (const hit of hits) {
    lines.push(`[${hit.kind}] ${hit.file} — 当たった呼び名: ${hit.seatAs.join('・')}`);
    lines.push(...hit.shown.map((row) => `  ${row}`));
    if (hit.rest > 0) lines.push(`  ほか ${hit.rest}`);
  }
  lines.push(`見ていない: 下のフォルダー ${notSearched.folders}・ほかの拡張子 ${notSearched.otherFiles}`);
  if (notSearched.otherEntries.length > 0) lines.push(`見ていない（記録のフォルダーのほかの物）: ${notSearched.otherEntries.join('・')}`);
  lines.push('見ていない（いつも）: ほかの作業木・mem・会話・GitHub', NEXT_STEPS[exit], LAST_LINE);
  return lines;
}

/** @param {Options} options @param {ReturnType<typeof searchRecords>} result */
function reportOf(exit, options, result) {
  return {
    exit,
    seat: options.seat,
    issue: options.issue,
    also: options.also,
    records: result.records,
    dirs: result.dirs,
    runs: result.runs,
    files: result.files,
    seatFiles: result.seatFiles,
    seatOnlyFiles: result.seatOnlyFiles,
    issueFiles: result.issueFiles,
    issueOnlyFiles: result.issueOnlyFiles,
    counts: result.counts,
    hits: result.hits.map(({ file, kind, seatAs, seatLines, issueLines, pairs }) => ({ file, kind, seatAs, seatLines, issueLines, pairs })),
    unreadable: result.unreadable,
    damaged: result.damaged,
    notSearched: result.notSearched,
  };
}

/** The one place the exit of a search is decided, once everything has been read. */
function exitOf({ unreadable, hits }) {
  if (unreadable.length > 0) return EXIT_UNREADABLE;
  return hits.length > 0 ? EXIT_FOUND : EXIT_NOT_FOUND;
}

/**
 * @param {string[]} argv
 * @param {Record<string, any>} [deps] `cwd`, `fs`, `stdout(line)` and `stderr(line)`
 * @returns {number}
 */
export function main(argv, deps = {}) {
  const stdout = deps.stdout ?? ((line) => process.stdout.write(`${line}\n`));
  const stderr = deps.stderr ?? ((line) => process.stderr.write(`${line}\n`));
  try {
    const parsed = parseArgs(argv);
    if ('error' in parsed) {
      stderr(`seat-involvement: ${visible(parsed.error)}`);
      for (const line of USAGE.split('\n')) stderr(line);
      return EXIT_USAGE;
    }
    const { options } = parsed;
    const result = searchRecords(options, deps.fs ?? nodeFs, deps.cwd ?? process.cwd());
    const exit = exitOf(result);
    if (options.json) stdout(JSON.stringify(reportOf(exit, options, result)));
    else for (const line of linesOf(exit, options, result)) stdout(visible(line));
    return exit;
  } catch (err) {
    try {
      stderr(`seat-involvement: unexpected: ${visible(err instanceof Error ? err.message : err)}`);
    } catch {
      // Nowhere is left to say it; the exit does.
    }
    return EXIT_UNEXPECTED;
  }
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

if (startedHere()) process.exitCode = main(process.argv.slice(2));
