/**
 * Issue #4908 (stage 1): two readings of "what was looked at just before run-server.sh acts".
 *
 *   scanScript(text)       the static one: a small reader of bash (words, quotes, `$(…)`, heredocs, lists, if /
 *                          while / for / case / functions) finds every act as a COMMAND, never as letters in a line,
 *                          and walks back from it through the control flow to the nearest look.
 *   gradeTrace(records, …) the run-time one: the same question asked of a DEBUG trap's record of a real run, with
 *                          the pids and files the run really had (not the names of the variables).
 *
 * They share the words (the grades, what counts as a look) and nothing else; the test holds both to the oracle.
 *
 * The acts: a signal (`kill` with a signal other than 0), the launch mark's entry (`node "$SERVER_MARK_CLI" …`), a
 * write of the state (`state_set`, `state_set_owned`) and a success being fixed (`UP_DONE` / `DOWN_STATUS` given a
 * value that is not one of the failures).
 *
 * How the static reading walks back (so what it does not see is known):
 *   - an `if … fi` that ended before the act is taken as passed by its condition being false, a `while` as ended by
 *     its condition being false; of `A && B` being false, B is taken as the one that was false. So a look behind
 *     `[ -n "$lstart" ] &&` is read as made; the run that skips it (the older form of the state, no start time) is
 *     not told apart here;
 *   - the nearest look of the act's kind decides, whatever it answered: one that denied, or was about something else,
 *     is no look (none), and nothing further back is asked;
 *   - `between` is every command from that look to the act that is more than the shell's own test or assignment.
 *
 * Ways round the scan. Found (each has a control in the test): quotes, a backslash, a line continuation inside the
 * word, `command` / `builtin` / `env` / `xargs` / a path before the word, `eval` / `bash -c` / `trap` with the code
 * written out, a new function of the script. A command whose word is not written out (`k=kill; $k …`) cannot be
 * read and is listed as `opaque`, and a command name nobody listed (another program that signals, an alias, a new
 * helper of a sourced file) shows up in `outside`; both lists are held by the oracle. NOT found: a change inside a
 * function of a sourced file (run-lock.sh, machine-lock.sh, port-pids.sh) or inside a program that is already called,
 * and a look whose own body was weakened (`server_lstart_of` made to print a constant) — the static reading goes by
 * its name.
 */

// ------------------------------------------------------------------ the reader of bash

export interface Word {
  raw: string;
  /** The word's value when it is written out (no expansion), else null. */
  literal: string | null;
  /** The command substitutions in it. */
  subs: List[];
}

export interface Redirect {
  op: string;
  target: Word;
}

export interface Assign {
  name: string;
  value: Word;
}

export interface Simple {
  kind: 'simple';
  assigns: Assign[];
  words: Word[];
  redirects: Redirect[];
  line: number;
  raw: string;
}

export interface IfNode {
  kind: 'if';
  clauses: { cond: List; body: List }[];
  otherwise: List | null;
}

export interface LoopNode {
  kind: 'loop';
  /** while / until: the condition. */
  cond: List | null;
  /** for: its words. */
  words: Word[];
  body: List;
}

export interface CaseNode {
  kind: 'case';
  subject: Word;
  arms: { patterns: string; body: List }[];
}

export interface GroupNode {
  kind: 'group';
  body: List;
}

export interface FunctionNode {
  kind: 'function';
  name: string;
  body: Command;
}

export type Command = (Simple | IfNode | LoopNode | CaseNode | GroupNode | FunctionNode) & { redirects?: Redirect[] };

export interface Pipeline {
  negated: boolean;
  commands: Command[];
}

export interface AndOr {
  first: Pipeline;
  rest: { op: '&&' | '||'; pipeline: Pipeline }[];
  raw: string;
}

export type List = AndOr[];

const BLANK = /[ \t]/;
const META = /[ \t\n;&|<>()]/;
const CLOSERS = new Set(['then', 'elif', 'else', 'fi', 'do', 'done', 'esac', '}']);

export class BashReadError extends Error {}

