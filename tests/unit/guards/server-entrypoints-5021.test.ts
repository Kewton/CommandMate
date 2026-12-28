/**
 * Issue #5021: every place that starts or stops a CommandMate server is on one
 * list, with what it does about a session `commandmate remote` left open.
 *
 * ## Threat scope
 *
 * This finds a way in that somebody added by accident: a new `.listen(`, a new
 * `npm start`, a new caller of the start and stop commands. It reads the code's
 * shape, not its behaviour. Somebody who hides a start on purpose (a command
 * built from pieces, a renamed import, a shell command in the middle of a line)
 * is not found, and is not meant to be.
 *
 * Where the list says that a function checks or closes, the call that does it
 * must be in that same function. Without that the list would match a product
 * whose checks were all taken out.
 */

import { readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

import { ignoreVanished, walkTree } from '../../helpers/tolerant-walk';

const REPO_ROOT = join(__dirname, '../../..');

type Handling =
  /** Checks, closes what it may, and otherwise does not start. */
  | '関門'
  /** Refuses to open; closes nothing. */
  | 'サーバーが断る'
  /** Closes the session together with the server. */
  | '閉じる'
  /** Left as it is, for the reason given. */
  | '変えない';

interface Entrypoint {
  /** `<file>:<function>: <what it calls>`, or `<file>: <command>` outside code. */
  at: string;
  handling: Handling;
  reason: string;
  /** The call that has to be in the same function. */
  needs?: string;
}

const passes = (at: string, reason: string): Entrypoint => ({ at, handling: '変えない', reason });

const THROUGH_SERVER = '起きたサーバー自身が断る';
const THROUGH_DAEMON = 'DaemonManager.start の関門を通る';
const THROUGH_START = 'runStart の関門を通る';
const NOT_A_SERVER = 'CommandMate のサーバーではない';

const ENTRYPOINTS: readonly Entrypoint[] = [
  // The server itself.
  { at: 'server.ts:(top): .listen', handling: 'サーバーが断る', reason: '公開用の口', needs: 'checkStartupExposure' },
  { at: 'server.ts:(top): .listen', handling: 'サーバーが断る', reason: '元の口', needs: 'checkStartupExposure' },

  // The CLI.
  {
    at: "src/cli/utils/daemon.ts:DaemonManager.start: spawn('npm')",
    handling: '関門',
    reason: 'start --daemon・引数なし・remote・update の再起動が通る',
    needs: 'clearExposure',
  },
  {
    at: "src/cli/commands/start.ts:runStart: spawn('npm')",
    handling: '関門',
    reason: '前面の start',
    needs: 'clearExposure',
  },
  {
    at: 'src/cli/commands/update.ts:updateCommand: daemonManager.stop',
    handling: '関門',
    reason: '止める前に見る',
    needs: 'clearExposure',
  },
  {
    at: 'src/cli/commands/update.ts:runNpxSelfUpdate: daemonManager.stop',
    handling: '関門',
    reason: '止める前に見る',
    needs: 'clearExposure',
  },
  {
    at: 'src/cli/commands/stop.ts:stopCommand: daemonManager.stop',
    handling: '閉じる',
    reason: '記録だけが残った時',
    needs: 'closeRemoteSession',
  },
  {
    at: 'src/cli/commands/stop.ts:stopCommand: daemonManager.stop',
    handling: '閉じる',
    reason: '動いているサーバーを止める時',
    needs: 'closeRemoteSession',
  },
  passes('src/cli/commands/start.ts:runStart: daemonManager.start', THROUGH_DAEMON),
  passes('src/cli/commands/start.ts:startCommand: runStart', THROUGH_START),
  passes('src/cli/commands/quickstart.ts:ensureServerRunning: runStart', THROUGH_START),
  passes('src/cli/commands/remote.ts:launchVerifiedServer: runStart', THROUGH_START),
  passes(
    'src/cli/commands/remote.ts:ensureNoConflictingServer: daemonManager.stop',
    'remote は、この後に前の公開を自分で閉じる'
  ),
  passes(
    'src/cli/commands/remote.ts:stopStartedServer: daemonManager.stop',
    'remote は、自分が開いた公開を自分で閉じる'
  ),
  passes('src/cli/commands/update.ts:updateCommand: daemonManager.start', THROUGH_DAEMON),
  passes(
    'src/cli/commands/update.ts:runNpxSelfUpdate: spawnNpxDaemon',
    '止める前の関門を通り、起きたサーバー自身も断る'
  ),
  passes('src/cli/program.ts:buildProgram: startCommand', THROUGH_START),
  passes('src/cli/program.ts:buildProgram: stopCommand', 'stopCommand が閉じる'),
  passes('src/cli/utils/daemon-factory.ts:DaemonManagerWrapper.start: innerManager.start', THROUGH_DAEMON),
  passes('src/cli/utils/daemon-factory.ts:DaemonManagerWrapper.stop: innerManager.stop', '呼ぶ側が閉じる'),
  passes('src/app/api/app/update/route.ts:POST: spawnUpdate', 'update の命令が関門を通る'),

  // Listeners that are not this server.
  passes('src/cli/utils/port-allocator.ts:PortAllocator.isPortAvailable: .listen', NOT_A_SERVER),
  passes('src/lib/hooks/sources/opencode/ports.ts:probeBind: .listen', NOT_A_SERVER),
  passes('src/lib/remote/cloudflare.ts:findFreeLoopbackPort: .listen', NOT_A_SERVER),
  passes('scripts/agent-health/hook-listener.ts:HookListener.start: .listen', NOT_A_SERVER),
  passes('scripts/canary/hook-receiver.ts:CanaryHookReceiver.start: .listen', NOT_A_SERVER),

  // Starts outside the CLI.
  passes('package.json: dev', THROUGH_SERVER),
  passes('package.json: start', THROUGH_SERVER),
  passes('playwright.config.ts: npm run dev', THROUGH_SERVER),
  passes('scripts/agent-health/product/supervisor.sh: RUN_SERVER=', THROUGH_SERVER),
  passes('scripts/build-and-start.sh: nohup npm start', THROUGH_SERVER),
  passes('scripts/build-and-start.sh: npm start', THROUGH_SERVER),
  passes('scripts/measure-tile-polling/index.mjs:cmdServe: spawn server.js', THROUGH_SERVER),
  passes('scripts/restart-nobuild.sh: start.sh', THROUGH_SERVER),
  passes('scripts/restart.sh: pm2 restart', THROUGH_SERVER),
  passes('scripts/restart.sh: start.sh', THROUGH_SERVER),
  passes('scripts/restart.sh: start.sh', THROUGH_SERVER),
  passes('scripts/setup.sh: build-and-start.sh', THROUGH_SERVER),
  passes('scripts/start.sh: nohup npm start', THROUGH_SERVER),
  passes('scripts/start.sh: npm start', THROUGH_SERVER),
  passes('scripts/start.sh: pm2 start', THROUGH_SERVER),
  passes('scripts/uat/run-server.sh: SERVER_ENTRY=', THROUGH_SERVER),
];

// ---------------------------------------------------------------------------
// Reading code
// ---------------------------------------------------------------------------

const TOP = '(top)';
const COMMANDS = new Set(['runStart', 'startCommand', 'stopCommand', 'spawnNpxDaemon', 'spawnUpdate']);

interface Call {
  /** The named function the call is in. */
  owner: string;
  /** What is called, without the receiver. */
  name: string;
  /** How the list names it, or null for a call that starts and stops nothing. */
  entry: string | null;
}

function ownerOf(node: ts.Node): string {
  for (let at: ts.Node | undefined = node.parent; at !== undefined; at = at.parent) {
    if (ts.isFunctionDeclaration(at) && at.name !== undefined) return at.name.text;
    if (ts.isMethodDeclaration(at) && ts.isClassLike(at.parent)) {
      return `${at.parent.name?.text ?? '(class)'}.${at.name.getText()}`;
    }
    if (
      ts.isVariableDeclaration(at) &&
      at.initializer !== undefined &&
      (ts.isArrowFunction(at.initializer) || ts.isFunctionExpression(at.initializer))
    ) {
      return at.name.getText();
    }
  }
  return TOP;
}

/** The manager a call is made on, as the list names it, or null for anything else. */
function managerOf(receiver: ts.Expression): string | null {
  if (ts.isNewExpression(receiver)) {
    return receiver.expression.getText() === 'DaemonManager' ? 'DaemonManager' : null;
  }
  if (ts.isCallExpression(receiver)) {
    const made = receiver.expression;
    return ts.isPropertyAccessExpression(made) && made.name.text === 'create' ? 'create()' : null;
  }
  const last = ts.isPropertyAccessExpression(receiver) ? receiver.name.text : receiver.getText();
  return /manager$/i.test(last) ? last : null;
}

/**
 * Whether npm is told to start a server. Its other commands start none. A script
 * whose name is not written out may be one that does.
 */
function startsThroughNpm(args: ts.Expression | undefined): boolean {
  if (args === undefined || !ts.isArrayLiteralExpression(args)) return false;
  const words = args.elements.map((word) => (ts.isStringLiteralLike(word) ? word.text : null));
  return words.some((word, at) => {
    if (word === 'start') return true;
    return word === 'run' && (words[at + 1] === 'dev' || words[at + 1] === null);
  });
}

function entryOf(call: ts.CallExpression, name: string): string | null {
  const callee = call.expression;
  if (ts.isPropertyAccessExpression(callee)) {
    if (name === 'listen') return '.listen';
    if (name !== 'start' && name !== 'stop') return null;
    const manager = managerOf(callee.expression);
    return manager === null ? null : `${manager}.${name}`;
  }
  // The scripts have functions of their own by these names; the commands are only in `src/`.
  if (COMMANDS.has(name)) return call.getSourceFile().fileName.startsWith('src/') ? name : null;
  if (name !== 'spawn' && name !== 'spawnSync') return null;
  const [command, args] = call.arguments;
  const npm = command !== undefined && ts.isStringLiteralLike(command) && command.text === 'npm';
  if (npm) return name === 'spawn' || startsThroughNpm(args) ? `${name}('npm')` : null;
  return call.arguments.some((argument) => argument.getText().includes('server.js')) ? `${name} server.js` : null;
}

/** Every call in the text. Comments and strings are not calls. */
function callsIn(file: string, text: string): Call[] {
  const kind = file.endsWith('x') ? ts.ScriptKind.TSX : /\.[cm]?js$/.test(file) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind);
  const calls: Call[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const name = ts.isPropertyAccessExpression(callee)
        ? callee.name.text
        : ts.isIdentifier(callee)
          ? callee.text
          : null;
      if (name !== null) calls.push({ owner: ownerOf(node), name, entry: entryOf(node, name) });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return calls;
}

// ---------------------------------------------------------------------------
// Reading shell
// ---------------------------------------------------------------------------

/** What starts a server when a line begins with it, and how the list names it. */
const SHELL_STARTS: ReadonlyArray<readonly [RegExp, (match: RegExpExecArray) => string]> = [
  [/^(?:exec\s+)?((?:nohup\s+)?npm\s+(?:start|run\s+(?:start|dev)))\b/, ([, command]) => command.replace(/\s+/g, ' ')],
  [/^pm2\s+(start|restart)\b/, ([, verb]) => `pm2 ${verb}`],
  [
    /^(?:exec\s+|nohup\s+)?(?:bash\s+)?(?:"\$SCRIPT_DIR\/|\.\/scripts\/)((?:build-and-)?start\.sh|restart(?:-nobuild)?\.sh)\b/,
    ([, script]) => script,
  ],
  [/^([A-Z_]+=).*(?:dist\/server\/server\.js|\/uat\/run-server\.sh)/, ([, variable]) => variable],
];

/** Lines that begin a command. Comments and here-documents are text, not commands. */
function shellStartsIn(text: string): string[] {
  const found: string[] = [];
  let until: string | null = null;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (until !== null) {
      if (line === until) until = null;
      continue;
    }
    if (line.startsWith('#')) continue;
    for (const [pattern, name] of SHELL_STARTS) {
      const match = pattern.exec(line);
      if (match !== null) found.push(name(match));
    }
    until = /(?<!<)<<-?\s*['"]?([A-Za-z_]\w*)/.exec(line)?.[1] ?? null;
  }
  return found;
}

// ---------------------------------------------------------------------------
// The whole repository
// ---------------------------------------------------------------------------

interface Collected {
  entries: string[];
  /** `<file>:<function>` to the names it calls. */
  calls: Map<string, Set<string>>;
}

/** Read one file into `collected`. The control goes through here as well. */
function collect(collected: Collected, file: string, text: string): void {
  if (file.endsWith('.sh')) {
    collected.entries.push(...shellStartsIn(text).map((command) => `${file}: ${command}`));
    return;
  }
  // A file with none of these words has no entry; parsing it would only cost time.
  if (!/listen|spawn|manager|runStart|startCommand|stopCommand/i.test(text)) return;
  for (const { owner, name, entry } of callsIn(file, text)) {
    const place = `${file}:${owner}`;
    const names = collected.calls.get(place) ?? new Set<string>();
    collected.calls.set(place, names.add(name));
    if (entry !== null) collected.entries.push(`${place}: ${entry}`);
  }
}

function collectRepository(): Collected {
  const collected: Collected = { entries: [], calls: new Map() };
  const read = (file: string): string | undefined =>
    ignoreVanished(() => readFileSync(join(REPO_ROOT, file), 'utf8'));

  for (const root of ['src', 'scripts']) {
    walkTree(
      join(REPO_ROOT, root),
      (full, name, stat) => {
        if (stat.isDirectory()) return name !== 'node_modules';
        if (!stat.isFile() || !/\.(?:[cm]?[jt]s|tsx|sh)$/.test(name) || name.endsWith('.d.ts')) return undefined;
        const file = relative(REPO_ROOT, full).split(sep).join('/');
        const text = read(file);
        if (text !== undefined) collect(collected, file, text);
        return undefined;
      },
      { followSymlinks: false }
    );
  }
  collect(collected, 'server.ts', read('server.ts') ?? '');

  const { scripts } = JSON.parse(read('package.json') ?? '{}') as { scripts: Record<string, string> };
  for (const [name, command] of Object.entries(scripts)) {
    if (/(?:^|\s)(?:server\.ts|dist\/server\/server\.js)(?:\s|$)/.test(command)) {
      collected.entries.push(`package.json: ${name}`);
    }
  }
  for (const [, command] of (read('playwright.config.ts') ?? '').matchAll(
    /^\s*command:\s*['"`](npm (?:start|run (?:start|dev)))\b/gm
  )) {
    collected.entries.push(`playwright.config.ts: ${command}`);
  }
  return collected;
}

interface Compared {
  count: number;
  unlisted: string[];
  gone: string[];
  /** Functions said to check or close that do not make the call. */
  withoutCall: string[];
}

/** What is in `left` beyond what `right` accounts for, counting repeats. */
function beyond(left: readonly string[], right: readonly string[]): string[] {
  const rest = [...right];
  return left
    .filter((entry) => {
      const at = rest.indexOf(entry);
      if (at < 0) return true;
      rest.splice(at, 1);
      return false;
    })
    .sort();
}

function compare({ entries, calls }: Collected): Compared {
  const listed = ENTRYPOINTS.map(({ at }) => at);
  const withoutCall = ENTRYPOINTS.filter(({ at, needs }) => {
    if (needs === undefined) return false;
    return calls.get(at.slice(0, at.lastIndexOf(': ')))?.has(needs) !== true;
  }).map(({ at, needs }) => `${at} → ${needs}`);
  return {
    count: entries.length,
    unlisted: beyond(entries, listed),
    gone: beyond(listed, entries),
    withoutCall: [...new Set(withoutCall)].sort(),
  };
}

describe('サーバーを起こす所と止める所の一覧 (Issue #5021)', () => {
  it('一覧はコードと同じで、関門・断る・閉じると書いた関数は、その呼び出しを持つ', () => {
    expect(compare(collectRepository())).toStrictEqual({
      count: ENTRYPOINTS.length,
      unlisted: [],
      gone: [],
      withoutCall: [],
    });
  });

  it('[対照] 入口を足すと、一覧に無い物として見つかり、注と文字列の中の同じ字は数えない', () => {
    const collected = collectRepository();
    const before = compare(collected);
    collect(
      collected,
      'src/cli/commands/added.ts',
      [
        '// server.listen(1); and runStart({}) in a comment are not calls.',
        "const text = 'daemonManager.start()';",
        'export async function addedCommand(): Promise<void> {',
        '  await daemonManager.start({ dev: false });',
        '}',
      ].join('\n')
    );
    collect(collected, 'scripts/added.sh', '# npm start\ncat << EOF\n  npm start\nEOF\n  nohup npm start &\n');
    const after = compare(collected);
    expect({ grown: after.count - before.count, added: beyond(after.unlisted, before.unlisted) }).toStrictEqual({
      grown: 2,
      added: [
        'scripts/added.sh: nohup npm start',
        'src/cli/commands/added.ts:addedCommand: daemonManager.start',
      ],
    });
  });

  it('その場で作った manager と、待つ形の npm の起動も見つかり、サーバーを起こさない npm は数えない', () => {
    const collected: Collected = { entries: [], calls: new Map() };
    collect(
      collected,
      'src/cli/commands/added.ts',
      [
        'export async function addedCommand(): Promise<void> {',
        '  await new DaemonManager(getPidFilePath()).stop();',
        '  await getDaemonManagerFactory().create().start({ dev: false });',
        "  spawnSync('npm', ['run', 'start'], { stdio: 'inherit' });",
        "  spawnSync('npm', ['view', 'commandmate', 'version']);",
        '}',
        "function runDev(): void { spawnSync('npm', ['run', 'dev']); }",
        "function bareStart(): void { spawnSync('npm', ['start']); }",
        "function runVariable(): void { spawnSync('npm', ['run', npmScript]); }",
        "function serverFile(): void { spawnSync(process.execPath, ['dist/server/server.js']); }",
        "function runLint(): void { spawnSync('npm', ['run', 'lint:sh']); }",
      ].join('\n')
    );
    expect(collected.entries).toStrictEqual([
      'src/cli/commands/added.ts:addedCommand: DaemonManager.stop',
      'src/cli/commands/added.ts:addedCommand: create().start',
      "src/cli/commands/added.ts:addedCommand: spawnSync('npm')",
      "src/cli/commands/added.ts:runDev: spawnSync('npm')",
      "src/cli/commands/added.ts:bareStart: spawnSync('npm')",
      "src/cli/commands/added.ts:runVariable: spawnSync('npm')",
      'src/cli/commands/added.ts:serverFile: spawnSync server.js',
    ]);
  });
});
