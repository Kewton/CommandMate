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
 *   - an executable that is not on PATH stops an isolated launch: nothing is typed, no name is
 *     handed to the pane's shell;
 *   - an isolated codex whose CODEX_HOME is the account's own `~/.codex` is refused before any
 *     codex process starts, `--help` included.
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

export interface LaunchOutcome {
  /** The line typed into the pane, whole. */
  line: string | null;
  /** The shell commands the server ran through `exec`, whole and in order. */
  shellLookups: string[];
  /** The files the server handed to `spawnSync` (codex's `--help`). */
  helpProbes: string[];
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

export function launchLineOracle(row: Record<string, unknown>): LaunchOutcome {
  const driver = row.driver as Driver;
  const isolated = row.isolation !== 'unset';
  const bin = row.bin as string;
  const line = (rest: string): string => `${CLEAR}${environment(driver)}${rest}`;
  switch (driver) {
    case 'codex':
    case 'antigravity':
    case 'command-code':
    case 'gemini':
    case 'copilot (PATH)': {
      const name = BARE_NAME[driver] as string;
      return {
        line: line(`${executable(driver, isolated, bin)}${ARGUMENTS[driver] ?? ''}`),
        // copilot is found by walking PATH in every mode.
        shellLookups: isolated || driver === 'copilot (PATH)' ? [] : [`which ${name}`],
        helpProbes: driver === 'codex' ? [isolated ? `<root>/${bin}/codex` : 'codex'] : [],
        panes: 1,
      };
    }
    case 'copilot (gh)':
      return { line: line('gh copilot'), shellLookups: [], helpProbes: [], panes: 1 };
    case 'claude':
      return {
        line: line(
          `${quoted(`<root>/${bin}/claude`)} --settings '<root>/home/hooks/claude-wt-4939-claude-8b03e37cce9f.json'` +
            (isolated ? ' --setting-sources project,local' : '')
        ),
        // The last one is claude's own (nested-session variable), not a lookup.
        shellLookups: ['which claude', 'which claude', 'tmux set-environment -g -u CLAUDECODE 2>/dev/null || true'],
        helpProbes: [],
        panes: 1,
      };
    case 'opencode':
      return {
        line: line(bin === 'bin' ? '<root>/bin/opencode' : quoted(`<root>/${bin}/opencode`)),
        shellLookups: [],
        helpProbes: [],
        panes: 1,
      };
    case 'opencode-v2':
      return {
        line: line(`${quoted(`<root>/${bin}/opencode2`)} --standalone '<worktree>'`),
        shellLookups: [],
        helpProbes: [],
        panes: 1,
      };
  }
}

export interface RefusalOutcome {
  /** `name: message` of what the launch threw, or null when it typed its line. */
  refusal: string | null;
  /** Whether a launch line reached the pane. */
  typed: boolean;
  /** Every fake that was started, by the path it was started by. */
  started: string[];
  panes: number;
}

/** The sentence every refusal of the mode is built in (config/uat-isolation, unchanged). */
function refusalText(isolation: Isolation, tool: string, reason: string, fix: string): string {
  return isolation === 'own-home'
    ? `UatIsolationLaunchRefusedError: CM_UAT_ISOLATION=own-home: refusing to start ${tool}: ${reason}. ` +
        `This server writes the hook config only inside the dedicated user's own HOME, and ${tool} ` +
        `would otherwise start with hooks this server did not prepare. ${fix}`
    : `UatIsolationLaunchRefusedError: CM_UAT_ISOLATION=1: refusing to start ${tool}: ${reason}. ` +
        `This server does not write the shared hook config in UAT isolation, and ${tool} ` +
        `would read it anyway and run the production hooks. ${fix}`;
}

/** The refusal the five had before the Issue, whole. */
const NOT_INSTALLED: Partial<Record<Driver, string>> = {
  codex:
    'SessionStartUnavailableError: Codex CLI (codex) is not installed or not in PATH. Install with: npm install -g @openai/codex',
  antigravity:
    'SessionStartUnavailableError: Antigravity CLI (agy) is not installed or not in PATH. Install the Antigravity CLI: https://antigravity.google/docs/cli/reference',
  'command-code':
    'SessionStartUnavailableError: Command Code CLI (commandcode) is not installed or not in PATH. Install with: npm install -g command-code',
  gemini:
    'SessionStartUnavailableError: Gemini CLI (gemini) is not installed or not in PATH. Install with: npm install -g @google/gemini-cli',
  'copilot (PATH)':
    'SessionStartUnavailableError: Copilot (copilot) is not installed or not in PATH. Install with: brew install copilot-cli (macOS) or npm i -g @github/copilot',
};

/** None of the five is on PATH. `gh` is, with no copy of copilot of its own. */
export function missingExecutableOracle(row: Record<string, unknown>): RefusalOutcome {
  const driver = row.driver as Driver;
  const isolation = row.isolation as Isolation;
  const nothing = { typed: false, started: [], panes: 0 };
  // copilot refuses with its own sentence in every mode: its lookup never falls back to a name.
  if (isolation === 'unset' || driver === 'copilot (PATH)') {
    return { refusal: NOT_INSTALLED[driver] as string, ...nothing };
  }
  const name = BARE_NAME[driver] as string;
  return {
    refusal: refusalText(
      isolation,
      driver,
      `no executable named ${name} is on the server's PATH`,
      `Put the ${name} this UAT should run on the PATH the server is started with.`
    ),
    ...nothing,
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
  | 'a dangling symlink to the account home, not on disk yet';

export const CODEX_HOME_CASES: readonly CodexHomeCase[] = [
  'a directory of the run',
  'the account home by value',
  'unset, so the account home',
  'a symlink to the account home',
  'the account home while HOME is another',
  'unset while HOME is another',
  'the account home, not on disk yet',
  'a dangling symlink to the account home, not on disk yet',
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
};

export function codexHomeOracle(row: Record<string, unknown>): RefusalOutcome {
  const isolation = row.isolation as Isolation;
  const configured = ACCOUNT_CODEX_HOME[row.home as CodexHomeCase];
  if (isolation === 'unset' || configured === null) {
    return { refusal: null, typed: true, started: ['<root>/bin/codex'], panes: 1 };
  }
  return {
    refusal: refusalText(
      isolation,
      'codex',
      `its CODEX_HOME (${configured}) is the codex home of the user who runs this server (<root>/home/.codex)`,
      'Set CODEX_HOME to a directory made for this UAT before starting the server.'
    ),
    typed: false,
    started: [],
    panes: 0,
  };
}
