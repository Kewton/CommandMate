/**
 * seat-involvement.mjs: before a review is asked of a seat, look for that seat and the Issue together in
 * the records (Issue #5000).
 *
 * The product's `main(argv, deps)` is called directly, on records this file makes under os.tmpdir(). No
 * real record is read. What cannot be read is a wrapper around `deps.fs`: no permission is changed and no
 * FIFO is made. Only B27 starts the product as a child, with an empty home.
 *
 * A row marked `[対照]` checks the test's own tools; every other row calls the product, or reads its text.
 *
 * What the lines for people are held to here, beside the words the specification gives:
 *   - the number of files with only one of the two is `席だけ n` and `番号だけ n`;
 *   - the distance of a weak pair is `離れた行数 n`, and what was left out is `ほか n`.
 *
 * @vitest-environment node
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import { defineTableTest } from '@tests/helpers/table-test';
import { makeTempDir, removeTempDir } from '@tests/helpers/temp-dir';
import { walkTree } from '@tests/helpers/tolerant-walk';
import { CLI_TOOL_IDS } from '@/lib/cli-tools/types';
import { TOOLS, main as productMain } from '../../../../scripts/orchestrate/seat-involvement.mjs';
import {
  type Counts,
  type Kind,
  type NumberPlace,
  type SeatInvolvementObservation,
  type SeatText,
  BLOCKED_NOTE,
  NOTE,
  NUMBERED_NOTE,
  seatInvolvementOracle,
} from './seat-involvement-5000.oracle';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const PRODUCT = path.join(REPO_ROOT, 'scripts/orchestrate/seat-involvement.mjs');
const CHILD_TIMEOUT_MS = 60_000;

const SEAT = 'claude-5';
const ISSUE = '5002';
const RUN = 'runs/2026-12-01';
const LATER_RUN = 'runs/2026-12-02';

const NOT_FOUND = '記録に見つからない';
const ONLY_WEAK = '弱い当たりだけ';
const MISTYPED = '打ち間違いでないかを見る';
const LAST_LINE = '記録に無い関わりは見つけられない。最後は席の本人の申告と PM の判断';

// ---------------------------------------------------------------------------
// The records
// ---------------------------------------------------------------------------

const temps: string[] = [];

afterEach(() => {
  for (const dir of temps.splice(0)) removeTempDir(dir);
});

/** By its real path: what is given and what is resolved are the same text on every platform. */
function mkTemp(): string {
  const dir = makeTempDir('seat-involvement-');
  temps.push(dir);
  return fs.realpathSync.native(dir);
}

type Files = Record<string, string | Buffer>;

function write(dir: string, files: Files): void {
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
}

/** Records with one run and one file that has neither the seat nor the number, beside `files`. */
function makeRecords(files: Files = {}): string {
  const records = path.join(mkTemp(), 'records');
  fs.mkdirSync(path.join(records, 'bug-rca'), { recursive: true });
  write(records, { [`${RUN}/plain.md`]: 'ほかの話の紙\n', ...files });
  return records;
}

const lines = (...text: string[]): string => `${text.join('\n')}\n`;

/** Text with one byte that no UTF-8 text has, on a line of its own. */
const damaged = (text: string): Buffer => Buffer.concat([Buffer.from(text), Buffer.from([0xff, 0x0a])]);

// ---------------------------------------------------------------------------
// A file system that answers falsely for one place
// ---------------------------------------------------------------------------

type AnyFunction = (...args: unknown[]) => unknown;
type Intercept = (name: string, args: unknown[], real: () => unknown) => unknown;

/** `fs`, with every function of it (and of `fs.promises`, and `.native`) going through `intercept`. */
function wrappedFs(intercept: Intercept): typeof fs {
  const wrapFunction = (fn: AnyFunction, name: string, self: object): AnyFunction =>
    new Proxy(fn, {
      apply: (target, _self, args: unknown[]) => intercept(name, args, () => Reflect.apply(target, self, args)),
      get(target, key) {
        const value: unknown = Reflect.get(target, key);
        return key === 'native' && typeof value === 'function' ? wrapFunction(value as AnyFunction, name, self) : value;
      },
    });
  const wrapObject = <T extends object>(object: T): T =>
    new Proxy(object, {
      get(target, key) {
        const value: unknown = Reflect.get(target, key);
        if (key === 'promises' && typeof value === 'object' && value !== null) return wrapObject(value);
        return typeof value === 'function' ? wrapFunction(value as AnyFunction, String(key), target) : value;
      },
    });
  return wrapObject(fs);
}

function placeOf(value: unknown): string | null {
  if (value instanceof URL) return fileURLToPath(value);
  if (typeof value === 'string' || Buffer.isBuffer(value)) return path.resolve(String(value));
  return null;
}

/** Whatever looks at `blocked`, or at something in it, fails with `code`. */
function blockedFs(blocked: string, code: 'EACCES' | 'ENOENT' = 'EACCES'): typeof fs {
  return wrappedFs((name, args, real) => {
    const place = placeOf(args[0]);
    if (place === null || (place !== blocked && !place.startsWith(blocked + path.sep))) return real();
    if (name === 'existsSync') return false;
    throw Object.assign(new Error(`${code}: ${name} '${place}'`), { code });
  });
}

const OPENS = /^(?:open|readFile|createReadStream|copyFile|cp)/;

/** Notes in `opened` every attempt to read what is in `place`, and refuses it. */
function closedFs(place: string, opened: string[], answer: Intercept = (_name, _args, real) => real()): typeof fs {
  return wrappedFs((name, args, real) => {
    if (placeOf(args[0]) === place && OPENS.test(name)) {
      opened.push(name);
      throw Object.assign(new Error(`EACCES: ${name} '${place}'`), { code: 'EACCES' });
    }
    return answer(name, args, real);
  });
}

const thenOrNow = (value: unknown, change: (settled: unknown) => unknown): unknown =>
  value instanceof Promise ? value.then(change) : change(value);

/** The regular file `place` is a FIFO to `lstat`, to `stat` and in the listing of its folder. */
function fifoFs(place: string, opened: string[]): typeof fs {
  return closedFs(place, opened, (name, args, real) => {
    if (/^l?stat(?:Sync)?$/.test(name) && placeOf(args[0]) === place) {
      return thenOrNow(real(), (stats) => {
        const mode = ((stats as fs.Stats).mode & ~fs.constants.S_IFMT) | fs.constants.S_IFIFO;
        return Object.create(stats as object, { mode: { value: mode } }) as unknown;
      });
    }
    if (/^readdir(?:Sync)?$/.test(name) && placeOf(args[0]) === path.dirname(place)) {
      return thenOrNow(real(), (entries) =>
        (entries as unknown[]).map((entry) =>
          entry instanceof fs.Dirent && entry.name === path.basename(place)
            ? (Object.create(entry, { isFile: { value: () => false }, isFIFO: { value: () => true } }) as unknown)
            : entry
        )
      );
    }
    return real();
  });
}

// ---------------------------------------------------------------------------
// The product, and what one search shows
// ---------------------------------------------------------------------------

type Main = (argv: string[], deps: Record<string, unknown>) => number | Promise<number>;

