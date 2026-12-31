# UAT and daily-check isolation (`CM_UAT_ISOLATION=1`)

When a UAT or the daily real-environment check runs a CommandMate server and CLI, `scripts/uat/run-server.sh` (called by `env.up` / `env.down` of `.commandmate/uat.yaml`, Issue #3359) already separates the port, the DB, tmux and the state directories from production. Three paths are left that those cannot separate, because each lives where the user's login lives (Issue #3360).

1. **codex's shared files** — `$CODEX_HOME/hooks.json`, the relay (`$CODEX_HOME/commandmate/cmate-agent-event.sh`) and the hook trust in `config.toml`. Moving `CODEX_HOME` logs codex out.
2. **claude's user-level hooks** — `--settings` is added to `~/.claude/settings.json`, not substituted for it. Moving `CLAUDE_CONFIG_DIR` logs claude out.
3. **the CLI's settings** — the global CLI reads `~/.commandmate/.env` whatever the cwd, and with nothing set it sends to the default port 3000 (production).

`scripts/uat/run-server.sh up` points `CM_OPENCODE_V2_DIR`, `CM_AGENT_HOOKS_DIR`, `CM_AGENT_ROLE_ARTIFACTS_DIR`, `CM_OPENCODE_SESSION_FILE` and `CM_OPENCODE_PORT_FILE`, as well as the server's database, under the run. The checks in `.commandmate/uat.yaml` and `.commandmate/uat-own-home.yaml` measure this in the running process's environment (`ps eww`). Generated role files do not appear in `~/.commandmate/agent-roles`. opencode (V1) records are not written to `~/.commandmate/opencode-sessions.json` or `opencode-ports.json`. `up` also records the hash of those two real files, and `run-server.sh down` compares them and leaves `opencode_v1_real_changed=yes|no` in `uat-run.state`, without failing (a production server on the same machine writes them too, so a change does not say who made it). The daily check (`scripts/agent-health`) is not moved: its V1 probe only builds a launch line and never reaches what writes those two files.

A server and CLI started with `CM_UAT_ISOLATION=1` behave as follows. Without it nothing changes (any value other than `1` or `own-home` counts as unset; `own-home` is described at the end).

| Target | With `CM_UAT_ISOLATION=1` |
|--------|---------------------------|
| codex `hooks.json` and relay | Not written. When the file production wrote is byte-identical to what this build writes into an empty file (CommandMate's hooks only), it is used as it is (the launch environment's `CM_HOOK_URL` makes the UAT server the receiver). Otherwise the **launch is refused** (the session start fails with `CM_UAT_ISOLATION=1: refusing to start codex …`): a bare codex still reads the shared `hooks.json`, so "start without hooks" would run production's trusted hooks. A file that also holds hooks the user added is refused too (one may post straight to production; the refusal says so). `CM_AGENT_HOOKS_INJECT=0` is refused for the same reason |
| the executable of codex, antigravity (`agy`), command-code, gemini and a copilot on `PATH` | The launch line names the **absolute path** of the first match on the server's `PATH`. The install check and codex's `--help` use the same path, so a pane whose login shell rebuilds `PATH` cannot start another executable. Not on `PATH`: the **launch is refused**. So is one whose executable is gone, or no longer executable, between the check and the start: the next match on `PATH` is not taken. The launch lines of the copilot gh installed for itself (`gh copilot`), claude, opencode and opencode-v2 are unchanged (claude and opencode already used an absolute path; Issue #4939) |
| `CODEX_HOME` is the `~/.codex` of the user who runs the server | The codex **launch is refused**, before any codex process starts, `--help` included. The home compared is the account database's, not `$HOME`, and symlinks are followed. A directory that does not exist yet is compared without regard to upper and lower case, and one that cannot be compared (a symlink loop, for example) is refused too. A role's file is not written before the refusal. Without a `CODEX_HOME` the value is `~/.codex`, so that is refused too. The same under `own-home` (Issue #4939) |
| a private, empty `CODEX_HOME` (no `hooks.json`) | The codex **launch is refused** (the "missing" case of the row above; by design of #3360: the shared `CODEX_HOME` is not written, and a bare codex would run production's hooks; `fallback()` in `buildCodexLaunchPlan`). To start codex, write `hooks.json` first as in "Confirm that the fake agent is what ran" below, use `own-home` (the section at the end), or follow "Measure codex without going through the server" |
| codex hook trust | Never granted (granting is codex writing `config.toml`). The review screen, if shown, is answered "continue without trusting", and that session has no hooks |
| antigravity `~/.gemini/config/hooks.json` | Not written. Used when it already holds the same content and only CommandMate's hook; missing, different or mixed with the user's own hooks, the **launch is refused** (agy always reads the shared file, the same reason as codex) |
| copilot `~/.copilot/settings.json` | Not written (no `.cmate-backup`, no lock file either). When it is byte-identical to what this build writes into an empty file (CommandMate's hooks only), it is used as it is (the correlation keys and the port travel in the launch environment, so the UAT server is the receiver). Missing, different, mixed with the user's own hooks (or other keys), or with a `hooks` key in copilot's `config.json` (copilot migrates it over `settings.json` at startup) or an unreadable one, the **launch is refused** (a bare copilot always reads the shared file, the same reason as codex). The refusal is decided before the tmux session is created. `CM_AGENT_HOOKS_INJECT=0` is refused too (Issue #3391) |
| claude | Launched with `--setting-sources project,local`. The user's `settings.json` (hooks and plugins included) is not loaded; CommandMate's `--settings` and the repository's `.claude/settings*.json` are. The `claude -p` of Schedules and the daily summary gets the same restriction |
| `codex exec` / `agy -p` of Schedules and the daily summary | **Refused** (the run fails with `CM_UAT_ISOLATION=1: refusing to start a headless codex run …`). Both always read the shared `hooks.json`, and a headless run carries no receiver URL (`CM_HOOK_URL`) and no correlation keys, so the hooks post to the relay's default (`CM_PORT`, else 3000 = production). There is no per-run way to turn them off or redirect them |
| CLI (commands built on `ApiClient`) | Reads no `.env` at all. Without `CM_PORT` it exits 2 instead of sending to 3000 |
| child processes of verify gates run from this server | `CM_UAT_ISOLATION` and `CM_UAT_DEDICATED_USER` are not passed (normalized to CI's shape, like `NODE_ENV`; #4573), so the gate's tests judge the non-isolated behavior. `CM_PORT` and every other variable are passed as before |

## Procedure

`scripts/uat/run-server.sh up` starts the server (`env -i … CM_UAT_ISOLATION=1 …`); `env.up` of `.commandmate/uat.yaml` and the daily real-environment check (#3312) both call it. `isolation.checks` in `.commandmate/uat.yaml` confirms `CM_UAT_ISOLATION=1` in the running server's environment. Before the start, `up` records the sha256 of codex's `hooks.json` and relay of antigravity's `~/.gemini/config/hooks.json` and of copilot's `~/.copilot/settings.json` (a missing file is recorded as `absent`) in `{run_dir}/codex-shared.sha256`; `run-server.sh down` compares them and fails when one changed (it never writes them back).

Call the CLI of the same build by absolute path, with its own client HOME and the target pinned by `CM_PORT`:

```bash
mkdir -p "$RUN_DIR/client-home"
env -i HOME="$RUN_DIR/client-home" PATH="$PATH" CM_UAT_ISOLATION=1 \
  CM_PORT="$UAT_PORT" CM_BIND=127.0.0.1 \
  node "$WORKTREE/bin/commandmate.js" ls --json
```

- Do not use the global `commandmate` (another build, and it reads `~/.commandmate/.env`).
- HOME is separated because the CLI may write `$HOME/.commandmate-security.log`, and the global CLI creates `$HOME/.commandmate/`.
- There is no `--base-url` CLI option. The existing knobs for the target are `CM_PORT` and `CM_BIND` (an exported value outranks `.env`).
- **Do not run `commandmate init --defaults` with the worktree (inside the repository) as the cwd.** When the install is not global, `getEnvPath` in `src/cli/utils/env-setup.ts` returns the cwd's `.env`, and `init` writes a VAPID-key `.env` there (into the worktree). Change the cwd to somewhere outside the repository (the run's directory, for example) before running it.

### When you stand it up by hand, without run-server.sh

`scripts/uat/run-server.sh up` already does all of the isolation below. Read this only when you stand the server, tmux and the CLI up by hand, for example for a probe.

#### Pass the whole environment with `env -i`, and check the running process

- The shell you work in may have production's `CM_PORT`, `CM_DB_PATH`, `CM_ROOT_DIR`, `NODE_ENV` and so on exported. Look at `env | grep '^CM_'` first. Stop/start scripts stop when `CM_DB_PATH` or `CM_ROOT_DIR` disagrees with `.env` (#4916), while direct commands such as `npm start` and dotenv still never overwrite an already-set variable, so production's value wins there. They stop only when that key is written in `.env`; when the key is absent, the inherited value is used silently. "It ran on another port" is not evidence of another DB.
- Write every variable the start needs (`env -i HOME="$HOME" PATH="$PATH" … CM_PORT=<port> CM_BIND=127.0.0.1 CM_DB_PATH=<run>/uat.db CM_ROOT_DIR=<run>/root node dist/server/server.js`). `dist/server/server.js` is produced by `npm run build:all` (with `npm run build` alone it is missing and the server exits right away). Dev mode (`tsx server.ts`) must set `NODE_ENV=development` explicitly (picking up the shell's `NODE_ENV=production` makes it look for the production build and fail). For `npm install` in an isolated worktree, pass `--include=dev`.
- For a worktree build, a system directory such as `/tmp` makes the start fail when it is `CM_DB_PATH` (for the global CLI it fails unless it is under HOME). Put it under the run (inside the worktree).
- Check the process, not the setting. Read the values that got through with `ps eww -p <pid> | tr ' ' '\n' | grep -E '^(CM_|TMUX|HOME|NODE_ENV)'`, and the DB it has open with `lsof -p <pid> | grep -E '\.(db|sqlite)'`. Also confirm that `GET /api/repositories` returns only the throwaway repositories. Do not treat `scheduleCount: 0` in the start log as evidence: it also appears when the DB could not be opened and the server fell over. Production DB mtime is a weak signal: with WAL it may not move even when something was written.
- When you write a multi-line shell in YAML, using `>-` (folded) and indenting continuation lines deeply leaves newlines in. `env -i …` becomes a line of its own and the rest runs in the caller's environment (the already-exported `CM_*` make the DB look isolated and only `TMUX` and the like leak to production). Write it with `|` and explicit `\` continuations, and put `set -e` first.

#### Do not let the UAT server read the production DB

- Do not copy the whole production DB and let the server read it. The sync at startup scans the repositories in the copy, resurrects production's worktrees, and saved timer messages can be sent to tmux sessions of the same name.
- When you want to check a screen with real data, start on an empty DB and scan a throwaway repository (`git init` under `<run>/root`, with a name that does not collide with a running tmux session). Then stop the server, open the production DB with `mode=ro`, copy only the rows you need with the worktree id changed, and start it again. Do not let it claim the original worktree id (the tmux session name would match a running one).
- The scan refuses a repository outside `CM_ROOT_DIR` (`outside-roots`). Do not `git worktree add` into a production repository and use it there (production's sync picks it up and you get the same worktree id and the same tmux session name).

#### Start tmux as a private server in the normal environment

- Start a private tmux server (`tmux -S <sock>`) in the caller's normal environment, and give the CommandMate server `TMUX=<sock>,<tmux pid>,0`. A pane inherits the tmux server's environment ([opencode-server-live-verification.md](../../design/opencode-server-live-verification.md) §4.6), so on a pane of a tmux server started with `env -i` claude cannot reach the Keychain credentials and comes up logged out.
- `tmux kill-session -t ""` kills the most recent session. When the keepalive session goes, the private server goes with it, and the tmux that the CommandMate server recreates has the `env -i` environment. Redo it with `run-server.sh down` → `up`.
- The socket file stays after `kill-server`. Confirm that `tmux -S <sock> ls` fails, and only then delete your own.
- In a freshly `git init`ed directory claude shows the folder-trust screen with the cursor on `❯ No, exit` by default. If you `send` as it is, the body's Enter ends claude. Start claude once in the private tmux first, check where the cursor is, then trust with Down → Enter. Trust is per path (redo it if you move the clone). Do not edit `~/.claude.json` by hand (a running claude writes it at the same time).

#### Measure codex without going through the server

A server with `CM_UAT_ISOLATION=1` refuses to start when the codex relay production wrote differs from its build (the skip table above). When you cannot put production on the same build, start codex directly in a private tmux.

- Do not copy credentials (`auth.json` and the like) into a throwaway `CODEX_HOME`. Keep the user's `CODEX_HOME`, turn hooks and recording off, and start with the receiver pointed at a closed port. Get past folder trust with `-c projects.<real path>.trust_level=trusted` (memory only, not written to `config.toml`; the path must contain no dot).

  ```bash
  tmux -L <label> -f /dev/null new-session -d -x 200 -y 1000 -c <repo> \
    'CM_PORT=9 CM_HOOK_URL=http://127.0.0.1:9/none CM_PERMISSION_HOOK_URL=http://127.0.0.1:9/none codex --disable hooks -c "notify=[]" -c history.persistence=none'
  ```

  Passing the launch line directly avoids a shell (and leaves nothing in the shell history).
- An idle C-c ends codex and the private tmux server with it. C-u clears the input line.
- What remains: folder trust (when you did not get past it with `-c`), the model and effort picked with `/model` (saved to `config.toml` on the spot and picked up by a production codex started later), and the `sessions/` rollout of a sent turn. Back up user-wide files (`config.toml`, copilot's `config.json` and the like) before you start, and restore them only when the diff afterwards is UAT-only (do not erase a change production wrote meanwhile).

### How to put a UAT together

#### Measure the CLI's interactive prompts on a live pane

- Interactive prompts (`init` and the like) work only when stdin is a TTY. Piped through, readline closes on EOF first and the dialogue silently stops partway (no `.env` is created). When you need a real PTY, use `expect`.
- `start` layers the values of the settings `.env` over the shell's exports and passes them to the child server (dotenv does not overwrite the shell's values, but in the child the `.env` wins). The URL it prints and the port it actually listens on can disagree, so when you touch the port or the URL, run it with `.env` and the shell's value deliberately disagreeing, and confirm the listener with `lsof -nP -iTCP:<port> -sTCP:LISTEN`.
- After you change the CLI, run `npm run build:cli` (`bin/commandmate.js` reads `dist/`).
- **Do not run `commandmate init --defaults` with the worktree (inside the repository) as the cwd.** When the install is not global, `getEnvPath` in `src/cli/utils/env-setup.ts` returns the cwd's `.env`, and `init` writes a VAPID-key `.env` there (into the worktree). Change the cwd to somewhere outside the repository (the run's directory, for example) before running it.

#### Measure the published (npm) CLI

- Install it with `npm install commandmate@<version> --prefix <dir>` so the global is not overwritten, and call `<dir>/node_modules/.bin/commandmate` (`npm i -g` swaps the ground out from under a running server).
- The published CLI reads `$HOME/.commandmate/.env`, and with `start` those values outrank exported ones. Set `HOME=<dir>/home` and write `.env` under it yourself. `CM_DB_PATH` fails unless it is under HOME, so once HOME is separate do not set it (the default goes under that HOME). Drop `CM_ROOT_DIR`, often exported to point at production, with `env -u`.
- To stop it, take the listening pid, confirm the cwd with `lsof -a -p <pid> -d cwd`, and only then stop it. Do not use `pkill -f commandmate` (the server's cmdline is `node dist/server/server.js` and does not match, while it can take other worktrees' servers with it).

#### Compare a behaviour-preserving change with the pre-change build

A UAT of a refactor is weak if it only shows "it ran". Build the pre-change commit in a separate working location, make it a second isolated server (another port, another run), run the same operations, and compare the output as strings.

- What you can compare: the JSON of `wait`'s standard output, the exit codes and wording of `send` / `respond` / `wait`, the keys and types of `capture --json`, the body of a request the screen sends (Playwright's `page.on('request')`), and the rows of `/messages` (align time, path and ANSI).
- For screen decisions, save the screen with `tmux capture-pane -e -p` and run it through both builds (in each working location, call `detectSessionStatus` from `npx tsx <script>.ts`). Timing differences disappear.
- What you cannot compare: the model's wording, things that contend for a shared resource (the same local model and the like). Run those cases one machine at a time.

#### Check a Skill with the development CLI

- To make the `commandmate` a parent agent calls the development one, place a shim that runs `exec node <worktree>/bin/commandmate.js "$@"`, and write the full PATH, with the shim's location first, into `env.PATH` of the target repository's `.claude/settings.local.json` (values are not expanded). In the parent's Bash, confirm that `command -v commandmate` points at the shim.
- Place the target repository as an independent clone outside production's `CM_ROOT_DIR`, and let the isolated server's `CM_ROOT_DIR` scan it.

#### Create the state without relying on the real thing

- proxy: point the CLI's `CM_PORT` at a small HTTP proxy that answers only particular requests with a fixed response (a 409, say), and you can reliably produce a failure path that otherwise only happens under concurrency.
- fake TUI: put a shim with the same name as the agent CLI first on the run's `PATH`, have it show a fixed screen only in a chosen folder, and record the keys it receives. That demonstrates "it does not press Enter" by measurement. A shim that answers only `--version` and does not launch the real thing also prevents an accident where a send, when the session has gone, launches the real CLI. Some CLIs are not caught by a shim, so confirm the process that started (next section).

#### Confirm that the fake agent is what ran

A fake that answers the server's `which` or `--help` does not prove that the fake is what ran in the pane (in Issue #4939 the check met the fake and the launch started the real one).

- For a fake codex, make a `CODEX_HOME` for the run, write this build's `hooks.json` and relay into it first, then call `run-server.sh up` with that same `CODEX_HOME`. Give `CODEX_HOME` as its **real path** (what `pwd -P` answers; `/tmp` is a symlink on macOS): an isolated codex is started with the path the symlinks lead to, and `hooks.json` names the relay by the path it was written under, so one written through a symlink's name is refused with `differs from what this build writes`. Do not copy the real login (`auth.json`).

  ```bash
  mkdir -p "$RUN_DIR/codex-home"
  export CODEX_HOME="$(cd "$RUN_DIR/codex-home" && pwd -P)"
  CM_UAT_ISOLATION= npx tsx -e \
    "import('./src/lib/hooks/sources/codex/hooks-config.ts').then((m) => (m.writeCodexHookSettings ?? m.default.writeCodexHookSettings)())"
  ```

- Have the fake record the path and arguments it was started with (`$0` and `$*`) and the keys it receives in a file under the run. A record of `--help` or `--version` alone is not enough: look for one carrying the launch line's arguments (`-c features.daemon_auto_start=false` for codex).
- Look at what is running in the pane. For a fake that is a script, `#{pane_current_command}` is the interpreter's name (`sh`, `python3` and so on). A fake can also carry the real one's name, so go on to the process's path and confirm that it is the absolute path where the fake is.

  ```bash
  tmux -S <sock> list-panes -a -F '#{session_name} #{pane_current_command} #{pane_pid}'
  ps -o pid=,command= -p "$(pgrep -P <pane_pid> | paste -sd, -)"
  ```

- Unless all three agree (the pane's `#{pane_current_command}`, the process's path, the fake's record), do not use the result of that scenario.

## Measurements (2026-10-05, claude 2.1.289 / codex-cli 0.160.0)

Taken on a private tmux (`tmux -L`) and in throwaway directories (`/tmp`). Nothing that could rewrite the user's `~/.claude*`, `~/.codex` or `~/.commandmate` was run; such cases are marked "not measurable".

| Tool | Place | What was measured | Result | Isolatable |
|------|-------|-------------------|--------|------------|
| claude | user `settings.json` hooks | Marker hooks in user / project / `--settings` under a temporary `CLAUDE_CONFIG_DIR`, `claude -p` with different `--setting-sources` | `user,project,local`: all three fired / `project,local`: project and `--settings` only / `local`: `--settings` only. `SessionStart` and `UserPromptSubmit` hooks fire even when logged out | Yes (`--setting-sources project,local`) |
| claude | auth (moving `CLAUDE_CONFIG_DIR`) | Interactive launch on a private tmux | Theme picker, then "Select login method". `-p` says "Not logged in" | No (the config location cannot move) |
| claude | auth (`--setting-sources project,local`, config location unchanged) | — | Not measurable (a real logged-in launch writes `~/.claude.json` and `~/.claude/projects/`). Auth is decided by the config location (Keychain), not by a setting source, so it is expected to hold; the three `-p` runs above all gave the same auth error, so the source selection does not change auth | Yes (inferred) |
| claude | the rest of the user `settings.json` | Read only | `model`, `enabledPlugins` and the like are dropped too. The model is the default (or `--model`) | Side effect |
| codex | `$CODEX_HOME/hooks.json` | Read and compared with what this build generates | Identical (production already wrote this content) | Yes (used without writing) |
| codex | relay | `cmp` | Identical to the shipped relay | Yes (used without writing) |
| codex | hook trust in `config.toml` | Read only | `trusted_hash` exists for the five events of `hooks.json`. Whether the hashes match the current content cannot be read off | Yes (never granted; no hooks when they do not match) |
| codex | do hooks reach the UAT server | — | Not measurable (a real codex writes history and sessions to `~/.codex`; moving `CODEX_HOME` logs out and credentials are not copied). `hooks.json` holds no target, the relay reads `CM_HOOK_URL` first (`scripts/hooks/cmate-agent-event.sh`), and the launch plan sets `CM_HOOK_URL` to the UAT port (unit-tested) | Yes (by design) |
| codex | folder trust in `config.toml`, `version.json` | Code read | codex itself writes them when `1` (trust this directory) or `3` (update notice) is pressed | No |
| antigravity | `~/.gemini/config/hooks.json` | Code read | It names the relay by checkout path, so a worktree build's content differs from production's | Yes (not written; for a worktree build the launch is in practice refused) |
| copilot | `~/.copilot/settings.json` | Code read | It names the relay by checkout path, so a worktree build's content differs from production's | Yes (not written; for a worktree build the launch is in practice refused) |
| CLI | `~/.commandmate/.env` | Worktree-build CLI with a `.env` holding `CM_PORT=3996` under a temporary HOME | Not read (a worktree build reads the cwd `.env`). With neither `CM_PORT` nor `.env` it sent to 3000 | Yes (separate HOME and `CM_UAT_ISOLATION=1`) |
| CLI | target | `CM_PORT` exported | The exported value outranks `.env` | Yes |

During the measurement, an `ls --json` with neither `CM_PORT` nor `.env` sent one GET to production (3000). Read-only, nothing written. That is why `CM_UAT_ISOLATION=1` no longer falls back to 3000.

## Skip conditions (for the #3312 design)

| Scenario | Skip when |
|----------|-----------------------------------|
| every codex scenario (launch refused) | The codex session start failed with `CM_UAT_ISOLATION=1: refusing to start codex` (the server log also has one of `codex-hooks-shared-absent-readonly`, `codex-hooks-shared-differs-readonly`, `codex-hooks-shared-foreign-readonly`, `codex-hooks-shared-relay-differs-readonly`). The shared `hooks.json` or relay is missing, differs from this build, or also holds the user's own hooks, so no codex scenario can run until the UAT uses the same build as production |
| scenarios that start the real codex from the server | Skip while `CODEX_HOME` is the user's own `~/.codex` (refused with `… is the codex home of the user who runs this server`). Another `CODEX_HOME` has no login, so only scenarios with a fake codex can run |
| scenarios that observe codex hooks | The hook review screen appeared (trust does not match). It is answered without trust, so that session's hooks do not run; only screen-based judgements apply |
| every codex scenario | Skip in a check that allows no change at all under `~/.codex`. codex itself writes folder trust (paths under `{run_dir}`) to `config.toml` and the update-notice answer to `version.json`; that cannot be prevented. Changes to `hooks.json` and the relay are detected by `run-server.sh down` (`env.down`) |
| every antigravity scenario (launch refused) | The antigravity session start failed with `CM_UAT_ISOLATION=1: refusing to start antigravity` (the server log may also have `antigravity-hooks-config-differs-readonly`). The shared file names the relay by checkout path, so this is almost always the case for a worktree build |
| every copilot scenario (launch refused) | The copilot session start failed with `CM_UAT_ISOLATION=1: refusing to start copilot` (the server log also has one of `copilot-hook-settings-absent-readonly`, `copilot-hook-settings-differs-readonly`, `copilot-hook-settings-foreign-readonly`, `copilot-hook-config-json-readonly`). The shared file names the relay by checkout path, so this is almost always the case for a worktree build. Changes to `~/.copilot/settings.json` are detected by `run-server.sh down` (`env.down`) |
| Schedule / daily-summary scenarios with copilot | Skip when the shared `~/.copilot/settings.json` holds hooks the user added. A headless `copilot -p` is not refused and reads the shared file; CommandMate's hooks do nothing without the correlation key (`CM_AGENT_WORKTREE_ID`), but the user's own hooks run |
| claude scenarios | Skip a scenario that relies on the user's `settings.json` (model, plugins, permissions). The target repository's `.claude/settings*.json` hooks do run (none are placed in the UAT's `{run_dir}/root` repositories) |
| Schedule / daily-summary scenarios with codex or antigravity | Always skip (the run is refused under isolation). A claude Schedule runs, with `--setting-sources project,local` |
| CLI scenarios | None, as long as the CLI is called as above. Do not build a scenario around the global `commandmate` |

## Running as a dedicated user (`CM_UAT_ISOLATION=own-home`, #3312)

The value for running the daily product-path check (stage 2 of #3312) as a dedicated macOS user (for example `cmcheck`). The behaviour of `1` is unchanged.

Start:

```bash
# As the dedicated user. Sockets and the lock go under that HOME
CM_UAT_SOCK_BASE="$HOME/run" CM_RUN_LOCK_DIR="$HOME/run/run.lock" \
  bash scripts/uat/run-server.sh up --own-home --port <port> --run-dir <dir>
```

`up --own-home` passes `CM_UAT_ISOLATION=own-home` and `CM_UAT_DEDICATED_USER=$(id -un)` to the server. Its set of checks is `.commandmate/uat-own-home.yaml` (a separate file in the same shape as `uat.yaml`: value, user, socket location; kept apart because cmate-uat asks about any unknown key in `uat.yaml` on every run).

**Allowed:** this build writes the shared hook files inside that HOME: codex's `$CODEX_HOME/hooks.json`, relay and hook trust (`config.toml`), antigravity's `~/.gemini/config/hooks.json`, copilot's `~/.copilot/settings.json`, and claude's `--settings` file (`CM_AGENT_HOOKS_DIR`). They are written instead of the "read only, refuse when different" of `1`.

**Checked before every agent launch:** otherwise that launch is refused (`CM_UAT_ISOLATION=own-home: refusing to start <tool>: <reason>`).

- For codex, `CODEX_HOME` is not that user's `~/.codex` (use another directory inside HOME; Issue #4939)
- The user running the process (`os.userInfo().username`) is `CM_UAT_DEDICATED_USER`
- `HOME` resolves to the same place as that user's home directory (from the account database, not `$HOME`) and is owned by that user
- Every write target (`CODEX_HOME`, `hooks.json`, the relay and its `.tmp`, `config.toml`, `~/.gemini/config/hooks.json`, `~/.copilot/` and `settings.json` with its backup, temp file and lock, `CM_AGENT_HOOKS_DIR` and claude's settings file itself) resolves, symlinks followed, to a path inside HOME owned by that user (a file not created yet is judged by its nearest existing ancestor). A dangling symlink is refused

**Kept (same as `1`):**

- A failed hook setup refuses the launch (never a bare start). So does a `hooks` key in copilot's `config.json`. So do a codex relay that could not be updated or still differs from the shipped one, and a claude settings file that could not be written (`CM_AGENT_HOOKS_INJECT=0` included). With the other values: codex, unset, logs a failed relay update and goes on with the older relay; with `1` it writes no relay and refuses the launch when the installed relay differs from the shipped one. claude, unset or `1`, starts bare (no hooks) when its settings file cannot be written (with `1`, carrying `--setting-sources project,local`)
- Temp files (the relay's `.tmp`, copilot's temp file) are removed and then created exclusively, so a planted symlink is never written through (whatever the value)
- claude's launch plan is built before its tmux session, so a refusal leaves no empty pane
- The receiver is pinned (`CM_HOOK_URL` and the others point at the run's server)
- Headless `codex exec` / `agy -p` (Schedules, daily summary) are refused; claude gets `--setting-sources project,local`
- The CLI reads no `.env` and never falls back to 3000 without `CM_PORT`

Under `own-home`, `run-server.sh down` records whether the shared files changed (the messages, and `shared_changed=yes|no` in the state file) but does not fail on it. Without `--own-home` (the user's UAT) it still fails.

The production receiver's `agent-event-unresolved-target` log carries `worktreeId` (when the hook named one) and `cwdHash` (the first 16 hex characters of the SHA-256 of `cwd`; `cwd` itself is never logged), so hooks from a dedicated-user run that reached production can be counted against the hash of the run's cwd.

## Measuring a bare CLI on a live pane (gemini's auto-update, #3790)

An extra step for measuring gemini under a private tmux socket (`tmux -L`), a private HOME and an empty folder. A private HOME does not stop gemini from checking for a new version on every start, and a gemini installed globally with npm runs `npm install -g @google/gemini-cli@<version>` by itself. What it rewrites is the user's global install, not the private HOME (the #3776 measurement moved it from v0.62.0 to v0.64.0).

- Before the start, write this to the private HOME's `~/.gemini/settings.json`. gemini migrates the old names `disableAutoUpdate` / `disableUpdateNag` itself.

  ```json
  {"general":{"enableAutoUpdate":false,"enableAutoUpdateNotification":false}}
  ```

- As a fallback in case the setting does not take, also pass `npm_config_prefix=<a temp dir>` and `npm_config_cache=<a temp dir>` in the start's environment, so an update that does run writes into the temp location. Check with `ps eww <pid>` that the environment has them.
- On a HOME that never signed in, the authentication picker (`● 1. Sign in with Google`) follows the folder-trust question. Auto-Yes does not answer it, so a person does (gemini is a tool Auto-Yes does not support, Issue #3823). Answering `1` writes `security.auth.selectedType: "oauth-personal"` to the private HOME's `settings.json` and starts the Google sign-in; with `NO_BROWSER=true` gemini opens no browser and stops at a URL and `Enter the authorization code:`.

Measured (2026-10-18, in the isolation above): gemini 0.62.0 installed into a temp prefix (0.64.0 was the latest), started with `npm_config_prefix` pointing at that prefix.

| Private HOME's settings | Screen | Version in the temp prefix |
|-------------------------|--------|----------------------------|
| None | `Update successful! The new version will be used on your next run.` | 0.64.0 (updated) |
| `enableAutoUpdate: false` only | Only the `Gemini CLI update available! 0.62.0 → 0.64.0` notice | 0.62.0 |
| Both of the above `false` | Not even the notice | 0.62.0 |

In every case the user's global gemini (`/opt/homebrew`) stayed at 0.64.0. A gemini installed through a Homebrew formula, npx or the standalone binary never updates itself, by gemini's own code.
