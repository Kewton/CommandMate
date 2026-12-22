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
 * piecesOf(text) cuts the whole file for the prints the oracle holds: not a reading, only that no letter changed.
 *
 * How the static reading walks back (so what it does not see is known):
 *   - an `if … fi` that ended before the act is taken as passed by its condition being false, a `while` as ended by
 *     its condition being false; of `A && B` being false, B is taken as the one that was false. So a look behind
 *     `[ -n "$lstart" ] &&` is read as made; the run that skips it (the older form of the state, no start time) is
 *     not told apart here;
 *   - the nearest look of the act's kind decides, whatever it answered: one that denied, or was about something else,
 *     is no look (none), and nothing further back is asked;
 *   - a look counts only when its refusal does not come to the act: the act is in the branch the look opens, or the
 *     refusal ends in `return` / `exit` / `fail_up`, or it sets the one flag (UP_CHILD_REAPED=1) the act is behind;
 *   - a look counts only when it compares a variable (not the value read again), and when neither that variable nor
 *     the target is given a value between it and the act, in whatever spelling and in whatever branch;
 *   - `look` is the whole statement of that look, its body too (the letters of a `log` made `…`); `between` is every
 *     command from that look to the act that is more than the shell's own test or assignment, a compound statement
 *     that holds such a command as a whole.
 *
 * Held as lists beside the acts: every statement that gives a value to what a look compares or an act is done to
 * (`given`: a value read again before the look would make it hold always); every call of a function that acts, with
 * the nearest test it is behind (`calls`); every use of the two flags that say whether things may be REMOVED
 * (DOWN_SERVER_STOPPED, OJ_GONE: `flags`, and their being set in `ungraded`). Those two are successes in a way, with
 * no grade here: candidates for stage 2 to look at.
 *
 * Ways round the scan. Found (each has a control in the test): quotes, a backslash, a line continuation inside the
 * word, `command` / `builtin` / `env` / `xargs` / a path before the word, `eval` / `bash -c` / `trap` with the code
 * written out, a new function of the script. A command whose word is not written out (`k=kill; $k …`) cannot be
 * read and is listed as `opaque`, and a command name nobody listed (another program that signals, an alias, a new
 * helper of a sourced file) shows up in `outside`; both lists are held by the oracle. NOT found: a change inside a
 * function of a sourced file (run-lock.sh, machine-lock.sh, port-pids.sh) or inside a program that is already called,
 * and a look whose own body was weakened (`server_lstart_of` made to print a constant) — the static reading goes by
 * its name. Inside a program that is already called is, for one: `node -e '…process.kill…'`, `tmux run-shell "kill …"`,
 * `sed -n "w <file>"`.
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
  /** `until`: it goes on while the condition is false. */
  until: boolean;
  /** for: the variable and its words. */
  variable: string | null;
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
  /** `( … )`: what it sets, and its `return`, stay in it. */
  subshell: boolean;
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
  /** Ended by `&`. */
  background: boolean;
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
      if (this.src[this.at] === '&') out[out.length - 1].background = true;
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
    return { first, rest, background: false, raw: tidy(stripComments(this.src.slice(start, end))) };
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
      node = { kind: 'group', subshell: false, body };
    } else if (this.src[this.at] === '(' && this.src[this.at + 1] !== '(') {
      node = { kind: 'group', subshell: true, body: this.parenthesized() };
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
    return { kind: 'loop', cond, until: word === 'until', variable: null, words: [], body };
  }

  private forNode(): LoopNode {
    this.expect('for');
    this.blanks();
    const variable = this.word().raw;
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
    return { kind: 'loop', cond: null, until: false, variable, words, body };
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

// ------------------------------------------------------------------ the file whole

/**
 * <src> cut in its order into its functions and what is between them, letter for letter (comments, blanks and all): the
 * pieces put together are <src>. A function is from its `name() {` at the start of a line to the first line that is `}`;
 * where that is wrong (a heredoc) the cut is another, but no letter is lost.
 */
export function piecesOf(src: string): { name: string; text: string }[] {
  const out: { name: string; text: string }[] = [];
  let at = 0;
  let last = 'the start';
  const put = (name: string, to: number): void => {
    if (to > at) out.push({ name, text: src.slice(at, to) });
    at = to;
  };
  for (const m of src.matchAll(/^([A-Za-z_]\w*)[ \t]*\(\)/gm)) {
    if (m.index < at) continue;
    put(`after ${last}`, m.index);
    const end = src.indexOf('\n}\n', m.index);
    put(m[1], end < 0 ? src.length : end + 3);
    last = m[1];
  }
  put(`after ${last}`, src.length);
  return out;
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
  /** The whole statement of the look, its refusal too ('' for none / argument). */
  look: string;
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
  /** `<function>: <statement>` of every statement that gives a value to what a look compares or an act is done to. */
  given: string[];
  /** `<function>: <call> <= <the nearest test it is behind>` of every call of a function that acts. */
  calls: string[];
  /** `<function>: <statement>` of every use of a flag that says whether things may be removed. */
  flags: string[];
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
/** Functions of run-lock.sh that take, hand over or give back the lock: their calls are held as those of the script's own. */
const LOCK_ACTS = ['run_lock_acquire', 'run_lock_set_pid', 'run_lock_release', 'run_lock_release_as_head'];
/** The writes of the state: each call is an act already. */
const STATE_WRITES = new Set(['state_set', 'state_set_owned']);
/** Whether things may be removed is told by these being anything but 0. */
const REMOVAL_FLAGS = ['DOWN_SERVER_STOPPED', 'OJ_GONE'];
/** The one flag a refused look may set instead of leaving: the act is then behind `[ "$UP_CHILD_REAPED" != 1 ]`. */
const SKIP_FLAG = 'UP_CHILD_REAPED';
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
  /** The command from its name on, without what stood before it (`env NAME=value … nohup`). */
  own: Word[];
}

function resolve(words: Word[]): Resolved {
  let rest = words;
  let dynamic = false;
  while (rest.length > 0) {
    const literal = rest[0].literal;
    if (literal === null) return { name: null, args: rest.slice(1), dynamic: true, own: rest };
    const name = literal.replace(/^.*\//, '');
    if (!WRAPPERS.has(name)) return { name, args: rest.slice(1), dynamic, own: rest };
    let next = 1;
    // Past the wrapper's own options, NAME=value words and expansions (env's).
    while (next < rest.length && (/^-|^\w+=/.test(rest[next].raw) || (name === 'env' && rest[next].raw.startsWith('${')))) {
      if (rest[next].raw.startsWith('${')) dynamic = true;
      if (name === 'command' && /^-[vV]/.test(rest[next].raw)) return { name, args: rest.slice(1), dynamic, own: rest };
      next++;
    }
    if (next >= rest.length) return { name, args: rest.slice(1), dynamic, own: rest };
    rest = rest.slice(next);
  }
  return { name: '', args: [], dynamic, own: [] };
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

/** The positional parameters, as one name. */
const POSITIONAL = '@';
const GIVES = new Set(['local', 'declare', 'typeset', 'readonly', 'export', 'unset', 'read', 'let', 'getopts', 'mapfile', 'readarray']);

/** The variables a text goes by; `$1`… are POSITIONAL. */
function namesIn(text: string): string[] {
  return [...text.matchAll(/\$\{?([A-Za-z_]\w*|\d)/g)].map((m) => (/\d/.test(m[1]) ? POSITIONAL : m[1]));
}

/** The variables <node> gives a value to (or takes it from), in this shell. */
function namesSet(node: Simple): Set<string> {
  const out = new Set<string>();
  if (node.words.length === 0) for (const a of node.assigns) out.add(a.name);
  const { name, args } = resolve(node.words);
  if (name === 'shift' || (name === 'set' && args.some((w) => w.raw === '--' || !/^[-+]/.test(w.raw)))) out.add(POSITIONAL);
  if (GIVES.has(name ?? '')) {
    for (const w of args) {
      const given = /^["']?([A-Za-z_]\w*)/.exec(w.raw);
      if (given) out.add(given[1]);
    }
  }
  if (name === 'printf' && /^-v/.test(args[0]?.raw ?? '')) out.add(plain(args[0].raw === '-v' ? (args[1]?.raw ?? '') : args[0].raw.slice(2)));
  for (const { raw } of [...node.words, ...node.assigns.map((a) => a.value), ...node.redirects.map((r) => r.target)]) {
    for (const m of raw.matchAll(/\$\{(\w+):?=/g)) out.add(m[1]);
    for (const [, sum] of raw.matchAll(/\$\(\((.*?)\)\)/gs)) {
      for (const m of sum.matchAll(/([A-Za-z_]\w*)\s*(?:(?:[-+*/%&|^]|<<|>>)?=(?!=)|\+\+|--)|(?:\+\+|--)\s*([A-Za-z_]\w*)/g)) out.add(m[1] ?? m[2]);
    }
  }
  return out;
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
  for (const name of namesSet(node)) if (FAILED[name] && cmd.name !== 'unset' && !given.some((g) => g.name === name)) given.push({ name, value: null });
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
  /** What it is compared with, as the script names it; null when that is not a value fixed before (read again, a constant). */
  compared: string | null;
  /** The exit status of the command that says "it is the one". */
  confirmedBy: boolean;
}

const PIDS = ['signal', 'success'] as const;

function lookOf(node: Simple): Look | null {
  const words = node.words;
  if (words[0]?.literal === 'member_in_group') {
    const group = plain(words[1]?.raw ?? '');
    return { kinds: PIDS, grade: 'weak', target: plain(words[2]?.raw ?? ''), compared: /^\$\w+$/.test(group) ? group : null, confirmedBy: true };
  }
  if (words[0]?.literal !== '[' && words[0]?.literal !== '[[' && words[0]?.literal !== 'test') return null;
  const at = words.findIndex((w) => w.raw === '=' || w.raw === '==' || w.raw === '!=');
  if (at < 0) return null;
  const confirmedBy = words[at].raw !== '!=';
  for (const [side, other] of [
    [words[at - 1], words[at + 1]],
    [words[at + 1], words[at - 1]],
  ]) {
    const inner = side?.subs[0]?.[0]?.first.commands[0];
    if (inner?.kind !== 'simple') continue;
    const name = inner.words[0]?.literal;
    const arg = (i: number): string => plain(inner.words[i]?.raw ?? '');
    const text = plain(other?.raw ?? '');
    const compared = /^\$\w+$/.test(text) ? text : null;
    if (name === 'server_lstart_of') return { kinds: PIDS, grade: 'same', target: arg(1), compared, confirmedBy };
    // Of the group's number: that it is the pid's own. Of being there: the word that says so.
    if (name === 'lock_obs_pgid') return { kinds: PIDS, grade: 'weak', target: arg(2), compared: compared === arg(2) ? compared : null, confirmedBy };
    if (name === 'lock_obs_kill0') return { kinds: PIDS, grade: 'weak', target: arg(2), compared: text === 'alive' ? '' : null, confirmedBy };
    if (name === 'state_get' && arg(2) === 'run_id') return { kinds: ['state'], grade: 'same', target: arg(1), compared, confirmedBy };
  }
  return null;
}

/** What a step is a part of, when it opens or closes the way to what comes after it. */
interface Guard {
  /** The statement the step is in, once it ended (null: a branch the act is in). */
  owner: Command | AndOr | null;
  text: string;
  /** What keeps a refusal from the act: the branch, its leaving, the flag it sets; no: nothing does. */
  refuses: 'branch' | 'leaves' | 'flag' | 'no';
  /** It decides whether what comes after it is reached. */
  gate: boolean;
}

/** A step back in the control flow: a command that ran, and the status it is known to have ended with. */
interface Step {
  node: Simple;
  status: boolean | null;
  guard?: Guard;
}
interface CaseStep {
  subject: Word;
  arm: string;
  guard?: Guard;
}
/** A compound statement that ended before the act: what its branches hold. */
interface CompoundStep {
  compound: Command;
  text: string;
  sets: Set<string>;
  /** Only the shell's own tests and assignments in it. */
  quiet: boolean;
}
type Back = Step | CaseStep | CompoundStep;

/** What ends the function (fail_up is held to end in `exit`, see scanScript). */
const REFUSES = new Set(['return', 'exit', 'fail_up']);
const LEAVES = new Set([...REFUSES, 'break', 'continue']);

function leaves(pipeline: Pipeline, by: Set<string>): boolean {
  const command = pipeline.commands[0];
  if (pipeline.commands.length !== 1) return false;
  if (command.kind === 'simple') return by.has(command.words[0]?.literal ?? '');
  return command.kind === 'group' && !command.subshell && listLeaves(command.body, by);
}

/** The list's last statement leaves, whatever came before it. */
function listLeaves(list: List, by: Set<string>): boolean {
  const last = list[list.length - 1];
  return last !== undefined && last.rest.length === 0 && !last.background && leaves(last.first, by);
}

/** The list sets SKIP_FLAG=1, as a statement of its own. */
function setsFlag(list: List): boolean {
  return list.some((item) => {
    const [command] = item.first.commands;
    if (item.rest.length > 0 || item.background || item.first.commands.length > 1 || command.kind !== 'simple' || command.words.length > 0) return false;
    return command.assigns.some((a) => a.name === SKIP_FLAG && a.value.literal === '1');
  });
}

function guarded(steps: Back[], guard: Guard): Back[] {
  return steps.map((step) => ('compound' in step || step.guard ? step : { ...step, guard }));
}

const branch = (text: string): Guard => ({ owner: null, text, refuses: 'branch', gate: true });

/** Every simple command and loop of <command>, however deep (not in its substitutions). */
function partsOf(command: Command): (Simple | LoopNode)[] {
  const inside = (list: List): (Simple | LoopNode)[] => list.flatMap((item) => [item.first, ...item.rest.map((r) => r.pipeline)].flatMap((p) => p.commands.flatMap(partsOf)));
  switch (command.kind) {
    case 'simple':
      return [command];
    case 'group':
      return inside(command.body);
    case 'if':
      return [...command.clauses.flatMap((c) => [...inside(c.cond), ...inside(c.body)]), ...inside(command.otherwise ?? [])];
    case 'loop':
      return [command, ...inside(command.cond ?? []), ...inside(command.body)];
    case 'case':
      return command.arms.flatMap((arm) => inside(arm.body));
    case 'function':
      return [];
  }
}

function compoundStep(compound: Command): CompoundStep {
  const parts = partsOf(compound);
  const sets = new Set(parts.flatMap((part) => (part.kind === 'simple' ? [...namesSet(part)] : part.variable ? [part.variable] : [])));
  const runs = (words: Word[]): boolean => words.some((w) => w.subs.length > 0);
  const quiet =
    !(compound.kind === 'case' && runs([compound.subject])) &&
    parts.every((part) => (part.kind === 'simple' ? isShellOnly(part) : !runs(part.words))) &&
    !(compound.redirects ?? []).length;
  return { compound, text: render(compound), sets, quiet };
}

/** The commands of <list>, last first, when the list ended with <status>. */
function listBack(list: List, status: boolean | null): Back[] {
  return [...list].reverse().flatMap((item, i) => andOrBack(item, i === 0 ? status : null));
}

function andOrBack(item: AndOr, status: boolean | null): Back[] {
  const parts = [{ op: '', pipeline: item.first }, ...item.rest];
  const last = parts[parts.length - 1];
  // `A || return 1` that was passed: A held.
  if (status === null && parts.length > 1 && !item.background && leaves(last.pipeline, LEAVES)) {
    const refuses = leaves(last.pipeline, REFUSES) ? 'leaves' : 'no';
    return guarded(partsBack(parts.slice(0, -1), last.op === '||'), { owner: item, text: renderItem(item), refuses, gate: true });
  }
  return partsBack(parts, item.background ? null : status);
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
      return listBack(command.body, command.subshell ? null : status);
    case 'if': {
      const text = render(command);
      const conditions = [...command.clauses].reverse().flatMap(({ cond, body }) => {
        const refuses = listLeaves(body, REFUSES) ? 'leaves' : setsFlag(body) ? 'flag' : 'no';
        return guarded(listBack(cond, false), { owner: command, text, refuses, gate: listLeaves(body, LEAVES) });
      });
      return [compoundStep(command), ...conditions];
    }
    case 'loop':
      return [compoundStep(command), ...(command.cond ? listBack(command.cond, command.until) : [])];
    case 'case': {
      const gate = command.arms.some((arm) => listLeaves(arm.body, LEAVES));
      return [compoundStep(command), { subject: command.subject, arm: '', guard: { owner: command, text: render(command), refuses: 'no', gate } }];
    }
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
  /** The statement (or the condition) this command is a part of. */
  statement: () => string;
  /** ' &' when that statement is put in the background. */
  tail: string;
}

export function scanScript(src: string): Scan {
  const found: { point: Omit<Point, 'nth' | 'grade' | 'look' | 'between'>; act: Act; node: Simple; back: Back[] }[] = [];
  const functions = new Set<string>();
  const called: { fn: string; name: string; text: string; gate: () => string }[] = [];
  const setters: { fn: string; names: Set<string>; text: (of: (name: string) => boolean) => string }[] = [];
  const names = new Set<string>();
  const scan: Scan = { points: [], ungraded: [], opaque: [], files: [], given: [], calls: [], flags: [], outside: [], lines: new Set() };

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
    if (cmd.name === null || cmd.dynamic || INLINE_CODE.has(cmd.name)) {
      // Of what stands before the command only what makes it load code of its own: another setting is no act.
      const loads = node.words.slice(0, node.words.length - cmd.own.length).filter((w) => /^"?(BASH_ENV|ENV|NODE_OPTIONS|LD_\w+|DYLD_\w+)=/.test(w.raw));
      const whole = node.words[0].literal !== 'env';
      scan.opaque.push(whole ? say : `${site.fn}: ${[...loads, ...cmd.own].map((w) => tidy(w.raw)).join(' ')}`);
    }
    if (cmd.name) called.push({ fn: site.fn, name: cmd.name, text: node.raw + site.tail, gate: () => gateOf(site.back()) });
    const sets = namesSet(node);
    if (sets.size > 0) setters.push({ fn: site.fn, names: sets, text: (of) => givenText(node, cmd, of) + (/\$\((server_lstart_of|state_get) /.test(node.raw) ? ` (after ${site.before})` : '') });
    const setsFlagOn = [...sets].some((name) => REMOVAL_FLAGS.includes(name)) && !(node.words.length === 0 && node.assigns.every((a) => a.value.literal === '0'));
    if (setsFlagOn) scan.ungraded.push(say);
    else if (cmd.name !== 'log' && namesIn(node.raw).concat([...sets]).some((name) => REMOVAL_FLAGS.includes(name))) scan.flags.push(`${site.fn}: ${site.statement()}`);
    const code = cmd.name === 'eval' || cmd.name === 'trap' ? cmd.args[0] : /^(ba|z)?sh$/.test(cmd.name ?? '') && cmd.args[0]?.literal === '-c' ? cmd.args[1] : undefined;
    if (code?.literal && code.literal !== '-') visitList(new Reader(code.literal, node.line).script(), { ...site, before: `${cmd.name}:` });
    const removesTree = cmd.name === 'rm' && cmd.args.some((w) => /^-\w*[rR]/.test(w.raw) || w.raw === '--recursive');
    const stopsTmux = cmd.name === 'tmux' && cmd.args.some((w) => /^kill-/.test(w.literal ?? ''));
    if (removesTree || stopsTmux || HELPER_SENDS.has(cmd.name ?? '')) scan.ungraded.push(say + site.tail);
    else if (FILE_COMMANDS.has(cmd.name ?? '') || (cmd.name === 'sed' && cmd.args.some((w) => /^-\w*i|^--in-place/.test(w.raw)))) scan.files.push(say);
    const act = actOf(node, cmd);
    if (act) found.push({ point: { kind: act.kind, fn: site.fn, text: node.raw + site.tail, before: site.before, line: node.line }, act, node, back: site.back() });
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
        const word = (cond: List, then: string): Guard => branch(`if ${renderList(cond)}; ${then}`);
        let before = site.before;
        for (const { cond, body } of command.clauses) {
          const outer = passed;
          visitList(cond, { ...site, back: outer, before });
          visitList(body, { ...site, back: () => [...guarded(listBack(cond, true), word(cond, 'then')), ...outer()], before: `then: ${listText(cond)}` });
          passed = () => [...guarded(listBack(cond, false), word(cond, 'else')), ...outer()];
          before = `else: ${listText(cond)}`;
        }
        if (command.otherwise) visitList(command.otherwise, { ...site, back: passed, before });
        return;
      }
      case 'loop': {
        for (const word of command.words) visitWord(word, site);
        const cond = command.cond;
        if (cond) visitList(cond, site);
        const { variable } = command;
        if (variable) {
          const text = `for ${variable} in ${command.words.map((w) => tidy(w.raw)).join(' ')}`;
          setters.push({ fn: site.fn, names: new Set([variable]), text: () => text });
          if (REMOVAL_FLAGS.includes(variable)) scan.ungraded.push(`${site.fn}: ${text}`);
          const node: Simple = { kind: 'simple', assigns: [], words: [], redirects: [], line: 0, raw: text };
          if (FAILED[variable]) found.push({ point: { kind: 'success', fn: site.fn, text, before: site.before, line: 0 }, act: { kind: 'success', target: '' }, node, back: [] });
        }
        const head = command.until ? 'until' : 'while';
        const label = cond ? listText(cond) : `for ${command.words.map((w) => w.raw).join(' ')}`;
        return visitList(command.body, { ...site, back: () => [...(cond ? guarded(listBack(cond, !command.until), branch(`${head} ${renderList(cond)}; do`)) : []), ...site.back()], before: `do: ${label}` });
      }
      case 'case':
        visitWord(command.subject, site);
        for (const arm of command.arms) {
          const step: CaseStep = { subject: command.subject, arm: arm.patterns, guard: branch(`case ${tidy(command.subject.raw)} in ${arm.patterns})`) };
          visitList(arm.body, { ...site, back: () => [step, ...site.back()], before: `case ${tidy(command.subject.raw)} in ${arm.patterns})` });
        }
        return;
      case 'function':
        functions.add(command.name);
        // `fail_up` is taken as leaving: it must.
        if (command.name === 'fail_up' && !(command.body.kind === 'group' && listLeaves(command.body.body, new Set(['exit'])))) scan.opaque.push('fail_up: it does not end in exit');
        return visitCommand(command.body, { fn: command.name, back: () => [], before: '{', statement: () => '', tail: '' });
    }
  };

  const visitList = (list: List, site: Site): void => {
    list.forEach((item, i) => {
      const earlier = (): Back[] => [...listBack(list.slice(0, i), null), ...site.back()];
      const parts = [{ op: '', pipeline: item.first }, ...item.rest];
      parts.forEach((part, j) => {
        const sofar = parts.slice(0, j);
        const back = (): Back[] => [...(j > 0 ? guarded(partsBack(sofar, part.op === '&&'), branch(`${renderParts(sofar)} ${part.op}`)) : []), ...earlier()];
        const before = j > 0 ? `${part.op} ${pipelineText(parts[j - 1].pipeline)}` : i > 0 ? statementText(list[i - 1]) : site.before;
        for (const command of part.pipeline.commands) visitCommand(command, { fn: site.fn, back, before, statement: () => renderItem(item), tail: item.background ? ' &' : '' });
      });
    });
  };

  visitList(readBash(src), { fn: '(top)', back: () => [], before: '(start)', statement: () => '', tail: '' });

  const counts = new Map<string, number>();
  const used = new Set<string>([SKIP_FLAG]);
  const usedIn = new Set<string>();
  const goBy = (fn: string, texts: string[]): void => {
    for (const name of texts.flatMap(namesIn)) {
      if (name === POSITIONAL) usedIn.add(fn);
      else used.add(name);
    }
  };
  for (const { point, act, node, back } of found) {
    const key = `${point.kind} ${point.fn}`;
    const nth = (counts.get(key) ?? 0) + 1;
    counts.set(key, nth);
    const { by, ...graded } = gradeBack(act, node, back);
    goBy(point.fn, by);
    if (node.words[0]?.literal === 'state_set_owned') goBy(point.fn, node.words.slice(1, 3).map((w) => w.raw));
    scan.points.push({ kind: point.kind, fn: point.fn, nth, text: point.text, ...graded, before: point.before, line: point.line });
  }
  // A state_set_owned looks inside itself: its calls are as good as the write in it.
  const inner = scan.points.find((p) => p.fn === 'state_set_owned' && p.kind === 'state');
  for (const point of scan.points) {
    if (point.kind === 'state' && point.text.startsWith('state_set_owned ')) {
      point.grade = inner?.grade ?? 'none';
      point.look = inner?.look ?? '';
      point.between = inner?.between ?? [];
    }
  }
  for (const { fn, names: given, text } of setters) {
    const counts = (name: string): boolean => (name === POSITIONAL ? usedIn.has(fn) : used.has(name));
    if ([...given].some(counts)) scan.given.push(`${fn}: ${text(counts)}`);
  }
  // The functions that act, and those that call them.
  const acting = new Set([...LOCK_ACTS, ...scan.points.map((p) => p.fn), ...scan.ungraded.map((u) => u.slice(0, u.indexOf(':')))]);
  for (let size = 0; size !== acting.size; ) {
    size = acting.size;
    for (const call of called) if (acting.has(call.name)) acting.add(call.fn);
  }
  scan.calls = called.filter((c) => acting.has(c.name) && !STATE_WRITES.has(c.name)).map((c) => `${c.fn}: ${c.text} <= ${c.gate()}`);
  scan.outside = [...names].filter((n) => !functions.has(n) && !BUILTINS.has(n)).sort();
  return scan;
}

/** The nearest test that decides whether what follows it is reached. */
function gateOf(back: Back[]): string {
  for (const step of back) if (!('compound' in step) && step.guard?.gate) return step.guard.text;
  return '';
}

/** What <node> gives a value to, of the names that count: a declaration without its other words. */
function givenText(node: Simple, cmd: Resolved, counts: (name: string) => boolean): string {
  if (!/^(local|declare|typeset|readonly|export|unset)$/.test(cmd.name ?? '')) return node.raw;
  return `${cmd.name} ${cmd.args.filter((w) => counts(/^["']?(\w*)/.exec(w.raw)?.[1] ?? '')).map((w) => tidy(w.raw)).join(' ')}`;
}

/** <by>: the texts whose variables the look and the act go by. */
function gradeBack(act: Act, node: Simple, back: Back[]): { grade: Grade; look: string; between: string[]; by: string[] } {
  const none = { grade: 'none' as Grade, look: '', between: [], by: [] };
  if (act.kind === 'mark') return { ...none, grade: hasIdentity(node.words.map((w) => w.raw)) ? 'argument' : 'none' };
  const between: { text: string; owner: Command | null }[] = [];
  const given: { names: Set<string>; owner: Command | null }[] = [];
  let behindFlag = false;
  /** The look counts unless something it goes by, or the act does, was given a value since (its own statement aside). */
  const counted = (grade: Grade, guard: Guard | undefined, by: string[]): { grade: Grade; look: string; between: string[]; by: string[] } => {
    const others = <T extends { owner: Command | null }>(list: T[]): T[] => list.filter((one) => one.owner === null || one.owner !== guard?.owner);
    const goesBy = by.flatMap(namesIn);
    if (guard?.refuses === 'flag') goesBy.push(SKIP_FLAG);
    const stops = guard !== undefined && guard.refuses !== 'no' && (guard.refuses !== 'flag' || behindFlag);
    if (!stops || others(given).some(({ names }) => goesBy.some((name) => names.has(name)))) return none;
    return { grade, look: guard.text, between: others(between).map(({ text }) => text), by };
  };
  for (const step of back) {
    if ('compound' in step) {
      given.push({ names: step.sets, owner: step.compound });
      if (!step.quiet) between.unshift({ text: step.text, owner: step.compound });
      continue;
    }
    if ('subject' in step) {
      // What a release answered is all DOWN_STATUS=stopped is told by.
      if (act.kind === 'success' && act.target === '' && plain(step.subject.raw) === '$RUN_LOCK_RESULT') {
        return /\breleased\b/.test(step.arm) ? counted('weak', step.guard, [step.subject.raw]) : none;
      }
      if (step.subject.subs.length > 0) between.unshift({ text: tidy(step.subject.raw), owner: null });
      continue;
    }
    const look = lookOf(step.node);
    if (look && look.kinds.includes(act.kind)) {
      const held = look.target === act.target && look.compared !== null && step.status === look.confirmedBy;
      return held ? counted(look.grade, step.guard, [act.target, look.compared ?? '']) : none;
    }
    given.push({ names: namesSet(step.node), owner: null });
    if (step.node.raw === `[ "$${SKIP_FLAG}" != 1 ]` && step.status === true) behindFlag = true;
    if (!isShellOnly(step.node)) between.unshift({ text: step.node.raw, owner: null });
  }
  return none;
}

/** The mark's entry is given who the record is about: a pid, its start time and the run. */
export function hasIdentity(words: string[]): boolean {
  return words.some((w) => w === '--pid' || w === '--pgid') && words.includes('--lstart') && words.includes('--run-id');
}

// A statement written out whole, on one line; of a `log` only that it is one, and what it runs.

function renderList(list: List): string {
  return list.map(renderItem).join('; ');
}

function renderItem(item: AndOr): string {
  return renderParts([{ op: '', pipeline: item.first }, ...item.rest]) + (item.background ? ' &' : '');
}

function renderParts(parts: { op: string; pipeline: Pipeline }[]): string {
  return parts.map(({ op, pipeline }) => `${op ? `${op} ` : ''}${pipeline.negated ? '! ' : ''}${pipeline.commands.map(render).join(' | ')}`).join(' ');
}

function render(command: Command): string {
  if (command.kind === 'simple') {
    if (command.words[0]?.literal !== 'log' || namesSet(command).size > 0) return command.raw;
    return ['log …', ...command.words.flatMap((w) => w.subs).map((sub) => `$(${renderList(sub)})`)].join(' ');
  }
  const redirects = (command.redirects ?? []).map((r) => ` ${r.op}${r.target.raw}`).join('');
  return renderCompound(command) + redirects;
}

function renderCompound(command: Exclude<Command, Simple>): string {
  switch (command.kind) {
    case 'if': {
      const clauses = command.clauses.map(({ cond, body }) => `if ${renderList(cond)}; then ${renderList(body)}; `).join('el');
      return `${clauses}${command.otherwise ? `else ${renderList(command.otherwise)}; ` : ''}fi`;
    }
    case 'loop': {
      const words = command.words.map((w) => tidy(w.raw)).join(' ');
      const head = command.cond ? `${command.until ? 'until' : 'while'} ${renderList(command.cond)}` : `for ${command.variable} in ${words}`;
      return `${head}; do ${renderList(command.body)}; done`;
    }
    case 'case':
      return `case ${tidy(command.subject.raw)} in ${command.arms.map((arm) => `${arm.patterns}) ${renderList(arm.body)} ;; `).join('')}esac`;
    case 'group':
      return command.subshell ? `( ${renderList(command.body)} )` : `{ ${renderList(command.body)}; }`;
    case 'function':
      return `${command.name}() ${render(command.body)}`;
  }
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
      return `${command.cond ? `${command.until ? 'until' : 'while'} ${listText(command.cond)}` : `for ${command.words.map((w) => w.raw).join(' ')}`} … done`;
    case 'case':
      return `case ${tidy(command.subject.raw)} … esac`;
    case 'group':
      return command.subshell ? `( ${listText(command.body)} )` : `{ ${listText(command.body)}; }`;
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
  /** What the variables a look compares held (TRACED, by name). */
  values: Record<string, string>;
  /** The parts that were longer than CAPS and are here only as far as that. */
  cut: ReadonlySet<Capped>;
  command: string;
}

/** The variables the looks of run-server.sh compare; `2` is the function's second argument. */
export const TRACED = ['lstart', 'UP_SERVER_LSTART', 'run_id', '2'] as const;

/**
 * The most bytes of each part a record keeps; with the rest of it (the numbers, the separators) under RECORD_BYTES. The
 * longest today: names 315, an act's command 180. The arguments that are read hold two paths of the box, which a
 * socket's path (103 bytes) keeps short enough: 190 at most.
 */
export const CAPS = { stack: 400, args: 200, values: 100, command: 240 } as const;
export type Capped = keyof typeof CAPS;
const RECORD_BYTES = 1000;
/** Put where a part was cut. */
const CUT = '…';

export class TraceReadError extends Error {}

/**
 * The records of a trace: `1D status 1F subshell 1F line 1F lengths 1F stack 1F args 1F values 1F command 1E newline`, the
 * lengths being those the four parts had before they were cut at CAPS. A record that is not whole is never passed over:
 * it is refused, by its number and its letters; so is one of a function not in <known>.
 */
export function readTrace(trace: string | Buffer, known: ReadonlySet<string>): TraceRecord[] {
  // By bytes: a part may be cut inside a character.
  const lines = (typeof trace === 'string' ? Buffer.from(trace, 'latin1') : trace).toString('latin1').split('\n');
  const refuse = (what: string, i: number): never => {
    throw new TraceReadError(`${what}: number ${i + 1}, ${lines[i].length} bytes: ${JSON.stringify(lines[i].slice(0, 200))}`);
  };
  if (lines[lines.length - 1] !== '') refuse('the record is cut off (記録が途中で切れた)', lines.length - 1);
  return lines.slice(0, -1).map((line, i) => {
    const mixed = 'the record is mixed up with another (記録が混ざった)';
    const parts = line.slice(1, -1).split('\x1f');
    const [status, subshell, at, lengths, ...texts] = parts;
    const numbers = [status, subshell, at].every((n) => /^(0|[1-9]\d{0,5})$/.test(n)) && /^\d+ \d+ \d+ \d+$/.test(lengths);
    const marked = line.lastIndexOf('\x1d') === 0 && line.indexOf('\x1e') === line.length - 1;
    if (!marked || parts.length !== 8 || !numbers) refuse(mixed, i);
    if (line.length + 1 > RECORD_BYTES) refuse('the record is too long (記録が長すぎる)', i);
    const had = lengths.split(' ').map(Number);
    const cut = new Set<Capped>();
    (Object.keys(CAPS) as Capped[]).forEach((part, k) => {
      if (texts[k].length !== Math.min(had[k], CAPS[part])) refuse(mixed, i);
      if (had[k] > CAPS[part]) cut.add(part);
    });
    if (cut.has('stack')) refuse('the record is too long, the names of its functions were cut (記録が長すぎる)', i);
    const [stack, args, values, command] = texts.map((text, k) => Buffer.from(text, 'latin1').toString('utf8') + (had[k] > Object.values(CAPS)[k] ? CUT : ''));
    if (stack.split(' ').some((fn) => !known.has(fn))) refuse(`${mixed}, a function nobody knows`, i);
    const held = values.split('|');
    return {
      status: Number(status),
      stack,
      subshell: Number(subshell),
      fn: stack.split(' ')[0],
      line: Number(at),
      args,
      values: Object.fromEntries(TRACED.map((name, k) => [name, held[k] ?? ''])),
      cut,
      command: tidy(command),
    };
  });
}

/** <record>, when <part> of it is all there: nothing is judged by a part that was cut. */
function whole(record: TraceRecord, part: Capped): TraceRecord {
  if (record.cut.has(part)) throw new TraceReadError(`judged by a record whose ${part} was cut (記録が長すぎる): ${record.fn}:${record.line}: ${record.command}`);
  return record;
}

export interface Seen {
  grade: Grade;
  between: string[];
}

/** What a scene's own record says is right, whatever the script holds. */
export interface Fixed {
  /** The pid a success is about. */
  serverPid: string;
  runId: string;
  /** The start time of each process, as written down when it was started. */
  lstarts: Record<string, string>;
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
    if (records[i].fn === name) return whole(records[i], 'args').args.split(' ');
  }
  return null;
}

/** What the look records[at] was about (the real pid or file), or null when it is no look. */
function lookAt(records: TraceRecord[], at: number, kind: Kind): { grade: Grade; of: string; compared?: string } | null {
  // A test cut short may have been a look.
  const { command } = /^(\[|test |member_in_group )/.test(records[at].command) ? whole(records[at], 'command') : records[at];
  const pid = (value: string | undefined): string => (value ?? '').replace(/^-/, '');
  /** The variable on the other side ('' when it is none). */
  const compared = /(?: !?= "\$(\w+)" \]| "\$(\w+)" !?= ".*" \])$/.exec(command)?.slice(1).find(Boolean) ?? '';
  if (kind === 'state') {
    if (!/^\[.*\$\(state_get .* run_id\)/.test(command)) return null;
    return { grade: 'same', of: callInside(records, at, 'state_get')?.[0] ?? '', compared };
  }
  if (command.startsWith('member_in_group ')) return { grade: 'weak', of: pid(callInside(records, at, 'member_in_group')?.[1]) };
  if (!/^\[.* !?=/.test(command)) return null;
  if (command.includes('$(server_lstart_of ')) return { grade: 'same', of: pid(callInside(records, at, 'server_lstart_of')?.[0]), compared };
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
 * Whether <name> got its value, last before records[at], by reading <target> itself again: its run_id out of the state
 * file, or its start time when that had been read before (the first reading, at the fork, is what fixes it).
 */
function readAgain(records: TraceRecord[], at: number, name: string, target: string, kind: Kind): boolean {
  const reader = kind === 'state' ? 'state_get' : 'server_lstart_of';
  const gives = name === '2' ? /^set -- / : new RegExp(`^(?:(?:local|declare|typeset|readonly|export) (?:.* )?)?${name}=`);
  for (let i = at - 1; i >= 0; i--) {
    if (/^(local|declare|typeset|readonly|export|set) /.test(records[i].command)) whole(records[i], 'command');
    if (!gives.test(records[i].command) || (name === '2' && !isFrame(records[i], records[at]))) continue;
    if (callInside(records, i, reader)?.[0] !== target) return false;
    return kind === 'state' || records.slice(0, i).some((r) => r.fn === reader && r.args === target);
  }
  return false;
}

/**
 * The look before the act records[at], read off the record: the nearest look of its frame, what it was really about
 * and how it ended (the status the frame's next command saw). The functions `kill` (the test's wrapper) and `state_set`
 * hold the act's real target in their arguments. A look for the same identity counts only when the variable it compares
 * held the value <fixed> knows to be right, and did not get it by reading the target again.
 */
export function gradeTrace(records: TraceRecord[], at: number, kind: Exclude<Kind, 'mark'>, fixed: Fixed): Seen {
  const act = records[at];
  const none: Seen = { grade: 'none', between: [] };
  if (act.command.startsWith('state_set_owned ')) {
    for (let i = at + 1; i < records.length && isInside(records[i], act); i++) {
      if (records[i].fn === 'state_set_owned' && records[i].command.startsWith('state_set ')) {
        const token = /^state_set_owned \S+ "\$(\w+)"/.exec(act.command)?.[1];
        const file = callInside(records, at, 'state_set_owned')?.[0] ?? '';
        return token && readAgain(records, at, token, file, 'state') ? none : gradeTrace(records, i, 'state', fixed);
      }
    }
    return none;
  }
  const release = act.command === 'DOWN_STATUS=stopped';
  let target = fixed.serverPid;
  if (kind === 'signal') target = (callInside(records, at, 'kill') ?? []).pop()?.replace(/^-/, '') ?? '?';
  if (kind === 'state') target = callInside(records, at, 'state_set')?.[0] ?? '?';
  const between: TraceRecord[] = [];
  const seen = (grade: Grade): Seen => ({ grade, between: between.map((one) => whole(one, 'command').command) });
  let next = at;
  for (let i = at - 1; i >= 0; i--) {
    const record = records[i];
    if (isInside(record, act)) continue;
    if (!isFrame(record, act)) break;
    if (release && record.command.startsWith('case "$RUN_LOCK_RESULT"')) return seen('weak');
    const look = lookAt(records, i, kind);
    if (look) {
      const held = records[next].status === 0;
      const confirmed = / != /.test(record.command) ? !held : held;
      const right = kind === 'state' ? fixed.runId : fixed.lstarts[target];
      const sound = look.compared === undefined || (!!right && whole(record, 'values').values[look.compared] === right && !readAgain(records, i, look.compared, target, kind));
      return confirmed && look.of === target && sound ? seen(look.grade) : none;
    }
    // Of a command that was cut it cannot be said that it is a test and nothing else.
    if (record.cut.has('command') || !isShellOnlyText(record.command)) between.unshift(record);
    next = i;
  }
  return none;
}