interface Pair {
  seatLine: number;
  issueLine: number;
  distance: number;
}
interface Hit {
  file: string;
  kind: string;
  seatAs: string[];
  seatLines: number[];
  issueLines: number[];
  pairs: Pair[];
}
interface Report {
  exit: number | null;
  seat: string;
  issue: unknown;
  also: string[];
  records: string;
  dirs: string[];
  runs: number;
  files: number;
  seatFiles: number;
  seatOnlyFiles: number;
  issueFiles: number;
  issueOnlyFiles: number;
  counts: Counts;
  hits: Hit[];
  unreadable: { path: string; reason: string }[];
  damaged: string[];
  notSearched: { folders: number; otherFiles: number; otherEntries: string[] };
}

interface Deps {
  fs?: typeof fs;
  cwd?: string;
  stdout?: (line: string) => void;
}
interface Answer {
  code: number;
  /** The lines of stdout, and of stderr. */
  out: string[];
  err: string[];
}

async function call(argv: string[], deps: Deps = {}): Promise<Answer> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await (productMain as Main)(argv, {
    cwd: deps.cwd ?? path.parse(REPO_ROOT).root,
    fs: deps.fs ?? fs,
    stdout: deps.stdout ?? ((line: string) => out.push(line)),
    stderr: (line: string) => err.push(line),
  });
  return { code, out, err };
}

interface Given {
  seat?: string;
  issue?: string;
  also?: string[];
  dir?: string[];
}

function request(records: string, given: Given = {}): string[] {
  return [
    ...['--records', records, '--seat', given.seat ?? SEAT, '--issue', given.issue ?? ISSUE],
    ...(given.also ?? []).flatMap((name) => ['--also', name]),
    ...(given.dir ?? []).flatMap((dir) => ['--dir', dir]),
  ];
}

interface Search {
  code: number;
  json: Report;
  /** The lines for people. */
  people: string[];
}

/** One search, asked for as JSON and again for people. */
async function search(records: string, given: Given = {}, deps: Deps = {}): Promise<Search> {
  const argv = request(records, given);
  const asJson = await call([...argv, '--json'], deps);
  const forPeople = await call(argv, deps);
  expect(forPeople.code, 'the exit is the same with and without --json').toBe(asJson.code);
  const json = JSON.parse(asJson.out.join('\n')) as Report;
  return { code: asJson.code, json, people: forPeople.out };
}

const seen = ({ code, json }: Search) => ({ exit: code, counts: json.counts, hits: json.hits });
const pathsOf = ({ json }: Search): string[] => [...new Set(json.unreadable.map((item) => item.path))].sort();
const shows = ({ people }: Search, text: string): boolean => people.some((line) => line.includes(text));
const firstLine = ({ people }: Search): string => people[0] ?? '(no line)';

const COUNTS: Record<Kind | 'none', Counts> = {
  line: { line: 1, name: 0, weak: 0 },
  name: { line: 0, name: 1, weak: 0 },
  weak: { line: 0, name: 0, weak: 1 },
  none: { line: 0, name: 0, weak: 0 },
};

/** The answer when the seat is in no file, and the number is in one. */
const SEAT_IN_NO_FILE = { exit: 0, counts: COUNTS.none, hits: [], seatFiles: 0, issueFiles: 1 };
const seenWithFiles = (result: Search) => ({
  ...seen(result),
  seatFiles: result.json.seatFiles,
  issueFiles: result.json.issueFiles,
});

/** One text on the only line of one note, and whether the search finds it as `line`. */
async function expectOnOneLine(text: string, given: Given, found: boolean, seatAs = given.seat ?? SEAT): Promise<void> {
  const records = makeRecords({ [NOTE]: lines(text) });
  const hit = { file: path.join(records, NOTE), kind: 'line', seatAs: [seatAs], seatLines: [1], issueLines: [1], pairs: [] };
  expect(seenWithFiles(await search(records, given))).toEqual(
    found ? { exit: 65, counts: COUNTS.line, hits: [hit], seatFiles: 1, issueFiles: 1 } : SEAT_IN_NO_FILE
  );
}

// ---------------------------------------------------------------------------
// Table A
// ---------------------------------------------------------------------------

async function observe(row: Record<string, unknown>): Promise<SeatInvolvementObservation> {
  const seat = row.seat as SeatText;
  const place = row.place as NumberPlace;
  const besideTheSeat: Partial<Record<NumberPlace, string>> = { 'same line': '#5002', '#50021': '#50021', '#15002': '#15002' };
  const records = makeRecords({
    [place === 'file name' ? NUMBERED_NOTE : NOTE]: lines(
      '# 記録',
      ['担当', seat === 'none' ? '未定' : seat, besideTheSeat[place] ?? '以上'].join(' '),
      '本文',
      place === 'other line' ? '対象 #5002' : '終わり'
    ),
    ...(row.other === 'unreadable' ? { [BLOCKED_NOTE]: 'claude-5 #5002\n' } : {}),
  });
  const result = await search(records, {}, { fs: blockedFs(path.join(records, BLOCKED_NOTE)) });
  return {
    missing: false,
    exit: result.code,
    reported: result.json.exit,
    counts: result.json.counts,
    hits: result.json.hits.map(({ file, kind, seatLines, issueLines }) => ({
      file: path.relative(records, file),
      kind,
      seatLines,
      issueLines,
    })),
    unreadable: result.json.unreadable.map((item) => path.relative(records, item.path)),
  };
}

defineTableTest<SeatInvolvementObservation>({
  name: 'table A: the text of the seat x the place of the number x another file (#5000)',
  axes: {
    seat: {
      values: ['claude-5', 'claude5', 'claude 5', 'Claude 5', 'claude-4・5', 'claude-50', 'claude-15', 'none'],
      neutral: 'none',
      alike: [
        { value: 'claude-50', reason: 'another seat, so it reads as no seat' },
        { value: 'claude-15', reason: 'another seat, so it reads as no seat' },
      ],
    },
    place: {
      values: ['same line', 'file name', 'other line', '#50021', '#15002', 'none'],
      neutral: 'none',
      alike: [
        { value: '#50021', reason: 'another Issue, so it reads as no number' },
        { value: '#15002', reason: 'another Issue, so it reads as no number' },
      ],
    },
    other: { values: ['none', 'unreadable'], neutral: 'none' },
  },
  oracle: seatInvolvementOracle,
  run: observe,
});

// ---------------------------------------------------------------------------
// Table B: the kinds of a hit
// ---------------------------------------------------------------------------

