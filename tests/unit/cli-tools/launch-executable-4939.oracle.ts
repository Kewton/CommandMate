/**
 * The reference reading of "which executable a launch line names" (Issue #4939).
 *
 * It does not import src/. Every text is written out here, as a whole:
 *
 *   - isolation unset: the nine lines as they were before the Issue. The five tools that are
 *     found on PATH are typed by their bare name, and `which` is what says they are installed;
 *   - isolation `1` / `own-home`: codex, antigravity, command-code, gemini and a copilot found on
 *     PATH are typed by the absolute path of the first match on the server's PATH, single-quoted.
 *     No `which` is run, and codex's `--help` is asked of that same path;
 *   - `gh copilot`, claude, opencode and opencode-v2 keep the line they had in every mode (claude
 *     under isolation carries the `--setting-sources` it already carried);
 *   - an isolated launch looks its executable up once. One that is not on PATH stops it, and so
 *     does one that was found and is gone (or not executable) by the time it would be started,
 *     whatever stands later on PATH: nothing is typed, no name is handed to the pane's shell;
 *   - an isolated codex whose CODEX_HOME is the account's own `~/.codex` is refused before any
 *     codex process starts, `--help` included. One that is a link to somewhere else is started
 *     with the directory the link led to, never with the link's name.
 *
 * `<root>` and `<worktree>` stand for the sandbox of the row; the test writes its own paths back
 * as those texts.
 */

export type Driver =
  | 'codex'
  | 'antigravity'
  | 'command-code'
  | 'gemini'
  | 'copilot (PATH)'
  | 'copilot (gh)'
  | 'claude'
  | 'opencode'
  | 'opencode-v2';

/** Nine lines: the eight tools, copilot twice. */
export const DRIVERS: readonly Driver[] = [
  'codex',
  'antigravity',
  'command-code',
  'gemini',
  'copilot (PATH)',
  'copilot (gh)',
  'claude',
  'opencode',
  'opencode-v2',
];

/** The five the Issue changes. */
export const RESOLVED_DRIVERS: readonly Driver[] = ['codex', 'antigravity', 'command-code', 'gemini', 'copilot (PATH)'];

export type Isolation = 'unset' | '1' | 'own-home';
export const ISOLATIONS: readonly Isolation[] = ['unset', '1', 'own-home'];

/** The first PATH directory: a plain name, and one a shell would split and expand. */
export const BIN_DIRECTORIES: readonly string[] = ['bin', "it's a $HOME bin"];

/** One fake that ran: the path it was started by, then each argument. codex's also says its CODEX_HOME first. */
export type Started = string[];

export interface LaunchOutcome {
  /** Everything typed into the pane, whole and in order. */
  typed: string[];
  /** Every process the server started: the function it used, then the file (or shell command) and each argument. */
  processes: string[][];
  /** Every walk of the server's PATH for one name, and what it found. */
  lookups: Array<[name: string, found: string | null]>;
  /** Every fake that ran; null when none ever did (no record exists). */
  started: Started[] | null;
  /** Panes created. */
  panes: number;
}

const CLEAR = "clear 2>/dev/null; printf '\\033[3J'; ";
const RECEIVER = 'http://127.0.0.1:4939/api/hooks';

function quoted(value: string): string {
  return `'${value.split("'").join("'\\''")}'`;
}

/** Everything of the line before the executable. */
function environment(driver: Driver): string {
  switch (driver) {
    case 'codex':
      return (
        "CODEX_HOME='<root>/home/codex-uat' CM_AGENT_TOOL='codex' CM_AGENT_WORKTREE_ID='wt-4939' CM_AGENT_INSTANCE_ID='codex' " +
        `CM_HOOK_URL='${RECEIVER}/agent-event' ` +
        `CM_PERMISSION_HOOK_URL='${RECEIVER}/permission-request?tool=codex&worktreeId=wt-4939&instanceId=codex' CM_PORT='4939' `
      );
    case 'antigravity':
      return (
        `CM_HOOK_URL='${RECEIVER}/agent-event?tool=antigravity&worktreeId=wt-4939&instanceId=antigravity' ` +
        `CM_PERMISSION_HOOK_URL='${RECEIVER}/permission-request?tool=antigravity&worktreeId=wt-4939&instanceId=antigravity' CM_PORT='4939' `
      );
    case 'command-code':
      return `CM_HOOK_URL='${RECEIVER}/agent-event?tool=command-code&worktreeId=wt-4939&instanceId=command-code' CM_PORT='4939' `;
    case 'gemini':
      return `CM_HOOK_URL='${RECEIVER}/agent-event?tool=gemini&worktreeId=wt-4939&instanceId=gemini' CM_PORT='4939' `;
    case 'copilot (PATH)':
    case 'copilot (gh)':
      return "CM_AGENT_WORKTREE_ID='wt-4939' CM_AGENT_INSTANCE_ID='copilot' CM_HOOK_PORT='4939' CM_PORT='4939' ";
    case 'claude':
    case 'opencode':
    case 'opencode-v2':
      return "CM_PORT='4939' ";
  }
}

