[日本語版](../../user-guide/cli-setup-guide.md)

# CommandMate CLI Setup Guide

This guide explains how to install and get started with CommandMate via npm.

---

## Table of Contents

1. [Prerequisites](#prerequisites)
2. [Installation](#installation)
3. [Initial Setup](#initial-setup)
4. [Starting and Stopping the Server](#starting-and-stopping-the-server)
5. [CLI Command Reference](#cli-command-reference)
6. [Troubleshooting](#troubleshooting)
7. [Upgrading](#upgrading)
8. [Uninstalling](#uninstalling)

---

## Prerequisites

The following tools are required to use CommandMate.

| Tool | Version | Required | Check Command |
|------|---------|----------|---------------|
| Node.js | v22+ | Yes | `node -v` |
| npm | - | Yes | `npm -v` |
| Git | - | Yes | `git --version` |
| tmux | - | Yes | `tmux -V` |
| gh CLI | - | Optional | `gh --version` |
| Claude Code | - | Optional | `claude --version` |
| Codex CLI | - | Optional | `codex --version` |
| Gemini CLI | - | Optional | `gemini --version` |
| GitHub Copilot CLI | - | Optional | `copilot --version` |
| OpenCode | - | Optional | `opencode --version` |
| Antigravity CLI | - | Optional | `agy --version` (only with the declaration `CM_ANTIGRAVITY_USAGE=api-key` / `enterprise`; otherwise only whether it is on PATH) |
| Command Code CLI | - | Optional | `commandcode --version` |

Every agent CLI is optional. CommandMate starts with none of them installed, but a
worktree cannot start a session for an agent whose CLI is missing.
`commandmate init` reports a version (or "not found") for every row above. Antigravity CLI is the one exception: without the declaration neither `init` nor `quickstart` starts `agy` (no `agy --version`), and `init` (and `quickstart` when there is no `.env` yet and it runs the `init` steps) reports only whether it is on PATH (`found (version not checked; …)`) or not found (out of care for Section 6 of the Google Antigravity Additional Terms; Issue #4480).

> **Note**: `vibe-local` is a seat for a local script driving an Ollama model.
> There is no published artifact to check, so `init` does not check for one.

### Checking Prerequisites

```bash
# Check all dependencies
node -v && npm -v && git --version && tmux -V
```

### Installing Each Tool

#### macOS

```bash
# Using Homebrew
brew install node git tmux
```

#### Ubuntu/Debian

```bash
sudo apt update
sudo apt install nodejs npm git tmux
```

#### Agent CLIs

Install only the agents you intend to use — one line per agent.

```bash
npm install -g @anthropic-ai/claude-code   # Claude Code (claude)
npm install -g @openai/codex               # Codex CLI (codex)
npm install -g @google/gemini-cli          # Gemini CLI (gemini)
npm install -g opencode-ai                 # OpenCode (opencode)
npm install -g @opencode/cli               # OpenCode V2 (opencode2)
npm install -g command-code                # Command Code CLI (commandcode)
brew install copilot-cli                   # GitHub Copilot CLI (copilot)
                                           # or: npm i -g @github/copilot
```

The Antigravity CLI (`agy`) is not published on npm. See the
[official documentation](https://antigravity.google/docs/cli/reference) for how to get it.

> **Note**: The `command-code` package installs four executables — `cmd`, `cmdc`,
> `command-code` and `commandcode`. CommandMate launches `commandcode`, because
> `cmd` collides with the Windows shell.

#### OpenCode (1.x) and OpenCode V2 side by side

What OpenCode V2 can do, how it differs from 1.x and what it cannot do yet are in the [OpenCode V2 guide](./opencode-v2.md).

OpenCode V2 (the `OpenCode V2` agent) is installed with `npm install -g @opencode/cli`. That package
registers **two** executables, `opencode2` **and `opencode`**. So installing V2 puts a second `opencode`
on `PATH` next to OpenCode 1.x's (`opencode-ai`, or the `~/.opencode/bin` installer), and which one runs
is decided by nothing but the order of `PATH`.

CommandMate tells them apart by what `--version` prints, not by the name.

| Agent | Counted as installed when | Launched with |
|---|---|---|
| OpenCode | an `opencode` on `PATH` answers `--version` with `1.x` (e.g. `1.18.33`) | its absolute path |
| OpenCode V2 | `opencode2`; failing that, an `opencode` that answers `opencode v2.x` | its absolute path |

When `opencode` points only at V2, OpenCode counts as not installed, and starting it says why (that
`opencode` is OpenCode V2). When V2 is installed under the `opencode` name only, OpenCode V2 cannot use
its wrapper (which starts `opencode2` by name) and launches with `--standalone`, without structured events.

**V2 self-update**: in the OpenCode V2 sessions CommandMate starts, V2's own update check is turned off
(`OPENCODE_DISABLE_AUTOUPDATE=1` and `COREPACK_ENABLE_AUTO_PIN=0`). On start V2 checks for updates by
running `pnpm` / `yarn` and the like in the directory it was started from, and where those are corepack
shims they write a `"packageManager"` field into the project's `package.json`. Update V2 with
`npm install -g @opencode/cli`.

**Shared data**: OpenCode 1.x and V2 use the same `~/.local/share/opencode/opencode.db`. V2 rebuilds
tables in it, so after V2 has run, OpenCode 1.x can fail to start with `no such column: …`. CommandMate
then reads opencode's log (`~/.local/share/opencode/log/opencode.log`) and shows that cause as the start
error. When both are installed, the "Default agents for new branches" card on the More screen also shows
a one-line notice. This is opencode's problem and CommandMate cannot repair the database. Either:

- **Use one of them.** For V2 only, uninstall OpenCode 1.x; for 1.x only, remove V2 with
  `npm uninstall -g @opencode/cli`.
- **Give OpenCode 1.x its own data directory.** OpenCode 1.x keeps its data under `XDG_DATA_HOME`, so put
  a wrapper named `opencode` early on `PATH` that runs the 1.x binary with a different one (1.x's login
  moves with it, so log in again in 1.x):

  ```bash
  #!/bin/sh
  # e.g. ~/bin/opencode, with ~/bin first on PATH
  XDG_DATA_HOME="$HOME/.local/share/opencode-v1" exec "$HOME/.opencode/bin/opencode" "$@"
  ```

  CommandMate asks the wrapper for `--version` too; it answers `1.x`, so it is launched as OpenCode.

Starting an agent that is not installed answers with both facts — that it is
missing, and **how to install it** — in one sentence. For example:

```text
Command Code CLI (commandcode) is not installed or not in PATH. Install with: npm install -g command-code
```

> **Note**: Native Windows is not supported because CommandMate depends on tmux. On Windows, run CommandMate inside WSL2 — see the [WSL2 Setup Guide](./wsl2-setup.md).

---

## Installation

Install globally using npm.

```bash
npm install -g commandmate
```

Verify the installation:

```bash
commandmate --version
```

### Trying it first with `npx`

```bash
npx commandmate@latest
```

Always write `npx commandmate@latest`, not bare `npx commandmate`. If CommandMate is already
installed globally, bare `npx commandmate` runs that existing binary without ever checking the
registry, so you silently keep running an old version. `@latest` forces npx to resolve the newest
release. This only affects `npx` — `npm install -g commandmate` always resolves from the registry.

For anything beyond a first look, prefer the global install. `npx` unpacks CommandMate into the npm
cache, and `commandmate start --daemon` runs the background server out of that cache directory — a
later `npx` run or a cache clean can delete it out from under the running server.

Running `commandmate` with no arguments walks you through the whole first run: it checks
your dependencies, asks a few setup questions on first use, starts the server in the
background, waits for it to come up, and opens the UI in your browser.
Run it again later and it skips straight to opening the UI (or tells you the server is
already running).

- Already have a `.env`? The setup questions are skipped.
- Don't want the browser to open? Use `commandmate --no-open` (also skipped automatically
  on CI and headless sessions).
- Windows: CommandMate depends on tmux, so it runs on Windows via WSL2 (native Windows is not
  supported). See the [WSL2 Setup Guide](./wsl2-setup.md).

### Developer setup (from source)

For contributors or those building a development environment:

```bash
git clone https://github.com/Kewton/CommandMate.git
cd CommandMate
./scripts/setup.sh  # Auto-runs dependency check, env setup, build, and launch
```

Manual setup (for customization):

```bash
git clone https://github.com/Kewton/CommandMate.git
cd CommandMate
./scripts/preflight-check.sh          # Dependency check
npm install
./scripts/setup-env.sh                # Interactive .env generation
npm run db:init
npm run build
npm start
```

> **Note**: `./scripts/*` scripts are only available in the development environment. For global
> installs (`npm install -g`), use the `commandmate` CLI.

---

## Initial Setup

### Interactive Mode (recommended)

```bash
commandmate init
```

The interactive setup configures:
- Worktree root directory
- Server port (default: 3000)
- External access permission (for mobile access)
- Authentication token (auto-generated when external access is enabled)

### Non-interactive Mode

To set up with default values:

```bash
commandmate init --defaults
```

### Overwriting Existing Configuration

To overwrite existing settings:

```bash
commandmate init --force
```

---

## Starting and Stopping the Server

### Starting the Server

#### Background Start (recommended)

```bash
commandmate start --daemon
```

#### Foreground Start

```bash
commandmate start
```

#### Development Mode

```bash
commandmate start --dev
```

#### Start on a Specific Port

```bash
commandmate start --port 3001
```

### Startup Outcomes (Issue #5002)

`commandmate start --daemon`, `commandmate` with no arguments, the restart in `commandmate update`, `scripts/start.sh --daemon` and `scripts/build-and-start.sh --daemon` wait up to 5 minutes for the server they started to listen (for `update`, up to 5 minutes for the first HTTP answer and 30 seconds after it; the scripts also check liveness about 4 seconds after the start).

- **Usable**: the port is listening and the process is alive: success (0). The scripts also check liveness after about 4 seconds.
- **Exited**: the process ended before the port opened: failure. The last 20 lines of the server log are shown as the reason, and `start --daemon`, the no-argument command and `update` exit with 3; the scripts exit with 1. The server's own exit code is 78 when it cannot use its database or a setting is wrong, or when it is started without authentication and a `remote` session is left open or its record cannot be read (2 when a certificate file is missing, unreadable or too large), and 1 when another process is using the port or the database, but the CLI's 3 and the scripts' 1 stay the same ([how to read the log](./troubleshooting.md#server-ends-because-it-cannot-use-its-database)).
- **Still starting**: after 5 minutes without a listener, it does not say success or `ready`; it says it is still starting and not confirmed to be usable, and exits with 0 (the server is left running). `update` exits with 3 on timeout. The scripts print the same wording, exit with 0 and keep the PID file.

While waiting, a notice is printed once after 10 seconds and every 60 seconds after that. Ctrl+C while waiting differs by entry point: in the CLI (`start --daemon`, the no-argument command, `update`) it only stops waiting and the server keeps running; in the scripts the server also stops. On a machine without `lsof`, or where its answer is not certain, the scripts only check liveness after about 4 seconds and report success with a note that the listening port was not verified. `commandmate remote` also waits up to 5 minutes, but if the server exits, does not open within 5 minutes, or you press Ctrl+C before publishing starts, it publishes nothing, stops the server it started and exits 3 (see [`commandmate remote`](./cli-operations-guide.md#commandmate-remote)). With PM2 it does not wait for the listener; check the state with `pm2 status`.

### Checking Server Status

```bash
commandmate status              # Main server status
commandmate status --all        # All servers (main + worktrees)
commandmate status --issue 135  # Worktree server for Issue #135
```

### Stopping the Server

```bash
commandmate stop                # Stop the main server
commandmate stop --issue 135    # Stop the worktree server for Issue #135
```

#### Force Stop

```bash
commandmate stop --force
```

### Accessing via Browser

After starting the server, open your browser at:

```
http://127.0.0.1:3000
```

> **Port change**: Use the port specified with the `--port` option.

> **`127.0.0.1`, not `localhost`**: CommandMate binds `127.0.0.1` by default (`CM_BIND`).
> On macOS and elsewhere `localhost` resolves to `::1` (IPv6) first, which CommandMate does
> not listen on — if another process holds `::1:3000`, your browser silently talks to it
> instead. The startup self-check reports this in the server log and in `commandmate status`.

---

## CLI Command Reference

### commandmate --version

Display the version.

```bash
commandmate --version
```

### commandmate init

Perform initial setup.

```bash
commandmate init [options]
```

| Option | Description |
|--------|-------------|
| `--defaults` | Set up non-interactively with default values |
| `--force` | Overwrite existing settings |

### commandmate start

Start the server.

```bash
commandmate start [options]
```

| Option | Description |
|--------|-------------|
| `--daemon` | Start in background |
| `--dev` | Start in development mode |
| `-p, --port <number>` | Specify port (default: 3000) |
| `-i, --issue <number>` | Start a server for a specific issue worktree (Issue #136) |
| `--auto-port` | Automatically allocate a port for the worktree server (Issue #136) |
| `--auth` | Enable token authentication (Issue #331) |
| `--auth-expire <duration>` | Token expiration (e.g., `24h`, `7d`, `90m`) |
| `--https` | Enable HTTPS |
| `--cert <path>` | Path to TLS certificate file |
| `--key <path>` | Path to TLS private key file |
| `--allow-http` | Suppress the HTTPS warning when using `--auth` without certificates |
| `--allowed-ips <cidrs>` | Allowed IP addresses/CIDR ranges (comma-separated, Issue #331) |
| `--trust-proxy` | Trust the `X-Forwarded-For` header from a reverse proxy |

When you start without authentication and a `commandmate remote` session left open points at the same port, the session is closed before the server is started. If it cannot be confirmed as closed, or a record cannot be read, the server is not started and the command exits 3 (Issue #5021; for what to do next, see [`commandmate remote`](./cli-operations-guide.md#commandmate-remote)).

#### Parallel Worktree Development (Issue #136)

Run an independent server per worktree.

```bash
commandmate start --issue 135 --auto-port  # Start a server for Issue #135 (auto port)
commandmate start --issue 135 --port 3135  # Start on a specific port
```

#### Authentication / External Access (Issue #331)

```bash
commandmate start --auth --auth-expire 24h          # Token auth (24h expiry)
commandmate start --auth --allowed-ips 192.168.1.0/24  # With IP restriction
commandmate start --https --cert ./cert.pem --key ./key.pem  # HTTPS
```

### commandmate stop

Stop the server.

```bash
commandmate stop [options]
```

| Option | Description |
|--------|-------------|
| `-f, --force` | Force stop (SIGKILL) |
| `-i, --issue <number>` | Stop the server for a specific issue worktree (Issue #136) |

If a `commandmate remote` session is left open, it is closed first and then the server is stopped (Issue #5021). If the session cannot be confirmed as closed, the server is still stopped and the command exits 4. If a page is still open on your phone, it may take about 30 seconds (counted from the limits of the waits, not measured).

When it exits 4, the `commandmate start` in `commandmate stop && commandmate start` does not run. Clean up the session first. For how `--issue` behaves and how to clean up, see [`commandmate remote`](./cli-operations-guide.md#commandmate-remote).

### commandmate status

Display server status.

```bash
commandmate status [options]
```

| Option | Description |
|--------|-------------|
| `-i, --issue <number>` | Show status for a specific issue worktree (Issue #136) |
| `-a, --all` | Show status for all servers (main + worktrees) |

For a running server (or one with a stale PID file) it also prints a `Log:` line with the file `start --daemon` writes the server's output to.

### commandmate update

Update CommandMate to the latest version (stop -> `npm install -g commandmate@latest` -> restart).

```bash
commandmate update [options]
```

| Option | Description |
|--------|-------------|
| `--check` | Only check for updates (no install, stop or restart) |
| `-y, --yes` | Skip the confirmation prompt (required for non-interactive use) |

See [Upgrading](#upgrading) for details and caveats.

### commandmate issue

GitHub Issue management command (requires gh CLI).

```bash
commandmate issue create [options]
commandmate issue search <query>
commandmate issue list
```

| Subcommand | Description |
|------------|-------------|
| `create` | Create a new Issue |
| `search <query>` | Search Issues |
| `list` | List Issues |

#### create options

| Option | Description |
|--------|-------------|
| `--title <title>` | Issue title |
| `--body <body>` | Issue body |
| `--bug` | Use Bug Report template |
| `--feature` | Use Feature Request template |
| `--question` | Use Question template |
| `--labels <labels>` | Labels (comma-separated) |

### commandmate docs

Display CommandMate documentation.

```bash
commandmate docs [options]
```

| Option | Description |
|--------|-------------|
| `--section <name>` | Display specified section content |
| `--search <query>` | Search within documentation |
| `--all` | List all available sections |

---

## Troubleshooting

Sessions that look stuck, a bare `tmux attach` that looks empty, phone access and other common
questions are collected in [Troubleshooting & FAQ](./troubleshooting.md).

### command not found Error

If you see `commandmate: command not found`:

```bash
# Check npm global bin path
npm config get prefix

# Add to PATH (bash/zsh)
export PATH="$(npm config get prefix)/bin:$PATH"

# Persist (~/.bashrc or ~/.zshrc)
echo 'export PATH="$(npm config get prefix)/bin:$PATH"' >> ~/.zshrc
source ~/.zshrc
```

### Permission Error (EACCES)

If you get a permission error with `npm install -g`:

#### Method 1: Change npm prefix (recommended)

```bash
mkdir -p ~/.npm-global
npm config set prefix '~/.npm-global'
export PATH=~/.npm-global/bin:$PATH

# Persist
echo 'export PATH=~/.npm-global/bin:$PATH' >> ~/.zshrc
source ~/.zshrc

# Reinstall
npm install -g commandmate
```

#### Method 2: Use sudo (not recommended)

```bash
sudo npm install -g commandmate
```

### Port Conflict

If you see `Error: Port 3000 is already in use`:

```bash
# Start on a different port
commandmate start --port 3001

# Or stop the server that the CLI started
commandmate stop

# A server started from source: in the checkout it was started from (another checkout's is not stopped; the script says where it runs)
CM_PORT=3000 ./scripts/stop-server.sh
```

`stop.sh` and `stop-server.sh` ask `lsof` who listens on the port. When that cannot be told, they stop nothing and exit non-zero (they used to look with `ss` and `fuser` on Linux and WSL2 machines without `lsof`).

- **A machine without `lsof`**: install it and try again (for example `sudo apt-get install lsof`). If you cannot, look the PID up with `ss -ltnp 'sport = :3000'` and its working directory with `readlink /proc/<PID>/cwd`, check both yourself, and stop it with `kill <PID>` only if it is your server.
- **A machine where `lsof` gives a warning** (for example because of a mount it cannot read): the answer may be incomplete, so a single warning is enough for them to stop nothing. Remove the cause of the warning that is shown, or stop the server with the steps below.
- **The other scripts**: when that cannot be told, `start.sh --daemon` and `status.sh` print `WARNING: … who listens on port 3000 is not known for sure.` and go on. `start.sh` then cannot see beforehand that the port is taken; if it is, the server it starts cannot get the port and ends (the running server is not stopped; see `logs/server.log`). "Not running" from `status.sh` is not certain either. `build-and-start.sh --daemon` stops before the build, so as not to replace the files of a running server.

Only when neither `commandmate stop` nor `stop-server.sh` can be used, stop it by hand. This looks the PIDs up once, shows them (`p` lines) with their working directories (`n` lines), and stops those same PIDs when you answer `yes`. With nothing listening it does nothing. If one of them is not yours, do not answer `yes`: use another port. Without `-sTCP:LISTEN`, clients merely connected to port 3000, such as your browser, would be included.

```bash
pids=$(lsof -nP -iTCP:3000 -sTCP:LISTEN -t | paste -sd, -)
if [ -n "$pids" ]; then
  lsof -a -d cwd -p "$pids" -Fpn
  printf 'Type yes if all of them are your server: '
  read -r answer
  if [ "$answer" = yes ]; then kill -9 $(echo "$pids" | tr ',' ' '); fi
fi
```

### Server Won't Start

```bash
# Check status
commandmate status

# Force stop and restart
commandmate stop --force
commandmate start --daemon

# Check logs (in config directory; commandmate status also prints the path on its Log: line)
tail -f ~/.commandmate/logs/server.log
# a parallel server started with --issue 135 has its own file
tail -f ~/.commandmate/logs/server-135.log
```

`commandmate start --daemon` (and `commandmate update`, which restarts through it) appends the server's stdout and stderr to `logs/server.log` in the config directory (`logs/server-<N>.log` for an `--issue <N>` server). The file is owner-only (0600), and so are the rotated `server.log.1` and later generations (an existing 0640 file written by `scripts/start.sh` is tightened to 0600 when the CLI daemon opens or rotates it). Each start writes a separator line (`=== <timestamp> commandmate start --daemon ... ===`).

- **Rotation**: at start, a log of 10MB or more is moved to `server.log.1`, shifting older generations to `.2` and `.3` (three generations kept, the same approach as `scripts/build-and-start.sh`). It is not rotated while the server runs, so a long-running server's log can grow past 10MB.
- If the log file cannot be opened (the directory cannot be created, a symbolic link is in the way, etc.), a warning is printed and the server starts with its output discarded.
- `CM_LOG_DIR` does not move this file (`CM_LOG_DIR` is a separate setting, used by the server for conversation logs and by the CLI for its security log).
- A foreground start (`commandmate start`) prints to the terminal only and does not write this file.

### Dependency Errors

```bash
# tmux not found
brew install tmux  # macOS
sudo apt install tmux  # Ubuntu/Debian

# Node.js version too old
node -v  # v22+ required
```

### Database Errors

First check the server log for the reason ([how to read the log](./troubleshooting.md#server-ends-because-it-cannot-use-its-database)). The steps below delete not only your records but also the copies taken before migrations (`~/.commandmate/data/db-backups/`).

```bash
# Reset database (data will be deleted)
rm -rf ~/.commandmate/data
commandmate init --force
```

---

## Upgrading

**If you upgrade from v0.65.0 or earlier and have ever used `commandmate remote`, do not use any of the ways below (`commandmate update`, manual, or git clone). Follow the steps in [Caveats](#caveats) instead.**

If CommandMate is installed globally (`npm install -g commandmate`), a single `commandmate update` upgrades it.

```bash
commandmate update
```

In a global install, it runs the following steps:

1. Query the npm registry for the latest version and compare it with the current one
2. Only when an update exists, print the caveats and ask for confirmation (defaults to no)
3. Stop the server if it is running
4. Run `npm install -g commandmate@latest`
5. Verify that the installed version matches the latest version
6. Restart the server it stopped and wait for it to respond (up to 5 minutes while there is no HTTP answer, 30 seconds from the first answer)

If the server was not running beforehand, it is not started for you.
If you are already up to date, if your local version is newer, or if either version is a prerelease, the update is skipped.

### Checking for Updates Only

`--check` prints the versions and changes nothing.

```bash
commandmate update --check
```

```
Current: v0.9.0
Latest: v0.10.0
Update available: yes
```

### Non-interactive Use

Use `--yes` to skip the confirmation prompt.

```bash
commandmate update --yes
```

Without `--yes` in an environment that has no TTY (CI, scripts), nothing is updated and the command exits with code `2`.

### Caveats

- **Startup options are not restored**: after the restart the server only uses the settings in `.env`. If you started it with `--auth`, `--auth-expire`, `--cert`, `--key`, `--allow-http`, `--allowed-ips`, `--trust-proxy`, `--port` or `--dev`, start it again manually after the update (`--auth` generates a new token on every start, so existing tokens are invalidated).
- **Worktree servers (`--issue`) are not stopped or restarted for you**: `npm install -g` replaces the package directory (`dist/`, `.next/`), so a running worktree server may crash. Stop them **before** updating with `commandmate stop --issue <number>` and restart them afterwards with `commandmate start --issue <number>`. The command warns you when it detects running worktree servers.
- **Permission errors (EACCES)**: do not re-run with `sudo`. Fix the npm global directory permissions as described in [Permission Error (EACCES)](#permission-error-eacces), then run `commandmate update` again.
- **When authentication is enabled**: the post-restart check degrades to "the server responds" and finishes with a warning instead of a strict readiness check. Set `CM_AUTH_TOKEN` for the strict check (IP restrictions and self-signed certificates degrade it the same way).
- **If the update fails**: the command prints a rollback command for the version you had before (`npm install -g commandmate@<previous-version>`). If the server cannot be stopped, the update aborts without changing anything.
- **If you upgrade from v0.65.0 or earlier and have ever used `commandmate remote`**: do not use `commandmate update` or the update button on the page. Upgrade in this order instead. A session is not closed by itself when it expires, and the earlier version updates without checking for one. (If you have never used it, `commandmate update` works as usual.)
  1. Stop **every** server. Check that `commandmate stop` (`commandmate stop --issue <number>` for an `--issue` server) exits with code `0` (if it exits with `4`, tell the reasons apart as in step 3 of "Going Back to an Earlier Version" below). Stop PM2 and systemd in their own way, one in the foreground with Ctrl+C in its terminal, and one started from a checkout with `node bin/commandmate.js stop` in the directory you started it from.
  2. If you use a global install, install the new version with `npm install -g commandmate@latest`. Do not start it yet.
  3. After checking that `commandmate --version` says `0.66.0` or later, run `commandmate remote stop` (for a session opened with Tailscale, first connect Tailscale with the same account and name as when you opened it). If it says `Failed to close`, clean it up with "What is not cleaned up" in [`commandmate remote`](./cli-operations-guide.md#commandmate-remote). When it closes a session it also says `The CommandMate server is still running.`, but if you stopped it in 1, it is not.
  4. If you have ever opened a session from a checkout, run `git pull`, `npm install` and `npm run build:all`, in this order, in the directory you opened it from (usually the top of the checkout). After checking that `node bin/commandmate.js --version` says `0.66.0` or later, run `node bin/commandmate.js remote stop` there. Do not start it yet. Anywhere else, or with a globally installed CLI, the record is not found. If it says `Failed to close`, do as in 3.
  5. **Whatever 3 and 4 said**, check as in step 3 of "What is not cleaned up" that no session is left open. When you ran `commandmate remote` again, the earlier version did not close the previous session; it only replaced the record. Another session may be open even after `Closed the ... session.` For Cloudflare, look in `ps -axww -o pid=,command=` for anything whose `--pidfile` ends with `.commandmate/cloudflared.pid`. If one is a session you opened, stop only that number with `kill <number>`, and look until it is gone (stop one opened with `sudo` or by another user as that user). For Tailscale, look with each account you opened a session with.
  6. Once you know that none is left, start the server the way you usually do (for example `commandmate start --daemon`). Do not start while you cannot confirm it. The new version may not find a session that is left, and a server without authentication may be reached from outside.
- **If upgrading from v0.65.0 or earlier to v0.66.0 or later exits with code `3`**: `commandmate update` of the earlier version waits only 30 seconds for a response and does not notice if the server ends in the meantime. When it prints `サーバは起動しましたが応答を確認できませんでした` (the server started but its response could not be confirmed), or `The server started but did not answer in time.` if you run it with `npx`, the new version is installed and the server is in one of two states. **Before you start it again**, tell them apart with `commandmate status` and the server log (`~/.commandmate/logs/server.log`).
  - **It is running** (`Status:  Running`): it is still starting. If you upgraded from v0.64.0 or earlier, the database migration may still be going on (a v0.66.0 or later server does not open its port until the migration is done). Do not stop it; wait until the page opens. It may still end while you wait, so if the page does not open, check `commandmate status` again.
  - **It is not running** (`Status:  Not running` or `Stopped`): it ended with a reason. Read the end of the log, fix the cause, then start it ([how to read the log](./troubleshooting.md#server-ends-because-it-cannot-use-its-database)). If there is no log file (when you upgraded from v0.46.0 or earlier), run `commandmate start --daemon` after you have checked that the server is not running. If it cannot start, the reason is shown in the terminal.

  If you upgrade from v0.64.0 or earlier and have many records, use the steps in "Upgrading Manually" below: the CLI of the new version waits up to 5 minutes.

### Upgrading Manually (fallback)

If you cannot use `commandmate update`, upgrade manually as before.

```bash
commandmate stop
npm install -g commandmate@latest
commandmate start --daemon
```

In a git clone (development) environment, `commandmate update` does not update anything; it prints these steps and exits.

```bash
git pull
npm install
commandmate stop             # the server stays down while it builds
npm run build:all
commandmate start --daemon   # or: npm start
```

> Stop before you build. A build is refused while production runs from the same directory ([Deployment Guide](../DEPLOYMENT.md#development-environment-git-clone)).

> Run `npm run build:all`, not `npm run build`. The latter only builds Next.js and leaves the server (`dist/server`) and the CLI (`dist/cli`) stale.

After upgrading, verify the version:

```bash
commandmate --version
```

### Going Back to an Earlier Version (database version 75)

**Whichever version you go back to, stop everything with the current version in this order before you install the earlier one.** Replacing the package while a server is running may crash it.

1. Stop each `--issue` server with `commandmate stop --issue <number>` and check that it exits with code `0`
2. Stop every server you did not start with `commandmate start --daemon`: PM2 and systemd in their own way, and one in the foreground (`commandmate start`, `npm start`) with Ctrl+C in its terminal. For one started from a checkout (also by `remote` in that checkout), run `node bin/commandmate.js stop` in the directory you started it from. If one is left, the `commandmate stop` below may exit with `4`. One on another port keeps running even when it exits with `0`, so be sure to stop it here
3. Run `commandmate stop` and check that it exits with code `0`. If it does not, do not go on unless a line below says you can. If it exits with `4`, here or in step 1, the reason on the screen decides
   - A line with `something is answering on`: something without a record is running on the configured port. Look at the command after `PID` on that line. If it is CommandMate, stop it as in step 2 (if none of those fits, `kill <PID>`). If it is not CommandMate and no other reason is shown, you can go on (use another port when you start)
   - A line with `Failed to stop`: the server could not be stopped. Do not go on until it has stopped
   - A line with `session` (not one that ends with `is no longer open.`, which says it was closed): a remote session (`commandmate remote`) may still be open. Clean it up before you go on, following the message on the screen and "What is not cleaned up" in [`commandmate remote`](./cli-operations-guide.md#commandmate-remote)
4. If you have ever opened a session from a checkout, run `node bin/commandmate.js remote stop` in the directory you opened it from (usually the top of the checkout), after checking that `node bin/commandmate.js --version` says `0.66.0` or later. If the checkout is v0.65.0 or earlier, first bring it up to the new version with `git pull`, `npm install` and `npm run build:all`. If it says `Failed to close`, clean it up with "What is not cleaned up"
5. If you have ever used `commandmate remote`, **whatever 3 and 4 said**, check as in step 3 of "What is not cleaned up" in [`commandmate remote`](./cli-operations-guide.md#commandmate-remote) that no session is left open. `commandmate stop` and `remote stop` close only the one session that still has a record. For Cloudflare, look in `ps -axww -o pid=,command=` for anything whose `--pidfile` ends with `.commandmate/cloudflared.pid`. If one is a session you opened, stop only that number with `kill <number>`, and look until it is gone (stop one opened with `sudo` or by another user as that user). For Tailscale, look with each account you opened a session with. Do not go on while you cannot confirm it

Clean up sessions first because v0.65.0 and earlier start without checking for one. A server started without authentication on the same port can then be reached from outside. The earlier CLI also cannot close every session: it cannot read the record of a Cloudflare session that was interrupted while it was being opened, before its URL was known, so it says `No remote session is recorded` and exits with `0`.

**To go back to v0.65.0**, then just install it with `npm install -g commandmate@0.65.0` and start it with `commandmate start --daemon` (`commandmate update` cannot go back). Its database is also version 75, so there is nothing to take back. **To go back to v0.64.0 or earlier**, go on with the steps below to take the database back too.

Version 75 added the `operation_keys` column (send operation keys) to `chat_messages`. An earlier CommandMate cannot use a version 75 database. Before you install the earlier version, stop **all** servers that run from the same install or use a database you are taking back (including `--issue` servers). Then, one database at a time, take each database you will use with the earlier version back to a version it can open, with (a) or (b) below. v0.62.0 through v0.64.0 can open up to version 74, and v0.51.1 through v0.61.3 up to version 72. A database you cannot take back that far cannot be used with that version.

> **If you started the earlier version without doing that**: the server starts and the page opens, but data such as the worktree list does not load (the API returns 500). Because the start looks successful, check the server log for `This database (schema v75) was created by a newer version of CommandMate`. The database is not changed and your records are still there. This is up to the version you started, and v0.51.1 through v0.64.0 above behave this way. A version that checks the database before it opens its port does not start: it ends with the reason and the next step in the log ([how to read the log](./troubleshooting.md#server-ends-because-it-cannot-use-its-database)).
>
> | How you started it | Log | How to stop it |
> |---|---|---|
> | `commandmate start --daemon` | `~/.commandmate/logs/server.log` | `commandmate stop` |
> | `commandmate start --daemon --issue <N>` | `~/.commandmate/logs/server-<N>.log` | `commandmate stop --issue <N>` |
> | In the foreground (`commandmate start`, `npm start`) | Output in that terminal | Ctrl+C in that terminal |
>
> Stop **all** the servers described above. Then either take the database back with (a) or (b), or reinstall the newer version (`npm install -g commandmate@latest`) and start it. The `commandmate update` shown in the log is the way to move up to the newer version. Do not run it if you want to stay on the earlier version.

There are two ways back:

- (a) Restore the automatic snapshot taken just before the migration: records written after the snapshot are lost. Follow [Roll the database back to before a migration after an update?](./troubleshooting.md#roll-the-database-back-to-before-a-migration-after-an-update) (it also covers the `-wal` and `-shm` files).
- (b) Drop only the column: the records remain and only the send operation keys are lost. This takes the database back only to version 74, so use it only when going back to v0.62.0 through v0.64.0.

Steps for (b):

1. Stop **all** the servers described above (including `--issue` servers).
2. Take a snapshot: `sqlite3 <DB> "VACUUM INTO '<copy>'"`. Do not copy only the database file (new records in the WAL may be missing).
3. Check that `sqlite3 <DB> "SELECT MAX(version) FROM schema_version"` returns `75`. **If it does not, stop here** (these steps work only while version 75 is the latest).
4. Save the SQL below to a file named `drop-v75.sql`.

```sql
BEGIN IMMEDIATE;
DROP INDEX IF EXISTS idx_chat_messages_operation_keys;
ALTER TABLE chat_messages DROP COLUMN operation_keys;
DELETE FROM schema_version WHERE version = 75;
COMMIT;
PRAGMA integrity_check;
```

5. Run it from the file. Do not paste the SQL at the `sqlite>` prompt (there `-bail` has no effect: sqlite3 carries on after a failed column drop, and only the version row is removed).

```bash
sqlite3 -batch -bail <DB> < drop-v75.sql
```

6. Check that `ok` is printed and that the command from step 3 now returns `74`. If not, do not start the earlier version.
   - Still `75`: the database has not changed. Do not restore the snapshot; check that every server is stopped and read the error that was printed.
   - `74` but no `ok`: make sure every server is stopped, then restore the snapshot from step 2 (the same way as the page linked in (a)). The snapshot is at version 75, so start the current version, not the earlier one.
7. Install the earlier version and start it.

---

## Uninstalling

### 1. Stop the Server

```bash
commandmate stop
```

### 2. Uninstall the Package

```bash
npm uninstall -g commandmate
```

### 3. Remove Configuration Files (optional)

```bash
# Completely remove configuration and data
rm -rf ~/.commandmate
```

---

## Next Steps

- [Web App Guide](./webapp-guide.md) - Basic browser operations
- [Quick Start Guide](./quick-start.md) - The minimum contract-and-verify loop, then a five-minute flow
- [Deployment Guide](../../DEPLOYMENT.md) - Production environment deployment

---

## Related Documentation

- [README](../../../README.md) - Project overview
- [Architecture](../../architecture.md) - System design
- [Trust & Safety](../../TRUST_AND_SAFETY.md) - Security and permissions