describe('the kinds of a hit (#5000)', () => {
  it.each([
    { title: 'with the number too: line', first: '# #5002 の照らし — claude-45', kind: 'line', issueLines: [1] },
    { title: 'without the number: name', first: '# 照らし — claude-45', kind: 'name', issueLines: [] },
  ] satisfies { title: string; first: string; kind: Kind; issueLines: number[] }[])(
    'B1 the number is in the file name and the seat on the first line, $title',
    async ({ first, kind, issueLines }) => {
      const name = `${RUN}/check-spec-5002-p1.md`;
      const records = makeRecords({ [name]: lines(first, '', '結論: 進めてよい') });
      expect(seen(await search(records, { seat: 'claude-45' }))).toEqual({
        exit: 65,
        counts: COUNTS[kind],
        hits: [{ file: path.join(records, name), kind, seatAs: ['claude-45'], seatLines: [1], issueLines, pairs: [] }],
      });
    }
  );

  it('B1b the paper of the cause is weak and the index beside it is line: both come out of bug-rca', async () => {
    const records = makeRecords({
      'bug-rca/index.md': lines('# 塊の一覧', '| k19 | #5002 | claude-48 |'),
      'bug-rca/k19-wait.md': lines('# 待ちの塊', '根: #5002', '書いた人: claude-48'),
    });
    const common = { seatAs: ['claude-48'] };
    expect(seen(await search(records, { seat: 'claude-48' }))).toEqual({
      exit: 65,
      counts: { line: 1, name: 0, weak: 1 },
      hits: [
        { ...common, file: path.join(records, 'bug-rca/index.md'), kind: 'line', seatLines: [2], issueLines: [2], pairs: [] },
        {
          ...common,
          file: path.join(records, 'bug-rca/k19-wait.md'),
          kind: 'weak',
          seatLines: [3],
          issueLines: [2],
          pairs: [{ seatLine: 3, issueLine: 2, distance: 1 }],
        },
      ],
    });
  });

  it.each([
    { title: 'the seat in the file name, the number in the text', name: 'return-claude-45.md', text: '#5002 の返し\n', issueLines: [1] },
    { title: 'both in the file name of an empty file', name: 'return-claude-45-5002.md', text: '', issueLines: [] },
  ])('B2 $title: name', async ({ name, text, issueLines }) => {
    const records = makeRecords({ [`${RUN}/${name}`]: text });
    const file = path.join(records, RUN, name);
    expect(seen(await search(records, { seat: 'claude-45' }))).toEqual({
      exit: 65,
      counts: COUNTS.name,
      hits: [{ file, kind: 'name', seatAs: ['claude-45'], seatLines: [], issueLines, pairs: [] }],
    });
  });

  it('B3 a file with both the line form and the weak form is one hit: line', async () => {
    const records = makeRecords({ [NOTE]: lines('claude-5 に頼む', '#5002', '本文', 'claude-5 の #5002') });
    expect(seen(await search(records))).toEqual({
      exit: 65,
      counts: COUNTS.line,
      hits: [
        { file: path.join(records, NOTE), kind: 'line', seatAs: [SEAT], seatLines: [1, 4], issueLines: [2, 4], pairs: [] },
      ],
    });
  });

  const WEAK_FILES: Files = {
    [`${RUN}/weak-a.md`]: lines('claude-5', '#5002'),
    [`${RUN}/weak-b.md`]: lines('#5002', 'claude-5'),
  };

  it.each<{ title: string; files: Files; first: string; onlyWeak: boolean }>([
    { title: 'only weak hits: it says so', files: WEAK_FILES, first: 'line 0・name 0・weak 2', onlyWeak: true },
    {
      title: 'a line hit too: it does not say so',
      files: { ...WEAK_FILES, [NOTE]: 'claude-5 #5002\n' },
      first: 'line 1・name 0・weak 2',
      onlyWeak: false,
    },
  ])('B4 $title, and the first line has the three numbers', async ({ files, first, onlyWeak }) => {
    const result = await search(makeRecords(files));
    expect({
      exit: result.code,
      numbers: firstLine(result).includes(first),
      onlyWeakFirst: firstLine(result).includes(ONLY_WEAK),
      onlyWeakAnywhere: shows(result, ONLY_WEAK),
    }).toEqual({ exit: 65, numbers: true, onlyWeakFirst: onlyWeak, onlyWeakAnywhere: onlyWeak });
  });
});

describe('weak pairs that are as near as each other (#5000)', () => {
  it.each([
    {
      title: 'a number above and one below the seat: the one above',
      text: ['#5002', '本文', 'claude-5', '本文', '#5002'],
      pairs: [{ seatLine: 3, issueLine: 1, distance: 2 }],
    },
    {
      title: 'two lines of the seat around one number: the upper line of the seat first',
      text: ['本文', '本文', 'claude-5', '本文', '本文', '#5002', '本文', '本文', 'claude-5'],
      pairs: [
        { seatLine: 3, issueLine: 6, distance: 3 },
        { seatLine: 9, issueLine: 6, distance: 3 },
      ],
    },
  ])('B35 $title', async ({ text, pairs }) => {
    const result = await search(makeRecords({ [NOTE]: lines(...text) }));
    expect({ exit: result.code, counts: result.json.counts, pairs: result.json.hits.map((hit) => hit.pairs) }).toEqual({
      exit: 65,
      counts: COUNTS.weak,
      pairs: [pairs],
    });
  });
});

// ---------------------------------------------------------------------------
// Table B: how a seat and a number are written
// ---------------------------------------------------------------------------

describe('how a seat and a number are written (#5000)', () => {
  it.each([
    { text: 'claude-44〜48', seat: 'claude-43', found: false },
    { text: 'claude-44〜48', seat: 'claude-44', found: true },
    { text: 'claude-44〜48', seat: 'claude-46', found: true },
    { text: 'claude-44〜48', seat: 'claude-48', found: true },
    { text: 'claude-44〜48', seat: 'claude-49', found: false },
    { text: 'claude-4/5', seat: 'claude-5', found: true },
    { text: 'claude-4・5・6', seat: 'claude-6', found: true },
    { text: 'claude-4・50', seat: 'claude-5', found: false },
    { text: 'claude-3、12-27', seat: 'claude-12', found: false },
  ])('B5 seats in a row, `$text` for $seat: found $found', async ({ text, seat, found }) => {
    await expectOnOneLine(`${text} が #5002 を見た`, { seat }, found);
  });

  it.each([
    { text: 'claude-5', found: false },
    { text: 'claude 5', found: false },
    { text: 'claude5', found: false },
    { text: 'claude_5', found: false },
    { text: 'claude-opus', found: false },
    { text: 'claude に頼む', found: true },
  ])('B6 the seat without a number, `claude` in `$text`: found $found', async ({ text, found }) => {
    await expectOnOneLine(`${text} #5002`, { seat: 'claude' }, found);
  });

  it.each([
    { seat: 'codex', text: 'codex-2', found: false },
    { seat: 'codex', text: 'codex の返し', found: true },
    { seat: 'opencode', text: 'opencode-v2', found: false },
  ])('B7 `$seat` in the text `$text`: found $found', async ({ seat, text, found }) => {
    await expectOnOneLine(`${text} #5002`, { seat }, found);
  });

  it.each([
    { seat: 'codex', name: 'req-codex-5002-x.md', found: true },
    { seat: 'codex', name: 'codex-review-5002.md', found: true },
    { seat: 'codex', name: 'codex-2-5002.md', found: false },
    { seat: 'opencode', name: 'opencode-v2-5002.md', found: false },
  ])('B7 `$seat` in the file name `$name`: found $found', async ({ seat, name, found }) => {
    const records = makeRecords({ [`${RUN}/${name}`]: '本文\n' });
    const file = path.join(records, RUN, name);
    const hit = { file, kind: 'name', seatAs: [seat], seatLines: [], issueLines: [], pairs: [] };
    expect(seenWithFiles(await search(records, { seat }))).toEqual(
      found ? { exit: 65, counts: COUNTS.name, hits: [hit], seatFiles: 1, issueFiles: 1 } : SEAT_IN_NO_FILE
    );
  });

  it.each([
    { text: 'L1', found: true },
    { text: 'L10', found: false },
    { text: 'XL1', found: false },
    { text: 'l1', found: false },
  ])('B8 another name of the seat, `--also L1` in `$text`: found $found', async ({ text, found }) => {
    await expectOnOneLine(`${text} が #5002 を見た`, { also: ['L1'] }, found, 'L1');
  });

  it.each<{ title: string; also: string[]; says: boolean }>([
    { title: 'none was given', also: [], says: true },
    { title: 'one was given', also: ['L1'], says: false },
  ])('B9 whether other names were added is told: $title', async ({ also, says }) => {
    const result = await search(makeRecords(), { also });
    expect({ exit: result.code, also: result.json.also, says: shows(result, '足していない') }).toEqual({ exit: 0, also, says });
  });

  it.each(['5002-p1b', 'issue-5002', 'run-5002.jsonl', '#5002'])(
    'B10 the number written as `%s` in the text is found',
    async (text) => {
      await expectOnOneLine(`claude-5 ${text}`, {}, true);
    }
  );

  it('B10 a .jsonl file is read, and the number in its name is found', async () => {
    const name = `${RUN}/run-5002.jsonl`;
    const records = makeRecords({ [name]: '{"seat":"claude-5"}\n' });
    expect(seen(await search(records))).toEqual({
      exit: 65,
      counts: COUNTS.name,
      hits: [{ file: path.join(records, name), kind: 'name', seatAs: [SEAT], seatLines: [1], issueLines: [], pairs: [] }],
    });
  });

  it('B39 seats in a row written from the last to the first, `claude-48〜44` for claude-46: found', async () => {
    await expectOnOneLine('claude-48〜44 が #5002 を見た', { seat: 'claude-46' }, true);
  });

  it.each([
    { text: 'xclaude-5 #5002', seat: SEAT, found: false },
    { text: 'claude-5a #5002', seat: SEAT, found: false },
    { text: 'claude_5 #5002', seat: SEAT, found: true },
    { text: 'claude-4・5002', seat: 'claude-50', found: false },
  ])('B32 the edges of a seat, $seat in `$text`: found $found', async ({ text, seat, found }) => {
    await expectOnOneLine(text, { seat }, found);
  });
});