/** Whitespace (and line continuations) made one blank, a redirection's operator put next to its target. */
export function tidy(text: string): string {
  return text
    .replace(/\\\n/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/(\d?(?:>>|>&|<&|&>|>|<)) (?=[^\s=(])/g, '$1')
    .trim();
}

class Reader {
  private at = 0;
  private readonly heredocs: { delimiter: string; stripTabs: boolean; quoted: boolean; word: Word }[] = [];

  constructor(
    private readonly src: string,
    private readonly firstLine = 1,
  ) {}

  script(): List {
    const list = this.list();
    if (this.at < this.src.length) this.fail(`unexpected ${JSON.stringify(this.src.slice(this.at, this.at + 20))}`);
    return list;
  }

  private fail(what: string): never {
    throw new BashReadError(`line ${this.lineAt(this.at)}: ${what}`);
  }

  private lineAt(at: number): number {
    let line = this.firstLine;
    for (let i = this.src.indexOf('\n'); i >= 0 && i < at; i = this.src.indexOf('\n', i + 1)) line++;
    return line;
  }

  private blanks(): void {
    for (;;) {
      if (BLANK.test(this.src[this.at] ?? '')) this.at++;
      else if (this.src.startsWith('\\\n', this.at)) this.at += 2;
      else if (this.src[this.at] === '#') while (this.at < this.src.length && this.src[this.at] !== '\n') this.at++;
      else return;
    }
  }

  private newlines(): void {
    for (;;) {
      this.blanks();
      if (this.src[this.at] !== '\n') return;
      this.newline();
    }
  }

  private newline(): void {
    this.at++;
    for (const doc of this.heredocs.splice(0)) {
      const start = this.at;
      let body = '';
      for (;;) {
        if (this.at >= this.src.length) this.fail(`no end of the heredoc ${doc.delimiter}`);
        const end = this.src.indexOf('\n', this.at);
        const line = this.src.slice(this.at, end < 0 ? undefined : end);
        this.at = end < 0 ? this.src.length : end + 1;
        if ((doc.stripTabs ? line.replace(/^\t+/, '') : line) === doc.delimiter) break;
        body += `${line}\n`;
      }
      // An unquoted heredoc is text whose command substitutions still run.
      if (!doc.quoted) doc.word.subs.push(...new Reader(body, this.lineAt(start)).textSubstitutions());
    }
  }

  /** The command substitutions of a text read as the inside of double quotes. */
  textSubstitutions(): List[] {
    const subs: List[] = [];
    while (this.at < this.src.length) {
      if (this.src[this.at] === '\\') this.at += 2;
      else if (this.src[this.at] === '$' || this.src[this.at] === '`') this.expansion(subs);
      else this.at++;
    }
    return subs;
  }

  private peekWord(): string {
    this.blanks();
    let end = this.at;
    while (end < this.src.length && !META.test(this.src[end])) end++;
    return this.src.slice(this.at, end);
  }

  private keyword(word: string): boolean {
    if (this.peekWord() !== word) return false;
    this.at += word.length;
    return true;
  }

  private expect(word: string): void {
    this.newlines();
    if (!this.keyword(word)) this.fail(`expected ${word}, found ${JSON.stringify(this.peekWord())}`);
  }

  private list(): List {
    const out: List = [];
    for (;;) {
      this.newlines();
      const c = this.src[this.at];
      if (c === undefined || c === ')' || this.src.startsWith(';;', this.at) || CLOSERS.has(this.peekWord())) return out;
      out.push(this.andOr());
      this.blanks();
      if (this.src.startsWith(';;', this.at)) return out;
      if (this.src[this.at] === ';' || this.src[this.at] === '&') this.at++;
    }
  }

  private andOr(): AndOr {
    this.blanks();
    const start = this.at;
    const first = this.pipeline();
    const rest: AndOr['rest'] = [];
    let end = this.at;
    for (;;) {
      this.blanks();
      const op = this.src.slice(this.at, this.at + 2);
      if (op !== '&&' && op !== '||') break;
      this.at += 2;
      this.newlines();
      rest.push({ op, pipeline: this.pipeline() });
      end = this.at;
    }
    return { first, rest, raw: tidy(stripComments(this.src.slice(start, end))) };
  }

  private pipeline(): Pipeline {
    let negated = false;
    while (this.keyword('!')) negated = !negated;
    const commands = [this.command()];
    for (;;) {
      this.blanks();
      if (this.src[this.at] !== '|' || this.src[this.at + 1] === '|') return { negated, commands };
      this.at += this.src[this.at + 1] === '&' ? 2 : 1;
      this.newlines();
      commands.push(this.command());
    }
  }

  private command(): Command {
    const word = this.peekWord();
    let node: Command;
    if (word === 'if') node = this.ifNode();
    else if (word === 'while' || word === 'until') node = this.whileNode(word);
    else if (word === 'for') node = this.forNode();
    else if (word === 'case') node = this.caseNode();
    else if (word === '{') {
      this.at++;
      const body = this.list();
      this.expect('}');
      node = { kind: 'group', body };
    } else if (this.src[this.at] === '(' && this.src[this.at + 1] !== '(') {
      node = { kind: 'group', body: this.parenthesized() };
    } else if (word === 'function' || word === 'select' || word === 'coproc' || this.src.startsWith('((', this.at)) {
      return this.fail(`a form this reader does not know: ${word || '(('}`);
    } else return this.simple();
    node.redirects = [];
    for (let r = this.redirect(); r; r = this.redirect()) node.redirects.push(r);
    return node;
  }

  /** `( list )`, the reader standing at the parenthesis. */
  private parenthesized(): List {
    this.at++;
    const body = this.list();
    this.newlines();
    if (this.src[this.at] !== ')') this.fail('expected )');
    this.at++;
    return body;
  }

  private ifNode(): IfNode {
    const clauses: IfNode['clauses'] = [];
    let otherwise: List | null = null;
    this.expect('if');
    for (;;) {
      const cond = this.list();
      this.expect('then');
      clauses.push({ cond, body: this.list() });
      if (this.keyword('elif')) continue;
      if (this.keyword('else')) otherwise = this.list();
      this.expect('fi');
      return { kind: 'if', clauses, otherwise };
    }
  }

  private whileNode(word: string): LoopNode {
    this.expect(word);
    const cond = this.list();
    this.expect('do');
    const body = this.list();
    this.expect('done');
    return { kind: 'loop', cond, words: [], body };
  }

  private forNode(): LoopNode {
    this.expect('for');
    this.blanks();
    this.word();
    const words: Word[] = [];
    this.newlines();
    if (this.keyword('in')) {
      for (this.blanks(); !META.test(this.src[this.at] ?? '\n'); this.blanks()) words.push(this.word());
    }
    this.blanks();
    if (this.src[this.at] === ';') this.at++;
    this.expect('do');
    const body = this.list();
    this.expect('done');
    return { kind: 'loop', cond: null, words, body };
  }

  private caseNode(): CaseNode {
    this.expect('case');
    this.blanks();
    const subject = this.word();
    this.expect('in');
    const arms: CaseNode['arms'] = [];
    for (;;) {
      this.newlines();
      if (this.keyword('esac')) return { kind: 'case', subject, arms };
      if (this.src[this.at] === '(') this.at++;
      let patterns = '';
      for (this.blanks(); this.src[this.at] !== ')'; this.blanks()) {
        if (this.src[this.at] === '|') {
          patterns += ' | ';
          this.at++;
        } else patterns += this.word().raw;
      }
      this.at++;
      arms.push({ patterns, body: this.list() });
      this.newlines();
      if (this.src.startsWith(';;', this.at)) this.at += 2;
    }
  }

  private simple(): Command {
    this.blanks();
    const start = this.at;
    const node: Simple = { kind: 'simple', assigns: [], words: [], redirects: [], line: this.lineAt(start), raw: '' };
    let end = start;
    for (;;) {
      this.blanks();
      const redirect = this.redirect();
      if (redirect) {
        node.redirects.push(redirect);
        end = this.at;
        continue;
      }
      const c = this.src[this.at];
      // `[[ … ]]` holds <, >, ( and ) as its own words.
      const inTest = node.words[0]?.raw === '[[' && node.words[node.words.length - 1].raw !== ']]';
      if (inTest && c !== undefined && c !== '\n' && META.test(c)) {
        node.words.push({ raw: c, literal: c, subs: [] });
        this.at++;
        end = this.at;
        continue;
      }
      if (c === undefined || META.test(c)) break;
      const assign = node.words.length === 0 ? /^([A-Za-z_]\w*)(\[[^\]]*\])?\+?=/.exec(this.src.slice(this.at, this.at + 200)) : null;
      if (assign) {
        this.at += assign[0].length;
        const next = this.src[this.at];
        const empty = next === undefined || (next !== '(' && META.test(next));
        node.assigns.push({
          name: assign[1],
          value: empty ? { raw: '', literal: '', subs: [] } : next === '(' ? this.array() : this.word(),
        });
      } else node.words.push(this.word());
      end = this.at;
      if (node.words.length === 1 && node.assigns.length === 0 && /^\(\s*\)/.test(this.src.slice(this.at, this.at + 20))) {
        this.at = this.src.indexOf(')', this.at) + 1;
        this.newlines();
        return { kind: 'function', name: node.words[0].raw, body: this.command() };
      }
    }
    if (end === start) this.fail(`no command at ${JSON.stringify(this.src.slice(this.at, this.at + 20))}`);
    node.raw = tidy(this.src.slice(start, end));
    return node;
  }

  private array(): Word {
    const start = this.at++;
    const subs: List[] = [];
    for (;;) {
      this.newlines();
      if (this.src[this.at] === ')') break;
      subs.push(...this.word().subs);
    }
    this.at++;
    return { raw: this.src.slice(start, this.at), literal: null, subs };
  }

  private redirect(): Redirect | null {
    this.blanks();
    const m = /^(?:\d*(?:<<<|<<-?|>>|>&|<&|<>|>\||<|>)|&>>?)/.exec(this.src.slice(this.at, this.at + 12));
    if (!m || this.src.startsWith('<(', this.at) || this.src.startsWith('>(', this.at)) return null;
    this.at += m[0].length;
    this.blanks();
    const target = this.word();
    const op = m[0].replace(/^\d+/, '');
    if (op === '<<' || op === '<<-') {
      this.heredocs.push({
        delimiter: target.raw.replace(/['"\\]/g, ''),
        stripTabs: op === '<<-',
        quoted: /['"\\]/.test(target.raw),
        word: target,
      });
    }
    return { op, target };
  }

  private word(): Word {
    const start = this.at;
    const subs: List[] = [];
    let value = '';
    let literal = true;
    while (this.at < this.src.length) {
      const c = this.src[this.at];
      if (META.test(c)) break;
      if (c === '\\') {
        if (this.src[this.at + 1] !== '\n') value += this.src[this.at + 1] ?? '';
        this.at += 2;
      } else if (c === "'") {
        const end = this.src.indexOf("'", this.at + 1);
        if (end < 0) this.fail('no end of the single quote');
        value += this.src.slice(this.at + 1, end);
        this.at = end + 1;
      } else if (c === '"') {
        this.at++;
        while (this.src[this.at] !== '"') {
          if (this.at >= this.src.length) this.fail('no end of the double quote');
          if (this.src[this.at] === '\\') {
            if (this.src[this.at + 1] !== '\n') value += this.src[this.at + 1];
            this.at += 2;
          } else if (this.src[this.at] === '`' || (this.src[this.at] === '$' && /[\w({@*#?$!-]/.test(this.src[this.at + 1] ?? ''))) {
            literal = false;
            this.expansion(subs);
          } else value += this.src[this.at++];
        }
        this.at++;
      } else if (c === '$' || c === '`') {
        // `$'…'` is written out, but its escapes are not read here: not a literal, so never taken for a known word.
        literal = false;
        this.expansion(subs);
      } else {
        value += c;
        this.at++;
      }
    }
    if (this.at === start) this.fail(`expected a word at ${JSON.stringify(this.src.slice(start, start + 20))}`);
    return { raw: this.src.slice(start, this.at), literal: literal ? value : null, subs };
  }

  /** The reader standing at `$` or a backquote: past the expansion, its command substitutions into <subs>. */
  private expansion(subs: List[]): void {
    if (this.src[this.at] === '`') this.fail('a backquote substitution: this reader does not know it');
    this.at++;
    const c = this.src[this.at];
    if (this.src.startsWith('((', this.at)) {
      let depth = 0;
      do {
        const d = this.src[this.at];
        if (d === undefined) this.fail('no end of the arithmetic');
        if (d === '$') {
          this.expansion(subs);
          continue;
        }
        if (d === '(') depth++;
        if (d === ')') depth--;
        this.at++;
      } while (depth > 0);
    } else if (c === '(') subs.push(this.parenthesized());
    else if (c === '{') {
      this.at++;
      while (this.src[this.at] !== '}') {
        const d = this.src[this.at];
        if (d === undefined) this.fail('no end of ${');
        if (d === '\\') this.at += 2;
        else if (d === '$' || d === '`') this.expansion(subs);
        else this.at++;
      }
      this.at++;
    } else if (c === "'") this.at = this.src.indexOf("'", this.at + 1) + 1;
    else if (/[A-Za-z_]/.test(c ?? '')) while (/\w/.test(this.src[this.at] ?? '')) this.at++;
    else if (/[\d@*#?$!-]/.test(c ?? '')) this.at++;
  }
}

/** Whole-line comments between the lines of one statement. */
function stripComments(text: string): string {
  return text.replace(/^[ \t]*#.*\n/gm, '');
}

export function readBash(src: string): List {
  return new Reader(src).script();
}

// ------------------------------------------------------------------ the acts

export type Kind = 'signal' | 'mark' | 'state' | 'success';
/** same: the same identity was looked at; weak: only that it is there; argument: the act is given the identity. */
export type Grade = 'same' | 'weak' | 'argument' | 'none';

export interface Point {
  kind: Kind;
  fn: string;
  /** Which of the function's acts of this kind (1 first). */
  nth: number;
  text: string;
  grade: Grade;
  /** The commands between the look and the act ([] for none / argument). */
  between: string[];
  /** The statement just before it, in the control flow. */
  before: string;
  line: number;
}

export interface Scan {
  points: Point[];
  /** `<function>: <text>` of the acts with no grade (V6). */
  ungraded: string[];
  /** `<function>: <text>` of what this scan cannot read as a command written out, or holds code of its own. */
  opaque: string[];
  /** `<function>: <text>` of every other write, move or removal of a file. */
  files: string[];
  /** The commands called that are neither the shell's own nor functions of the script. */
  outside: string[];
  /** Every command of the script: `<function>:<line>` (the DEBUG trap's records are held to it). */
  lines: Set<string>;
}

const BUILTINS = new Set(
  '. : [ [[ break builtin case cd command continue declare echo eval exec exit export false getopts let local printf pwd read readonly return set shift source test times trap true type typeset ulimit umask unset wait kill shopt jobs'.split(' '),
);
const PURE = new Set([':', '[', '[[', 'test', 'true', 'false', 'local', 'declare', 'break', 'continue', 'return']);
const WRAPPERS = new Set(['command', 'builtin', 'exec', 'env', 'nohup', 'xargs', 'time', 'nice', 'setsid', 'sudo']);
const INLINE_CODE = new Set(['awk', 'eval', 'perl', 'python3', 'python', 'bash', 'sh', 'zsh', 'trap', 'ruby', 'osascript', '.', 'source']);
const FILE_COMMANDS = new Set(['mv', 'cp', 'ln', 'tee', 'touch', 'truncate', 'dd', 'install', 'rm', 'rmdir', 'unlink', 'rsync']);
const HELPER_SENDS = new Set(['lock_stop_gate', 'lock_drain_group']);
const FAILED: Record<string, Set<string>> = {
  UP_DONE: new Set(['0']),
  DOWN_STATUS: new Set(['', 'stop-refused', 'stop-refused-lock', 'stop-refused-group']),
};

interface Resolved {
  /** The command's name without its path, or null when it is not written out. */
  name: string | null;
  args: Word[];
  /** Some word before the name was an expansion. */
  dynamic: boolean;
}

function resolve(words: Word[]): Resolved {
  let rest = words;
  let dynamic = false;
  while (rest.length > 0) {
    const literal = rest[0].literal;
    if (literal === null) return { name: null, args: rest.slice(1), dynamic: true };
    const name = literal.replace(/^.*\//, '');
    if (!WRAPPERS.has(name)) return { name, args: rest.slice(1), dynamic };
    let next = 1;
    // Past the wrapper's own options, NAME=value words and expansions (env's).
    while (next < rest.length && (/^-|^\w+=/.test(rest[next].raw) || (name === 'env' && rest[next].raw.startsWith('${')))) {
      if (rest[next].raw.startsWith('${')) dynamic = true;
      if (name === 'command' && /^-[vV]/.test(rest[next].raw)) return { name, args: rest.slice(1), dynamic };
      next++;
    }
    if (next >= rest.length) return { name, args: rest.slice(1), dynamic };
    rest = rest.slice(next);
  }
  return { name: '', args: [], dynamic };
}

/** The signal a `kill` sends: '0', a name, or '?' when it is not written out; null for `kill -l`. */
function signalOf(args: Word[]): string | null {
  const first = args[0]?.literal ?? '';
  if (/^-[lL]/.test(first)) return null;
  if (first === '-s' || first === '-n') return args[1]?.literal ?? '?';
  if (/^-\w/.test(first)) return first.slice(1);
  return args[0] && args[0].literal === null && args[0].raw.startsWith('-') ? '?' : 'TERM';
}

/** "$pid", "-$pid" and $pid name the same thing. */
function plain(raw: string): string {
  return raw.replace(/"/g, '').replace(/^-/, '').replace(/^\$\{(\w+)\}$/, '$$$1');
}

interface Act {
  kind: Kind;
  /** What it acts on, as the script names it. */
  target: string;
}

function actOf(node: Simple, cmd: Resolved): Act | null {
  if (cmd.name === 'kill') {
    const signal = signalOf(cmd.args);
    if (signal === null || signal === '0') return null;
    return { kind: 'signal', target: plain(cmd.args[cmd.args.length - 1]?.raw ?? '') };
  }
  if (cmd.name === 'state_set' || cmd.name === 'state_set_owned') return { kind: 'state', target: plain(cmd.args[0]?.raw ?? '') };
  if (node.words.some((w) => w.raw.includes('SERVER_MARK_CLI')) && !PURE.has(cmd.name ?? '') && cmd.name !== 'log') return { kind: 'mark', target: '' };
  const given = [
    ...node.assigns.map((a) => ({ name: a.name, value: a.value.literal })),
    // local / export / declare / readonly NAME=value, printf -v NAME, read NAME.
    ...node.words.slice(1).flatMap((w) => {
      const m = /^"?(UP_DONE|DOWN_STATUS)(?:=(.*))?$/.exec(w.raw);
      return m && cmd.name !== '[' && cmd.name !== 'unset' ? [{ name: m[1], value: null }] : [];
    }),
  ];
  for (const { name, value } of given) {
    if (FAILED[name] && (value === null || !FAILED[name].has(value))) return { kind: 'success', target: name === 'UP_DONE' ? '$UP_SERVER_PID' : '' };
  }
  return null;
}

/** The shell's own test or assignment, with nothing in it that runs. */
function isShellOnly(node: Simple): boolean {
  const own = node.words.length === 0 || PURE.has(node.words[0].literal ?? '');
  return own && ![...node.words, ...node.assigns.map((a) => a.value)].some((w) => w.subs.length > 0);
}

// ------------------------------------------------------------------ looks (static)

interface Look {
  kinds: readonly Kind[];
  grade: Grade;
  target: string;
  /** The exit status of the command that says "it is the one". */
  confirmedBy: boolean;
}

const PIDS = ['signal', 'success'] as const;

function lookOf(node: Simple): Look | null {
  const words = node.words;
  if (words[0]?.literal === 'member_in_group') return { kinds: PIDS, grade: 'weak', target: plain(words[2]?.raw ?? ''), confirmedBy: true };
  if (words[0]?.literal !== '[' && words[0]?.literal !== '[[' && words[0]?.literal !== 'test') return null;
  const operator = words.find((w) => w.raw === '=' || w.raw === '==' || w.raw === '!=')?.raw;
  if (!operator) return null;
  for (const list of words.flatMap((w) => w.subs)) {
    const inner = list[0]?.first.commands[0];
    if (inner?.kind !== 'simple') continue;
    const name = inner.words[0]?.literal;
    const arg = (i: number): string => plain(inner.words[i]?.raw ?? '');
    const confirmedBy = operator !== '!=';
    if (name === 'server_lstart_of') return { kinds: PIDS, grade: 'same', target: arg(1), confirmedBy };
    if (name === 'lock_obs_pgid' || name === 'lock_obs_kill0') return { kinds: PIDS, grade: 'weak', target: arg(2), confirmedBy };
    if (name === 'state_get' && arg(2) === 'run_id') return { kinds: ['state'], grade: 'same', target: arg(1), confirmedBy };
  }
  return null;
}

/** A step back in the control flow: a command that ran, and the status it is known to have ended with. */
interface Step {
  node: Simple;
  status: boolean | null;
}
interface CaseStep {
  subject: Word;
  arm: string;
}
type Back = Step | CaseStep;

const LEAVES = new Set(['return', 'exit', 'break', 'continue', 'fail_up']);

function leaves(pipeline: Pipeline): boolean {
  const command = pipeline.commands[pipeline.commands.length - 1];
  if (command.kind === 'simple') return LEAVES.has(command.words[0]?.literal ?? '');
  if (command.kind !== 'group') return false;
  const last = command.body[command.body.length - 1];
  return last !== undefined && last.rest.length === 0 && leaves(last.first);
}

/** The commands of <list>, last first, when the list ended with <status>. */
function listBack(list: List, status: boolean | null): Back[] {
  return [...list].reverse().flatMap((item, i) => andOrBack(item, i === 0 ? status : null));
}

function andOrBack(item: AndOr, status: boolean | null): Back[] {
  const parts = [{ op: '', pipeline: item.first }, ...item.rest];
  // `A || return 1` that was passed: A held.
  if (status === null && parts.length > 1 && leaves(parts[parts.length - 1].pipeline)) {
    return partsBack(parts.slice(0, -1), parts[parts.length - 1].op === '||');
  }
  return partsBack(parts, status);
}

function partsBack(parts: { op: string; pipeline: Pipeline }[], status: boolean | null): Back[] {
  const out: Back[] = [];
  let known = status;
  for (let i = parts.length - 1; i >= 0; i--) {
    out.push(...pipelineBack(parts[i].pipeline, known));
    // To have come to `&& B` A held; to `|| B` A did not.
    if (parts[i].op) known = parts[i].op === '&&';
  }
  return out;
}

function pipelineBack(pipeline: Pipeline, status: boolean | null): Back[] {
  const known = status === null ? null : status !== pipeline.negated;
  return [...pipeline.commands].reverse().flatMap((c, i) => commandBack(c, i === 0 ? known : null));
}

function commandBack(command: Command, status: boolean | null): Back[] {
  switch (command.kind) {
    case 'simple':
      return [{ node: command, status }];
    case 'group':
      return listBack(command.body, status);
    case 'if':
      return [...command.clauses].reverse().flatMap((clause) => listBack(clause.cond, false));
    case 'loop':
      return command.cond ? listBack(command.cond, false) : [];
    case 'case':
      return [{ subject: command.subject, arm: '' }];
    case 'function':
      return [];
  }
}

// ------------------------------------------------------------------ the static scan

interface Site {
  fn: string;
  /** Everything before this command in its function, nearest first. */
  back: () => Back[];
  before: string;
}

export function scanScript(src: string): Scan {
  const found: { point: Omit<Point, 'nth' | 'grade' | 'between'>; act: Act; node: Simple; back: Back[] }[] = [];
  const functions = new Set<string>();
  const names = new Set<string>();
  const scan: Scan = { points: [], ungraded: [], opaque: [], files: [], outside: [], lines: new Set() };

  const visitWord = (word: Word, site: Site): void => {
    for (const sub of word.subs) visitList(sub, site);
  };

  const visitRedirects = (redirects: Redirect[], site: Site, text: string): void => {
    for (const r of redirects) {
      const toFd = r.op === '>&' && /^(\d+|-)$/.test(r.target.raw);
      if (r.op.includes('>') && !toFd && r.target.raw !== '/dev/null') scan.files.push(`${site.fn}: ${text || '{ … }'} [${r.op}${r.target.raw}]`);
    }
  };

  const visitSimple = (node: Simple, site: Site): void => {
    const say = `${site.fn}: ${node.raw}`;
    const cmd = resolve(node.words);
    scan.lines.add(`${site.fn}:${node.line}`);
    for (const word of [...node.assigns.map((a) => a.value), ...node.words, ...node.redirects.map((r) => r.target)]) visitWord(word, site);
    visitRedirects(node.redirects, site, node.words[0]?.raw ?? '');
    if (cmd.name) names.add(cmd.name);
    if (cmd.name === null || cmd.dynamic || INLINE_CODE.has(cmd.name)) scan.opaque.push(say);
    const code = cmd.name === 'eval' || cmd.name === 'trap' ? cmd.args[0] : /^(ba|z)?sh$/.test(cmd.name ?? '') && cmd.args[0]?.literal === '-c' ? cmd.args[1] : undefined;
    if (code?.literal && code.literal !== '-') visitList(new Reader(code.literal, node.line).script(), { ...site, before: `${cmd.name}:` });
    const removesTree = cmd.name === 'rm' && cmd.args.some((w) => /^-\w*[rR]/.test(w.raw) || w.raw === '--recursive');
    const stopsTmux = cmd.name === 'tmux' && cmd.args.some((w) => /^kill-/.test(w.literal ?? ''));
    if (removesTree || stopsTmux || HELPER_SENDS.has(cmd.name ?? '')) scan.ungraded.push(say);
    else if (FILE_COMMANDS.has(cmd.name ?? '') || (cmd.name === 'sed' && cmd.args.some((w) => /^-i|^--in-place/.test(w.raw)))) scan.files.push(say);
    const act = actOf(node, cmd);
    if (act) found.push({ point: { kind: act.kind, fn: site.fn, text: node.raw, before: site.before, line: node.line }, act, node, back: site.back() });
  };

  const visitCommand = (command: Command, site: Site): void => {
    if (command.kind === 'simple') return visitSimple(command, site);
    for (const r of command.redirects ?? []) visitWord(r.target, site);
    visitRedirects(command.redirects ?? [], site, '');
    switch (command.kind) {
      case 'group':
        return visitList(command.body, site);
      case 'if': {
        let passed: () => Back[] = site.back;
        let before = site.before;
        for (const { cond, body } of command.clauses) {
          const outer = passed;
          visitList(cond, { ...site, back: outer, before });
          visitList(body, { ...site, back: () => [...listBack(cond, true), ...outer()], before: `then: ${listText(cond)}` });
          passed = () => [...listBack(cond, false), ...outer()];
          before = `else: ${listText(cond)}`;
        }
        if (command.otherwise) visitList(command.otherwise, { ...site, back: passed, before });
        return;
      }
      case 'loop': {
        for (const word of command.words) visitWord(word, site);
        const cond = command.cond;
        if (cond) visitList(cond, site);
        const label = cond ? listText(cond) : `for ${command.words.map((w) => w.raw).join(' ')}`;
        return visitList(command.body, { ...site, back: () => [...(cond ? listBack(cond, true) : []), ...site.back()], before: `do: ${label}` });
      }
      case 'case':
        visitWord(command.subject, site);
        for (const arm of command.arms) {
          const step: CaseStep = { subject: command.subject, arm: arm.patterns };
          visitList(arm.body, { ...site, back: () => [step, ...site.back()], before: `case ${tidy(command.subject.raw)} in ${arm.patterns})` });
        }
        return;
      case 'function':
        functions.add(command.name);
        return visitCommand(command.body, { fn: command.name, back: () => [], before: '{' });
    }
  };

  const visitList = (list: List, site: Site): void => {
    list.forEach((item, i) => {
      const earlier = (): Back[] => [...listBack(list.slice(0, i), null), ...site.back()];
      const parts = [{ op: '', pipeline: item.first }, ...item.rest];
      parts.forEach((part, j) => {
        const back = (): Back[] => [...(j > 0 ? partsBack(parts.slice(0, j), part.op === '&&') : []), ...earlier()];
        const before = j > 0 ? `${part.op} ${pipelineText(parts[j - 1].pipeline)}` : i > 0 ? statementText(list[i - 1]) : site.before;
        for (const command of part.pipeline.commands) visitCommand(command, { fn: site.fn, back, before });
      });
    });
  };

  visitList(readBash(src), { fn: '(top)', back: () => [], before: '(start)' });

  const counts = new Map<string, number>();
  for (const { point, act, node, back } of found) {
    const key = `${point.kind} ${point.fn}`;
    const nth = (counts.get(key) ?? 0) + 1;
    counts.set(key, nth);
    scan.points.push({ kind: point.kind, fn: point.fn, nth, text: point.text, ...gradeBack(act, node, back), before: point.before, line: point.line });
  }
  // A state_set_owned looks inside itself: its calls are as good as the write in it.
  const inner = scan.points.find((p) => p.fn === 'state_set_owned' && p.kind === 'state');
  for (const point of scan.points) {
    if (point.kind === 'state' && point.text.startsWith('state_set_owned ')) {
      point.grade = inner?.grade ?? 'none';
      point.between = inner?.between ?? [];
    }
  }
  scan.outside = [...names].filter((n) => !functions.has(n) && !BUILTINS.has(n)).sort();
  return scan;
}

function gradeBack(act: Act, node: Simple, back: Back[]): { grade: Grade; between: string[] } {
  const none = { grade: 'none' as Grade, between: [] };
  if (act.kind === 'mark') return { grade: hasIdentity(node.words.map((w) => w.raw)) ? 'argument' : 'none', between: [] };
  const between: string[] = [];
  for (const step of back) {
    if ('subject' in step) {
      // What a release answered is all DOWN_STATUS=stopped is told by.
      if (act.kind === 'success' && act.target === '' && plain(step.subject.raw) === '$RUN_LOCK_RESULT') {
        return /\breleased\b/.test(step.arm) ? { grade: 'weak', between } : none;
      }
      if (step.subject.subs.length > 0) between.unshift(tidy(step.subject.raw));
      continue;
    }
    const look = lookOf(step.node);
    if (look && look.kinds.includes(act.kind)) {
      return look.target === act.target && step.status === look.confirmedBy ? { grade: look.grade, between } : none;
    }
    // The target's own variable given another value after the look: what was looked at is not what is acted on.
    if (step.node.words.length === 0 && step.node.assigns.some((a) => act.target === `$${a.name}`)) return none;
    if (!isShellOnly(step.node)) between.unshift(step.node.raw);
  }
  return none;
}

/** The mark's entry is given who the record is about: a pid, its start time and the run. */
export function hasIdentity(words: string[]): boolean {
  return words.some((w) => w === '--pid' || w === '--pgid') && words.includes('--lstart') && words.includes('--run-id');
}

function listText(list: List): string {
  return list.map((item) => item.raw).join('; ');
}

function pipelineText(pipeline: Pipeline): string {
  return `${pipeline.negated ? '! ' : ''}${pipeline.commands.map(commandText).join(' | ')}`;
}

function commandText(command: Command): string {
  switch (command.kind) {
    case 'simple':
      return command.raw;
    case 'if':
      return `if ${listText(command.clauses[0].cond)} … fi`;
    case 'loop':
      return `${command.cond ? `while ${listText(command.cond)}` : `for ${command.words.map((w) => w.raw).join(' ')}`} … done`;
    case 'case':
      return `case ${tidy(command.subject.raw)} … esac`;
    case 'group':
      return `{ ${listText(command.body)}; }`;
    case 'function':
      return `${command.name}()`;
  }
}

function statementText(item: AndOr): string {
  return [pipelineText(item.first), ...item.rest.map((r) => `${r.op} ${pipelineText(r.pipeline)}`)].join(' ');
}

// ------------------------------------------------------------------ the record of a run

/** One line of the DEBUG trap's record: what was about to run, where, and how the command before it ended. */
export interface TraceRecord {
  /** PIPESTATUS[0] when the trap ran: the status of the command before this one (`$?` would be the `if`'s). */
  status: number;
  /** FUNCNAME, innermost first. */
  stack: string;
  subshell: number;
  fn: string;
  line: number;
  /** `$*` of the function it is in. */
  args: string;
  command: string;
}

export function readTrace(text: string): TraceRecord[] {
  return text
    .split('\x1e\n')
    .filter((entry) => entry !== '')
    .map((entry) => {
      const [status, stack, subshell, line, args, ...command] = entry.split('\x1f');
      return { status: Number(status), stack, subshell: Number(subshell), fn: stack.split(' ')[0], line: Number(line), args, command: tidy(command.join(' ')) };
    });
}

export interface Seen {
  grade: Grade;
  between: string[];
}

/** Whether <record> runs inside a command of the frame <of> (a function it called, a substitution). */
function isInside(record: TraceRecord, of: TraceRecord): boolean {
  return record.stack.endsWith(` ${of.stack}`) || (record.stack === of.stack && record.subshell > of.subshell);
}

function isFrame(record: TraceRecord, of: TraceRecord): boolean {
  return record.stack === of.stack && record.subshell === of.subshell;
}

/** The arguments the first call of <name> inside the command records[at] was given. */
export function callInside(records: TraceRecord[], at: number, name: string): string[] | null {
  for (let i = at + 1; i < records.length && isInside(records[i], records[at]); i++) {
    if (records[i].fn === name) return records[i].args.split(' ');
  }
  return null;
}

/** What the look records[at] was about (the real pid or file), or null when it is no look. */
function lookAt(records: TraceRecord[], at: number, kind: Kind): { grade: Grade; of: string } | null {
  const { command } = records[at];
  const pid = (value: string | undefined): string => (value ?? '').replace(/^-/, '');
  if (kind === 'state') {
    if (!/^\[.*\$\(state_get .* run_id\)/.test(command)) return null;
    return { grade: 'same', of: callInside(records, at, 'state_get')?.[0] ?? '' };
  }
  if (command.startsWith('member_in_group ')) return { grade: 'weak', of: pid(callInside(records, at, 'member_in_group')?.[1]) };
  if (!/^\[.* !?=/.test(command)) return null;
  if (command.includes('$(server_lstart_of ')) return { grade: 'same', of: pid(callInside(records, at, 'server_lstart_of')?.[0]) };
  for (const name of ['lock_obs_pgid', 'lock_obs_kill0']) {
    if (command.includes(`$(${name} `)) return { grade: 'weak', of: pid(callInside(records, at, name)?.[1]) };
  }
  return null;
}

/** A command of the record that is only the shell's own test or assignment. */
function isShellOnlyText(command: string): boolean {
  if (command.includes('$(')) return false;
  return /^(\[|\[\[|:|local|case|for|return|true)( |$)/.test(command) || /^\w+\+?=(\S*|"[^"]*")$/.test(command);
}

/**
 * The look before the act records[at], read off the record: the nearest look of its frame, what it was really about
 * and how it ended (the status the frame's next command saw). The functions `kill` (the test's wrapper) and `state_set`
 * hold the act's real target in their arguments; <serverPid> is the pid a success is about.
 */
export function gradeTrace(records: TraceRecord[], at: number, kind: Exclude<Kind, 'mark'>, serverPid: string): Seen {
  const act = records[at];
  const none: Seen = { grade: 'none', between: [] };
  if (act.command.startsWith('state_set_owned ')) {
    for (let i = at + 1; i < records.length && isInside(records[i], act); i++) {
      if (records[i].fn === 'state_set_owned' && records[i].command.startsWith('state_set ')) return gradeTrace(records, i, 'state', serverPid);
    }
    return none;
  }
  const release = act.command === 'DOWN_STATUS=stopped';
  let target = serverPid;
  if (kind === 'signal') target = (callInside(records, at, 'kill') ?? []).pop()?.replace(/^-/, '') ?? '?';
  if (kind === 'state') target = callInside(records, at, 'state_set')?.[0] ?? '?';
  const between: string[] = [];
  let next = at;
  for (let i = at - 1; i >= 0; i--) {
    const record = records[i];
    if (isInside(record, act)) continue;
    if (!isFrame(record, act)) break;
    if (release && record.command.startsWith('case "$RUN_LOCK_RESULT"')) return { grade: 'weak', between };
    const look = lookAt(records, i, kind);
    if (look) {
      const held = records[next].status === 0;
      const confirmed = / != /.test(record.command) ? !held : held;
      return confirmed && look.of === target ? { grade: look.grade, between } : none;
    }
    if (!isShellOnlyText(record.command)) between.unshift(record.command);
    next = i;
  }
  return none;
}