/** The name each of the five has on PATH. */
const BARE_NAME: Partial<Record<Driver, string>> = {
  codex: 'codex',
  antigravity: 'agy',
  'command-code': 'commandcode',
  gemini: 'gemini',
  'copilot (PATH)': 'copilot',
};

/** Everything after the executable. */
const ARGUMENTS: Partial<Record<Driver, string>> = {
  codex: ' -c features.daemon_auto_start=false --no-daemon',
  'command-code': ' --trust --skip-onboarding --no-auto-update',
};

/** The five tools' executable, as the line writes it. */
function executable(driver: Driver, isolated: boolean, bin: string): string {
  const name = BARE_NAME[driver] as string;
  if (isolated) return quoted(`<root>/${bin}/${name}`);
  // copilot's line never quoted its bare name; the other four always did.
  return driver === 'copilot (PATH)' ? name : quoted(name);
}

/** codex's `--help`, as the fake saw it. */
function codexHelp(file: string, codexHome: string): Started {
  return [`CODEX_HOME=${codexHome}`, file, '--help'];
}

/** Both opencodes ask the file they found for its version, then size their pane. */
function opencodeStart(file: string, session: string): Pick<LaunchOutcome, 'processes' | 'started'> {
  return {
    processes: [
      ['execFile', file, '--version'],
      ['execFile', 'tmux', 'resize-window', '-t', `=${session}:`, '-x', '80', '-y', '200'],
    ],
    started: [[file, '--version']],
  };
}

export function launchLineOracle(row: Record<string, unknown>): LaunchOutcome {
  const driver = row.driver as Driver;
  const isolated = row.isolation !== 'unset';
  const bin = row.bin as string;
  const line = (rest: string): string => `${CLEAR}${environment(driver)}${rest}`;
  const none = { processes: [], lookups: [], started: null, panes: 1 };
  switch (driver) {
    case 'codex':
    case 'antigravity':
    case 'command-code':
    case 'gemini': {
      const name = BARE_NAME[driver] as string;
      const found = `<root>/${bin}/${name}`;
      const which = isolated ? [] : [['exec', `which ${name}`]];
      return {
        typed: [line(`${executable(driver, isolated, bin)}${ARGUMENTS[driver] ?? ''}`)],
        processes: driver === 'codex' ? [...which, ['spawnSync', isolated ? found : name, '--help']] : which,
        lookups: isolated ? [[name, found]] : [],
        started: driver === 'codex' ? [codexHelp(found, '<root>/home/codex-uat')] : null,
        panes: 1,
      };
    }
    case 'copilot (PATH)': {
      // Found by walking PATH in every mode, inside its own module, and asked for its version there.
      const found = `<root>/${bin}/copilot`;
      return {
        ...none,
        typed: [line(executable(driver, isolated, bin))],
        processes: [['execFile', found, '--version']],
        started: [[found, '--version']],
      };
    }
    case 'copilot (gh)':
      return {
        ...none,
        typed: [line('gh copilot')],
        processes: [['execFile', '<root>/home/share/gh/copilot', '--version']],
        started: [['<root>/home/share/gh/copilot', '--version']],
      };
    case 'claude':
      return {
        ...none,
        typed: [
          'unset CLAUDECODE',
          line(
            `${quoted(`<root>/${bin}/claude`)} --settings '<root>/home/hooks/claude-wt-4939-claude-8b03e37cce9f.json'` +
              (isolated ? ' --setting-sources project,local' : '')
          ),
        ],
        // The last one is claude's own (nested-session variable), not a lookup.
        processes: [
          ['exec', 'which claude'],
          ['exec', 'which claude'],
          ['exec', 'tmux set-environment -g -u CLAUDECODE 2>/dev/null || true'],
        ],
      };
    case 'opencode':
      return {
        ...none,
        ...opencodeStart(`<root>/${bin}/opencode`, 'mcbd-opencode-wt-4939'),
        typed: [line(bin === 'bin' ? '<root>/bin/opencode' : quoted(`<root>/${bin}/opencode`))],
      };
    case 'opencode-v2':
      return {
        ...none,
        ...opencodeStart(`<root>/${bin}/opencode2`, 'mcbd-opencode-v2-wt-4939'),
        typed: [line(`${quoted(`<root>/${bin}/opencode2`)} --standalone '<worktree>'`)],
      };
  }
}