// ---------------------------------------------------------------------------
// Table B: what cannot be read
// ---------------------------------------------------------------------------

describe('what cannot be read is never read as not found (#5000)', () => {
  it.each([
    { title: 'is not there', asFile: false },
    { title: 'is a file', asFile: true },
  ])('B11 the folder of the records $title: 61, with its place', async ({ asFile }) => {
    const records = path.join(mkTemp(), 'records');
    if (asFile) fs.writeFileSync(records, 'claude-5 #5002\n');
    const result = await search(records);
    expect({ exit: result.code, named: pathsOf(result).includes(records), shown: shows(result, records) }).toEqual({
      exit: 61,
      named: true,
      shown: true,
    });
  });

  it.each<{ title: string; gone: string; kept: string; dir: string[] }>([
    { title: 'runs', gone: 'runs', kept: 'bug-rca/index.md', dir: [] },
    { title: 'bug-rca', gone: 'bug-rca', kept: NOTE, dir: [] },
    { title: 'the folder of --dir', gone: 'more', kept: NOTE, dir: ['more'] },
  ])('B11 $title is not there: 61, with its place, and the rest is searched', async ({ gone, kept, dir }) => {
    const records = makeRecords({ [kept]: 'claude-5 #5002\n' });
    fs.rmSync(path.join(records, gone), { recursive: true, force: true });
    const place = path.join(records, gone);
    const result = await search(records, { dir: dir.map((name) => path.join(records, name)) });
    expect({ exit: result.code, counts: result.json.counts, unreadable: pathsOf(result), shown: shows(result, place) }).toEqual({
      exit: 61,
      counts: COUNTS.line,
      unreadable: [place],
      shown: true,
    });
  });

  it('B12 there is a run and no file to read: 61, and something is named as not read', async () => {
    const records = makeRecords();
    fs.rmSync(path.join(records, RUN, 'plain.md'));
    const result = await search(records);
    expect({ exit: result.code, runs: result.json.runs, files: result.json.files, named: pathsOf(result).length > 0 }).toEqual({
      exit: 61,
      runs: 1,
      files: 0,
      named: true,
    });
  });

  it('B12 there is no run, and one file in bug-rca: 61, and the folder of the runs is named', async () => {
    const records = makeRecords({ 'bug-rca/index.md': '塊の一覧\n' });
    fs.rmSync(path.join(records, RUN), { recursive: true });
    const result = await search(records);
    expect({ exit: result.code, runs: result.json.runs, files: result.json.files, unreadable: pathsOf(result) }).toEqual({
      exit: 61,
      runs: 0,
      files: 1,
      unreadable: [path.join(records, 'runs')],
    });
  });

  it.each([
    { title: 'a file is denied', blocked: `${RUN}/a.md`, code: 'EACCES' },
    { title: 'the folder of a run is denied', blocked: 'runs/2026-11-30', code: 'EACCES' },
    { title: 'a file is gone after it was listed', blocked: `${RUN}/a.md`, code: 'ENOENT' },
  ] satisfies { title: string; blocked: string; code: 'EACCES' | 'ENOENT' }[])(
    'B13 $title: 61, with its place, and the rest is read',
    async ({ blocked, code }) => {
      const records = makeRecords({
        [blocked.endsWith('.md') ? blocked : `${blocked}/a.md`]: '本文\n',
        [`${LATER_RUN}/b.md`]: '本文\n',
        'bug-rca/index.md': '塊の一覧\n',
      });
      const place = path.join(records, blocked);
      const result = await search(records, {}, { fs: blockedFs(place, code) });
      expect({ exit: result.code, files: result.json.files, unreadable: pathsOf(result), shown: shows(result, place) }).toEqual({
        exit: 61,
        files: 3,
        unreadable: [place],
        shown: true,
      });
    }
  );

  it('B14 hits and a file that cannot be read: 61, and every hit comes out with its line', async () => {
    const records = makeRecords({
      [`${RUN}/a-blocked.md`]: '本文\n',
      [`${RUN}/strong.md`]: 'ひとつ目 claude-5 #5002\n',
      [`${RUN}/named-5002.md`]: 'ふたつ目 claude-5\n',
      [`${RUN}/loose.md`]: lines('みっつ目 claude-5', '対象は #5002'),
    });
    const at = (name: string): string => path.join(records, RUN, name);
    const result = await search(records, {}, { fs: blockedFs(at('a-blocked.md')) });
    expect(seen(result)).toEqual({
      exit: 61,
      counts: { line: 1, name: 1, weak: 1 },
      hits: [
        { file: at('strong.md'), kind: 'line', seatAs: [SEAT], seatLines: [1], issueLines: [1], pairs: [] },
        { file: at('named-5002.md'), kind: 'name', seatAs: [SEAT], seatLines: [1], issueLines: [], pairs: [] },
        {
          file: at('loose.md'),
          kind: 'weak',
          seatAs: [SEAT],
          seatLines: [1],
          issueLines: [2],
          pairs: [{ seatLine: 1, issueLine: 2, distance: 1 }],
        },
      ],
    });
    const wanted = ['strong.md', 'ひとつ目', 'named-5002.md', 'ふたつ目', 'loose.md', 'みっつ目', 'a-blocked.md'];
    expect(wanted.filter((text) => !shows(result, text))).toEqual([]);
    expect(firstLine(result)).toContain('line 1・name 1・weak 1');
    expect(firstLine(result)).toContain('読めない');
  });

  it('B15 a file with NUL in it, as UTF-16 has: 61, with its place', async () => {
    const records = makeRecords({ [NOTE]: Buffer.from('claude-5 #5002\n', 'utf16le') });
    const result = await search(records);
    expect({ ...seen(result), unreadable: pathsOf(result) }).toEqual({
      exit: 61,
      counts: COUNTS.none,
      hits: [],
      unreadable: [path.join(records, NOTE)],
    });
  });

  it.each<{ title: string; text: string; also: string[]; exit: number; counts: Counts }>([
    { title: 'nothing is found', text: '本文\n', also: [], exit: 0, counts: COUNTS.none },
    { title: 'there is a hit', text: 'claude-5 #5002\n', also: [], exit: 65, counts: COUNTS.line },
    { title: 'another name is not only letters and digits', text: '本文\n', also: ['審判'], exit: 61, counts: COUNTS.none },
    { title: 'another name is only letters and digits', text: '本文\n', also: ['L1'], exit: 0, counts: COUNTS.none },
  ])('B16 a file with damaged UTF-8, $title: $exit, and the file is named', async ({ text, also, exit, counts }) => {
    const records = makeRecords({ [NOTE]: damaged(text) });
    const file = path.join(records, NOTE);
    const result = await search(records, { also });
    expect({ exit: result.code, counts: result.json.counts, damaged: result.json.damaged, shown: shows(result, file) }).toEqual({
      exit,
      counts,
      damaged: [file],
      shown: true,
    });
  });

  it('B17 a link to a regular file in the same folder is read', async () => {
    const records = makeRecords({ [`${RUN}/real.md`]: 'claude-5 #5002\n' });
    const at = (name: string): string => path.join(records, RUN, name);
    fs.symlinkSync(at('real.md'), at('link.md'));
    const common = { kind: 'line', seatAs: [SEAT], seatLines: [1], issueLines: [1], pairs: [] };
    const result = await search(records);
    expect({ ...seen(result), unreadable: pathsOf(result) }).toEqual({
      exit: 65,
      counts: { line: 2, name: 0, weak: 0 },
      hits: [
        { ...common, file: at('link.md') },
        { ...common, file: at('real.md') },
      ],
      unreadable: [],
    });
  });

  it.each([
    { title: 'a file outside the records', target: '../../../outside.md' },
    { title: 'a file in another run', target: '../2026-12-02/other.txt' },
    { title: 'nothing', target: 'nowhere.md' },
    { title: 'itself', target: 'link.md' },
  ])('B17 a link to $title: 61, with its place, and it is not read', async ({ target }) => {
    const records = makeRecords({ [`${LATER_RUN}/other.txt`]: 'claude-5 #5002\n' });
    fs.writeFileSync(path.join(path.dirname(records), 'outside.md'), 'claude-5 #5002\n');
    const link = path.join(records, RUN, 'link.md');
    fs.symlinkSync(target, link);
    const result = await search(records);
    expect({ ...seen(result), unreadable: pathsOf(result) }).toEqual({
      exit: 61,
      counts: COUNTS.none,
      hits: [],
      unreadable: [link],
    });
  });

  it('B17 the folder of a run is itself a link, to another run: 61, with its place', async () => {
    const records = makeRecords();
    const link = path.join(records, LATER_RUN);
    fs.symlinkSync(path.join(records, RUN), link);
    const result = await search(records);
    expect({ exit: result.code, unreadable: pathsOf(result), shown: shows(result, link) }).toEqual({
      exit: 61,
      unreadable: [link],
      shown: true,
    });
  });

  it('B34 a folder with the name of a record: 61, with its place, and it is not opened', async () => {
    const records = makeRecords();
    const place = path.join(records, RUN, 'folder.md');
    fs.mkdirSync(place);
    const opened: string[] = [];
    const result = await search(records, {}, { fs: closedFs(place, opened) });
    expect({ exit: result.code, unreadable: pathsOf(result), opened }).toEqual({ exit: 61, unreadable: [place], opened: [] });
  });

  it('B34 a FIFO with the name of a record: 61, with its place, and it is not opened', async () => {
    const records = makeRecords({ [`${RUN}/pipe.md`]: 'claude-5 #5002\n' });
    const place = path.join(records, RUN, 'pipe.md');
    const opened: string[] = [];
    const result = await search(records, {}, { fs: fifoFs(place, opened) });
    expect({ exit: result.code, unreadable: pathsOf(result), opened }).toEqual({ exit: 61, unreadable: [place], opened: [] });
  });
});

