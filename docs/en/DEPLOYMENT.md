[日本語版](../DEPLOYMENT.md)

# CommandMate Deployment Guide

This document explains the procedures for deploying CommandMate to a production environment.

## Table of Contents

1. [Prerequisites](#prerequisites)
2. [Setup Procedure](#setup-procedure)
3. [Development Environment Setup](#development-environment-setup)
4. [Environment Variable Configuration](#environment-variable-configuration)
5. [Build and Deploy](#build-and-deploy)
6. [Process Management](#process-management)
7. [Security](#security)
8. [Troubleshooting](#troubleshooting)

## Prerequisites

The following tools must be installed:

| Tool | Version | Required | Check Command |
|------|---------|----------|---------------|
| Node.js | v22+ | ✓ | `node -v` |
| npm | - | ✓ | `npm -v` |
| Git | - | ✓ | `git --version` |
| tmux | - | ✓ | `tmux -V` |
| Claude CLI | - | △ | `claude --version` |

## Setup Procedure

### npm Global Install (Recommended)

The simplest method.

```bash
# Install
npm install -g commandmate

# Initial setup (interactive)
commandmate init

# Start server
commandmate start --daemon
```

Access http://localhost:3000 in your browser.

### CLI Commands

| Command | Description |
|---------|-------------|
| `commandmate init` | Initial setup (interactive) |
| `commandmate init --defaults` | Initial setup (default values) |
| `commandmate start --daemon` | Start in background |
| `commandmate start --port 3001` | Start on a specific port |
| `commandmate stop` | Stop server |
| `commandmate status` | Check status |

For details, see the [CLI Setup Guide](./user-guide/cli-setup-guide.md).

---

## Development Environment Setup

> **Note**: The following is for developers and contributors. For general use, the npm global install above is recommended.

### Automated Setup

```bash
git clone https://github.com/kewton/CommandMate.git
cd CommandMate
./scripts/setup.sh  # Automated: dependency check, env config, build, and start
```

`setup.sh` automatically executes:
1. Dependency check (`preflight-check.sh`)
2. npm dependency installation
3. Interactive environment configuration (`setup-env.sh`)
4. Database initialization, build, and start (`build-and-start.sh --daemon`)

> **Note**: `build-and-start.sh`, `start.sh`, `restart-nobuild.sh` and `stop.sh` automatically load the `.env` file from the project root. Since the custom server (`node dist/server/server.js`) does not support Next.js automatic `.env` loading, the scripts export environment variables explicitly. Variables already set in the environment are not overwritten by `.env` values.

> **Warning**: The loader itself, `scripts/load-env.sh`, is **bash-only** (it uses `${BASH_SOURCE[0]}` and `[[ =~ ]]`). Sourcing it from zsh or any other shell loads **not a single variable**. Since Issue #2132 it fails loudly instead of succeeding in silence, but rather than sourcing it by hand, use `./scripts/start.sh --daemon` or `./scripts/restart-nobuild.sh` described below.

### Manual Setup

For customization, you can set up manually:

#### 1. Clone the Repository

```bash
git clone https://github.com/kewton/CommandMate.git
cd CommandMate
```

#### 2. Check Dependencies

```bash
./scripts/preflight-check.sh
```

#### 3. Install npm Dependencies

```bash
npm install
```

#### 4. Configure Environment Variables

**Interactive Setup (Recommended)**:

```bash
./scripts/setup-env.sh
```

Interactively configures:
- `CM_ROOT_DIR`: Managed repository directory (clone destination and registration boundary)
- `CM_PORT`: Server port (default: 3000)
- `CM_BIND`: Bind address (0.0.0.0 when external access is enabled)

**Manual Setup**:

```bash
cp .env.production.example .env
# Edit .env
```

> **Note**: Legacy environment variable names (`MCBD_*`) are still supported for backward compatibility, but using the new names (`CM_*`) is recommended.
>
> **Important**: When exposing externally with `CM_BIND=0.0.0.0`, setting up reverse proxy authentication is recommended. See the [Security Guide](../security-guide.md) for details.

#### 5. Initialize the Database

```bash
npm run db:init
```

#### 6. Build

```bash
npm run build
```

> **Note**: `./scripts/*` scripts are only available in the development environment (git clone). For global installations, use the `commandmate` CLI.

## Environment Variable Configuration

### Required Variables

| Variable | Description | Example |
|----------|-------------|---------|
| `CM_ROOT_DIR` | Managed repository directory. Repositories must be under it to be registered, and clones are saved into it. It is a container of repositories and is not scanned for them, so setting it does not discover anything on its own. | `/home/user/repos` |
| `CM_BIND` | Bind address (use `0.0.0.0` for production) | `0.0.0.0` |

### Optional Variables

| Variable | Description | Default |
|----------|-------------|---------|
| `CM_PORT` | Server port | `3000` |
| `CM_BROWSE_ROOTS` | Extra directories (comma-separated) the folder picker may browse and register from. `CM_ROOT_DIR` is always included. | Unset (`CM_ROOT_DIR` only) |
| `CM_DB_PATH` | SQLite database path | Global: `~/.commandmate/data/cm.db`, Local: `./data/cm.db` |
| `CM_LOG_LEVEL` | Log level | `info` |
| `CM_LOG_FORMAT` | Log format | `json` |

> **Note**: Legacy names (`MCBD_*`) are also supported for backward compatibility. See `.env.example` for details.

#### `CM_BROWSE_ROOTS` (allowed roots)

Defines what the Repositories screen's "Browse…" picker can reach, and what a
Local Path registration will accept. `CM_ROOT_DIR` is always included, so this
stays unset if every repository lives under the managed directory.

```bash
# Register repositories that live outside ~/repos
CM_BROWSE_ROOTS=/Users/me/work,/opt/src
```

- The allowed roots are evaluated by one shared function used by
  `GET /api/fs/browse`, `POST /api/repositories/validate-path` and
  `POST /api/repositories/scan`, so "the picker offered it but registration
  failed" cannot happen.
- Listing a directory here means authenticated clients can read **directory
  names** under it (file names are never returned). Keep the set as narrow as
  possible and avoid overly broad values such as `/`.
- The clone destination is unaffected by `CM_BROWSE_ROOTS` and remains
  `CM_ROOT_DIR`.

#### `CM_DB_PATH` resolution order and constraints

`CM_DB_PATH` is read from the process environment, so exporting it as an
environment variable is equivalent to setting it in `.env` (dotenv loads `.env`
into the process environment; neither one works to the exclusion of the other).

1. `CM_DB_PATH` (or the legacy `MCBD_DB_PATH` alias)
2. `DATABASE_PATH` (deprecated, emits a warning)
3. The install-type default (see the table above)

The location is constrained (SEC-001):

- Global install: the path must be inside the home directory
- Local install: the path must be outside `/etc` `/usr` `/bin` `/sbin` `/var` `/tmp` `/dev` `/sys` `/proc`

A `CM_DB_PATH` outside those bounds **fails at startup with an error**. It is not
silently replaced by the default, because that would open a different database
than the one you asked for. A scratch DB therefore cannot live in `/tmp`; use a
path under `$HOME` or the working directory instead.

## Build and Deploy

### Production Build

```bash
# Build
npm run build

# Verify the build
npm run start
```

### Restarting: with a build, and without one

**Do not build on every restart.** `npm run build` rewrites `.next/BUILD_ID`, so every browser tab that is already open can no longer fetch its chunks and breaks — the same reason `.commandmate/verify.yaml` sets `skipInPrimaryCheckout: true`.

| What you want | Command | Builds |
|---------------|---------|--------|
| You changed `.env` or a setting, or the server crashed | `./scripts/restart-nobuild.sh` | **no** |
| Start a stopped server in the background | `./scripts/start.sh --daemon` | **no** |
| The application code changed | `./scripts/check-open-tasks.sh && ./scripts/stop-server.sh && ./scripts/build-and-start.sh --daemon` | yes |

```bash
# Restart without building (the supported way to apply an .env change)
./scripts/restart-nobuild.sh

# On a specific port (an environment variable wins over .env's CM_PORT)
CM_PORT=3011 ./scripts/restart-nobuild.sh

# Just start a stopped server (no build)
./scripts/start.sh --daemon

# Help
./scripts/start.sh --help
./scripts/restart-nobuild.sh --help
```

`--daemon` starts `nohup npm start` in the background, writes the PID to `logs/server.pid` (`chmod 600`) and the output to `logs/server.log`. Stop it with `./scripts/stop-server.sh` (if you started it with `CM_PORT`, use `CM_PORT=<port> ./scripts/stop-server.sh`, as the start prints).

> **Note (tasks whose verification is not finished, Issue #5054)**: Restarting the server between the registration of a task and the end of its verification fails that verification's `env-clean` gate. Before they stop the server, `restart-nobuild.sh` and `/rebuild` run `./scripts/check-open-tasks.sh`, which only reads the database: when a verification is running, or a registered task is still to be verified, they name the worktree and the task and stop. When you rebuild by hand, run this script before you stop the server (add `CM_PORT=<port>` if you use one). A task whose verification ended in a failure is told, with the `curl` that cancels it, and the script goes on. When it is confirmed that no server uses this database (for example when bringing back a server that went down), it names what is there and goes on. Otherwise, when the database cannot be read, or it cannot be confirmed that the server has that database open, the script does not say there is none: it stops. To go on knowingly, add the `CM_REBUILD_OVER_TASKS=<value>` it printed, as printed (that you did is left in the output). `stop.sh`, `stop-server.sh`, `build-and-start.sh`, `restart.sh`, `commandmate update` and the update button do not make this check.
>
> What this check does not prevent: tasks in another database, processes of other users, and verifying again, after a restart and against the same baseline, a task that had already passed. It also does not cover a PM2 `commandmate` that runs on another port or database than this checkout is set to (`stop.sh` / `restart.sh` act on it, while the check looks at the port and database of this checkout's settings).

> **Note (what a stop reaches, Issue #4919)**: `stop.sh` and `stop-server.sh` stop **only the server that runs from the checkout they are run in**. When the process on the port, or the one in `logs/server.pid`, has another working directory, or it cannot be determined (also when `node` is not on PATH), they stop nothing, print its PID and location and exit non-zero, and `restart-nobuild.sh` / `restart.sh` do not go on to the start. Stop another checkout's server from that checkout. When this checkout's server is running on another port, they leave it alone, tell you that port and exit 0. On a machine with PM2, `stop.sh` and `restart.sh` are outside this rule: as before, they act on PM2's `commandmate`, whichever checkout it runs from.

> **Note**: Because `./scripts/start.sh --daemon` never builds, it refuses to start when `dist/server/server.js` is missing. Run `./scripts/build-and-start.sh --daemon` once to produce it.

> **Note**: If a `.env` exists at startup and not one of its variables reached the process, the server prints an `[env] ...` warning to the startup log (Issue #2132). That warning means the whole environment is missing, so Web Push, the database path and the worktree root are all on their defaults.

> **Note (inherited environment variables that disagree with `.env`, Issue #4916)**: When an inherited `CM_DB_PATH` or `CM_ROOT_DIR` (for example from the default tmux server) disagrees with `.env`, `stop.sh`, `stop-server.sh`, `start.sh` and `build-and-start.sh` exit non-zero **before stopping the server or building**, naming the key, the `.env` path and the fix (only the variables to unset and the `.env` alignment — no stop or start command); they never print the values. To fix it, unset the inherited variables in that shell and rerun the procedure in the same single invocation (where each command gets a new shell, such as in an agent's Bash tool, do both in that same invocation; also unset `CM_PORT` and `MCBD_PORT` unless you set them yourself for this run), or align the value in `.env`. `unset` only affects the shell you run it in. `restart-nobuild.sh` also stops (its inner `check-open-tasks.sh` makes the check first). `restart.sh` (the path without PM2) stops in its inner `stop.sh` and does not go on to the start. A `CM_PORT`-only difference prints the port in use and continues as before (`CM_PORT=3011 ./scripts/...` and `/rebuild --port` keep working). `status.sh` and `health-check.sh` only warn because they are read-only, and keep their stdout and exit code unchanged. Different spellings of the same location (relative vs absolute, `./`, `..`, `//`, a trailing `/`, a symlinked parent, one pair of surrounding quotes, CRLF, trailing whitespace and a trailing ` # comment`) are not mismatches. When there is no `.env`, or the key is absent from `.env`, there is nothing to compare, so this guard does not apply and the inherited value is used silently. Direct `npm start` / `npm run dev` / `npm run db:init`, the PM2 route of `restart.sh`, and legacy `MCBD_*` / `DATABASE_PATH` are out of scope.

### Process Management (PM2 Recommended)

PM2 deployment example:

```bash
# Install PM2
npm install -g pm2

# Start the application
pm2 start npm --name "commandmate" -- start

# Configure auto-startup
pm2 startup
pm2 save

# Check status
pm2 status

# View logs
pm2 logs commandmate

# Restart
pm2 restart commandmate

# Stop
pm2 stop commandmate
```

### Systemd Service (Optional)

`/etc/systemd/system/commandmate.service`:

```ini
[Unit]
Description=CommandMate
After=network.target

[Service]
Type=simple
User=your-user
WorkingDirectory=/path/to/CommandMate
Environment=NODE_ENV=production
ExecStart=/usr/bin/npm start
Restart=on-failure
# Meant to stop restarts after a failure that starting again does not fix (exit code 78). Not tested with CommandMate on a real machine
# RestartPreventExitStatus=78

[Install]
WantedBy=multi-user.target
```

Start:

```bash
sudo systemctl enable commandmate
sudo systemctl start commandmate
sudo systemctl status commandmate
```

On a failure that starting again does not fix (it cannot use its database, a setting is wrong, and so on), the server ends with exit code 78 without opening its port ([how to read the log](./user-guide/troubleshooting.md#server-ends-because-it-cannot-use-its-database)). The settings meant to keep it from being restarted over and over in that case are `RestartPreventExitStatus=78` under `[Service]` for systemd, and `--stop-exit-codes 78` on `pm2 start` (before the `--`) for PM2. Both have not been tested with CommandMate on a real machine. A certificate file (`CM_HTTPS_CERT`, `CM_HTTPS_KEY`) that is missing, unreadable or too large ends the server with exit code 2, which these settings do not stop.

The server also ends with 78 without opening its port when it is started without authentication and a `commandmate remote` session left open points at the same port, or when a record of such a session cannot be read (Issue #5021). The server does not close the session. The same goes for an automatic start at boot (systemd, PM2): it does not open until the session is cleaned up. When it is started by a user who cannot read `.commandmate` under HOME, it refuses even if nothing was ever published. For what to do next, see [`commandmate remote`](./user-guide/cli-operations-guide.md#commandmate-remote).

## Security

### Reverse Proxy Authentication (Recommended)

When exposing externally with `CM_BIND=0.0.0.0`, set up reverse proxy authentication. See the [Security Guide](../security-guide.md) for details.

### Firewall Configuration

Open only the required ports:

```bash
# UFW (Ubuntu/Debian)
sudo ufw allow 3000/tcp

# firewalld (RHEL/CentOS)
sudo firewall-cmd --permanent --add-port=3000/tcp
sudo firewall-cmd --reload
```

### Reverse Proxy (Nginx)

Nginx configuration example:

```nginx
server {
    listen 80;
    server_name your-domain.com;

    location / {
        proxy_pass http://localhost:3000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection 'upgrade';
        proxy_set_header Host $host;
        proxy_cache_bypass $http_upgrade;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    }

    # WebSocket support
    location /ws {
        proxy_pass http://localhost:3000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "Upgrade";
        proxy_set_header Host $host;
    }
}
```

### HTTPS Configuration (Let's Encrypt)

```bash
sudo apt install certbot python3-certbot-nginx
sudo certbot --nginx -d your-domain.com
```

## Troubleshooting

### WebSocket Errors in Development Mode (Mobile Access)

When accessing from a mobile browser in development mode (`npm run dev`), you may see errors like:

```
⨯ uncaughtException: RangeError: Invalid WebSocket frame: invalid status code XXXXX
```

**Cause**: Next.js HMR (Hot Module Replacement) WebSocket receives an invalid close frame from the mobile browser.

**Solution**: Use **production mode** when accessing from mobile:

```bash
npm run build
npm start
```

> **Note**: This error does not affect server operation (no crash).
> In development mode, HMR is enabled, so this type of error log cannot be fully suppressed.

### Server Won't Stop with Ctrl+C

When WebSocket connections are active, graceful shutdown may take time.

**Solution**:
- First Ctrl+C initiates shutdown (completes within 3 seconds)
- Second Ctrl+C forces termination
- Or run this in the checkout the server was started from (the server of another checkout is not stopped; the script says where it runs and ends):

```bash
CM_PORT=3000 ./scripts/stop-server.sh
```

When `stop-server.sh` cannot be used, see "Port Already in Use" below.

> **Note**: When you look the PIDs up by hand, `-sTCP:LISTEN` narrows the lookup to the process listening on the port. Without it, every process that is merely connected to port 3000 (the browser showing CommandMate, via its network service, or another session's CLI) is included too, and stopping it cuts off every other browser tab as well.

### Port Already in Use

```bash
# Check port usage (listening processes only)
lsof -nP -iTCP:3000 -sTCP:LISTEN

# Stop it if it is this checkout's server (another checkout's is not stopped; the script says where it runs)
CM_PORT=3000 ./scripts/stop-server.sh
```

Only when `stop-server.sh` cannot be used, stop it by hand. This looks the PIDs up once, shows them (`p` lines) with their working directories (`n` lines), and stops those same PIDs when you answer `yes`. With nothing listening it does nothing. If one belongs to another checkout, do not answer `yes`: stop it from there, or use another port.

```bash
pids=$(lsof -nP -iTCP:3000 -sTCP:LISTEN -t | paste -sd, -)
if [ -n "$pids" ]; then
  lsof -a -d cwd -p "$pids" -Fpn
  printf 'Type yes if all of them are your server: '
  read -r answer
  if [ "$answer" = yes ]; then kill -9 $(echo "$pids" | tr ',' ' '); fi
fi
```

### Database Errors

Before you reset it, look for the reason in the server log first ([Server ends because it cannot use its database?](./user-guide/troubleshooting.md#server-ends-because-it-cannot-use-its-database)).

```bash
# Reset the database
npm run db:reset
```

### Checking Logs

```bash
# When using PM2
pm2 logs commandmate

# When using Systemd
sudo journalctl -u commandmate -f
```

### Permission Errors

```bash
# Set data directory permissions
chmod 755 data
chmod 644 data/db.sqlite
```

## Update Procedure

**If you upgrade from v0.65.0 or earlier and have ever used `commandmate remote`, do not use any of the ways below (`commandmate update`, manual, or git clone). Follow the steps in [Caveats](./user-guide/cli-setup-guide.md#caveats) instead.**

### npm Global Install

`commandmate update` stops the server, updates the package, restarts it, and verifies that it responds.

```bash
# Check for updates (changes nothing)
commandmate update --check

# Update (with a confirmation prompt)
commandmate update

# --yes is required in non-interactive environments (CI, scripts)
commandmate update --yes
```

**Caveats**:

- After the restart the server uses only the settings in `.env`. If you started it with `--auth`, `--cert`, `--key`, `--allowed-ips`, `--trust-proxy`, `--port` and so on, start it again manually after the update (`--auth` generates a new token on every start).
- Worktree servers (`--issue`) are not stopped automatically. Stop them **before** updating with `commandmate stop --issue <number>`. The command warns when it detects running worktree servers.
- On a permission error (EACCES), do not re-run with `sudo`; fix the npm global directory permissions as described in the [CLI setup guide](./user-guide/cli-setup-guide.md#permission-error-eacces).
- Exit codes: `0` updated/skipped, `2` non-interactive without `--yes`, `3` post-restart verification failed, `4` stop failed (nothing changed), `5` update failed.

#### Manual Update (fallback)

If you cannot use `commandmate update`:

```bash
# Stop server
commandmate stop

# Upgrade to latest version
npm install -g commandmate@latest

# Restart server
commandmate start --daemon
```

### Development Environment (git clone)

This is not a global install, so `commandmate update` prints the manual steps and exits without updating anything.

```bash
# Get latest code
git pull origin main

# Update dependencies
npm install

# Stop the server, before the build (PM2 or Systemd, whichever you use)
pm2 stop commandmate
sudo systemctl stop commandmate

# Build (Next.js + CLI + server)
npm run build:all

# Start it again (PM2 or Systemd, whichever you use)
pm2 start commandmate
sudo systemctl start commandmate
```

**The server is down while it builds.** Building while it runs would replace the `.next` it is serving and break the screens that are open, hence this order.

#### Builds are refused in a checkout where production is running (Issue #4572)

While a production server (`node dist/server/server.js`) runs from the same directory, `npm run build`, `npx next build` and `./scripts/build-and-start.sh` end with the reason and its PID. The server, DB, logs, `.next` and `dist/` stay unchanged. `next lint` and `next typegen` read the same config, so they are refused too. `npm run build:cli` and `npm run build:server` on their own are not covered (they do not write `.next`).

- The fix is to stop the server first, as in the steps above. For a build that is only a check, use another worktree
- To go on knowingly, put every PID from the error in front of that one command: `CM_BUILD_OVER_LIVE_PID=<PID>[,<PID>…] npm run build`. It has no effect if it differs at all from the servers running now. If the error shows `unverified` in place of a PID, use that word as the value. Do not `export` it (later builds would also go through while the same server runs)
- `could not be ruled out` means it could not be determined whether production is running. It appears in a sandbox where `ps` is unavailable, or when another user's CommandMate runs on the same machine (its working directory cannot be read)
- Some servers are not found: `NODE_ENV=production npx tsx server.ts` run directly, PM2's cluster mode, a server outside the container that builds, and a server started while the build is under way
- `npm run dev` is not refused (it uses `.next-dev`), but it still shares the DB and port in `.env` with production

> **Note**: `npm run build` only builds Next.js. Both PM2 and Systemd run `npm start` (= `node dist/server/server.js`), so use `npm run build:all` to also rebuild the server (`dist/server`) and the CLI (`dist/cli`).

## Backup

Regular backups are recommended:

```bash
# Database backup
cp data/db.sqlite data/db.sqlite.backup.$(date +%Y%m%d)

# Environment variable backup
cp .env .env.backup
```

## Monitoring

### Health Check

```bash
curl http://localhost:3000/
```

### PM2 Monitoring

```bash
pm2 monit
```

## Support

If you encounter issues:

1. [GitHub Issues](https://github.com/kewton/CommandMate/issues)
2. Check log files
3. Verify environment variables

---

**Note**: When exposing to external networks in production, always configure reverse proxy authentication and HTTPS. See the [Security Guide](../security-guide.md) for details.