export interface Refusal {
  /** The class the error is an instance of, not the name it carries. */
  type: 'UatIsolationLaunchRefusedError' | 'SessionStartUnavailableError' | 'other';
  message: string;
}

export interface RefusalOutcome {
  /** What the launch threw, or null when it typed its line. */
  refusal: Refusal | null;
  /** Everything typed into the pane, whole and in order. */
  typed: string[];
  /** Every fake that ran; null when none ever did (no record exists). */
  started: Started[] | null;
  panes: number;
}

/** The sentence every refusal of the mode is built in (config/uat-isolation, unchanged). */
function refused(isolation: Isolation, tool: string, reason: string, fix: string): Refusal {
  const message = isolation === 'own-home'
    ? `CM_UAT_ISOLATION=own-home: refusing to start ${tool}: ${reason}. ` +
        `This server writes the hook config only inside the dedicated user's own HOME, and ${tool} ` +
        `would otherwise start with hooks this server did not prepare. ${fix}`
    : `CM_UAT_ISOLATION=1: refusing to start ${tool}: ${reason}. ` +
        `This server does not write the shared hook config in UAT isolation, and ${tool} ` +
        `would read it anyway and run the production hooks. ${fix}`;
  return { type: 'UatIsolationLaunchRefusedError', message };
}

/** The refusal the five had before the Issue, whole. */
const NOT_INSTALLED: Partial<Record<Driver, string>> = {
  codex:
    'Codex CLI (codex) is not installed or not in PATH. Install with: npm install -g @openai/codex',
  antigravity:
    'Antigravity CLI (agy) is not installed or not in PATH. Install the Antigravity CLI: https://antigravity.google/docs/cli/reference',
  'command-code':
    'Command Code CLI (commandcode) is not installed or not in PATH. Install with: npm install -g command-code',
  gemini:
    'Gemini CLI (gemini) is not installed or not in PATH. Install with: npm install -g @google/gemini-cli',
  'copilot (PATH)':
    'Copilot (copilot) is not installed or not in PATH. Install with: brew install copilot-cli (macOS) or npm i -g @github/copilot',
};

/** None of the five is on PATH. `gh` is, with no copy of copilot of its own. */
export function missingExecutableOracle(row: Record<string, unknown>): RefusalOutcome {
  const driver = row.driver as Driver;
  const isolation = row.isolation as Isolation;
  const nothing = { typed: [], started: null, panes: 0 };
  // copilot refuses with its own sentence in every mode: its lookup never falls back to a name.
  if (isolation === 'unset' || driver === 'copilot (PATH)') {
    return { refusal: { type: 'SessionStartUnavailableError', message: NOT_INSTALLED[driver] as string }, ...nothing };
  }
  const name = BARE_NAME[driver] as string;
  return {
    refusal: refused(
      isolation,
      driver,
      `no executable named ${name} is on the server's PATH`,
      `Put the ${name} this UAT should run on the PATH the server is started with.`
    ),
    ...nothing,
  };
}

export type Change = 'kept' | 'removed' | 'not executable any more';
export const CHANGES: readonly Change[] = ['kept', 'removed', 'not executable any more'];

/**
 * The executable the install check found (`<root>/bin`) changes while the pane is looked up, and
 * another one of the same name stands later on PATH (`<root>/later`).
 */
export function changedExecutableOracle(row: Record<string, unknown>): RefusalOutcome {
  const driver = row.driver as Driver;
  const isolation = row.isolation as Isolation;
  const name = BARE_NAME[driver] as string;
  const found = `<root>/bin/${name}`;
  const probed = driver === 'copilot (PATH)' ? [[found, '--version']] : null;
  const launched = launchLineOracle({ driver, isolation, bin: 'bin' });
  if (row.change === 'kept') return { refusal: null, typed: launched.typed, started: launched.started, panes: 1 };
  if (isolation === 'unset') {
    // As it always was: a name, which the server and the pane each find again.
    const started = driver === 'codex' ? [codexHelp('<root>/later/codex', '<root>/home/codex-uat')] : probed;
    return { refusal: null, typed: launched.typed, started, panes: 1 };
  }
  return {
    refusal: refused(
      isolation,
      driver === 'copilot (PATH)' ? 'copilot' : driver,
      `the ${name} it found at ${found} is no longer an executable file`,
      `Keep the ${name} this UAT should run in place while the server is up, then start the session again.`
    ),
    typed: [],
    started: probed,
    panes: 0,
  };
}

export type CodexHomeCase =
  | 'a directory of the run'
  | 'the account home by value'
  | 'unset, so the account home'
  | 'a symlink to the account home'
  | 'the account home while HOME is another'
  | 'unset while HOME is another'
  | 'the account home, not on disk yet'
  | 'a dangling symlink to the account home, not on disk yet'
  | 'the account home in capitals, not on disk yet'
  | 'a symlink to a directory of the run'
  | 'a symlink loop';