// ---------------------------------------------------------------------------
// Table B: where it looks, and what it says
// ---------------------------------------------------------------------------

describe('where it looks (#5000)', () => {
  const HIDDEN_HITS: Files = {
    [`${RUN}/sub/deep.md`]: 'claude-5 #5002\n',
    'bug-rca/old/deep.md': 'claude-5 #5002\n',
    [`${RUN}/a.txt`]: 'claude-5 #5002\n',
    [`${RUN}/b.log`]: 'claude-5 #5002\n',
    'bug-rca/c.json': 'claude-5 #5002\n',
    'plans/plan.md': 'claude-5 #5002\n',
    'queue.md': 'claude-5 #5002\n',
  };

  it('B18 folders below, other extensions and the rest of the records are not searched, and are named', async () => {
    const result = await search(makeRecords(HIDDEN_HITS));
    const { folders, otherFiles, otherEntries } = result.json.notSearched;
    expect({ ...seen(result), folders, otherFiles, otherEntries: [...otherEntries].sort() }).toEqual({
      exit: 0,
      counts: COUNTS.none,
      hits: [],
      folders: 2,
      otherFiles: 3,
      otherEntries: ['plans', 'queue.md'],
    });
    const wanted = ['plans', 'queue.md', 'ほかの作業木', 'mem', '会話', 'GitHub'];
    expect(wanted.filter((text) => !shows(result, text))).toEqual([]);
  });

  it('B19 a folder given with --dir is searched too', async () => {
    const records = makeRecords(HIDDEN_HITS);
    const dir = path.join(records, RUN, 'sub');
    const result = await search(records, { dir: [dir] });
    expect({ ...seen(result), dirs: result.json.dirs }).toEqual({
      exit: 65,
      counts: COUNTS.line,
      hits: [{ file: path.join(dir, 'deep.md'), kind: 'line', seatAs: [SEAT], seatLines: [1], issueLines: [1], pairs: [] }],
      dirs: [dir],
    });
  });

  it('B29 a relative place of the records is taken from where it is run, and shown as an absolute one', async () => {
    const records = makeRecords({ [NOTE]: 'claude-5 #5002\n' });
    const result = await search('records', {}, { cwd: path.dirname(records) });
    expect({ exit: result.code, records: result.json.records, files: result.json.hits.map((hit) => hit.file), shown: shows(result, records) }).toEqual({
      exit: 65,
      records,
      files: [path.join(records, NOTE)],
      shown: true,
    });
  });

  it('B36 people are told by which name a file was hit, and how much was not searched', async () => {
    const records = makeRecords({ ...HIDDEN_HITS, [NOTE]: 'L1 が #5002 を見た\n' });
    const result = await search(records, { also: ['L1'] });
    const hitLine = result.people.find((line) => line.includes(path.join(records, NOTE))) ?? '(no such line)';
    expect({
      exit: result.code,
      hitBy: hitLine.includes('当たった呼び名: L1'),
      folders: shows(result, '下のフォルダー 2'),
      otherFiles: shows(result, 'ほかの拡張子 3'),
    }).toEqual({ exit: 65, hitBy: true, folders: true, otherFiles: true });
  });

  it('B37 a relative place of --dir is taken from where it is run, and shown as an absolute one', async () => {
    const records = makeRecords();
    const root = path.dirname(records);
    write(root, { 'more/deep.md': 'claude-5 #5002\n' });
    const dir = path.join(root, 'more');
    const result = await search(records, { dir: ['more'] }, { cwd: root });
    expect({ exit: result.code, dirs: result.json.dirs, files: result.json.hits.map((hit) => hit.file), shown: shows(result, dir) }).toEqual({
      exit: 65,
      dirs: [dir],
      files: [path.join(dir, 'deep.md')],
      shown: true,
    });
  });

  it('B38 --dir names a run that is searched anyway: each file is read and hit once', async () => {
    const records = makeRecords({ [NOTE]: 'claude-5 #5002\n' });
    const result = await search(records, { dir: [path.join(records, RUN)] });
    expect({ ...seenWithFiles(result), files: result.json.files }).toEqual({
      exit: 65,
      counts: COUNTS.line,
      hits: [{ file: path.join(records, NOTE), kind: 'line', seatAs: [SEAT], seatLines: [1], issueLines: [1], pairs: [] }],
      seatFiles: 1,
      issueFiles: 1,
      files: 2,
    });
  });

  it.each([
    { title: 'the first by name', withHit: RUN, without: LATER_RUN },
    { title: 'the last by name', withHit: LATER_RUN, without: RUN },
  ])('B33 of two runs only $title has the seat and the number: 65', async ({ withHit, without }) => {
    const records = makeRecords({ [`${withHit}/hit.md`]: 'claude-5 #5002\n', [`${without}/other.md`]: '本文\n' });
    const result = await search(records);
    expect({ exit: result.code, runs: result.json.runs, files: result.json.hits.map((hit) => hit.file) }).toEqual({
      exit: 65,
      runs: 2,
      files: [path.join(records, withHit, 'hit.md')],
    });
  });
});

