/**
 * Every place setting the server can be moved with, and what E2E, UAT and Vitest do with it (Issue #5062).
 *
 * Beside the specs for the reason `e2e-port.ts` is: importing this creates and starts nothing.
 * `tests/unit/config/e2e-state-env-5062.test.ts` holds the list against `src/`, `server.ts`,
 * `playwright.config.ts`, `scripts/uat/run-server.sh` and `tests/setup.ts`.
 */

import path from 'path';

export interface E2EStateRow {
  name: string;
  /** Where it points when unset. */
  real: string;
  /** The E2E server's value. Absent: not moved for E2E, and `keep` says why. */
  e2e?: (stateDir: string, tmpDir: string) => string;
  keep?: string;
  /** `scripts/uat/run-server.sh` sets it on the server line. */
  uat: boolean;
  /** `tests/setup.ts` (or its database helper) replaces or removes the outer value. */
  vitest: boolean;
}

const under =
  (...parts: string[]) =>
  (stateDir: string): string =>
    path.join(stateDir, ...parts);
type In = [uat: boolean, vitest: boolean];
const [BOTH, VITEST, NONE]: In[] = [[true, true], [false, true], [false, false]];
const moved = (name: string, real: string, e2e: NonNullable<E2EStateRow['e2e']>, [uat, vitest]: In): E2EStateRow => ({ name, real, e2e, uat, vitest });
const kept = (name: string, real: string, keep: string, [uat, vitest]: In): E2EStateRow => ({ name, real, keep, uat, vitest });

export const E2E_STATE_ROWS: readonly E2EStateRow[] = [
  moved('CM_DB_PATH', '~/.commandmate/data/cm.db', under('cm-e2e.db'), BOTH),
  moved('CM_ROOT_DIR', '~/repos', under('worktrees'), BOTH),
  // Under tmpdir, not stateDir: unchanged since Issue #3993.
  moved('CM_SESSION_KILL_LEDGER_ROOT', '~/.commandmate/session-kills', (_, tmp) => path.join(tmp, 'commandmate-e2e-session-kills'), VITEST),
  moved('CM_OPENCODE_V2_DIR', '~/.commandmate/opencode-v2', under('opencode-v2'), BOTH),
  moved('CM_AGENT_HOOKS_DIR', '~/.commandmate/hooks', under('hooks'), BOTH),
  moved('CM_AGENT_ROLE_ARTIFACTS_DIR', '~/.commandmate/agent-roles', under('agent-roles'), BOTH),
  moved('CM_OPENCODE_SESSION_FILE', '~/.commandmate/opencode-sessions.json', under('opencode-sessions.json'), BOTH),
  moved('CM_OPENCODE_PORT_FILE', '~/.commandmate/opencode-ports.json', under('opencode-ports.json'), BOTH),
  moved('CM_OPENCODE_LAUNCH_SETTINGS_FILE', '~/.commandmate/opencode-launch-settings.json', under('opencode-launch-settings.json'), VITEST),
  moved('CM_TMUX_SCRIPT_DIR', '~/.commandmate/bin', under('bin'), VITEST),
  moved('CM_FLOW_DIR', '~/.commandmate/flow', under('flow'), VITEST),
  moved('CM_LOG_DIR', '<cwd>/data/logs', under('logs'), VITEST),
  // UAT names it: the one directory `up` decided, guarded apart (#3358).
  moved('CODEX_HOME', '~/.codex', under('codex-home'), BOTH),
  moved('COPILOT_HOME', '~/.copilot', under('copilot-home'), VITEST),
  moved('CM_AGENT_ROLE_ANTIGRAVITY_AGENTS_DIR', '~/.gemini/config/agents', under('antigravity-agents'), VITEST),
  // The E2E server's own default, named so that a value from outside cannot replace it.
  moved('CM_AUTO_YES_SHUTDOWN_RECORD_PATH', '<CM_DB_PATH>.auto-yes-shutdown.json', under('cm-e2e.db.auto-yes-shutdown.json'), VITEST),
  // A value from outside would let /api/remote/pair read, and consume, a real pairing.
  moved('CM_REMOTE_PAIRING_FILE', 'unset', under('remote-pairing.json'), VITEST),
  kept('CM_VERIFY_LOCK_ROOT', '~/.commandmate/locks', 'A lock: it only works when the whole machine shares one.', VITEST),
  kept('CM_VERIFY_WORKTREE_INDEX_ROOT', '~/.commandmate/worktree-index', 'Numbers unique on the machine: one registry for everyone.', VITEST),
  kept('CM_RUN_LOCK_DIR', '/tmp/commandmate-run.lock', 'A machine-wide run lock of UAT and agent-health; the server does not take it.', VITEST),
  kept('CM_ANTIGRAVITY_NOTICE_DIR', '~/.commandmate or the package root', 'A test-only record of a CLI notice; the server does not write it.', NONE),
  kept('CM_PRODUCT_PUBLISH_DIR', '/Users/Shared/commandmate-check', 'Written by scripts/agent-health, not by the server.', VITEST),
  kept('CM_REMOTE_SHARED_DIR', '~/.commandmate', 'Read only inside a Vitest worker.', VITEST),
  kept('CM_TEST_DB_ROOT', 'unset', 'Read only by the database guard under test.', VITEST),
  kept('CM_VERIFY_TEST_HANDOFF_DIR', 'unset', 'A test seam; unset, nothing happens.', NONE),
];