export const CODEX_HOME_CASES: readonly CodexHomeCase[] = [
  'a directory of the run',
  'the account home by value',
  'unset, so the account home',
  'a symlink to the account home',
  'the account home while HOME is another',
  'unset while HOME is another',
  'the account home, not on disk yet',
  'a dangling symlink to the account home, not on disk yet',
  'the account home in capitals, not on disk yet',
  'a symlink to a directory of the run',
  'a symlink loop',
];

/** CODEX_HOME as the server reads it, when it is the account's `~/.codex`; null when it is not. */
const ACCOUNT_CODEX_HOME: Record<CodexHomeCase, string | null> = {
  'a directory of the run': null,
  'the account home by value': '<root>/home/.codex',
  'unset, so the account home': '<root>/home/.codex',
  'a symlink to the account home': '<root>/home/link-to-codex',
  'the account home while HOME is another': '<root>/home/.codex',
  'unset while HOME is another': null,
  'the account home, not on disk yet': '<root>/home/.codex',
  'a dangling symlink to the account home, not on disk yet': '<root>/home/link-to-codex',
  // Refused on a volume that tells the two names apart as well: nothing on disk says they differ.
  'the account home in capitals, not on disk yet': '<root>/home/.CODEX',
  'a symlink to a directory of the run': null,
  'a symlink loop': null,
};

/** CODEX_HOME as the server reads it when the launch goes ahead, outside isolation. */
const CONFIGURED_CODEX_HOME: Record<CodexHomeCase, string> = {
  'a directory of the run': '<root>/home/codex-uat',
  'the account home by value': '<root>/home/.codex',
  'unset, so the account home': '<root>/home/.codex',
  'a symlink to the account home': '<root>/home/link-to-codex',
  'the account home while HOME is another': '<root>/home/.codex',
  'unset while HOME is another': '<root>/other-home/.codex',
  'the account home, not on disk yet': '<root>/home/.codex',
  'a dangling symlink to the account home, not on disk yet': '<root>/home/link-to-codex',
  'the account home in capitals, not on disk yet': '<root>/home/.CODEX',
  'a symlink to a directory of the run': '<root>/home/link-to-uat',
  'a symlink loop': '<root>/home/loop-a',
};

/** The codex line with `codexHome` pinned on it. */
export function codexLine(isolation: Isolation, codexHome: string): string {
  const [line] = launchLineOracle({ driver: 'codex', isolation, bin: 'bin' }).typed;
  return line.split("CODEX_HOME='<root>/home/codex-uat'").join(`CODEX_HOME='${codexHome}'`);
}

export function codexHomeOracle(row: Record<string, unknown>): RefusalOutcome {
  const isolation = row.isolation as Isolation;
  const home = row.home as CodexHomeCase;
  const nothing = { typed: [], started: null, panes: 0 };
  const fix = 'Set CODEX_HOME to a directory made for this UAT before starting the server.';
  if (isolation === 'unset') {
    // The child is handed the variable as it is: no value when it is unset.
    const inherited = home.startsWith('unset') ? '' : CONFIGURED_CODEX_HOME[home];
    // A directory that cannot be made costs codex its hooks, not its start.
    if (home === 'a symlink loop') return { refusal: null, typed: [`${CLEAR}CM_PORT='4939' codex`], started: null, panes: 1 };
    return {
      refusal: null,
      typed: [codexLine('unset', CONFIGURED_CODEX_HOME[home])],
      started: [codexHelp('<root>/bin/codex', inherited)],
      panes: 1,
    };
  }
  if (home === 'a symlink loop') {
    return {
      refusal: refused(
        isolation,
        'codex',
        'it cannot be told whether its CODEX_HOME (<root>/home/loop-a) is the codex home of the user who runs this server (<root>/home/.codex)',
        fix
      ),
      ...nothing,
    };
  }
  const configured = ACCOUNT_CODEX_HOME[home];
  if (configured === null) {
    const real = home === 'unset while HOME is another' ? '<root>/other-home/.codex' : '<root>/home/codex-uat';
    return { refusal: null, typed: [codexLine(isolation, real)], started: [codexHelp('<root>/bin/codex', real)], panes: 1 };
  }
  return { refusal: codexHomeRefusal(isolation, configured), ...nothing };
}

/** The refusal for a CODEX_HOME, as the server reads it, that is the account's own. */
export function codexHomeRefusal(isolation: Isolation, configured: string): Refusal {
  return refused(
    isolation,
    'codex',
    `its CODEX_HOME (${configured}) is the codex home of the user who runs this server (<root>/home/.codex)`,
    'Set CODEX_HOME to a directory made for this UAT before starting the server.'
  );
}