describe('what it says (#5000)', () => {
  it('B20 nothing is found: it says not found in the records, and never that the seat is not involved', async () => {
    const result = await search(makeRecords());
    const all = [...result.people, JSON.stringify(result.json)].join('\n');
    expect({
      exit: result.code,
      notFound: firstLine(result).includes(NOT_FOUND),
      notInvolved: ['関わりなし', '関わり無し'].filter((text) => all.includes(text)),
    }).toEqual({ exit: 0, notFound: true, notInvolved: [] });
  });

  it.each([
    { exit: 0, text: '本文\n', blocked: false },
    { exit: 65, text: 'claude-5 #5002\n', blocked: false },
    { exit: 61, text: '本文\n', blocked: true },
  ])('B21 the last line at $exit is what the records cannot show', async ({ exit, text, blocked }) => {
    const records = makeRecords({ [NOTE]: text });
    const result = await search(records, {}, blocked ? { fs: blockedFs(path.join(records, NOTE)) } : {});
    expect({ exit: result.code, last: result.people[result.people.length - 1] }).toEqual({ exit, last: LAST_LINE });
  });

  /** The numbers behind `mark` in the lines for people, in the order they are shown, each once. */
  const shownNumbers = ({ people }: Search, mark: string): number[] => [
    ...new Set([...people.join('\n').matchAll(new RegExp(`${mark}(\\d+)`, 'g'))].map((found) => Number(found[1]))),
  ];

  it('B22 weak: the three nearest pairs with their distances, the rest counted, all in the JSON', async () => {
    const seatRows = [1, 2, 3, 4, 5, 6, 7, 20, 30, 40];
    const issueRows = [23, 31, 42];
    const text = Array.from({ length: 45 }, (_, index) => {
      const row = index + 1;
      if (seatRows.includes(row)) return `seat-row-${row} claude-5`;
      return issueRows.includes(row) ? `issue-row-${row} #5002` : '本文';
    });
    const records = makeRecords({ [NOTE]: lines(...text) });
    const result = await search(records);
    expect(seen(result)).toEqual({
      exit: 65,
      counts: COUNTS.weak,
      hits: [
        {
          file: path.join(records, NOTE),
          kind: 'weak',
          seatAs: [SEAT],
          seatLines: [1, 2, 3, 4, 5, 6, 7, 20, 30, 40],
          issueLines: [23, 31, 42],
          pairs: [
            { seatLine: 30, issueLine: 31, distance: 1 },
            { seatLine: 40, issueLine: 42, distance: 2 },
            { seatLine: 20, issueLine: 23, distance: 3 },
            { seatLine: 7, issueLine: 23, distance: 16 },
            { seatLine: 6, issueLine: 23, distance: 17 },
            { seatLine: 5, issueLine: 23, distance: 18 },
            { seatLine: 4, issueLine: 23, distance: 19 },
            { seatLine: 3, issueLine: 23, distance: 20 },
            { seatLine: 2, issueLine: 23, distance: 21 },
            { seatLine: 1, issueLine: 23, distance: 22 },
          ],
        },
      ],
    });
    expect({
      seats: shownNumbers(result, 'seat-row-'),
      issues: shownNumbers(result, 'issue-row-'),
      distances: shownNumbers(result, '離れた行数 '),
      rest: shows(result, 'ほか 7'),
    }).toEqual({ seats: [30, 40, 20], issues: [31, 42, 23], distances: [1, 2, 3], rest: true });
  });

  it('B22 name: the first three lines, the rest counted, all in the JSON', async () => {
    const rows = [1, 2, 3, 4, 5].map((row) => `seat-row-${row} claude-5`);
    const result = await search(makeRecords({ [NUMBERED_NOTE]: lines(...rows) }));
    expect({
      kinds: result.json.hits.map((hit) => hit.kind),
      seatLines: result.json.hits.map((hit) => hit.seatLines),
      shown: shownNumbers(result, 'seat-row-'),
      rest: shows(result, 'ほか 2'),
    }).toEqual({ kinds: ['name'], seatLines: [[1, 2, 3, 4, 5]], shown: [1, 2, 3], rest: true });
  });

  it('B22 line: the first three lines that have both, the rest counted, all in the JSON', async () => {
    const rows = [2, 3, 4, 5, 6, 7].map((row) => `both-row-${row} claude-5 #5002`);
    const result = await search(makeRecords({ [NOTE]: lines('seat-row-1 claude-5', ...rows) }));
    expect({
      kinds: result.json.hits.map((hit) => hit.kind),
      seatLines: result.json.hits.map((hit) => hit.seatLines),
      issueLines: result.json.hits.map((hit) => hit.issueLines),
      shown: shownNumbers(result, 'both-row-'),
      seatAlone: shownNumbers(result, 'seat-row-'),
      rest: shows(result, 'ほか 3'),
    }).toEqual({
      kinds: ['line'],
      seatLines: [[1, 2, 3, 4, 5, 6, 7]],
      issueLines: [[2, 3, 4, 5, 6, 7]],
      shown: [2, 3, 4],
      seatAlone: [],
      rest: true,
    });
  });

  it('B23 a line of ten thousand characters: at most 160 of them are shown, with the seat and the number', async () => {
    const result = await search(makeRecords({ [NOTE]: `${'あ'.repeat(5000)}claude-5 に #5002${'い'.repeat(5000)}\n` }));
    const excerpts = result.people.flatMap((line) => line.match(/あ*claude-5 に #5002い*/g) ?? []);
    expect({
      exit: result.code,
      excerpts: excerpts.length,
      within: excerpts.every((text) => text.length <= 160),
      longest: Math.max(0, ...result.people.map((line) => (line.match(/[あい]/g) ?? []).length)) <= 160,
    }).toEqual({ exit: 65, excerpts: 1, within: true, longest: true });
  });

  it('B23 a line with control characters: none is shown, and there are as many lines as without them', async () => {
    const plain = await search(makeRecords({ [NOTE]: 'claude-5 に #5002 を頼む\n' }));
    const result = await search(makeRecords({ [NOTE]: 'claude-5 \u001b[31mに\u2028 #5002 \u202eを頼む\n' }));
    expect({
      exit: result.code,
      controls: result.people.filter((line) => /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(line)),
      both: result.people.some((line) => line.includes('claude-5 ') && line.includes('#5002 ')),
      sameNumberOfLines: result.people.length === plain.people.length,
    }).toEqual({ exit: 65, controls: [], both: true, sameNumberOfLines: true });
  });

  const filesOf = ({ json }: Search) => ({
    seatFiles: json.seatFiles,
    seatOnlyFiles: json.seatOnlyFiles,
    issueFiles: json.issueFiles,
    issueOnlyFiles: json.issueOnlyFiles,
  });
  const SEAT_ONLY: Files = { [`${RUN}/s1.md`]: 'claude-5\n', [`${RUN}/s2.md`]: 'claude-5\n' };
  const NUMBER_ONLY: Files = { [`${RUN}/n1.md`]: '#5002\n', [`${RUN}/n2.md`]: '#5002\n', [`${RUN}/n3.md`]: '#5002\n' };

  it.each<{ title: string; files: Files; exit: number; seatFiles: number; issueFiles: number }>([
    { title: 'no hit', files: {}, exit: 0, seatFiles: 2, issueFiles: 3 },
    { title: 'one hit', files: { [NOTE]: 'claude-5 #5002\n' }, exit: 65, seatFiles: 3, issueFiles: 4 },
  ])(
    'B31 two files with only the seat and three with only the number, $title: the numbers of files are told',
    async ({ files, exit, seatFiles, issueFiles }) => {
      const result = await search(makeRecords({ ...SEAT_ONLY, ...NUMBER_ONLY, ...files }));
      expect({
        exit: result.code,
        ...filesOf(result),
        seatOnlyShown: shows(result, '席だけ 2'),
        issueOnlyShown: shows(result, '番号だけ 3'),
        mistyped: shows(result, MISTYPED),
      }).toEqual({
        exit,
        seatFiles,
        seatOnlyFiles: 2,
        issueFiles,
        issueOnlyFiles: 3,
        seatOnlyShown: true,
        issueOnlyShown: true,
        mistyped: false,
      });
    }
  );

  it.each<{ title: string; files: Files; seatFiles: number; issueFiles: number; named: string[] }>([
    { title: 'the seat', files: NUMBER_ONLY, seatFiles: 0, issueFiles: 3, named: [SEAT] },
    { title: 'the number', files: SEAT_ONLY, seatFiles: 2, issueFiles: 0, named: [ISSUE] },
  ])('B31 $title is in no file: 0, and it asks whether that one was mistyped', async ({ files, seatFiles, issueFiles, named }) => {
    const result = await search(makeRecords(files));
    const asking = result.people.filter((line) => line.includes(MISTYPED)).join('\n');
    expect({ exit: result.code, ...filesOf(result), named: [SEAT, ISSUE].filter((text) => asking.includes(text)) }).toEqual({
      exit: 0,
      seatFiles,
      seatOnlyFiles: seatFiles,
      issueFiles,
      issueOnlyFiles: issueFiles,
      named,
    });
  });
});

// ---------------------------------------------------------------------------
// Table B: the arguments, and what it must not do
// ---------------------------------------------------------------------------

describe('the arguments (#5000)', () => {
  it.each<{ title: string; argv: (records: string) => string[] }>([
    { title: 'nothing at all', argv: () => [] },
    { title: 'no --records', argv: () => ['--seat', SEAT, '--issue', ISSUE] },
    { title: 'no --seat', argv: (records) => ['--records', records, '--issue', ISSUE] },
    { title: 'no --issue', argv: (records) => ['--records', records, '--seat', SEAT] },
    { title: 'an unknown key', argv: (records) => [...request(records), '--force'] },
    { title: '--records twice', argv: (records) => [...request(records), '--records', records] },
    { title: '--seat twice', argv: (records) => [...request(records), '--seat', SEAT] },
    { title: '--issue twice', argv: (records) => [...request(records), '--issue', ISSUE] },
    { title: '--issue #5002', argv: (records) => request(records, { issue: '#5002' }) },
    { title: '--issue 05002', argv: (records) => request(records, { issue: '05002' }) },
    { title: '--issue 0', argv: (records) => request(records, { issue: '0' }) },
    { title: '--seat claude-', argv: (records) => request(records, { seat: 'claude-' }) },
    { title: '--seat claud-45', argv: (records) => request(records, { seat: 'claud-45' }) },
    { title: '--seat claude45', argv: (records) => request(records, { seat: 'claude45' }) },
    { title: '--seat Claude-45', argv: (records) => request(records, { seat: 'Claude-45' }) },
    { title: '--seat claude-045', argv: (records) => request(records, { seat: 'claude-045' }) },
    { title: '--seat claude-0', argv: (records) => request(records, { seat: 'claude-0' }) },
    { title: '--seat claude-100', argv: (records) => request(records, { seat: 'claude-100' }) },
    { title: 'an empty --also', argv: (records) => request(records, { also: [''] }) },
    { title: 'a control character in --also', argv: (records) => request(records, { also: ['L\u001b1'] }) },
    { title: 'a value that starts with -', argv: (records) => request(records, { also: ['-h'] }) },
    { title: 'a key without its value', argv: (records) => [...request(records), '--dir'] },
  ])(
    'B24 $title: 2, the reason on stderr, and nothing is read',
    async ({ argv }) => {
      const read: string[] = [];
      const watched = wrappedFs((name, _args, real) => {
        read.push(name);
        return real();
      });
      const result = await call(argv(makeRecords()), { fs: watched });
      expect({ code: result.code, out: result.out, told: result.err.join('').trim() !== '', read }).toEqual({
        code: 2,
        out: [],
        told: true,
        read: [],
      });
    }
  );

  it('B30 the tools it knows are those CommandMate has', () => {
    expect([...TOOLS].sort()).toEqual([...CLI_TOOL_IDS].sort());
  });

  it.each([{ asJson: false }, { asJson: true }])(
    'B28 the output fails, --json $asJson: 1, not the exit of the search',
    async ({ asJson }) => {
      const argv = request(makeRecords({ [NOTE]: 'claude-5 #5002\n' }));
      const stdout = (): void => {
        throw new Error('EPIPE');
      };
      expect((await call(asJson ? [...argv, '--json'] : argv, { stdout })).code).toBe(1);
    }
  );
});

describe('as a real child (#5000)', () => {
  it.each([
    { title: 'by its own path', linked: false },
    { title: 'through a symlink', linked: true },
  ])('B27 started $title without arguments: 2 with its usage, not a silent 0', ({ linked }) => {
    const home = mkTemp();
    const link = path.join(mkTemp(), 'linked.mjs');
    fs.symlinkSync(PRODUCT, link);
    const child = spawnSync(process.execPath, [linked ? link : PRODUCT], {
      cwd: home,
      encoding: 'utf8',
      env: { NODE_ENV: 'test', HOME: home, PATH: home },
      timeout: CHILD_TIMEOUT_MS,
    });
    expect({ code: child.status, out: child.stdout, usage: child.stderr.includes('--seat') }).toEqual({ code: 2, out: '', usage: true });
  });
});

/** Every entry under `dir`, with its time and what is in it. */
function snapshot(dir: string): string[] {
  const entries: string[] = [];
  walkTree(
    dir,
    (full, _name, stat) => {
      const content = stat.isFile() ? fs.readFileSync(full, 'base64') : '';
      entries.push(`${path.relative(dir, full)} ${stat.mode} ${stat.mtimeMs} ${content}`);
    },
    { followSymlinks: false }
  );
  return entries.sort();
}

/** Every module a script loads, by a statement or by a call. */
function modulesOf(source: string): string[] {
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
      found.push((node.moduleSpecifier as ts.StringLiteral).text);
    }
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const loads =
        callee.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(callee) && callee.text === 'require') ||
        (ts.isPropertyAccessExpression(callee) && callee.name.text === 'getBuiltinModule');
      const [first] = node.arguments;
      if (loads) found.push(first && ts.isStringLiteralLike(first) ? first.text : '(not a literal)');
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile('script.mjs', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS));
  return found;
}