/** The values `playwright.config.ts` spreads into `webServer.env`; they win over the outer environment. */
export function buildE2EStateEnv(stateDir: string, tmpDir: string, rows = E2E_STATE_ROWS): Readonly<Record<string, string>> {
  return Object.freeze(Object.fromEntries(rows.flatMap((row) => (row.e2e ? [[row.name, row.e2e(stateDir, tmpDir)]] : []))));
}

/** Literals naming a home `.commandmate` in `src/` and `server.ts`: [file, how many, why]. */
export const HOME_COMMANDMATE_SITES: readonly (readonly [string, number, string])[] = [
  ['src/cli/utils/antigravity-notice.ts', 1, 'CLI notice record (CM_ANTIGRAVITY_NOTICE_DIR).'],
  ['src/cli/utils/env-setup.ts', 2, 'Install defaults; the database is moved by CM_DB_PATH.'],
  ['src/cli/utils/install-context.ts', 2, 'Config directory of a global install; no variable moves it.'],
  ['src/cli/utils/remote-state.ts', 1, '`commandmate remote` records; the server only reads them at start.'],
  ['src/lib/agent-health/claude3-reservation.ts', 1, 'agent-health only; no variable moves it.'],
  ['src/lib/agent-roles/artifacts.ts', 2, 'CM_AGENT_ROLE_ARTIFACTS_DIR, and a list of state directory names that is only compared.'],
  ['src/lib/db/db-migration-path.ts', 1, 'A legacy database looked for at migration; no variable moves it.'],
  ['src/lib/db/db-path-resolver.ts', 1, 'CM_DB_PATH.'],
  ['src/lib/hooks/hook-settings-generator.ts', 1, 'CM_AGENT_HOOKS_DIR.'],
  ['src/lib/hooks/sources/opencode-v2/secrets.ts', 1, 'CM_OPENCODE_V2_DIR.'],
  ['src/lib/hooks/sources/opencode/launch-settings.ts', 1, 'CM_OPENCODE_LAUNCH_SETTINGS_FILE.'],
  ['src/lib/hooks/sources/opencode/ports.ts', 1, 'CM_OPENCODE_PORT_FILE.'],
  ['src/lib/remote/cloudflare.ts', 1, 'Tunnel pidfile of `commandmate remote`; not read from the environment.'],
  ['src/lib/session/opencode-session-store.ts', 1, 'CM_OPENCODE_SESSION_FILE.'],
  ['src/lib/tmux/read-mode.ts', 1, 'Read mode pager script: the key binding names this path; no variable moves it.'],
  ['src/lib/tmux/session-hook-scripts.ts', 2, 'CM_TMUX_SCRIPT_DIR; `$HOME/.commandmate/bin` inside a script is not moved (it only reads the pager).'],
  ['src/lib/verification/env-snapshot.ts', 1, 'Reads entry names only.'],
  ['src/lib/verification/machine-lock-sync-core.generated.ts', 1, 'CM_VERIFY_LOCK_ROOT (shared).'],
  ['src/lib/verification/machine-lock.ts', 1, 'CM_VERIFY_LOCK_ROOT (shared).'],
  ['src/lib/verification/session-kill-ledger.ts', 1, 'CM_SESSION_KILL_LEDGER_ROOT.'],
  ['src/lib/verification/worktree-index.ts', 1, 'CM_VERIFY_WORKTREE_INDEX_ROOT (shared).'],
];
