[日本語版](../../user-guide/troubleshooting.md)

# Troubleshooting & FAQ

Moved here from the README (Issue #3061). For installation errors (`command not found`, `EACCES`,
port and dependency checks) see the [CLI Setup Guide](./cli-setup-guide.md#troubleshooting); for
the exit codes and failures of the agent-facing commands see the
[CLI Operations Guide](./cli-operations-guide.md#troubleshooting).

---

## Claude CLI not found / path changed?

If you switch between npm and standalone versions of Claude CLI, the path may change. CommandMate auto-detects the new path on the next session start. To set a custom path, add `CLAUDE_PATH=/path/to/claude` to `.env`.

## Port conflict?

```bash
commandmate start -p 3001
```

## Session stuck or not responding?

Look at the session with CommandMate's own commands — they resolve the tmux session name for you:

```bash
# What every worktree's agent is doing, and the tmux session it runs in
commandmate ls
commandmate ls --json | jq -r '.[] | "\(.id)\t\(.tmuxSession)"'

# Read the transcript WITHOUT attaching
commandmate capture <worktree-id> --pane --tail 80
commandmate capture <worktree-id> --pane --follow    # follow a reply as it is generated

# Attach this terminal (detach with Ctrl+b then d)
commandmate attach <worktree-id>
commandmate attach <worktree-id> --live              # re-lay out to your terminal (claude only)
```

**Why a bare `tmux attach` looks empty.** A CommandMate session is pinned to a 200x1000 canvas so
`capture-pane` keeps enough history for status detection. Alternate-screen agents (claude / opencode /
copilot) draw their transcript at the top of that canvas and their composer at the bottom, and tmux
follows the cursor — so a normal-sized terminal sees the composer, blank rows, and not one line of the
conversation. Nothing is broken. Read it with `capture --pane` above, with `prefix + g` while
attached, or hand the window to your terminal with `attach --live`.

From tmux itself, without attaching at all:

```bash
tmux ls -F '#{session_name} #{@cm_status} #{@cm_tool}/#{@cm_instance}'

# Kill a broken session (`=name:` is an exact match; quote it — zsh eats a bare `=`)
tmux kill-session -t '=mcbd-claude-feature-123:'
```

> **Note:** When attached, avoid typing directly into the session — this can interfere with CommandMate's session management. Use `Ctrl+b` then `d` to detach and operate through the CommandMate UI instead.

## Sessions fail when launching from within Claude Code?

Claude Code sets `CLAUDECODE=1` to prevent nesting. CommandMate removes this automatically, but if it persists, run: `tmux set-environment -g -u CLAUDECODE`

## The History opens with a codex / vibe-local startup-screen bubble?

Earlier versions saved codex's and vibe-local's startup screen (`>_ OpenAI Codex (v…)`, the vibe-local banner) as a reply row in History (stopped in Issue #3293). Rows that were already saved are not removed automatically. To remove them, run the following from a clone of the repository (after `npm install`). It uses the `sqlite3` command (preinstalled on macOS).

**Stop the server first.** The database runs in WAL mode, so part of what was written is in `cm.db-wal`. A `cp` of `cm.db` alone leaves that out: its count can differ from the real database, and restoring it can lose History. Back up and restore with SQLite's backup feature (`.backup`), which writes one self-contained, consistent file that includes the WAL's contents.

```bash
# 1. Stop the server
commandmate stop

# 2. Back up the database (global install: ~/.commandmate/data/cm.db,
#    or the value of CM_DB_PATH if you set one)
DB=~/.commandmate/data/cm.db
sqlite3 "$DB" ".backup '$DB.bak-3335'"

# 3. Try it on a copy: make a trial copy from the backup, and run the dry run and --apply on it
sqlite3 "$DB.bak-3335" ".backup '/tmp/cm-3335-try.db'"
node scripts/cleanup-startup-banner-rows.mjs --db /tmp/cm-3335-try.db
node scripts/cleanup-startup-banner-rows.mjs --db /tmp/cm-3335-try.db --apply

# 4. Dry run on the real database (the default). Opens it read-only and prints the
#    candidate count and ids only. Check they are the same as in step 3
node scripts/cleanup-startup-banner-rows.mjs --db "$DB"

# 5. --apply on the real database: deletes the candidates only
node scripts/cleanup-startup-banner-rows.mjs --db "$DB" --apply

# 6. Start the server
commandmate start --daemon
```

- A candidate is a codex / vibe-local `assistant` row that meets all of these: no `request_id` (the transcript writer sets one on every row it writes) / no echoed user message in it / nothing but startup-screen rows, no reply body / the shape of the path that saved it (colour escapes still in it, or a timestamp exactly 1 ms before the next message)
- Rows with the startup-screen text that do not meet those conditions are printed as "left", with the id and the reason (`keyed-row`, `holds-echo`, `has-body`, `no-path-match`), and never deleted. Look at them yourself if needed
- To undo, stop the server and restore the backup into the database: `sqlite3 "$DB" ".restore '$DB.bak-3335'"`

## Roll the database back to before a migration after an update?

When the database still has one or more migrations (schema updates) to apply at startup, CommandMate takes a copy of it **before the first migration** (Issue #3985). An older CommandMate cannot open a database at a newer schema version, so to roll back an update, restore this copy together with the older executable.

- **When it is taken:** only when there is a pending migration. Never for a database that is already at the latest version, or for a brand-new database (no tables yet)
- **Where:** `db-backups/` in the same directory as the database (global install: `~/.commandmate/data/db-backups/`; next to `CM_DB_PATH` if you set one). The directory is 0700, the files are 0600
- **Name:** `<database file name>.v<from>-to-v<target>.<UTC time>.<short id>.sqlite` (e.g. `cm.db.v61-to-v62.20261029T010203456Z.1a2b3c4d.sqlite`). A file still being written ends in `.partial` and never counts as a completed copy
- **Generations:** up to 3 completed copies are kept. Older ones are deleted only after the new copy has been verified. The original restore point (the newest copy whose source version is the "last completed version", whatever its target) is never deleted and takes one of the 3 slots. The last completed version is recorded in `db-backups/<database file name>.last-complete-version` (0600) whenever every migration succeeds. When nothing is recorded (the first copy, or a `db-backups/` made by an older version), the copy with the oldest source version (the newest of those on a tie) is kept as the original restore point. When the recorded version is newer than the database's current version (after restoring an older copy by hand), the record is ignored, the same rule applies, and one line is logged. So if a migration fails partway (e.g. v59 → v60 succeeds, v61 fails) and every restart — or another version aiming at, say, v62 — takes a new copy from v60, the v59 copy, the one the last working CommandMate can open, is not pushed out. Once a migration run completes, the record moves forward and older copies are pruned as usual from the next update on. Failing to write the record never stops startup (it is logged, and the next run follows the no-record rule)
- **Contents:** a single-point-in-time copy made with SQLite's `VACUUM INTO`, including committed updates still in the WAL. After writing it, CommandMate checks `integrity_check` and the schema version
- **On failure:** if the copy cannot be made or verified, no migration runs, and the server ends without opening its port. The server log shows `Could not back up the database before migrating it` with the reason, so fix the cause and start it again (how to read the log: [the section below](#server-ends-because-it-cannot-use-its-database)). Only when the copy **could not be written** (disk space, permissions) does `Next step` in the log also offer `CM_DB_SKIP_MIGRATION_BACKUP=1`, which starts without the copy (the default is to take it; without it there is no copy to go back to). Do not skip the copy when it failed its check, when the database is damaged, or when another process is using the database

**Restoring loses every update made after the copy was taken (conversation history, settings changes, and so on).** To restore:

```bash
# 1. Stop all servers that run from the same install or use this database (including --issue servers)
commandmate stop

# 2. Pick the copy to restore (global install: ~/.commandmate/data/cm.db,
#    or the value of CM_DB_PATH if you set one)
#    The database of an --issue <N> server is cm-<N>.db, in the same directory as cm.db in its default place
#    Choose a copy whose name starts with the file name of $DB and whose v<from> is no newer than what the CommandMate you go back to can open
DB=~/.commandmate/data/cm.db
ls -l "$(dirname "$DB")/db-backups/"

# 3. Save the current database with the backup feature of SQLite. It includes committed updates still in the WAL
sqlite3 "$DB" ".backup '$DB.before-restore'"

# 4. Put the copy in its place and delete -wal and -shm
cp "$(dirname "$DB")/db-backups/cm.db.v61-to-v62.<time>.<id>.sqlite" "$DB"
chmod 600 "$DB"
rm -f "$DB-wal" "$DB-shm"

# 5. Go back to the CommandMate version that matches the copy, then start it
commandmate start --daemon
```

- Restoring with `-wal` / `-shm` left in place lays another database's WAL over the copy, which can corrupt it or mix in updates. Always delete them
- Saving the current database with `mv` or `cp` takes the main file only, and leaves out committed updates still in `-wal` (e.g. after a crash). Save it with `.backup` as in step 3
- The copy is a self-contained, consistent file, so `cp` is enough to restore it (with the server stopped)
- After restoring, the "last completed version" record in `db-backups/` is newer than the database; it is ignored at startup (no need to delete it) and overwritten the next time every migration succeeds

## Server ends because it cannot use its database?

Before it opens its port, the server opens the database and applies any pending migrations. When it cannot, it ends without opening the port. No screen appears at all, so look for the reason in the server log. The [table in the CLI Setup Guide](./cli-setup-guide.md#going-back-to-an-earlier-version-database-version-75) says where the log is; for PM2 and systemd, see the [Deployment Guide](../DEPLOYMENT.md#checking-logs). When `scripts/build-and-start.sh` or `scripts/setup.sh` stops before the build because of the database, the same block is printed in the terminal (it is not kept in the log).

The log ends with a block that starts with this line:

```
CommandMate cannot use its database, so it stopped before opening the port.
```

- `Reason:` — why it stopped. A reason of several lines, or one too long for this line, is also printed before the block (up to its first 8,000 characters)
- `Database:` — the database it tried to use. It says `not resolved` when a wrong setting kept the location from being decided
- `Next step:` — what to do next
- `No migration was applied.` or `The database is now at schema v<version>.` — whether migrations moved the database forward. Not shown when the schema version could not be read
- `Exit code:` — the server's exit code

| Exit code | Meaning | What to do |
|---|---|---|
| `78` | A failure that starting again does not fix: a wrong setting, a damaged database, a database of a newer version, missing permissions or disk space, a failed migration, and so on (a certificate file that is missing, unreadable or too large is `2`) | Read `Reason:` and `Next step:`, fix the cause, then start it again. If a line starts with `Refusing to start` or contains `could not check for an open remote session`, see [commandmate remote](./cli-operations-guide.md#commandmate-remote) in the CLI operations guide |
| `1` | Another process is using the port or the database | Stop the server or tool that uses it, then start again. It may work once the port or database is free |

- While another process is using the database, the server waits a second after each failed try and opens it again. A try may itself wait several seconds, so the tries are more than a second apart. Once 60 seconds have passed since the first failure, it makes no new try and ends
- When it finds the port already in use, it ends before opening the database. The block above is not printed, only `Port <port> is already in use`. This includes another process that has the same port open on another address (`0.0.0.0`, `::`). Stop that process or change `CM_PORT`
- Exit code `1` with `The startup stopped before opening the port, on an unexpected error:` is an unexpected failure. Read what follows that line
- `commandmate start --daemon` and the other ways to start return exit codes of their own, not this one ([Startup Outcomes](./cli-setup-guide.md#startup-outcomes-issue-5002))

### When it says the file is damaged or is not a database

Follow these steps when `Next step:` says `The file is damaged or is not a CommandMate database.`

1. **First check that the location in `Database:` is your database.** If it is another file, correct `CM_DB_PATH` and start again. Overwrite nothing at that location, and do not go on to the steps below
2. Stop all servers that use this database (including `--issue` servers), then move **every one that exists** of the main file, `-wal` and `-shm` to another folder and keep them. Step 3 of the section above (`.backup`) can fail on a damaged database, so in this case only, save it by moving
3. Check that none of the three (the main file, `-wal` and `-shm`) is left in its original place. **If even one is left, do not go on.** If none is, put a copy from `db-backups/`, or your own backup, in the database's place with `cp -n` (which does not overwrite an existing file). Of the copies whose name starts with the file name of your database, pick the one with the newest time
4. Check with `ls -l` that the copy is in place. **If it is not, do not start the server** (it would create a new, empty database). If it is, start the CommandMate version you have now. It applies the migrations that are needed when it starts

**Updates made after the copy was taken (conversation history, settings changes, and so on) do not come back.**

Paste the commands one block at a time, in order, in the same terminal. In `DB=`, write the location shown after `Database:` in the log.

```bash
# 2. Stop, then move everything that exists to another folder
commandmate stop
DB=~/.commandmate/data/cm.db
KEEP="$(dirname "$DB")/damaged-$(date +%Y%m%d-%H%M%S)"
mkdir -m 700 "$KEEP"
for f in "$DB" "$DB-wal" "$DB-shm"; do
  if [ -e "$f" ]; then mv "$f" "$KEEP/"; fi
done

# 3. Check that nothing is left in the original place, and list the copies
ls -l "$DB" "$DB-wal" "$DB-shm"
ls -l "$(dirname "$DB")/db-backups/"
```

Go on when the first `ls` says `No such file or directory` for all three. If even one file is listed, do not go on. In the `cp` below, change the name of the copy to the one you picked from the list before you paste it.

```bash
# 3. Put the copy you picked where the database was, and check that it is there
cp -n "$(dirname "$DB")/db-backups/cm.db.v61-to-v62.<time>.<id>.sqlite" "$DB"
chmod 600 "$DB"
ls -l "$DB"
```

If the last `ls` lists the database file, start the server. If it says `No such file or directory`, do not start it. Correct the name of the copy and put it in place again.

```bash
# 4. Start the version you have now
commandmate start --daemon
```

## The screen stays on "Updating to the latest version" / breaks when you move between screens?

This screen appears when part of the page (a chunk) could not be loaded. The page reloads once by itself; if it recurs within 30 seconds
it stops reloading and leaves the message on the screen (`CHUNK_RELOAD_GUARD_MS` in `src/lib/error/chunk-reload.ts`).
There is more than one possible cause. When the device is known to be offline, the "You're offline" screen appears instead and retries once the
connection is back (`src/app/error.tsx`). But `navigator.onLine` being true does not prove the network works (a Wi-Fi that needs sign-in, a route
that does not reach the server), so even when "Updating to the latest version" appears, first rule out **the connection**: check whether other pages
or the server's URL open from the same device, and whether the server is running.

When the connection is fine, one candidate cause is that the build the running server loaded at start-up and the `.next` on disk disagree (not a code defect).
It also shows up as a home page that renders while moving to another screen gives `Application error`, or as only the
not-yet-opened APIs returning 500. The PWA service worker serves `/_next/static/` from its cache first, so devices can look broken in different ways.

Main causes of a build mismatch and fixes:

| Cause | Fix |
|---|---|
| `npm run build` was run in the running server's working directory, in an earlier version's checkout or with `CM_BUILD_OVER_LIVE_PID` (including a check that runs lint, tsc, test and build together) | Restart the server (no build needed). Run checks in another worktree. In the current version, builds are refused while production is running |
| `npm run dev` was run in the same directory in an earlier version's checkout (`next dev` wipes `.next` and rebuilds it for development; `/_next/static/*` returns 400) | Stopping dev does not fix it. **Build** and restart. In the current version, dev uses `.next-dev` and does not touch the production `.next` |
| The server's version was swapped while an old tab stayed open | Hard reload (Cmd+Shift+R on macOS) |

dev does not regenerate `.next/types`, so when `tsc` fails on stale types after you remove a route, regenerate them with `npm run build` (do not build in a checkout where production is running).

When a build is refused with `ERROR: This checkout is in use by a running production server` or `could not be ruled out`, stop the server and then build. `next lint` and `next typegen` are refused too. The [Deployment Guide](../DEPLOYMENT.md#development-environment-git-clone) explains the reasons and how to go on knowingly.

- On a shared machine where another user's production server is running, its working directory cannot be read, so every build is refused with `could not be ruled out`. If you know that it is not from your checkout, go on with `CM_BUILD_OVER_LIVE_PID` as the guide above describes
- Limit: two starts from the same checkout at the same time are not fully prevented. `build-and-start.sh` checks at the beginning and again right before `db:init`, and the build checks when it begins, but a production server that starts between the second check and the DB migration, or once the build is under way, is not found. A refusal partway through never stops a running server, but the logs may already be rotated or the DB updated
- When two `--daemon` starts run at the same time, the earlier one may remove the later one's `logs/server.pid` (the server keeps running). Without `server.pid`, `CM_PORT=<port> ./scripts/stop-server.sh` still finds the process listening on that port and stops it. First confirm what it is with `lsof -nP -iTCP:<port> -sTCP:LISTEN`
- In a copy that lacks `scripts/check-live-checkout.sh`, both checks of `build-and-start.sh` are skipped. Only the build's own check (`next.config.js`) remains, and the logs are rotated and the DB updated before it refuses

How to confirm:

- Compare the server's start time (`ps -o lstart= -p <pid>`) with the modification time of `.next/BUILD_ID`. If the build is newer, the builds disagree
- Check that every static file the served HTML references exists on disk:
  match each path from `curl -s localhost:3000/ | grep -oE '/_next/static/[^"]+\.(js|css)'` against `.next/static/`. One missing file confirms it
- **Do not take a route returning 200 as proof of health.** The HTML can render while one CSS file or chunk it references is missing
- Even if you believe you restarted, confirm it with the uptime from `ps -o etime= -p <pid>` (when the stop fails, the run can end without building or starting anything)
- When something "does not show" on screen, try a hard reload before digging into the DB or the API. If opening `/api/worktrees` or similar directly returns the right values, the cause is the page in the browser

## FAQ

**Q: How do I use CommandMate from my phone?**
A: Run `commandmate remote`. One command starts the server with authentication enabled, opens a tunnel, and prints a QR code in your terminal — scan it with your phone's camera and you are signed in. The pairing code inside that QR works **once** and expires after 10 minutes by default.

```bash
commandmate remote          # start + publish + pair (QR)
commandmate remote status   # provider, URL, expiry, pairing state
commandmate remote stop     # close the outside door (the server keeps running)
```

It needs [`tailscale`](https://tailscale.com/) or [`cloudflared`](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/) installed. Because a Cloudflare Quick Tunnel puts a `https://<random>.trycloudflare.com` address on the public internet, `commandmate remote` warns you and asks before creating it; in a non-interactive shell it refuses instead of assuming yes, so pass `--yes` when you mean it. If no provider is usable it stops with a dependency error rather than falling back to something more exposed. Your `CM_BIND` setting is left alone — the server stays bound to `127.0.0.1`, and `remote` only adds a door in front of it. Details: [Web App Guide → Mobile Access](./webapp-guide.md#mobile-access).

**If you would rather not install a provider tool**, you can stay inside your LAN: run `commandmate init` and enable external access — this sets `CM_BIND=0.0.0.0` — then open `http://<your-PC-IP>:3000` from a phone on the same Wi-Fi. **Be aware of what that does: it serves CommandMate with no authentication and no encryption.** Anyone on that network can open the URL and drive your repositories, terminals and agents without being asked for anything. Use it only on a network you trust, never on shared or guest Wi-Fi, and set `CM_BIND` back to `127.0.0.1` when you are done.

**Q: Can I access it from outside my home network?**
A: Yes — `commandmate remote` (above) is the built-in way: with Tailscale the server is reachable from your own devices on your tailnet, with a Cloudflare Quick Tunnel from anywhere on the internet, and CommandMate answers either with token authentication on. A Cloudflare URL is public, so treat the pairing code, not the URL, as the thing that keeps other people out.

If you would rather run the tunnel yourself, any of these work:

- [Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/) — free, requires Cloudflare account
- [ngrok](https://ngrok.com/) — free tier available, easy setup
- [Pinggy](https://pinggy.io/) — no sign-up required, simple SSH-based tunnel

Alternatively, a VPN or an authenticated reverse proxy (Basic Auth, OIDC, etc.) also works. **Do not** expose the server directly to the internet without authentication. See the [Security Guide](../security-guide.md) for details.

**Q: Does it work on iPhone / Android?**
A: Yes. CommandMate's Web UI is responsive and works on any modern mobile browser (Safari, Chrome, etc.). No app install required. The minimum browser versions are in the [Web App Guide](./webapp-guide.md#3-supported-browsers).

**Q: Is tmux required?**
A: CommandMate uses tmux internally to manage CLI sessions. You don't need to operate tmux directly — CommandMate handles it for you.

**Q: What about Claude Code's permissions?**
A: Claude Code's own permission settings apply as-is. CommandMate does not expand permissions. See [Trust & Safety](../TRUST_AND_SAFETY.md) for details.

**Q: Can multiple people use it?**
A: Currently designed for individual use. Simultaneous multi-user access is not supported.