/** Modules that start a process, reach the network, or load others by a name a reader does not see. */
const FORBIDDEN = [
  ...['child_process', 'cluster', 'worker_threads', 'http', 'https', 'http2', 'net', 'tls', 'dgram', 'dns'],
  ...['dns/promises', 'module', 'vm', 'inspector'],
].map((name) => `node:${name}`);
const refused = (modules: string[]): string[] => modules.filter((name) => !name.startsWith('node:') || FORBIDDEN.includes(name));

describe('it only reads (#5000)', () => {
  it('B25 the entries, what is in them and their times are the same after a search', async () => {
    const records = makeRecords({ [NOTE]: 'claude-5 #5002\n', 'bug-rca/index.md': '#5002\n' });
    const root = path.dirname(records);
    const before = snapshot(root);
    const result = await search(records, {}, { cwd: root });
    expect({ exit: result.code, after: snapshot(root) }).toEqual({ exit: 65, after: before });
  });

  it('[対照] B25 a changed file, a new file and a new time are each seen', () => {
    const dir = mkTemp();
    const file = path.join(dir, 'a.md');
    const time = new Date('2026-12-01T00:00:00Z');
    fs.writeFileSync(file, 'one');
    fs.utimesSync(file, time, time);
    const first = snapshot(dir);
    fs.writeFileSync(file, 'two');
    fs.utimesSync(file, time, time);
    const changed = snapshot(dir);
    expect(changed).not.toEqual(first);
    fs.utimesSync(file, time, new Date('2026-12-02T00:00:00Z'));
    const touched = snapshot(dir);
    expect(touched).not.toEqual(changed);
    fs.writeFileSync(path.join(dir, 'b.md'), '');
    expect(snapshot(dir)).toHaveLength(touched.length + 1);
  });

  it('B26 the script loads only modules of node, and none that starts or sends', () => {
    const modules = modulesOf(fs.readFileSync(PRODUCT, 'utf8'));
    expect({ readsFiles: modules.includes('node:fs'), refused: refused(modules) }).toEqual({ readsFiles: true, refused: [] });
  });

  it.each([
    { added: "import { spawnSync } from 'node:child_process';", found: 'node:child_process' },
    { added: "export { runLogPath } from './run-log.mjs';", found: './run-log.mjs' },
    { added: "const net = await import('node:net');", found: 'node:net' },
    { added: "const http = require('http');", found: 'http' },
    { added: "const http = process.getBuiltinModule('node:http');", found: 'node:http' },
  ])('[対照] B26 a script with `$added` added is found', ({ added, found }) => {
    const script = "import fs from 'node:fs';\nimport path from 'node:path';\n";
    expect(refused(modulesOf(script))).toEqual([]);
    expect(refused(modulesOf(`${script}${added}\n`))).toEqual([found]);
  });
});

describe("the test's own file systems (#5000)", () => {
  it('[対照] B13 the denied place is denied to every way of looking, and its neighbour is not', async () => {
    const records = makeRecords({ [NOTE]: '本文\n' });
    const run = path.join(records, RUN);
    const note = path.join(records, NOTE);
    const denied = blockedFs(run);
    const looks: [string, () => unknown][] = [
      ['readdirSync', () => denied.readdirSync(run)],
      ['opendirSync', () => denied.opendirSync(run)],
      ['statSync', () => denied.statSync(note)],
      ['lstatSync', () => denied.lstatSync(note)],
      ['openSync', () => denied.openSync(note, 'r')],
      ['readFileSync', () => denied.readFileSync(note)],
      ['realpathSync', () => denied.realpathSync(note)],
      ['realpathSync.native', () => denied.realpathSync.native(note)],
      ['promises.readFile', () => denied.promises.readFile(note)],
    ];
    const allowed: string[] = [];
    for (const [name, look] of looks) {
      try {
        await look();
        allowed.push(name);
      } catch (error) {
        expect({ name, code: (error as NodeJS.ErrnoException).code }).toEqual({ name, code: 'EACCES' });
      }
    }
    expect(allowed).toEqual([]);
    expect(denied.existsSync(note)).toBe(false);
    expect(denied.readdirSync(path.join(records, 'runs'))).toEqual(['2026-12-01']);
  });

  it('[対照] B34 the false FIFO is one to lstat, to stat and in the listing, and opening it is noted', () => {
    const records = makeRecords({ [`${RUN}/pipe.md`]: '本文\n' });
    const place = path.join(records, RUN, 'pipe.md');
    const opened: string[] = [];
    const fake = fifoFs(place, opened);
    const kinds = [
      fake.lstatSync(place),
      fake.statSync(place),
      ...fake.readdirSync(path.dirname(place), { withFileTypes: true }).filter((entry) => entry.name === 'pipe.md'),
    ].map((entry) => [entry.isFIFO(), entry.isFile(), entry.isDirectory()]);
    expect(kinds).toEqual([
      [true, false, false],
      [true, false, false],
      [true, false, false],
    ]);
    expect(fake.lstatSync(path.join(records, RUN, 'plain.md')).isFile()).toBe(true);
    expect(() => fake.readFileSync(place)).toThrow('EACCES');
    expect(() => fake.openSync(place, 'r')).toThrow('EACCES');
    expect(opened).toEqual(['readFileSync', 'openSync']);
  });

  it('[対照] B15 B16 the damaged text is not UTF-8, and the text in UTF-16 has NUL in it', () => {
    const strict = new TextDecoder('utf-8', { fatal: true });
    expect(() => strict.decode(damaged('本文\n'))).toThrow();
    expect(strict.decode(Buffer.from('本文\n'))).toBe('本文\n');
    expect(damaged('本文\n').includes(0)).toBe(false);
    expect(Buffer.from('claude-5', 'utf16le').includes(0)).toBe(true);
  });
});
