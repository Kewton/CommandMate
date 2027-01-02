[日本語版](../../user-guide/cli-operations-guide.md)

# CLI Operations Guide

Guide for operating agent sessions from the CommandMate CLI.
These commands enable coding agents (Claude Code, Codex, etc.) to orchestrate other agents in parallel.

---

## Prerequisites

- CommandMate server must be running (`commandmate start --daemon`)
- Target worktrees must be registered (visible in the browser UI sidebar)

### Server Port

The target is resolved in this order (Issue #1743):

1. `CM_PORT` exported in the shell (e.g. `CM_PORT=3011 commandmate ls`)
2. `CM_PORT` in `~/.commandmate/.env`
3. The default, `3000`

```bash
# 1. Name the target for this one invocation (wins over .env)
CM_PORT=3011 commandmate ls

# 2. With no CM_PORT in the shell, the .env value is used
#    (the same port `commandmate status` reports)
commandmate ls
```

Host and protocol come from the same configuration: a `CM_BIND` of `0.0.0.0` is dialled as `127.0.0.1`, and HTTPS is used only when **both** `CM_HTTPS_CERT` and `CM_HTTPS_KEY` are set.

> **Note**: `commandmate status` reports where the server actually runs, so there `.env` takes precedence over exported variables — that is the order the server process itself is started with. Resolving a client connection answers a different question ("where should this invocation dial?"), so the shell wins, as above.

### Authentication

If the server was started with `--auth`, set the `CM_AUTH_TOKEN` environment variable:

```bash
CM_AUTH_TOKEN=your-token commandmate ls
```

### Running from Development Environment

No global install required:

```bash
npm run build:cli
node bin/commandmate.js ls
```

---

## Command Reference

| Command | Purpose |
|---------|---------|
| [`commandmate ls`](#commandmate-ls) | List worktrees with status |
| [`commandmate sync`](#commandmate-sync) | Make the server rescan its worktrees (the GUI sync button) |
| [`commandmate send`](#commandmate-send) | Send a message to an agent |
| [`commandmate wait`](#commandmate-wait) | Wait for agent completion |
| [`commandmate whoami`](#commandmate-whoami) | Show which worktree and instance this session is |
| [`commandmate peers`](#commandmate-peers) | List the other sessions in this repository, each with a ready-to-run `ask` line |
| [`commandmate ask`](#commandmate-ask) | Ask another session and get its reply (`--async` does not wait) |
| [`commandmate relays`](#commandmate-relays) | List and withdraw the waits `--async` / `--reply-to` create; settle held deliveries |
| [`commandmate prompt`](#commandmate-prompt) | Observe the screen an agent is stopped on (kind, options, observation token) |
| [`commandmate respond`](#commandmate-respond) | Respond to a prompt |
| [`commandmate verify`](#commandmate-verify) | Run the verification gates (`.commandmate/verify.yaml`) and read the run history |
| [`commandmate task`](#commandmate-task) | List and inspect execution contracts (`.commandmate/tasks/*.yaml`) |
| [`commandmate capture`](#commandmate-capture) | Get terminal output |
| [`commandmate reply`](#commandmate-reply) | Get a session's latest reply (from its transcript) |
| [`commandmate attach`](#commandmate-attach) | Attach this terminal to an agent's tmux session |
| [`commandmate auto-yes`](#commandmate-auto-yes) | Control auto-yes |
| [`commandmate instances`](#commandmate-instances) | List, add, remove, and rename agent instances (the roster) |
| [`commandmate roles`](#commandmate-roles) | Define roles and set the defaults per tool and repository |
| [`commandmate mem`](#commandmate-mem) | Read and write the items that carry work across sessions (now, waiting, decisions, …); the mode is read-only |
| [`commandmate handoff`](#commandmate-handoff) | The hand-off before a session ends: the agent proposes its mem updates (a person confirms on the screen) |
| [`commandmate brief`](#commandmate-brief) | The summary a restart reads (derived state and mem items) within a UTF-8 byte budget |
| [`commandmate report`](#commandmate-report) | Generate, show, and list daily reports; aggregate Eval metrics |
| [`commandmate skill`](#commandmate-skill) | Browse the Skill catalog; plan, install, update, uninstall, and inspect Skills |
| [`commandmate update`](#commandmate-update) | Update CommandMate itself (stop, update, restart) |
| [`commandmate remote`](#commandmate-remote) | Use CommandMate from your phone (publish over a provider tunnel and pair with a QR code) |

---

## commandmate ls

List worktrees with their status.

```bash
commandmate ls                          # Table format
commandmate ls --json                   # JSON (for agents)
commandmate ls --quiet                  # IDs only (one per line)
commandmate ls --branch feature/        # Filter by branch prefix
commandmate ls --id anvil-             # Filter by worktree id prefix
```

> **`--json` carries `tmuxSession`** (Issue #2317): the tmux session name of the worktree's **default
> agent's primary instance** — the session `commandmate attach <id>` opens. It is derived CLI-side
> from `id` and `cliToolId`, and is `null` for a row with no default agent or one naming an agent this
> CLI does not know. For the per-instance list, use `commandmate instances <id>` (`TMUX_SESSION`).
>
> ```bash
> commandmate ls --json | jq -r '.[] | "\(.id)\t\(.tmuxSession)"'
> ```

> **About `--id`**: A worktree ID is a slug derived from the **worktree directory name** (e.g. `commandmate-issue-1644`, Issue #1621; a `-<8-hex-path-hash>` suffix is added only when several repositories hold a directory of the same name). `--id` front-matches on that ID. `--branch` and `--id` are applied independently; specifying both applies both (AND). When the same branch name (e.g. `develop`) exists across multiple repositories, an ID prefix such as `--id anvil-` narrows the result to a single repository's worktree. The front-match is case-sensitive and does not guarantee uniqueness (`--id anvil-develop` may also match `anvil-develop-2`). To pin down exactly one worktree, pipe `--quiet` output through `grep -x` or pass a prefix that is already unique.

### Output Example

```
ID                     NAME                  STATUS   REASON                          DEFAULT  AUTO_YES
---------------------  --------------------  -------  ------------------------------  -------  ---------------
localllm-test          main                  ready    input_prompt                    claude   42:10
commandmate            develop               running  thinking_indicator              claude   1:05:33
commandmate-issue-518  feature/518-worktree  running  no_recent_output (no evidence)  claude   off
commandmate-issue-600  feature/600-sessions  waiting  prompt_detected                 claude   off
commandmate-issue-644  feature/644-repos     waiting  -                               claude   03:12 (codex-2)
commandmate-main       main                  idle     -                               claude   off
```

> IDs derive from the **worktree directory name** (Issues #1621 / #1645). The directory names
> `/worktree-setup` creates already contain the Issue number, so an ID is shorter and easier to read
> than the old form (`<repo>-<branch>`). The NAME column is the branch, refreshed on every checkout.

### STATUS Column

| Status | Meaning |
|--------|---------|
| `idle` | Session not started |
| `ready` | Session running, waiting for input (task completed) |
| `running` | Agent executing a task |
| `waiting` | Confirmation prompt active (Yes/No, etc.) |

### REASON Column (Issue #1926)

The **evidence** behind the STATUS beside it. The same `ready` can mean "the agent came back to its
composer" (`input_prompt`) or "the frame could not be classified and the output stopped"
(`no_recent_output (no evidence)`) — two different things that STATUS alone cannot tell apart.

| Value | Meaning |
|---|---|
| `input_prompt` | A composer (input prompt) was detected |
| `thinking_indicator` | A thinking indicator was detected |
| `prompt_detected` | A confirmation prompt was parsed |
| `<reason> (no evidence)` | **No positive evidence** (`statusEvidence: 'none'`). The STATUS beside it is a fallback rather than a reading. There are three cases. (1) The frame could not be classified (reason `no_recent_output` / `unknown_frame` / `default`; STATUS is normally `ready`, and `running` while codex's hooks say its turn is still open). (2) tmux did not answer, so the screen could not be read (reason and STATUS as in (1); Issue #5027). (3) The frame was classified, with no positive proof (for example an idle composer no tool-specific rule vouches for, `input_prompt`) |
| `-` | The server gives no reason: it predates #1926, the session is not running, its screen could not be captured, or the tool has two or more instances and the aggregate dropped the reason |

> A `(no evidence)` row does not prove "finished". Check the raw pane with
> `commandmate capture <id> --pane`. `commandmate wait` returns exit 10 (`type: 'unclassified'`) when (1)
> holds for 60 seconds, and exit 99 when (2) stays unreadable past 60 seconds. (3) is a classified frame, so it
> leads to neither.

`--json` passes **the server's row through verbatim**: the reason and the evidence live under
`sessionStatusByCli.<tool>` and are not lifted to the top level, so the payload matches
`GET /api/worktrees`.

```bash
commandmate ls --json \
  | jq -r '.[] | "\(.id)\t\(.sessionStatusByCli.claude.sessionStatusReason // "-")\t\(.sessionStatusByCli.claude.statusEvidence // "-")"'
```

| Field | Meaning |
|---|---|
| `sessionStatusByCli.<tool>.statusEvidence` | `'positive'` (something confirmed it) / `'none'` (no positive proof, including when the screen could not be read) |
| `sessionStatusByCli.<tool>.sessionStatusReason` | The scraper's reason code. Whether the pane is working (`isProcessing`) also folds in the agent's own hooks (`Stop` and the rest) by the rules `capture --json` applies, so right after a `Stop` it can read `isProcessing: false` while the working row is still on screen and this reason still says `thinking_indicator` (Issue #3377) |
| `sessionStatusByCli.<tool>.lastKnownStatus` / `lastKnownStatusAt` | The last **positively confirmed** status and when. Held in server memory (TTL 30 minutes, cleared on restart, dropped when the session stops) |
| `sessionStatusByCli.<tool>.heldSince` | When the status was confirmed (epoch ms), for one carried over while tmux does not answer. Normally absent. Each instance has its own in `sessionStatusByInstance.<instanceId>.heldSince`. The table shows the oldest one among the sessions that are not `idle`, in the [HELD_SINCE column](#held_since-column-issue-5036) (Issue #5027) |

### AUTO_YES Column (Issue #2575)

How much Auto-Yes is left on the instance that will lose it **first**, among the instances that
explain this row's STATUS. A `waiting` row reading `off` is **a confirmation prompt nobody is going
to answer** — it waits for a human. Reading that off this one column, with no push notification
configured and no subscription, is what the column exists for.

| Value | Meaning |
|---|---|
| `42:10` | Time left (`MM:SS` under an hour) |
| `1:05:33` | Time left (`H:MM:SS` from an hour up) |
| `off` | At least one of those instances is **not armed**, so a prompt on this row waits for a human |
| `off(restart)` | An `off` instance whose grant **a server restart released** (Issue #3730). A restart never turns a grant back on. It reads this way until the original grant's deadline, or until `--enable` / `--disable`. The reason is `autoYesStopReasonByInstance.<instanceId>: "server-restart"` in `--json` (a field of its own, beside the armed-only `autoYesByInstance`) |
| `blocked` | Armed, but the contract running on that instance sets `autoYes.mode: off`, so it **answers nothing** (Issue #3723). Like `off`, a prompt waits for a human. The reason is `autoYesByInstance.<instanceId>.blockedByContract: true` in `--json` |
| `unsupported` | Armed, but Auto-Yes **does not support** that instance's tool (gemini, vibe-local) and answers none of its confirmations (Issue #3823). No contract or setting changes it. Its time left is not counted, as with `blocked`. The reason is `autoYesByInstance.<instanceId>.notAnswering: "tool-not-supported"` in `--json` |
| `stopped` | Armed, but the server's settings (`CM_AUTOYES_DIALOG_GATE=<tool>=stop`) **stop** that instance's tool, so nothing is answered (Issue #3823). Its time left is not counted, as with `blocked`. Undone by changing the variable and restarting the server ([Stopping Automatic Answers](#stopping-automatic-answers-cm_autoyes_dialog_gate-issue-3823)). The reason is `autoYesByInstance.<instanceId>.notAnswering: "stopped-by-operator"` in `--json` |
| `not-answering` | Armed, but the server says Auto-Yes answers nothing there, for a reason **this CLI does not know** (Issue #3823). Its time left is not counted. The reason is `autoYesByInstance.<instanceId>.notAnswering` in `--json` |
| `on` | Armed with no expiry the server named (`expiresAt: null`; the current server does not produce this shape) |
| `-` | **Not known**: the server predates #2512 (no `autoYesByInstance`), or this row is not `idle` and no instance explains its STATUS |
| `03:12 (codex-2)` | The cell is about an instance other than the default agent's primary. The id in parentheses is an `--instance` value verbatim |

Which instances count is decided per STATUS: `waiting` takes the ones waiting, `running` the ones
processing, `ready` the ones running, and `idle` the ones that exited. Only a bare `idle` row that
nothing explains falls back to every armed instance.

> **Time left is not a promise that the prompt gets answered.** A contract (`--contract`) autoYes
> policy can withhold the answer, and a free-text prompt has no answer to give in the first place.
> What was withheld and why it stopped are in
> `commandmate capture <id> --json --instance <instanceId>` as `autoYes.lastSuppression` and
> `autoYes.stopReason`. `commandmate wait <id>` returns exit 10 for a prompt no agent will clear.

> **`off` wins because the cell is a minimum.** On a row where `claude` is unarmed and `codex` has
> ten minutes left, the cell reads `off`, not `10:00` — a countdown must not bury a prompt nobody
> will answer. The per-instance breakdown is still in `--json` under `autoYesByInstance`.

> **REASON and AUTO_YES can be about different sessions.** REASON is chosen per tool (preferring the
> worktree default), AUTO_YES per instance, so the two cells on one row need not agree. The instance
> id in parentheses is sometimes the only thing on the line that identifies the waiting session.

`--json` does **not** derive this column. It carries `sessionStatusByInstance` and
`autoYesByInstance` as the server sent them, which is where the per-instance breakdown is.

```bash
# Only the rows that are waiting with nobody to answer (columns are split on 2+ spaces)
commandmate ls | awk -F'  +' '$3 == "waiting" && $6 ~ /^off/'
```

> `$6`, not `$NF`: the parenthesis in `off (codex-2)` is joined by **a single space**, so `$NF`
> would pick up `(codex-2)` and silently skip exactly the multi-agent rows.

### HELD_SINCE Column (Issue #5036)

While tmux does not answer for a moment, the server keeps the last confirmed status for up to 60 seconds. HELD_SINCE is **when
that status was confirmed** (`HH:MM:SS` in the time zone of the machine that runs `ls`, with no date). A row with a time has a
session whose status was not just read. With several sessions, it is not necessarily the one STATUS comes from.

```
ID           NAME     STATUS   REASON              DEFAULT  AUTO_YES  HELD_SINCE
-----------  -------  -------  ------------------  -------  --------  ----------
commandmate  develop  running  thinking_indicator  claude   1:05:33   10:21:33
localllm     main     idle     -                   claude   off       -
```

- The column is printed after AUTO_YES, and **only while at least one row of the table has a time**. The usual table keeps its
  six columns. A row with no time reads `-`.
- With several sessions in one worktree it is the **oldest time** among those that are not `idle`. To see whose time it is,
  read `sessionStatusByInstance.<instanceId>.heldSince` (epoch ms) in `--json`. `commandmate peers` shows it too, for
  a session that is in the roster and in the same repository as the session that runs the command.
- A session has a time for up to 60 seconds after its last confirmation. If tmux still does not answer after that, the time goes,
  and the status of that session is what the server can still tell: `idle` when tmux does not list its sessions, `ready` when it
  cannot be asked whether the agent is there (the reason is `default (no evidence)`, or `-` with two or more instances of the same
  tool), and `running` or `ready` when only the screen cannot be read.
- **No time does not mean that the status was just read**, be it `-` or no column. It can also mean that 60 seconds have passed
  since the last confirmation, that nothing has been confirmed yet (right after the server starts, for example), or that the
  server is older than v0.66.0 and sends no time. The CLI cannot tell which.
- Sending and stopping do not go by this time. They ask tmux on the spot.

> **The number of columns changes with the moment, so a script should use `--json` or `--quiet`.** With this column there,
> columns 1 to 6 keep their order and where they begin, but reading the last column (`$NF`) reads another one for as long as a
> time is shown.

---

## commandmate sync

Make the server rescan its repositories and sync worktrees into the database (Issue #1680).
It calls the same endpoint as the worktree sync button in the GUI (`POST /api/repositories/sync`),
so a worktree created with `git worktree add` can be surfaced in `commandmate ls` from the CLI alone.

### Usage

```bash
commandmate sync                        # Rescan (prints the server's message)
commandmate sync --json                 # Print the sync result as JSON (the API response)
```

### Output Example

```
$ commandmate sync
Successfully synced 12 worktree(s) from 3 repository/repositories
```

`--json` prints the API response verbatim, including `worktreeCount` / `repositoryCount` /
`repositories` / `deletedCount` / `cleanupWarnings`.

### Errors

| Condition | Behavior |
|-----------|----------|
| Server not running | `Server is not running. Start it with: commandmate start` (exit 1) |
| No repositories configured | The server's 400 message (which points at `WORKTREE_REPOS` / `CM_ROOT_DIR`) is printed verbatim (exit 2) |

### Typical Flow

```bash
git worktree add ../myrepo-issue-123 -b feature/123-fix origin/develop
commandmate sync                        # Let the server discover the new worktree
commandmate ls --id myrepo-issue-123    # Visible immediately after the sync
commandmate send myrepo-issue-123 "Start working on this"
```

---

## commandmate send

Send a message to a worktree's agent (async). Starts the session automatically if not running.

```bash
commandmate send <worktree-id> "<message>"
commandmate send <worktree-id> "<message>" --instance codex
commandmate send <worktree-id> "<message>" --instance codex --role reviewer  # Save the role, and send only to a process running it (see commandmate roles)
commandmate send <worktree-id> "<message>" --agent codex --instance codex-3 --register --role reviewer  # Create the instance and its role first, then send
commandmate send <worktree-id> "<message>" --instance opencode --new-conversation  # OpenCode V1: start a stopped session on a new conversation, not the remembered one
commandmate send <worktree-id> "<message>" --no-brief    # no session brief on this send only (the boundary keeps it for the next)
commandmate send <worktree-id> "<message>" --with-brief  # attach the session brief to this send even with no boundary detected
commandmate send <worktree-id> "<message>" --auto-yes --duration 3h
commandmate send <worktree-id> "<message>" --auto-yes --auto-yes-answer-mode careful  # questions are yours
```

**Session brief (Issue #4274)**: on claude, codex and command-code, the first send after a conversation boundary (a new launch, a reset such as `/clear` or codex's `/new`, a resume to another conversation, a restart) carries the mem brief once, in front of the message — only when mem is `on` / `derived` for the branch and `injectOnStart` is enabled. Reconnecting to a running process is not a boundary. `--no-brief` skips it for that one send without changing any setting; `--with-brief` attaches it with no boundary. Giving both is exit 2 with nothing sent. When the brief and the message together would pass the length #2464 verified (48 KiB, 240 lines), the brief is left off and the message is never cut. The response's `brief` says what happened when one was attached or a flag was given. Other tools, relay delivery, Schedule, terminal commands and answers never carry it.

**What the brief holds, and when it is left off (Issue #4224)**: the brief is built as [`commandmate brief`](#commandmate-brief) builds it (C, #4223), and only the "it ended" notices that are in the text typed are acknowledged, when the delivery is `sent` (an `unknown` delivery is not an acknowledgement). When the worktree is deleted, made again or renamed after the send was accepted and before it is typed, the old request's brief is not put into the new worktree (`brief.reason` is `worktree_changed`; a send whose lifetimes could not be fixed at its entrance says `lifetime_unpinned`). After a process ended in a way nobody planned, the brief's data starts with the line 「終わる前の更新を確認できない（この instance の最終更新は N 時間前）」 ("the update before the end cannot be confirmed; this instance's last update was N hours ago") — on an `on` branch, only when an earlier conversation is on record, and never as a verdict. When that line does not fit the budget the brief is left off (`over_limit`) and the message is never cut. When a briefed send is read back from the transcript into the history, its row keeps the message alone and no row is added. A message whose first word starts with `/` (`/model`, `/plugin:cmd`, `/mcp__srv__prompt`, `/prompts:name`, …) or that starts with `!` is a command to the tool: it is never briefed and the boundary is kept for the next send. When the instance is deleted and made again after the send was accepted, the old request does not use the new instance's launch boundary (the next request does). Nor does it settle a boundary a gone process left mid-send. A send accepted after the instance was made again, while the new launch boundary is not open yet and the earlier instance's launch boundary is still the current one, clears that boundary without a brief (`incarnation_changed`). A send whose worktree lifetime could not be confirmed when it was accepted (`lifetime_unpinned`), or whose worktree was made again (`worktree_changed`), writes nothing on the ledger — clearing a boundary included.

`--auto-yes-answer-mode <m>` picks the answer mode `--auto-yes` arms with (`recommended` / `careful`;
see [Answer Modes](#answer-modes-recommended-and-careful-issue-3863)). Without `--auto-yes` it is
an error (exit 2). Omitted, a new grant is `recommended` and a grant that is on keeps its mode (Issue #3863).

### Naming the target: use `--instance` (Issue #1638)

`--instance` is the only target flag every command accepts. `--agent` is accepted
by `send` / `respond` / `capture` / `auto-yes` but **not by `wait`**, which fails
with `unknown option` (exit 1). That asymmetry is what bites: name the agent on
`send` and nothing on `wait`, and `wait` watches the worktree's **default** agent
— on a worktree cut for Codex it silently waits for Claude Code to finish.

```bash
commandmate send "$WT" "Implement this" --instance codex   # codex primary instance
commandmate wait "$WT" --instance codex                    # same flag, same target
```

An instance id is `<agent>` (the agent's primary instance, e.g. `codex`) or
`<agent>-<n>` (an additional session, e.g. `codex-2`). A registered instance
already carries its CLI tool, and an id that is itself a tool id resolves to
that tool's primary instance even when it is not registered — so `--instance`
alone is enough in both cases.

**`--agent` is not deprecated syntax; it is the supplement for instances the
roster does not know.** It cannot be dropped: `--register` has no other way to
say which CLI tool an unregistered id like `codex-3` should start. Passing an
`--agent` that contradicts a registered instance is an error (exit 2), not an
override.

```bash
# --agent is required here: codex-3 is not in the roster yet
commandmate send "$WT" "Quick check" --agent codex --instance codex-3 --register
```

### Options

| Option | Description | Default |
|--------|-------------|---------|
| `--instance <id>` | **Recommended way to name the target.** Instance id: `<agent>` or `<agent>-<n>` (e.g. `codex`, `claude-2`). Starts the session if it is not running | The agent's primary instance |
| `--agent <id>` | Ad-hoc CLI tool for an instance the roster does not know (claude, codex, gemini, vibe-local, opencode, copilot, antigravity, command-code, opencode-v2) | The roster value / worktree default |
| `--allow-extra-session` | Skip the refusal (exit 36) when starting a stopped session other than an open contract task's session ([Do not start a session other than a contract task session](#do-not-start-a-session-other-than-a-contract-task-session-issue-4863)) | - |
| `--register` | Register the `--instance` session into the roster | - |
| `--model <model>` | Model to use (copilot / antigravity / claude / opencode-v2 only). **copilot** switches inside the session. **antigravity, claude and opencode-v2 take it as a launch flag**: it applies only when this send starts the session, and a running session answers 400 (stop the session and resend to switch). A send after antigravity has exited in its session starts it again on the model it was launched with. For claude the value is an alias (`sonnet` / `opus` / `opus[1m]`) or a full id (`claude-sonnet-5`). For opencode-v2 it is `<providerID>/<modelID>#<variant>` (e.g. `opencode-go/deepseek-v4.1-flash#max`; the variant is required — [see the note](#opencode-v2s---model)). The target must be named (`--instance` or `--agent`) | The tool's default |
| `--auto-yes` | Enable auto-yes before sending. Applied after the message (a tool `--model` defers it for, or a grant already on with a role or pin), a failure is a warning and exit 0, because the message has gone out. Do not send it again: the warning's command enables it. A failure before the message is an error with nothing sent (Issue #4159) | - |
| `--duration <d>` | Auto-yes duration (`1h`-`24h`, whole hours; e.g. `1h` / `3h` / `8h`). Out of range exits 2 with or without `--auto-yes` | 1h |
| `--note "<text>"` | With `--reply-to`: what you wait for, kept in the sender's mem (your own session, `whoami`) as a `waiting` item (`close_when=relay:<id>`, `evidence=[relay:<id>]`; it closes when the relay ends). Only the note and the relay id are stored — not the other session, the time or the message. **The message is not changed.** Without `--reply-to` or a session identity: exit 2. When mem refuses it (mode not `on` 50, a check 2, the open limit 56, ...) **nothing is sent**: the contract's task is failed, the Auto-Yes grant this send armed and the relay are withdrawn, and send exits with mem's code. With `--auto-yes`, an Auto-Yes state that cannot be read first stops the send before arming (exit 99), and `--instance` is required (with `--agent` alone there is no instance to read the state for: exit 2, nothing done). A send known not to have gone in closes the item (Issue #4226) | - |
| `--stop-pattern <p>` | Auto-yes stop condition (regex) | - |

### Do not start a session other than a contract task session (Issue #4863)

When a worktree has an open contract task (status `running` / `waiting_input` / `verifying` / `failed` / `not_started`) with an env-clean baseline, `send` / `ask` refuses before starting a stopped session whose name is not that task's session. The server answers 409 `EXTRA_SESSION_REFUSED` (`sendOutcome: not_sent`) without starting or typing anything, and the CLI exits 36 (`ask --json` prints `{ worktreeId, instanceId, cliToolId, sent: false, refusal }` on stdout). Sends with `--contract`, `ask --headless`, sends with `--allow-extra-session`, and sends in a worktree with no open tasks work as before.

The first refusal line is `Error [EXTRA_SESSION_REFUSED]: <reason>`. The reason names the task id, status, start time, its session, the alternative target (`--agent <tool> --instance <id>`) and `--allow-extra-session`. To send to that task's session, resend with the `--agent <tool> --instance <id>` named in the reason. Pass `--allow-extra-session` only when you really need to start a different stopped session (it is ignored with `ask --headless`). Lines from stages that already completed (such as `Relay registered:`) appear before the refusal line. The relay is withdrawn and the `--note` item is closed. Auto-Yes is turned off only when this send is known to have turned it on; otherwise (for example a send with only `--auto-yes`) it stays on and stderr gives the command that turns it off.

A session started with `--allow-extra-session` that did not exist when the baseline was taken counts as an added session in an open task's env-clean, so that task's verification may fail.

Limits:

- A task left `running` after its work ends keeps refusing sends; the way out is `--allow-extra-session`
- A previous worker's session is also allowed while that task is open
- A task whose name cannot be made (unknown tool) or whose baseline file is missing (does not use env-clean, or was deleted after 30 days) is not a reason to refuse
- Before the start is registered, or for a claude pane that failed its health check, the session may be read as not running and refused; nothing is typed
- A different session that existed when the baseline was taken is refused when restarted after it stopped (env-clean does not count it as an addition); the way out is `--allow-extra-session`
- While a task is `pending` (until its contract body has been sent), starting is not refused; later verification may fail
- If a task is created during the start after the decision, the send cannot be refused; later verification may fail
- Sending to the session of an earlier open task or a `pending` task is allowed, but verification of the current task may fail (env-clean ignores only the session of the task it verifies)
- Starting from the web UI, an older CLI without the mark, or a script calling the API directly is not refused
- Scripts such as `/multi-stage-issue-review`, `/multi-stage-design-review` and `/cause-analysis` can exit 36 in a worktree with an open contract task (fixing the scripts is a separate Issue)

### Guard on sends to Antigravity (Issue #4437)

**Guard on sends to Antigravity (default)** — Until you declare how you use Antigravity, `send`, `ask` and `respond` (strict mode included) to an antigravity instance are refused before anything is typed (exit 33) when they come from inside a CommandMate session, a Schedule run, an AI agent, or a caller whose origin cannot be told (for example, no terminal). Relays with antigravity at either end (`send --reply-to`, `ask --async`) cannot be opened (exit 33, apart from the other relay refusals' exit 2). Sends from the web UI and commands a person types in a terminal work as before. A relay to an ad-hoc instance (`send --agent antigravity --instance <id not on the roster> --reply-to …`) is judged by the `--agent` tool and refused too, from a terminal as well (Issue #4496: it used to be judged by the worktree's default tool, so from a terminal the relay opened and the message was typed, exit 0; it is now exit 33, and an end whose tool cannot be determined is refused). An ad-hoc end is judged both by the `--agent` tool and by the worktree's default tool the delivery uses, so a relay to a worktree whose default is antigravity cannot be opened even with an ad-hoc `--agent claude` (exit 33).

The one exception is `ask --headless` (Issue #4698): nothing is typed into tmux; the CLI starts the official `agy -p` once. Whatever the declaration, it is allowed from a terminal and an AI session (a CommandMate session, Claude Code), and refused from a Schedule run and a caller of unknown origin ([Headless ask](#headless-ask---headless-issue-4698)).

**CLI usage notice (#4438)**: `instances <worktree-id> add --agent antigravity` and `send`, `ask` and `respond` to an antigravity instance print the usage notice with the terms and FAQ links on **stderr only** (never stdout or `--json`; after a refusal's reason lines when refused). It shows the first time per CLI environment (where the record `antigravity-notice.json` lives: `~/.commandmate` for a global install, or the CLI package's root for a local run from a checkout of the repository; the place is not decided by the working directory (cwd)) and again when the terms' check date changes. If the record cannot be read or written it shows the notice and goes on; the result and exit code do not change.

This guard exists to avoid running into Section 6 of the Google Antigravity Additional Terms and the FAQ by accident. The kind of sender is what the CLI reads from its own environment; the server cannot verify it. Calling the API directly, changing the environment, or using an older CLI gets past it. **It does not guarantee compliance with the terms.** If you use Antigravity with an API key or an enterprise plan, set the server's environment variable `CM_ANTIGRAVITY_USAGE` to `api-key` or `enterprise` and restart the server to lift the guard (CommandMate does not read credentials; it takes the declaration as given; setting it where you type the CLI has no effect). Terms: https://antigravity.google/terms · FAQ: https://antigravity.google/docs/faq (as of 2026-11-16: a caution from the terms at that time). This is not legal advice.

- **The product guard, which the declaration changes**: the guard above (refusing `send`, `ask`, `respond` and relays to an antigravity instance) and the refusal of Schedules, the daily summary and Auto-Yes (#4436) are lifted when `CM_ANTIGRAVITY_USAGE` declares `api-key` or `enterprise`. `ask --headless` does not depend on the declaration: allowed from a terminal and an AI session, refused from a Schedule run and a caller of unknown origin
- **The operating rule, which the declaration does not change**: CommandMate lets an AI use only `ask --headless`; even with a declaration, an AI does not type into the tmux session. At first, only `ask --headless` while a person is watching (not for unattended runs, Schedules, Auto-Yes or relays). Before the first use, a person sets agy not to use its Interactions for improvement. Check the current terms and FAQ yourself before you use it.

The CLI reads the kind of sender in this order and puts the first match on the body as `origin` (with `originEvidence` for the log; the server's table decides). There is no flag to override it (an agent could pass it).

| Order | What is read | `origin` |
|:-----:|--------------|----------|
| 1 | Environment `CM_RUN_ORIGIN=schedule` (any other value is `unknown`) | `schedule` |
| 2 | Any of `CM_WORKTREE_ID`, `CM_AGENT_WORKTREE_ID`, `CM_INSTANCE_ID`, `CM_AGENT_INSTANCE_ID`, `CM_CLI_TOOL`, `CM_AGENT_TOOL` | `session` |
| 3 | `TMUX` is set and the session name is one CommandMate gave (`mcbd-…`) | `session` |
| 4 | `TMUX` is set but the name cannot be read | `unknown` |
| 5 | An AI agent's marker (only `CLAUDECODE` is confirmed so far) | `agent` |
| 6 | stdin is not a terminal (cron, a pipe, most agents' shells) | `unknown` |
| 7 | Otherwise (a person typing in a terminal; also inside your own tmux whose name does not start with `mcbd-`) | `terminal` |

Only the environment and the tmux session name are read; no file (no credentials). `origin` goes only on requests that may be refused (to antigravity, to a tool this CLI does not know, or naming no target); a request naming any other tool has the body it always had.

A `send` that writes something before its message (the roster entry and role of `--register --role`, the task of `--contract`, the grant of `--auto-yes`) is refused by the server at that very write, with the same verdict (the relay of `--reply-to` is judged in the same request), and exits 33; nothing is asked beforehand (Issue #4449). With `--auto-yes`, the first write also judges the Auto-Yes grant (refused for antigravity even from a terminal), so a terminal's `send --contract --auto-yes` and the like exit 33 before the task is created. A refused send writes no roster entry (instance registration), role setting, contract task or Auto-Yes grant (except for the known limitation below). The message and the Auto-Yes grant of a `send --contract` that names no target go to the target recorded on the task it created (the one judged then), and a default changed afterwards is not resolved again (a body naming a target that contradicts the task is refused with 400 `task_target_mismatch`, nothing sent).

> **Known limitation** (to be fixed in Issue #4466):
> - With `--reply-to` and `--contract`, `--register --role` or `--auto-yes`, if the target (the default target or the roster) changes while the send is in progress, the task (or the role setting, roster entry or Auto-Yes grant) may be written and then the relay refused (exit 33). The message is not typed. The task left behind is marked `failed`, its id has already been printed on stdout, and the first stderr line is `Task created: …`, not the reason.
> - From a terminal to antigravity, `--model --auto-yes` with `--role` or `--register` and without `--contract` defers Auto-Yes until after the message: the role is saved (or the roster entry registered) and the message is sent, and only Auto-Yes is refused afterwards (a warning, exit 0; Auto-Yes stays off).

> **The API's typing entry points (Issue #4480)**: no CLI command uses them, but the APIs that type into a pane, `POST /api/worktrees/<id>/terminal` (judged as `send`), `/direct-input` (`send`, since it can type any text) and `/special-keys` (`respond`), ask the same table with the body's `origin`. A request with no `origin` (the web UI) and `terminal` go through as before; on a server with no declaration, a request to antigravity from `session`, `agent`, `schedule` or `unknown` (or an unknown string) is refused before anything is typed (`/terminal` does not relaunch antigravity either) with 409 `TOOL_POLICY_DENIED` (`sendOutcome: "not_sent"`, the same body as `/send`). A non-string `origin` is 400.

> **The typing APIs' send operation key (Issue #4684)**: the bodies of `POST /api/worktrees/<id>/direct-input`, `/special-keys` and `/interrupt` take `/send`'s optional field `operationKey` (`/^[A-Za-z0-9_-]{16,128}$/`). A second request of the same key in the same worktree is not typed: it is answered with the first one's answer plus `replayed: true` (a 2xx as 200; while the first is in flight it waits, and past the wait it is 409 `code: SEND_OPERATION_IN_PROGRESS`, `sendOutcome: "unknown"`). A first answer that typed nothing (a 409 or 404) is answered again the same way. The same key with another body, another destination or another route (`/send` included) is 409 `code: SEND_OPERATION_KEY_CONFLICT`, `sendOutcome: "not_sent"`, and nothing is typed. A malformed key is 400. `commandmate interrupt` sends no key and is answered as before. The keys live in the server's memory only and a restart forgets them.

> **The prompt-answer APIs' send operation key (Issue #4684)**: the bodies of `POST /api/worktrees/<id>/prompt-response` and `/respond` take the same optional field `operationKey`. A second request of the same key is answered as on the typing APIs (the first one's answer plus `replayed: true`; 409 `SEND_OPERATION_IN_PROGRESS` past the wait; 409 `SEND_OPERATION_KEY_CONFLICT`, `sendOutcome: "not_sent"` for the same key with another body or route; 400 for a malformed key). `commandmate respond` sends no key and is answered as before. `/prompt-response/strict` takes no key.

> **The send operation key's known limits (Issue #4714)**: A resend with the same key after the worktree's row is gone is answered 404 and the earlier answer is not replayed (every route except `/respond` takes the key after it has confirmed the worktree, so that an id that does not exist cannot use up the key table). When one of the five routes other than `/send` (`/prompt-response`, `/respond`, `/direct-input`, `/special-keys`, `/interrupt`) ends without an answer, its key is kept for up to 10 minutes (1000 keys at most, all together) as a 500 with `sendOutcome: unknown` ("The request ended with no answer"), and a resend with the same key gets that answer back with `replayed: true`. It is read as 'it may have arrived' (the design of #4673 E3). When `/send` ends without an answer after it entered the send service, its key is kept the same way (up to 10 minutes, 1000 keys at most) as a 500 `Failed to send message` with `sendOutcome: unknown`; before it entered, the answer is `sendOutcome: not_sent` and the key is freed.

> **`commandmate init` / `quickstart` and agy (Issue #4480)**: the dependency check of both commands runs `agy --version` only with the declaration (`CM_ANTIGRAVITY_USAGE` in the environment you type in, else in the server's `.env`). Without it, `agy` is only looked up on PATH through the file system (it is not started). The line it gives (`Antigravity CLI: found (version not checked; …)` or `Not found`) is printed by `init`, and by `quickstart` when there is no `.env` yet (it runs the `init` steps). `quickstart` with an existing `.env` prints no dependency lines and never `found (version not checked; …)`; only when a required dependency is missing does it stop and list every dependency it did not find as `Not found`, so `Antigravity CLI: Not found` is among them when agy is not on PATH. See also the [CLI setup guide](./cli-setup-guide.md).

> **Note**: a new CLI against a server from before #4449 gets no verdict from the write routes, so a send that is refused may still write its task or role setting before `/send` refuses it (409, exit 33). Keep the CLI and the server on the same version.

When refused, the first stderr line is `Error [TOOL_POLICY_DENIED]: <reason>` (`Error [RELAY_TOOL_POLICY_DENIED]: …` for a relay), the second links the terms and the FAQ, then how to lift it and that nothing was typed (`sent: false`). Warnings such as the `--token` one come after it. `ask --json` and the strict `respond --json` print one `{ worktreeId, instanceId, cliToolId, "sent": false, "refusal": { code, reason, operation, origin, message, links, unlock } }` on stdout (a relay adds `refusal.endpoint`). Exit 33 gives the same result when sent again: do not resend or re-instruct; ask a person whether a declaration is needed.

### Input that overlaps a send (input lock (#3952))

A message send (`send` / `ask`, chat, timers, relay) types into the composer only while it holds the instance's input lock (Issue #3945), so nothing else is typed in the middle of it (paste → check → Enter, the watch for a late paste, the withdrawal). The other input paths:

| Path | Lock | When it overlaps a send |
|------|------|-------------------------|
| `respond` / the answer panel (answers that send Enter), strict `respond`, Auto-Yes answers, Command Code plan review, codex's automatic answers at launch and before a send (hooks / update / trust / notices), copilot's and Antigravity's automatic folder-trust answers | Takes part (answers do not wait for each other) | Waits for the send to finish, then **reads the screen again and types only if the same confirmation is still up**. When it is gone, changed, unreadable, or the wait passes 60 s, nothing is typed: `respond` reports `answer_not_delivered` (`/respond` answers 409, strict mode exits 40 `session_conflict`), and Auto-Yes decides again on its next tick. A send that starts during an answer waits for the answer's Enter |
| `answer_only` digit answers (no Enter) | Does not take part | One key and no Enter, typed without waiting |
| The keys Claude's and Gemini's launch types itself (the launch line, the automatic folder-trust answer) (#3975) | Takes part (as a sole writer; also waits for answers) | Holds the lock only while typing (the launch's waits are outside it). Waits for a send or an answer to finish; the trust answer, when a send came in meanwhile, reads the screen again and types only if the same dialog is still up. A `respond` that read the screen before the launch's Enter reads it again after it |
| Every tool's launch line (codex, copilot, Antigravity, OpenCode, OpenCode V2, Command Code, Vibe Local, Gemini and Claude; for Claude also the `unset CLAUDECODE` before it) (#3981) | Takes part (as a sole writer; one launch's lines in one hold) | Waits for a send or an answer to finish before typing (the launch's waits are outside the lock). A relaunch from inside a send (codex after its update, for example) types under that send's lock |
| Every tool's exit keys on stop (`kill-session`, worktree deletion, Stop): Ctrl-C, Ctrl-D, `/quit`, `/exit` and the like (#3981) | Does not take part (by decision) | So a stop is never queued behind a send. Stopping during a send makes that send fail part-way (check `lastSend` for the outcome) |
| Typing in the terminal (WebSocket), `direct-input`, special keys (including the unsent bar's **Run**) | Does not take part (neither refused nor held) | **Keys typed during a send can be mixed into its body, or removed by its clean-up (the composer clear, the withdrawal).** Wait until the send is over (the reply has started) before typing |
| `interrupt` (Escape) | Does not take part (does not wait, does not invalidate the send) | So a stop is never queued behind a send. An Escape that arrives while a body is being typed can stop that send part-way (check `lastSend` for the outcome) |

- copilot's `--model` reads the screen once more right before typing `/model`: a dialog is `not-sent` (`prompt-waiting`), an unreadable pane `not-sent` (`recheck-failed`), and nothing is typed.
- A session is started by one launch at a time (Issue #3981). A send or a start request that arrives during a launch waits for that launch to finish and then goes on (no second launch). A send that holds the input lock when it meets another request's launch (Claude's and codex's sends) does not wait: it returns `not-sent` (`session-starting`, HTTP 503 `SESSION_STARTING`) with nothing typed — retry it in a few seconds. The order is fixed as "the one-launch rule outside, the input lock inside": a lock holder waiting for a launch whose keys wait for the lock would stall both.
  - The wait lasts until the launching tool's start deadline (counted from when the launch began: 65 s for Claude, 35 s for the others). A launch still not finished by then gets the send back as `not-sent` (`session-starting`, HTTP 503 `SESSION_STARTING`) with nothing typed.
  - A send with `--model` that meets a launch starting another model (or no model) does not join it: it returns HTTP 400 with nothing typed, as `--model` to a running session does.
  - A launch stopped with `kill-session` is no longer waited for (the next start is a launch of its own). A session stopped by the server's clean-up (a repository deletion; the sessions of worktrees that `commandmate sync`, a repository scan or restore, or the end of a clone removes; and the `__global__` sessions on the same occasions) is not treated so: a send or a start request that arrives before the stopped launch returns (usually by failing) waits for that launch and gets its outcome. The wait lasts at most the deadline above (65 s / 35 s); if the stopped launch fails early, the next start is a new launch from then on (recorded by Issue #4032).
- Gemini returns `not-sent` (`prompt-not-ready`) with nothing typed when its prompt does not appear within 15 s before a send (Issue #3981; it used to give up waiting and type anyway).
- The first send to an OpenCode V2 session CommandMate has just launched does not type the body until the composer's model row (`<agent> · <model> <provider> · <variant>`, the agent being `Build`, `Plan` and so on; `<model> · <variant>` at 40 columns; no `· <variant>` for a model without one) has read the same for 3 s (Issue #4775). Right after a launch the TUI shows a fallback model and swaps in the default once its model list has loaded (observed on one machine: the fallback 1.43 s after the launch, the default from 2.03 s), and a send typed in between started the conversation on that other model (possibly another provider, so another bill). **This is a mitigation by time, not a guarantee of the model.** A list that loads more slowly still gets the body typed to the other model, and the send reports success.
  - The wait lasts at most 15 s from when the composer was found. If the row has not settled by then and was read at least once, nothing is typed and the send returns `not-sent` (`opencode-v2-model-unconfirmed`; the send API answers 500 with `sendOutcome: not_sent`, the CLI exits 99). Check the model with `commandmate capture <worktree-id> --pane`, then send again. A relay to a pane whose row keeps changing waits up to 15 s on each redelivery and is refused.
  - On a screen where the row is never readable, the body is typed as before after the 15 s (the first send is 15 s later; warn log `opencode-v2-model-row-unreadable`).
  - Right before typing, the row is read once more under the input lock; if it is not the settled row, it is re-read for up to 2 s, and if it does not come back the send returns `not-sent` (`prompt-not-ready`) with nothing typed. A dialog that opens during the wait is refused with the same sentence as the composer wait's.
  - Only sends to a pane this server process launched wait (until a send types after the row is confirmed under the lock, types with the row unreadable, or the session is stopped; after a `not-sent`, the next send waits too). A pane that was already running, a pane after a CommandMate restart, and direct input to the terminal (`direct-input`, special keys) do not wait. A caller that sends while holding the input lock holds it, and a send from the screen (the terminal send) takes, up to 15 s longer.
- The lock is per server process. Two servers sharing one tmux are not ordered by it.

#### opencode-v2's `--model`

`send <worktree-id> "…" --instance <an opencode-v2 instance> --model <providerID>/<modelID>#<variant>` starts the conversation on that model, only when the send starts a stopped instance (Issue #4775). The launch:

1. Once the instance's own server (`scripts/opencode-v2/launch.sh`) answers, waits up to 20 s after the launch line for `GET /api/model` to list the model with its variant
2. Creates the conversation with that model in this worktree with `POST /api/session`, **once** (never again on a failure)
3. Opens the TUI with `--session <id>` only when the answer's model is the requested one and its ID has a session ID's form (`ses…`)
4. Right before typing the body, checks that `GET /api/session/{id}` reads the requested model and that the composer's model row exists and does not read `(unavailable)` (neither the display name nor the width is compared). After the body it reads the model again; when it does not read the same, the send is not reported as successful (`indeterminate`, `opencode-v2-session-model-after-send`)

When any of 1–3 fails nothing is typed, and the TUI is not opened on the default model either (`not-sent`, `opencode-v2-model-launch-refused`; the send API answers 500 with `code: OPENCODE_V2_MODEL_LAUNCH_REFUSED`, the CLI exits 99). The same holds when the TUI ends without showing its composer after the ID was handed. When the check before typing in 4 fails, nothing is typed either (`not-sent`, `opencode-v2-session-model-unconfirmed`). When the TUI ends after the launch and before the first key (Ctrl-C, for one) and that `--model` send relaunches the pane without the model (a TUI on the default model), or the session was stopped before that send and it meets a TUI another hand brought up, it types nothing either and stops for the same reason. `--model` sends with the same model that joined the same launch are each treated so. After any of these refusals, stop the session and send again with `--model`. The wait above for the model row to read the same for 3 s applies to this launch too. `--model` to a running session answers 400 (`model_refused`); a send without `--model` is unchanged.

Accepted limits:

- Every `--model` launch creates one conversation. A launch that fails leaves an empty conversation in OpenCode's list (CommandMate does not delete it)
- It uses OpenCode's internal API. If a version of OpenCode changes its shapes, the launch falls to not sent where they differ from the observed ones (v2.4.4)
- A running conversation's model can be neither set nor checked
- A value without a variant is not accepted (creating a conversation without one has not been confirmed), nor is a launch with no server of its own (the `--standalone` fallback)

### When the target changes mid-send (Issue #4534)

If, during one `send` or `ask`, the target changes (the worktree's row, the instance's tool, OpenCode's dispatch target) or the read that confirms it fails, the next key, paste, launch or `prompt_async` is not sent and the API answers 409 `SEND_TARGET_CHANGED` (so does the terminal send, `POST /api/worktrees/:id/terminal`). The body is `{ error, code, reason, target, current, requestId, sendOutcome }`. `reason` is `worktree-gone` / `target-gone` / `tool-changed` / `dispatch-changed` / `unreadable` (the confirming read failed; the target did not necessarily change); `target` is where the send was going and `current` what the roster resolves now (`null` when that cannot be said). A launch, a composer clear or `/model` may already have happened before the stop, so the sentence never says that nothing was typed.

- `sendOutcome: not_sent` (stopped with no body input started and no dispatch with an unknown result outstanding: before any dispatch, or after the first POST was refused with a 4xx): **exit 34**. Read the roster again, then send it again
- `sendOutcome: unknown` (stopped after body input started, or while a dispatch with an unknown result was outstanding): exit 99 as before. It may have arrived: check with `commandmate capture <worktree-id> --pane` first. A bound relay is not withdrawn
- Nothing is added to stdout. stderr gets one `Error: <the server's sentence>` line after the existing resend note
- `lastSend.reason` is `target-changed`, and a timer's failure reason starts with `[target_changed]` (when it is not known whether the message arrived, `[delivery_unknown]` comes before it). A stop during the launch sends no start-failure notice
- A lost relay reservation (500, no `code`), `PROMPT_WAITING`, `roster_changed` (exit 31) and `TOOL_POLICY_DENIED` (exit 33) answer as before

### Finding Worktree IDs

```bash
WT=$(commandmate ls --branch feature/101 --quiet)
# Or disambiguate the same branch across repositories by worktree id prefix:
WT=$(commandmate ls --id anvil- --quiet)
commandmate send "$WT" "Implement this"
```

---

## commandmate wait

Block until the agent in the given worktree completes.

> **Completion means `sessionStatus === 'ready'` on a frame that was classified, or the session
> disappearing** (`src/cli/commands/wait.ts:356`). **It does not check that the turn actually
> landed.** Use `--verify` / `--require-work` (below) to judge whether the work is really there.

### Usage

```bash
commandmate wait <worktree-id> --timeout 300
commandmate wait <id1> <id2> --timeout 600          # Multiple worktrees at once
commandmate wait <worktree-id> --on-prompt agent     # Return on prompt detection (default)
commandmate wait <worktree-id> --on-prompt human     # A human answers the prompt in the UI
commandmate wait <worktree-id> --stall-timeout 120   # Detect "no output change"
commandmate wait <worktree-id> --instance codex      # Wait on the codex session
commandmate wait <worktree-id> --verify              # Run every gate after completion is detected
commandmate wait <worktree-id> --require-work        # Run only work-evidence after completion
```

> **`wait` has no `--agent`** (Issue #1638). Name the target with `--instance`
> (`--instance codex` is that tool's primary instance). Without it, `wait`
> watches the worktree's **default** agent and can report "completed" while the
> codex session you actually sent to is still running.
>
> A single `wait` takes **one** `--instance`, applied to every worktree id in the
> call. Worktrees on different instances need one `wait` each.

### Options

| Option | Description | Default |
|--------|-------------|---------|
| `--timeout <sec>` | Maximum time to wait (seconds). One deadline counted from the command's start: it cuts the reads before the poll (`--instance` resolution and the capabilities probe, the task list of `--verify` / `--require-work`) and each poll's reads (`current-output` and the messages ledger), up to the end of the body. A server that does not answer still ends in exit 124 at the deadline, with no poll or verification after it (Issue #3974 / #3983). Verification after a detected completion (`--verify` / `--require-work`) is not part of it and is not cut. `ask --timeout` is the same deadline, except that the send POST (and, with `--async`, the relay POST) is not cut: if it returns past the deadline, ask exits 124 saying the message was sent (`--async` exits 0 once the relay exists). Resolving the two ends of an `--async` relay is inside the deadline. Reading the reply after completion (the ask's attribution, `GET /api/asks/:askId`) is not part of it either: each read is cut at the reply grace (15 s), and a reply still undecided then is `unmatched/grace_expired` (or `turn_incomplete` / `send_unknown`) with exit 0; the pane is never read (Issue #4344). The read of `GET /api/asks/capabilities` before the send is inside the deadline | unlimited |
| `--on-prompt <mode>` | What to do when a prompt is detected (agent / human) | agent |
| `--stall-timeout <sec>` | Timeout on "no output change" (seconds). Like `--timeout`, it also cuts a read that does not answer (exit 124) | - |
| `--instance <id>` | Target instance ID (`<agent>` or `<agent>-<n>`). **This is the only way to name the target** (there is no `--agent`) | the agent's primary instance |
| `--verify` | After completion is detected, run every verification gate and let the verdict decide the exit code | off |
| `--require-work` | After completion is detected, run only the work-evidence gate | off |
| `--fail-on-upstream-fault` | Exit **11** instead of 0 when an upstream fault signature is on the screen as the agent returns to its composer (Issue #1839). When the completion's basis is `hook_stop`, the verdict waits for the pane to settle: it is re-read every 500ms until two reads in a row show the same frame (the re-reads use `current-output?fresh=1`, past the server's capture cache; a server older than `fresh` answers from the cache and may read the pane as settled early), for at most 5 s, and a pane still drawing then is judged on the last frame read (a `still drawing` Note on stderr). The agent's `Stop` can land before its reply is drawn (~3 s measured on codex). The settled frame is judged as the next poll, through every check: a prompt drawn meanwhile exits 10, and a turn the agent has started meanwhile is waited on. A fault on the frame of the `Stop` poll is judged on the settled frame too (a fault with no `Stop`, #1839, still exits 11 at once). The settle never passes `--timeout` / `--stall-timeout`: an interval the next re-read could not finish within is not slept (a `would pass --timeout/--stall-timeout` Note), and each re-read is aborted at the earliest of 500ms, what is left of the 5 s bound and those deadlines (a `did not answer a re-read` Note), judging the last frame read: the verdict comes at most 5 s after the `Stop`. The ledger read that checks a fault frame for a `Stop` is bounded by the 5 s bound and `--timeout` as well, and shares that bound with the re-reads: both are counted from the `Stop` poll, so time the ledger takes is taken off the settle (unanswered: no `Stop`, exit 11 at once), and is not made when no `Stop` is on record. The fault diagnosis on stderr is printed only for the frame the verdict is on. A completion that is not `hook_stop`, and `wait` without the flag, do not wait (Issue #3956). `ask` (flag always on) goes through the same wait | off |

### Exit Codes

| Code | Meaning | Next Action |
|:----:|---------|-------------|
| 0 | Completed (and, with `--verify`, verification passed too) | `capture` to get results |
| 10 | Prompt detected (`--on-prompt agent`) | `respond`, then `wait` again |
| 11 | Upstream fault (`--fail-on-upstream-fault`; `ask` always, Issue #1839 / #3011). `id=context-limit` is the context limit: `instances <wt> kill <instance>` for a fresh session, then send again. `id=model-capacity` will not be answered by the same model: send to another instance or model (#3936) | **Do not run `verify`**; wait a while and `send` the same request again |
| 20 | A verification gate failed (`--verify`) | `verify --json` to see the failing gate, then fix it |
| 21 | No work evidence (neither a commit nor an uncommitted change) | The agent never started. `send` again |
| 124 | Timeout | `capture` to check status, then `wait` again or give up |

### --verify / --require-work (Issue #1544)

These raise the success condition of `wait` from "the agent stopped" to "**verification passed**".

- `--verify`: run every gate (work-evidence plus the gates declared in `.commandmate/verify.yaml`)
- `--require-work`: run only the work-evidence gate — a cheap pre-check before spending a full gate run.
  It is a run of only a part of what the contract asks for, so it does not move the task, pass or fail (unless work-evidence is all the contract asks for; see [`--gates` and the task status](#interaction-with-wait---verify))
- Passing both is not an error. work-evidence is always part of the full set, so `--verify` subsumes it
- Verification runs **only when completion was detected**. A prompt (10) or a timeout (124) is returned as-is, unverified
- With multiple worktrees, completion detection is concurrent but verification is **serialized**, because the server caps concurrent runs
- Across multiple worktrees the exit codes are aggregated by the priority **10 > 20 > 21 > 124**

```bash
commandmate wait "$WT" --timeout 1800 --verify
case $? in
  0)  echo "verification passed" ;;
  10) commandmate respond "$WT" "yes" ;;
  20) commandmate verify "$WT" --json ;;   # details of the failing gates
  21) echo "the agent produced nothing" ;;
esac
```

### --on-prompt Modes

| Mode | Behavior |
|------|----------|
| `agent` (default) | Returns immediately with exit 10 on prompt detection, printing the prompt as JSON on stdout |
| `human` | Keeps blocking on prompt detection. Waits until a human answers in the browser UI, then returns 0 / 124 |

### Prompt JSON on exit 10

```json
{
  "worktreeId": "localllm-test-main",
  "cliToolId": "claude",
  "type": "yes_no",
  "question": "Do you want to proceed? [Y/n]",
  "options": ["yes", "no"],
  "status": "pending"
}
```

Since Issue #3755 the exit-10 JSON also carries `observation` (on the exit 10 of all three detection paths — prompt, selection list and unclassified screen, which are the only ones `wait` exits 10 from): the same payload as [`commandmate prompt --json`](#commandmate-prompt), read off the capture the exit was decided on. Exit codes, holds and grace are unchanged. `autoYesSuppression` keeps its meaning (since Issue #3798, when both the record and the server's payload name the waiting episode, the ids decide whatever the record's age; only when either id is missing is a record under a minute old taken; either way a record written before Auto-Yes answered that wait is not its reason and the hold goes on, as the push gate reads it), but do not read the record's time alone as "why nobody answered" — read `pollerRecord` and `contractEvaluation` under `observation.autoYes`. An older server sends no `observation`.

### The `type` field of exit 10

`wait` has three distinct reasons to decide "a human is needed", and **all three return exit 10**.
No new exit code was minted, so callers that already branch on exit 10 (a dispatch runner's
`--auto-yes`, for instance) keep working. Tell them apart with `type`.

| `type` | Meaning | How to answer |
|--------|---------|---------------|
| `yes_no` / `multiple_choice` | The prompt was detected and parsed | `commandmate respond <id> <answer>` |
| `selection_list` | An arrow-key selection UI (Codex's pager and `/model`, antigravity's permission menu, **opencode's permission dialog** (`Allow once / Allow always / Reject`, Issue #1893), Issue #1628). It cannot be parsed into options | Not `commandmate respond` — send the special keys that stand in for arrow keys |
| `unclassified` | **An interactive frame the detection layer could not classify** (Issue #1708). Returned only when `isUnclassifiedActive` has been set for **60 consecutive seconds** | Look at the raw pane: `commandmate capture <id> --pane` |

> **Never answer a `selection_list` with `commandmate respond <id> <number>` (Issue #1893).**
> opencode's permission dialog is an unnumbered button strip, and number keys do nothing on it
> (measured on 1.18.21). A numeric answer is sent as literal text followed by Enter, so what gets
> confirmed is **whichever button is highlighted** (`Allow once` by default) — `respond <id> 3`,
> meant as Reject, approves instead. Use the arrow-key special keys (←/→ then Enter) or the
> NavigationButtons in the web UI.

`unclassified` is the safety net that turns a detection miss into a stop reason of its own. A frame
that slips past the detection layer fires neither auto-yes, nor the contract's `autoYes` policy, nor
exit 10 — so before this existed, nobody noticed until `--timeout` ran out. **It never stops on an
instantaneous value** (a capture taken mid-redraw can raise the flag once); the dwell counter resets
as soon as the frame becomes classifiable.

Under `--on-prompt human` it behaves like the other two types: the reason is printed to stderr and
the wait continues.

A `--timeout` / `--stall-timeout` below 60 seconds always fires first (this dwell check exists to get
ahead of long waits, not to stretch short ones).

#### `ready` does not necessarily mean "complete"

`isUnclassifiedActive` is raised when `sessionStatus=running` and the reason is one of
`no_recent_output`, `unknown_frame` or `default` (no detection rule could read the frame; Issue #2011):

```
sessionStatus=running && reason ∈ {no_recent_output, unknown_frame, default}
```

`no_recent_output` is the reason for a frame whose output has stopped for roughly 5 seconds
(`STALE_OUTPUT_THRESHOLD_MS`), and it is published with `running` (it used to flip to `ready`; that
was abolished so a stalled worker is not called finished). Only a server that predates that change
returns `ready`/`no_recent_output`.

That is why **`wait` makes no completion decision while `isUnclassifiedActive` is set**. Genuine
completion is `ready`/`input_prompt` (the agent is back at the composer), which never raises the
flag and therefore still exits 0 on the first poll. A session that disappeared entirely still exits 0
as before.

#### While the session's state cannot be read, `wait` keeps asking for up to 60 seconds (Issue #5027)

When tmux does not answer in time, the server cannot tell whether the session is running. It does not say "not running" then:
it answers 503 with the `code` `session_state_unreadable`. The session was not stopped. `wait` keeps waiting on this 503 only.

- It asks again every 5 seconds for up to **60 seconds** from the first 503. It prints one line on stderr,
  `Note: the state of the session on <id> cannot be read right now ...`, and nothing on stdout. Meanwhile it reports no completion and
  starts no `--verify` run
- One read that works puts it back to its usual judgement. If the state becomes unreadable again later, the 60 seconds start over
  (with another line)
- Past 60 seconds it exits **99**. Look with `capture` or at the screen, then `wait` again
- A `--timeout` / `--stall-timeout` that comes first wins (exit **124**)
- The 60 seconds are fixed; there is no flag. A 503 with another `code`, and any other error, still ends the wait at once
- `ask` waits for its reply the same way (it uses the same wait). When the send of the `ask` itself is refused with a 503, it exits 99
  without waiting
- When `ask`'s **wait for the reply** runs past the 60 seconds and exits 99, **the request was delivered**. Do not ask again (it would
  arrive twice); follow it with `wait` or `capture`

#### A turn that stops with background work left is held (Issues #2614 / #3430 / #3451)

An agent can close its turn while background work is still running (a `schedule` timer, a command
sent to the background, a `Monitor`) and report that it will resume by itself once that work finishes
(`structuredEvents.closedDetail` is `self_resume_pending`; on an older server without that field, a `stop`
whose `structuredEvents.lastEventDetail` is `self_resume_pending`). `closedDetail` is read off the `stop` that
closed the turn, so Claude's `idle_prompt` 60 seconds after the `stop` does not change it (Issue #4613). Even if the worker looks
finished, `wait` does not report completion then: it **holds that `stop` for up to 30 minutes
(`SELF_RESUME_HOLD_MS`)**.

- While held, stderr shows `ended its turn with background work still running` and the wait continues
  (the final output carries `heldForSelfResume=<seconds>`)
- A permission prompt in between does not end the hold (Issue #4879). The hold ends when the agent resumes and
  opens a new turn (the `stop` of that turn completes the wait), when the next `stop` arrives, when the session or
  the agent's process ends, or at the 30-minute limit below
- In these three cases `wait` can still report completion while the background work is running:
  - A `wait` started after the permission prompt came up, one started again after an exit 10 or 124 included. It may not
    know of the background work. When the earlier `wait` had read that `stop` and one started again could not know, both
    exit 10 and exit 124 print one line on stderr, `Note: ... background work was still running ...` (not once 30 minutes have passed since the `stop`; the JSON
    on stdout does not change). To avoid this, wait with `--on-prompt human` from the start and answer the prompt from
    another terminal or screen. A `--timeout` that is too short still leads to the same thing
  - A `wait` started before the permission prompt, when the prompt came up right after the `stop` (within one polling
    interval, about 5 seconds; longer while the state cannot be read). `wait` may never read that `stop` and so not know
    of the background work. This can happen even with `--on-prompt human` from the start. The `Note:` above is not
    printed in this case, whether `wait` completes or exits 10 or 124. If completion is reported right after a permission prompt, check the terminal for work still running
  - After you answer a question from the agent (`AskUserQuestion`). The answer opens a new turn, which ends the hold
- The 30 minutes are counted from the `stop` (from this `wait`'s first sight of it only when clock skew makes the `stop` look like it is in the future).
  If the agent has not resumed by then, `wait` prints `Note: ... completing on that stop` and completes on that `stop`
- Applies to **Antigravity** (Issue #2614) and **Claude** (Issue #3430: an unfinished `run_in_background`
  `Bash`, `Monitor` or background subagent, read from the transcript; when it cannot be determined the `stop`
  counts as complete, as before). The `stop` of any other tool is not held
- `--timeout` / `--stall-timeout` win when shorter than 30 minutes (exit 124 can fire during a hold)

#### Wait with `wait`, not `sessionStatus`, before sending the next request (Issue #3337)

Do not poll `capture --json` and send as soon as `sessionStatus` reads `ready`. `sessionStatus`
includes a reading of a single frame, and it has read `ready` in the middle of a turn (a long codex
0.160.0 turn whose working indicator the detector could not read). Sending then interrupts the
running turn. `commandmate wait <id> --instance <name>` does not complete until the agent itself
reports the end of the turn (`Stop`), so wait with it and then send.

On the server, when codex's hooks speak for the pane (`structuredEvents.source.kind` is `hooks`),
its turn is no longer closed by the screen alone. The screen closes it (`closedBy:
'scraper_evidence'`) only when the `Stop` is known not to come — nothing heard for 30 minutes
(`closedBy: 'stale'`), or a frame that shows the turn was interrupted (`■ Conversation
interrupted`; an interrupt was measured to send no `Stop`). A relay reply waits by the same rule.
Claude and the other tools, and any source without hooks, are still closed by the screen, as
before (a Claude interrupt either prints an `Interrupted` row or just puts the prompt back in the
composer, and neither sends a `Stop`).

#### Do not stack `ask`s on one instance (Issue #3955)

Send the next `ask` (or `send`) to an instance only after the previous `ask` has returned. An agent
can fold a request that arrives while a turn is running into that turn and answer both with one
reply (measured on codex 0.164.0, which shows "Messages to be submitted after next tool call").
The two `ask`s then read the same reply, so **the one sent first can print the answer to the later
request** (or the other way round). Both exit 0, and both requests did arrive intact (this is not
a composer problem).

When `ask` sees such an overlap it keeps the reply and the exit code as they are, prints one
`overlapped: …` line on stderr, and adds `"overlapped": true` to `--json` (the key is absent when
nothing overlapped). A reply marked this way is not necessarily the answer to your request; send
the requests again one at a time if it matters. Since Issue #4344 whether a reply is printed at all is
decided by the ask's attribution (a shared turn is `ambiguous/shared_turn` with `"reply": null`; see
[`commandmate ask`](#commandmate-ask)); the overlap line stays a warning beside it. Two things are detected:

- the instance was already in another turn when the message was sent (the later sender; only for
  tools whose hooks report turn starts, and a turn that ended before the send does not count; it is
  caught even when that turn ended before `ask`'s first poll. The server reads whether a turn was
  open at the moment the body started going in and returns it in the send API's response as
  `turnOpenAtSend: true` / `false` (the key is absent when that is not known: a tool whose hooks do
  not report both a turn's start and its end, a send path that reports no input start, a relaunch
  inside the send). When the key is there, `ask` decides this side from its value alone, so it is
  caught even when the server's turn record is replaced by this request's own new turn before that
  first poll, and a turn that ended between the send and the input does not count. Without the key
  the earlier check applies (#3957))
- another request reached the instance between the send and the end of the turn (the earlier
  sender; read from the `user` rows of the chat history. The end is the close time the server
  recorded, so the next request sent after the `Stop` does not count, and no `user` row since the
  send is missed even when more than the newest 30 rows came after it)

An `ask` without `--instance` / `--agent` finds the instance its request landed on from the
history and looks only at that instance's rows. Only rows between the send and the end of the turn
are used for that (the same text sent to another instance later does not count). When that cannot
be told (the same text reaching more than one instance in that window, for example), the second
check is skipped.

#### Relay delivery bound to its send (Issue #3957)

Relay delivery (`ask --async` / `send --reply-to`) now picks the reply by **tying the relay to the send of
its request** (a new CLI with a new server).

- The CLI opens the relay with `bind: true` on `POST /api/relays`, checks `bindMode: "bound"` in the
  answer, and puts `relayId` on the send (`POST /api/worktrees/:id/send`). The send API reserves the
  relay before any side effect such as starting the session (a wrong destination or id is 400; a closed,
  expired or already reserved relay is 409; neither types anything) and records the "input boundary" —
  the time, and whether a turn was open then — right before the first key of the body. When it cannot
  record it, the input does not start
- Only a turn that ended after the boundary counts. Turns that end before the send is confirmed are held
  as candidates, and once it is confirmed **the earliest candidate after the boundary** is taken. A reply
  to another request that ended while the send waited for the input lock, or a reply to a request whose
  send failed, is never delivered. Confirmation (prompt) notices follow the same rule: only a dialog still
  open when the send is confirmed is reported. A reply that is ready while a prompt notice is being
  delivered goes out after the notice
- The send API answers `sendOutcome` (`sent` / `not_sent` / `unknown`). The CLI (`send` / `ask`) reads the
  send from **that request's answer only** as `sent`, `not_sent` (proven to have typed nothing) or `unknown`
  (neither can be said) (Issue #4535). `not_sent` means that this request typed nothing; it does not say that
  an earlier send was not typed. It reads `not_sent` from a JSON answer with `sendOutcome: "not_sent"`
  or a `code` the route answers only before the send (`model_refused`, `RELAY_BIND_INVALID` and so on, for
  older servers), from the authentication and IP refusals (401 `AUTH_REQUIRED`, 403 `IP_DENIED`), from a
  tool-policy refusal (exit 33), from an `ask` `sendState: "not_sent"`, and from a refused connection
  (`ECONNREFUSED`; when both IPv4 and IPv6 were tried, only when every attempt was refused). A bare page from
  a front (an HTML 408 or 404, …), a JSON 4xx with no `code`, a body that parses as JSON but is not served
  with a JSON `content-type`, and an empty, non-JSON or differently shaped 2xx are `unknown` (those 2xx say
  `Error: the server's answer did not say whether the message was sent` and exit 99; other exit codes are
  unchanged). The one exception is a tool-policy refusal (Issue #4437), read from the body without looking
  at the `content-type`: a 409 whose `code` is `TOOL_POLICY_DENIED` or `RELAY_TOOL_POLICY_DENIED` is
  `not_sent` (exit 33) even when it is not served as JSON
- These 2xx exit 99 too: the answer to an `ask` resent with the same id (the first send's `sendState`) when it
  is not `sent` (`Error: the server's answer said the message was not sent` when it is `not_sent`), and a sent
  answer whose `ask.sendState` is not `sent` (when two readings of one answer disagree, the weaker one,
  `unknown`, wins)
- The relay is withdrawn, the `--note` item closed and the Auto-Yes grant this send armed withdrawn only on
  `not_sent` with a relay that is this send's. On `unknown` the message is **not resent**, the relay is left
  open, and stderr names the relay id, `commandmate relays --id <relay-id>` and to check the pane before
  resending (a send without a relay gets the same note). A bound relay is looked up with
  `GET /api/relays/:id`: `sent` is taken as sent (exit 0), `failed` as `not_sent` and cleaned up
- A 409 `RELAY_BIND_CONFLICT` (already reserved) means a copy of the same request (a front's retry, say)
  reserved the relay first; it is not this send's relay. Nothing is undone and the relay is looked up:
  `sent` is exit 0, `failed` is cleaned up with "safe to send it again", and anything else says that copy
  may have arrived
- An overlap is noted only when it is proven. The delivered body is the `[from <alias> / <worktree>]`
  line, one note line
  (`[CommandMate relay] Note: this reply may have been processed in the same turn as another request (overlap=later).`),
  then the reply verbatim. `overlap` is `later` (another turn was open at the input), `earlier` (another
  input arrived between the input and the reply), `both`, `unknown` (could not be told; never shown as
  "no overlap") or `none` (no note)
- A held relay publishes its `hold` reason: `send_unknown` (whether it was sent is not known),
  `dispatch_unknown` (opencode's HTTP send could not be confirmed), `generation_changed` (the session was
  relaunched during the send or before the reply), `server_restarted` (the server restarted during the
  send), and so on. A held relay delivers no reply and is replaced by the expiry notice at its deadline
  (24 hours by default). `commandmate relays --id <relay-id> [--json]` shows `send=` / `overlap=` /
  `hold=`, closed relays included, and the requester's "reply" history line carries `overlap=`
- opencode's HTTP send reports no input start, so the moment right before the dispatch is the boundary.
  When the HTTP send is confirmed not to have arrived and the terminal fallback types the body, the
  terminal input start replaces the boundary
- Relays opened by an older CLI, and older servers, behave as before (a new CLI prints one "legacy
  handling" line on stderr against an older server and does not send `relayId`). One exception: when
  a relay an older CLI opened without naming the `--agent` tool is bound to a send that types into
  antigravity, `/send` refuses it with 409 `RELAY_TOOL_POLICY_DENIED` (exit 33) and withdraws the relay
  with nothing typed (Issue #4496). Unlike a refusal at creation the relay had been opened, so its row
  is left `cancelled` (the response says the opened relay was withdrawn)

**Limits until PR 3** (matching turns to replies comes in the next change):

- On claude and others, a request sent into a running turn may be carried to the next turn; the reply
  of the turn that ended first is then delivered with an `overlap=later` note, and the reply to the
  request's own turn is not delivered
- Two relays to one instance from different requesters can both receive one reply
- `earlier` is judged only when proven and can be missed (`unknown` then)

Not overlapping is still the safest: do not stack messages on one instance.

#### An uncertain delivery is never resent automatically (Issue #4064)

When delivering a relay reply, a confirmation (prompt) notice or an expiry notice to the requester's
composer ends with an **uncertain** outcome, CommandMate does **not resend that payload automatically**, so
that it cannot arrive twice.

- A delivery first records "attempting" in the ledger, before its first key, and only the delivery whose
  write succeeded sends (when the write fails, nothing is sent)
- Only a `not-sent` outcome (no key of the body was typed: `prompt-not-ready`, `session-starting`, ...) is
  retried automatically. A requester waiting on a dialog (`prompt_waiting`) is waited for and retried as before
- Everything else — `indeterminate` (`prompt-unreported`, `submit-unconfirmed`, `send-error`,
  `composer-residue`, ...), a failure after the send was confirmed (`threw-after-sent`), a failure before any
  outcome was known (`send-threw`), a server restart during the send (`server-restarted`) — is **held**
  (`uncertain`). A server that stopped right before the send, having typed nothing, also leaves the attempt
  behind and it is held after the restart (it cannot be told apart, so the safe side is taken).
  `send-error` comes with `not-sent` when the send failed before any body input and before any dispatch that may have arrived, and is then retried automatically (Issue #4950)
- While a payload is held, the relay's later deliveries (a reply that finished after a prompt notice
  included) wait behind it. Other relays go on
- A hold is read with `commandmate relays` (`# delivery not confirmed, not resent`), `commandmate relays
  --id <relay-id>`, `GET /api/relays` (`held`) and `GET /api/relays/:id` (`deliveryHold`). The line carries
  `delivery=uncertain`, `payload=<kind>:<payloadId>`, `attempt=<attemptId>`, `reason=<reason>` and
  `check=<where to look>`, which is the requester's exact instance:
  `commandmate capture <worktree-id> --instance <instance> --pane`. Once you have looked, settle it with
  `commandmate relays resolve` below rather than resending it yourself (a resend of your own followed by a
  later `--retry` arrives twice)
- An expiry or a cancel (`commandmate relays cancel`) only stops later deliveries. The held payload's body,
  payloadId and reason stay readable (what already reached the composer cannot be taken back). A relay that
  expires while a payload is held gets no expiry notice delivered

#### Resolving a hold (Issue #4082)

An `uncertain` hold is settled, after looking at the requester's pane, with exactly one of the following.
`--payload` and `--attempt` are `payload=<kind>:<payloadId>` and `attempt=<attemptId>` from
`commandmate relays --id <relay-id>` (`deliveryHold.payloadId` and `deliveryHold.attemptId` in JSON and the API).

```bash
commandmate relays resolve <relay-id> --payload <payloadId> --attempt <attemptId> --confirm   # it arrived
commandmate relays resolve <relay-id> --payload <payloadId> --attempt <attemptId> --retry     # it did not: send it again
commandmate relays resolve <relay-id> --payload <payloadId> --attempt <attemptId> --discard   # drop it, send nothing
```

The API is `POST /api/relays/:id/resolve` (body `{ "payloadId", "attemptId", "action": "confirm" | "retry" | "discard" }`).

| Held payload | Relay | `--confirm` | `--retry` | `--discard` |
|---|---|---|---|---|
| reply | open | closed as `delivered` | the same body queued again | closed as `cancelled` (later payload dropped too) |
| prompt notice | open | hold dropped; the reply waiting behind it is queued in its place (relay stays open) | queued again | same as `--confirm` |
| expiry notice | closed | hold dropped | queued again, relay stays closed | hold dropped |
| reply / prompt notice | closed by a cancel or an expiry | hold dropped (closing reason kept) | refused (409) | hold dropped (closing reason kept) |

- `--confirm` and `--discard` type nothing. The reply queued after a prompt notice is settled is another
  payload and arrives by the ordinary delivery. The same dialog is not told again; a new dialog and the final
  reply arrive as before
- A successful `--retry` means "queued for delivery again", not "delivered". The next delivery sends it once,
  when the requester can take it (composer readiness and the input lock as for any delivery). If that send is
  `not-sent` it is retried automatically as before; if it is uncertain again it is held under a new `attempt`.
  A prompt notice queued again is still replaced by the relay's reply if one is decided before it is sent, as
  before. A reply or prompt notice of a relay past its deadline (even one still open) cannot be retried
- These are refused with 409 and change nothing: an old `attempt` (a retry made a new attempt since), a second
  operation on the same hold, a delivery in progress (`delivery=attempting`), no hold, a hold without an
  `attempt` (written by an older server), and the refusals in the table. A relay that does not exist is 404, a
  malformed id or body is 400, a database failure is 500 (nothing is committed). After a refusal, read it again
  with `commandmate relays --id <relay-id>`
- Resolving does not change the send binding (`send=`, `hold=`). Restarts behave as before: a payload retried
  but not yet taken stays queued, one whose send had started is held under its new `attempt`. A settled hold
  does not come back

#### Telling, showing and counting holds (Issue #4082)

- **The requester's history**: when a delivery is held (`uncertain`), one system line is left in the history
  of the requester A (with `relay=<relay-id>`, `payload=<kind>:<payloadId>`, `attempt=<attemptId>` and
  `reason=<reason>`). One line per attempt: another payload, or a new `attempt` after `--retry`, that is held
  again gets its own line. The line is best-effort (when it cannot be written, or the server stops before it
  is, there is none and it is not written later). The hold itself does not depend on it. The line is never
  read as a reply (`relays`, `wait`, the relay delivery)
- **The screens**: the PC and phone rosters and the chat surface show a hold on the requester A's row as
  "delivery unconfirmed" (warning colour), ahead of waiting and prompt. A held relay is not also counted as
  waiting or owed (a delivery in progress, `attempting`, stays waiting as before). Holds of closed relays are
  shown too. A hold whose requester instance is no longer in the roster is listed under the roster as
  "Unconfirmed deliveries to sessions not in the roster". The screens follow the 20-second re-read and the
  re-read after an action
- **The count**: `heldCount` in `GET /api/relays` is the number of holds now (`uncertain` only, closed relays
  included, once per payload). It is an axis of its own, apart from the per-state `counts`, never added to
  them, and not narrowed by `days`. `commandmate relays` prints `held=<n>`, `commandmate task show` adds
  `, <n> held` to its `RELAYS:` line and `commandmate report metrics` adds `, <n> held now` to its `Relays:`
  line. The `commandmate relays` listing shows the holds to settle (`uncertain`; the N of
  `# delivery not confirmed, not resent (N)` is the same as `held=`) apart from deliveries being typed right now
  (`attempting`; `# delivery in progress (N)`). In JSON, `task show --json` carries `relays` (per state) and `relaysHeld`, and `report metrics --json`
  carries `relays` and `relaysHeld`. An older server that does not answer `heldCount` gets no count printed
  (never 0), and `null` in JSON
- **Expiry while held**: the expiry sweep keeps the reply waiting behind a held prompt notice. When that closed
  relay's prompt notice (or that of a relay still open past its deadline and not yet swept: the settle itself then
  closes it as `expired`, with the usual "expired" system line) is then settled with `--confirm` or `--discard`, the waiting reply is discarded too
  (a closed relay delivers nothing more) and a system line in the requester's history says so (the API answers
  `replyDiscarded: true`). The expiry itself is told by the existing "expired" system line and the hold on the
  screens; no expiry notice is sent to the composer after the hold is settled

#### A delivery stopped by the requester's confirmation dialog (Issue #4105)

While the requester A shows a confirmation dialog, a relay delivery types nothing into A's composer (as
before). Why it is stopped is now readable, as what the **last delivery attempt** observed.

- **The field**: every relay in `GET /api/relays` (`owed`, `awaiting`, `open`, `held`) and `GET /api/relays/:id`
  carries `lastDeliveryBlock` (`{ reason, kind, payloadId, observedAt }`). `reason` is `prompt_waiting` (A's
  confirmation dialog), `generating` (A is mid-turn), `session_stopped` (A's session is not running) or
  `foreign_session` (a session of that name belongs to another server; the value is the same when tmux does not
  answer and which server it belongs to cannot be confirmed, Issue #5027). It is not a current state but what the
  attempt at `observedAt` saw. Once the dialog is closed, the next delivery pass (about every 15 s) delivers
  and it goes away; the screens follow with their 20-second re-read
- **The payload it is for**: only an observation of the current payload (`kind`, `payloadId`) is shown. It is
  `null` once the payload was replaced, delivered, cancelled, expired or held (`deliveryHold`)
- **`null` does not mean "deliverable"**: it is kept in the server process only, never in the database. After a
  restart, before the first attempt, or when the attempt stopped for another reason it is `null`. An older
  server sends no such field
- **CLI**: the lines of `commandmate relays` and `commandmate relays --id <relay-id>` carry `pending=<kind>`
  (the payload waiting for the composer) and `blocked=<reason>@<observed time>`. `--json` is the API's answer
- **The screens**: the PC and phone rosters and the chat surface show "stopped by this pane's dialog" (warning
  colour) on the requester A's row, for `prompt_waiting` only. It comes after "delivery unconfirmed" and before
  the worker's confirmation. The waiting and prompt counts are unchanged
- **A notice still stopped after the expiry (Issue #4193)**: a relay closed by its deadline keeps the expiry
  notice until it reaches A's composer. While that delivery is stopped (`lastDeliveryBlock` set) the relay is in
  `closedBlocked` of `GET /api/relays` (scoped by the requester A), and `commandmate relays` prints it under
  `# closed, notice not delivered yet` as `expired`, `pending=expired`, `blocked=<reason>@<observed time>`
  (`closedBlocked` in `--json`). The PC and phone rosters and the chat surface show the same "stopped by this
  pane's dialog" for `prompt_waiting` (its tooltip says the notice stays until delivered, not that it is replaced at
  the deadline). A requester not in the roster (`instances remove` without `--kill` leaves its session running)
  gets it below the roster, under its own heading apart from the unconfirmed deliveries, with the reason. It goes
  away once the notice is delivered. It is never in `open` /
  `awaiting`, and `counts` / `heldCount` do not change. A closed relay with no stopped attempt is not listed
- **Not the `prompt` state**: `prompt` records that the worker B stopped on a confirmation and a notice to A was
  **queued** (not that it arrived). **It does not mean B is still waiting**: once B answers and the reply replaces
  the notice (`pending=reply`), `state` stays `prompt` until the relay closes. The roster says "Worker confirmation
  recorded"
- **No count changes**: the reason is never in `held`, `heldCount`, `holdReason`, `deliveryHold` or the
  per-state `counts`
- **Left alone**: at the deadline (24 hours by default) the waiting reply is replaced by the expiry notice (as
  before). The dialog is never closed automatically (Auto-Yes is unchanged)

### Progress Output

Progress is written to stderr. Only the final result (JSON) goes to stdout.

```
# stderr:
Waiting: localllm-test-main (status=running, running=true, prompt=false)
Waiting: localllm-test-main (status=running, running=true, prompt=false)
Completed: localllm-test-main
```

---

## commandmate whoami

Prints **which worktree and which agent instance this session is**. It is the entry point for an agent that wants to `ask`
another session: it needs its own worktree ID and instance ID first (Issue #2376).

### Usage

```bash
commandmate whoami [--json] [--token <token>]
```

| Option | Description |
|--------|-------------|
| `--json` | JSON output |
| `--token <token>` | Auth token (visible in the process list; prefer the `CM_AUTH_TOKEN` environment variable) |

### Where the answer comes from

1. The environment: `CM_WORKTREE_ID` / `CM_INSTANCE_ID` / `CM_CLI_TOOL` (or the `CM_AGENT_*` variables on the launch line). `source` is `env`
2. Otherwise the tmux session name `mcbd-[<ns>-]<tool>-<worktree>[-<n>]`. `source` is `tmux-session`

### Output

```text
worktree:  commandmate-issue-101
instance:  claude
cli_tool:  claude
alias:     Claude
source:    env
tmux:      mcbd-…-claude-commandmate-issue-101
server:    http://localhost:3000
```

`--json` returns `worktreeId` / `instanceId` / `cliToolId` / `alias` (`null` when the roster has no row) / `source` /
`sessionName` / `serverUrl`. When this session's worktree is not in the list of the server the CLI is talking to (a
different server), it prints a warning on stderr and adds `"serverMismatch": true` to `--json`; the exit code stays 0 (Issue #2404).

### Exit codes

| Code | Meaning |
|:----:|---------|
| 0 | Answered |
| 3 | **NOT_IN_SESSION**: not inside an agent session started by CommandMate (the reason is on stderr). The number is the same as `ExitCode.START_FAILED`, but it has nothing to do with a server failing to start |
| 1 / 2 / 99 | Server not running / bad argument / unexpected error (see [Exit Codes](#exit-codes)). whoami resolves the identity from the environment variables or the tmux session name and discards any failed server call (the `-<n>` disambiguation and the alias lookup), so a stopped server alone does not produce 1 — it still answers with 0 and `alias` shows `-` |

---

## commandmate peers

Lists the **other agent sessions in this repository**, each with a **ready-to-run `ask` line** (Issue #2376). It does the
`ls` + `instances` fan-out once.

### Usage

```bash
commandmate peers [--json] [--token <token>]
```

| Option | Description |
|--------|-------------|
| `--json` | JSON output |
| `--token <token>` | Auth token |

The caller is resolved the way `commandmate whoami` does, and the list is narrowed to the **worktrees of the same repository**.
Your own row is marked `(you)` and carries no `ask` line.

```text
commandmate-issue-102 / codex
  alias: Codex   tool: codex   status: ready
  commandmate ask commandmate-issue-102 --instance codex "<request>"
```

`--json` returns `self` (`worktreeId` / `instanceId` / `cliToolId`), `serverUrl` and `peers` (each row has `worktreeId` /
`instanceId` / `cliTool` / `alias` / `status` / `isSelf` / `ask`; `ask` is `null` on your own row). Against a different server
it adds `serverMismatch: true` and a stderr warning. With no other session in the repository it prints `No peer sessions found.`

`status` (`waiting` / `running` / `ready` / `idle`, the words `ls` uses) is **that row's own session** (Issue #4346): a session that
is not running reads `idle` even while another session of the same worktree is up. Against an older server that does not send each
session's status, it is the worktree's overall status, as before.

When tmux does not answer for a moment and `status` is the last confirmed one, it is followed by when it was confirmed
(Issue #5036).

```text
commandmate-issue-102 / codex
  alias: Codex   tool: codex   status: ready   held since: 10:21:33
  commandmate ask commandmate-issue-102 --instance codex "<request>"
```

In `--json` only a row with a time has `heldSince` (a number, epoch ms). On the others the key is absent, not `null`. The
time comes from the same record that decided `status`, and an `idle` row has none. It is there for up to 60 seconds after the
last confirmation.

**No time does not mean that the status was just read.** It can also mean that 60 seconds have passed since the last
confirmation, that nothing has been confirmed yet (right after the server starts, for example), or that the server is older than
v0.66.0 and sends no time. The CLI cannot tell which. What `status` reads after the 60 seconds is the same as in the
[HELD_SINCE column of `ls`](#held_since-column-issue-5036), except that `peers` has no reason column. Sending and stopping do not
go by this time.

### Exit codes

| Code | Meaning |
|:----:|---------|
| 0 | Listed |
| 3 | **NOT_IN_SESSION**: run from outside an agent session (same as `whoami`) |
| 1 / 2 / 99 | Server not running / bad argument / unexpected error |

---

## commandmate ask

Sends a request to another agent session and **gets its reply in one command** (`send` + `wait` + reading the reply;
Issues #2376 / #2377).

### Usage

```bash
commandmate ask <worktree-id> "<request>" --instance <id> [--timeout <seconds>] [--json]
commandmate ask <worktree-id> "<request>" --instance <id> --async [--reply-to <target>] [--allow-relay-chain]
commandmate ask <worktree-id> "<request>" --instance <antigravity instance> --headless [--mode plan|accept-edits] [--conversation <id>] [--timeout <seconds>] [--json]
```

| Option | Description |
|--------|-------------|
| `--instance <id>` | Target instance (`<agent>` or `<agent>-<n>`; a roster alias works too). **Name the target with this alone.** Defaults to the tool's primary instance. An alias two rows answer to is exit 2 |
| `--agent <agent>` | Ad-hoc tool for an instance the roster does not know (`claude` / `codex` / `gemini` / `vibe-local` / `opencode` / `copilot` / `antigravity` / `command-code` / `opencode-v2`) |
| `--timeout <seconds>` | Maximum time to wait for the reply (default 1800) |
| `--json` | Print the reply as JSON |
| `--async` | Do not wait: register a relay, print its ID and exit 0. The reply is delivered into `--reply-to`'s composer when the other turn ends |
| `--reply-to <target>` | Where an `--async` reply goes: `<worktree-id>[@<instance-id\|alias>]`, or `self` (the session running the command; the default) |
| `--allow-relay-chain` | Permit a relay opened while answering a relayed message (refused by default; chains stop at 3 hops). The next request after the reply to a relay you opened is not counted as a chain. But once the requesting session has received 10 replies to its own relays within the last 30 minutes, its next relay is refused with `RELAY_HOPS_EXCEEDED` (neither this flag nor a line typed by a person lifts it; it opens again once fewer than 10 replies remain within the last 30 minutes — later than 30 minutes after the oldest one if more than 10 are in the window. If it is urgent, ask with `send` without `--reply-to`) |
| `--allow-extra-session` | Skip the refusal (exit 36) when sending to a stopped session other than an open contract task's session. Ignored with `--headless` ([Do not start a session other than a contract task session](#do-not-start-a-session-other-than-a-contract-task-session-issue-4863)) |
| `--token <token>` | Auth token |
| `--headless` | antigravity only. Nothing is typed into a session: the CLI starts `agy -p` once in the worktree's directory (see "Headless ask" below) |
| `--mode <mode>` | With `--headless` only. agy's `--mode` (`plan` / `accept-edits`; `auto` is not usable on this account: exit 2) |
| `--conversation <id>` | With `--headless` only. The agy conversation to continue (the `conversation: <id>` of the previous stderr) |

There is deliberately **no `--auto-yes`**: turning another session's Auto-Yes on is a decision about that session's guard
rails, not part of asking it a question.

### Wait, or not

| Situation | Use |
|-----------|-----|
| The reply is **the next thing you need** (a review verdict, a finding) | `ask` (blocks and prints the reply on stdout) |
| You want to **end your own turn** without waiting | `ask --async`, or `send --reply-to`. The reply arrives later in your composer, prefixed with `[from <alias> / <worktree>]` |

The stdout of `--async` is the relay ID alone (`--json`: `worktreeId` / `instanceId` / `cliToolId` / `relayId` / `mode: "async"`).
See the open ones with [`commandmate relays`](#commandmate-relays); withdraw one with `relays cancel`.
Do **not** answer another session's confirmation dialog with `respond` on its behalf (a wrong number picks the default).

### Output

Stdout is the reply body. `--json` has this shape:

```json
{
  "worktreeId": "commandmate-issue-102",
  "instanceId": "codex",
  "cliToolId": "codex",
  "source": "history",
  "reply": "…",
  "askId": "0b6f3c1e-…",
  "attribution": { "state": "matched", "reason": null, "notified": false },
  "overlapped": true
}
```

`source` is `history` (the ledger tied the reply to this ask) / `none` (the reply was not collected). `overlapped` appears only when an overlap was found
([Do not stack `ask`s on one instance (Issue #3955)](#commandmate-wait)). On an upstream fault (exit 11), `--json` carries `upstreamFault`.

### Headless ask (`--headless`, Issue #4698)

`--headless` addresses agy (an antigravity instance) only, by default (a roster id or alias, or the primary `antigravity`; an id not on the roster that only the worktree's default tool answers as agy is exit 2). The CLI calls no send or state API (the server is only read: the target and the worktree list, and the current id for a historical worktree id): it starts
`agy -p "<request>" --output-format json [--mode plan|accept-edits] [--conversation <id>]` once in the worktree's directory, prints agy's `response`
on stdout and one `conversation: <id>` line on stderr (continue with `--conversation <id>`). `--json` prints `{response, conversationId, exitCode}`.
The guard's condition: sends to antigravity from an AI origin (a CommandMate session, an AI agent) are refused, and of them **only the headless ask** is
allowed from a terminal and an AI session (a CommandMate session, Claude Code) (the `CM_ANTIGRAVITY_USAGE` declaration is not read; it is always judged as a personal plan).
A Schedule run (`CM_RUN_ORIGIN=schedule`) and a caller of unknown origin are refused (exit 33; nothing is started). The tmux `send`, `ask`, `respond`, relay, Schedule and Auto-Yes guards are unchanged.
agy's child process carries `CM_RUN_ORIGIN=schedule`, so agy cannot ask agy again through `commandmate`.
It does not combine with `--agent`, `--async`, `--reply-to` or `--allow-relay-chain`; a body starting with `-` or over 10,000 characters is exit 2.

- **One at a time**: the machine lock `agy-headless` is taken without waiting. When another `ask --headless` is running it is **exit 35** (nothing started; ask again once it has ended)
- **Timeout**: past `--timeout` (default 1800 s, 1-86400) agy's whole process group gets SIGTERM, then SIGKILL if anything is left after a 5 s grace; the lock is released once the group is seen gone (`kill(-pgid, 0)` is ESRCH), and the exit is 124. After agy ends by itself, what it left in its group is ended the same way before the CLI returns (the answer stays agy's exit code and JSON). A signal such as Ctrl-C while stopping (an automatic stop included: the timeout, the output limit, the clean-up after agy ended) skips the rest of the grace and goes on to SIGKILL, even the first one (the first while agy runs starts the stop with the grace, a second skips it; the watch after SIGKILL is never skipped). When the group is still not seen gone 5 s after SIGKILL, stderr says "could not stop agy's process group (pgid N)" and the exit is 1 (the lock's release is tried; 1 whatever the cause. When the lock's release did not answer `released`, it does not say "The lock is released" but that the lock was not released, and that the next `ask --headless` tries to recover it and exits 1 if it cannot read it)
- agy exiting non-zero, or JSON that cannot be read, is exit 1 (`--json`'s `exitCode` carries agy's value)
- Known limit: when the CLI is SIGKILLed, agy's process group may be left running; the lock is recovered, so the next run may overlap it
- Known limit: a group SIGKILL cannot end (EPERM, an uninterruptible wait) is not stopped. It is the exit 1 above and the lock is released (when it can be), so the next run may overlap it (check that the group is still agy — the rows whose PGID is `<pgid>` in `ps -A -o pid,pgid,command` (without `-A`, agy detached from the terminal is not listed) — then end it with `kill -KILL -<pgid>` before asking again; not by the number alone, as the PGID can be reused, below)
- Known limit: the group is watched by its PGID number only; once it is gone, the same number given to another group is not told apart

Headless exit codes (some differ from the tmux `ask` table below):

- **0**: agy answered; stdout is the `response`
- **1**: agy exited non-zero (`--json`'s `exitCode` carries agy's value), its JSON could not be read, agy could not be started, its output passed the limit, the lock could not be read, the lock could not be taken (its root or queue is not writable, for example), or agy's group could not be stopped (stderr says which). → Read stderr (when the lock could not be read or taken for a permission reason (`EACCES`, `EPERM`, `EROFS`), check, as stderr's second line says, that the lock's root and what is in it belong to you and are writable with `ls -la <root>`, then ask again; when the lock's root itself is a file (`EEXIST`), move it aside (`ls -la <root>`), then ask again; when the lock's root or one of its parents is not a directory (`ENOTDIR`), check them with `ls -la` or set `CM_VERIFY_LOCK_ROOT` to a directory, then ask again; for any other reason the second line asks you to report the first line, with its reason, if asking again gives the same error)
- **2**: Bad arguments, or the target is not an agy instance; nothing was started. → Fix the arguments or `--instance`
- **33**: The origin is a Schedule run or unknown. **Not about the declaration** (`CM_ANTIGRAVITY_USAGE` does not lift it); nothing was started. → Ask from a terminal or an AI session
- **35**: Another `ask --headless` holds the lock; nothing was started. → Ask again once it has ended
- **124**: `--timeout` ran out. When stderr says "ran out before agy was started", agy was **not started** (the reads used it up); "did not finish within" means agy's group was stopped; "--timeout reached before the server answered" means it ran out while reading the target or the list, and agy was **not started**. → Ask again with a fitting `--timeout` (`capture` shows nothing of it)
- **129 / 130 / 143**: The CLI got SIGHUP / SIGINT / SIGTERM and stopped agy's group

### The reply is read by this ask's id (Issue #4344)

`ask` makes an id for each request, puts it on the send, and after the turn reads the reply **by that id** (never "the newest reply after the send", never the screen).
It applies to the tools the server reports in `GET /api/asks/capabilities` (today `claude` and `codex`, at or above the versions the server observes).
The reply is printed only when the server's ledger (`GET /api/asks/:askId`) ties the transcript's input to the completed turn that answered **this request alone**
(`attribution.state` is `matched`). Otherwise the reply is not collected: **exit 0, empty stdout, `"reply": null` in `--json`**, and one `reply not collected (<state>/<reason>): …` line on stderr.

| `attribution.state` / `reason` | Meaning | Send |
|---|---|---|
| `matched` | The reply is printed. `notified: true`: the turn also took a background-task notification (the reply may react to it) | with the id |
| `unavailable` / `tool_unsupported` | A tool asks cannot be attributed on (`copilot`, `gemini`, `vibe-local`, `opencode`, `antigravity`, `command-code`, `opencode-v2`, …). Also `claude` / `codex` when they are off for their version: then `--json` adds `attribution.toolVersion` (below) | as before |
| `unavailable` / `server_unsupported` | An older server (`/api/asks/capabilities` answers 404). Usually the CLI was updated (`npm i -g`) but the running server was not restarted: restart it with `commandmate stop` then `commandmate start --daemon` (`commandmate update` does not restart a server when the CLI is already current) | once, with the old body |
| `unavailable` / `slash_command` | A body starting with `/`, `!` or `#` (an id in front would turn the command into text) | body as it is |
| `ambiguous` / `shared_turn`, `turn_open_at_send` | The answering turn also took another input, or a turn was open at the send | with the id |
| `unmatched` / `absorbed_mid_turn`, `turn_incomplete`, `grace_expired`, `send_unknown`, `body_truncated`, `history_missing`, … | The turn could not be tied to this request (`grace_expired`, `turn_incomplete` and `send_unknown` are what was still undecided 15 s after the turn ended; nothing is written to the ledger) | with the id |

When the reply was not collected, look at the other session's screen with `capture <id> --instance <id> --pane` (`ask` never reads the screen as a reply).
Wait failures (exit 10, 11, 21, 124) are as before and read no ledger. `--async` carries no id and is unchanged.

**Why a tool is `tool_unsupported`** (stderr says which; `--json` has `attribution.toolVersion` only for the version cases):

| Cause | stderr (after `<tool>: `) | `attribution.toolVersion` | What to do |
|---|---|---|---|
| The tool has no ask attribution (not in the server's table) | `this tool has no ask attribution` | absent | Use one of the alternatives below |
| `claude` / `codex` older than the server's minimum (`claude` 2.1.239, `codex` 0.167.2) | `its version <installed> is older than <minimum>, the minimum for ask attribution` | `{ "state": "too_old", "minimum": "2.1.239", "installed": "2.1.200" }` | Update the tool. The server re-reads versions within 30 s |
| `claude` / `codex` whose installed version the server could not read (not reported, not `x.y.z`, or the probe failed) | `its installed version could not be read (ask attribution needs <minimum> or newer)` | `{ "state": "unreadable", "minimum": "2.1.239", "installed": null }` | Check that the tool runs with `--version` where the server runs. A failed probe is retried after 30 s |

`attribution.reason` stays `tool_unsupported` in every case (its value and the other keys are unchanged). The table's version readings come from `GET /api/asks/capabilities`'s
`versions` (`{ "<tool>": { minimum, installed, state: "ok" | "too_old" | "unreadable" } }`); a server without it (before this change) gives only `this tool has no ask attribution`.

**Getting the reply of a tool `ask` does not attribute.** `ask` still sends, it only does not print the reply. The stderr line names the relay, and — for the tools `reply` answers for — `reply … --since <this ask's send time>`. To have the reply:

| Way | Commands | What comes back |
|---|---|---|
| A relay (no wait) | `commandmate ask <worktree-id> "<request>" --instance <id> --async` | When their turn ends, the reply arrives in your composer as `[from <alias> / <worktree>]`. The transcript turn row for `claude`, `codex`, `antigravity`, `command-code`, `opencode`, `opencode-v2`; the screen scraper's row for `copilot`, `gemini`, `vibe-local`. Not tied by an id: send one at a time (overlaps are noted as `overlap=`) |
| Send, wait, read the ledger | `commandmate send <worktree-id> "<request>" --instance <id>` → `commandmate wait <worktree-id> --instance <id>` → `commandmate reply <worktree-id> --instance <id> --since <ISO time taken before the send>` (always pass `--since`: without it `reply` can return the previous turn's answer) | The newest transcript turn row after `--since` for `claude`, `codex`, `antigravity`, `command-code`, `opencode`, `opencode-v2`. Always empty for `copilot`, `gemini`, `vibe-local` |
| Look at the screen | `commandmate capture <worktree-id> --instance <id> --pane --tail 80` | What is on their screen (all tools; you judge which turn it is) |

A request with an id is always multi-line, so a `claude` pane shows `[Pasted text …]` and a `[cmate-ask v1 <id>]` line (design §7 (b); the meaning is unchanged).
The chat History does not show the id line.

### Exit codes

`wait`'s exit codes, plus 11, 32, 33, 34, 35 and 36 that `ask` adds.

| Code | Meaning | Next action |
|:----:|---------|-------------|
| 0 | The turn ended (`--async`: the relay was registered). Stdout is the reply (empty when it was not collected; see "The reply is read by this ask's id" above) | When `reply` is `null`, read the reason on stderr |
| 1 | Server not running etc. (DEPENDENCY_ERROR) | `commandmate start --daemon` |
| 2 | Bad argument, ambiguous alias, **a relay refusal** (reason on stderr; same number as CONFIG_ERROR), or the other session is on a prompt and the body was not sent | Read stderr; do not resend |
| 10 | The other session is waiting on a prompt; stdout carries the prompt JSON | Report it; do not `respond` for it |
| 11 | **UPSTREAM_FAULT**: the turn never ran. stderr and `--json` carry `id=…` (`ask` always runs with `failOnUpstreamFault: true`). `id=context-limit`: the conversation is over the model's limit — `instances <id> kill <instance>` and ask again in a fresh session. `id=model-capacity`: send to another instance or model (#3936) | Wait a while or change the target, then ask again |
| 21 | Nothing was running to ask | Check the roster with `instances <id>` |
| 32 | **ROLE NOT_SENT**: the role condition does not hold; the body was not typed | Review the role settings |
| 33 | **TOOL POLICY DENIED**: the guard refused a send or an `--async` relay to antigravity; nothing was typed ([Guard on sends to Antigravity](#guard-on-sends-to-antigravity-issue-4437)). `--json` has `sent: false` and `refusal`. A `--headless` 33 is not about the declaration (the headless exit codes above) | Do not resend; ask a person whether a declaration is needed (a `--headless` 33 is not lifted by a declaration: ask from a terminal or an AI session). `auto-yes --enable` refusals are also 33 |
| 34 | **SEND TARGET CHANGED**: the target changed (or could not be confirmed) mid-send, so the send was stopped and the message was not delivered (`sendOutcome: not_sent`; [When the target changes mid-send](#when-the-target-changes-mid-send-issue-4534)) | Read the roster again, then ask again. `sendOutcome: unknown` is 99 (check the pane first) |
| 35 | **HEADLESS BUSY** (`--headless` only). See the headless exit codes in [Headless ask](#headless-ask---headless-issue-4698) above | Follow the headless exit codes above |
| 36 | **EXTRA_SESSION_REFUSED**: refused because the destination is a stopped session other than an open contract task's session (409 `EXTRA_SESSION_REFUSED`, `sendOutcome: not_sent`). Nothing was started or typed ([Do not start a session other than a contract task session](#do-not-start-a-session-other-than-a-contract-task-session-issue-4863)). `ask --json` carries `sent: false` and `refusal` | Send again to that task's session with the `--agent <tool> --instance <id>` in the reason, or pass `--allow-extra-session` (`--headless` is not covered). A 409 without `sendOutcome: not_sent` is 99 |
| 99 | Unexpected error | — |
| 124 | Timed out. When the send itself returned past the deadline, the message **was sent** (stderr says so). With `--headless`, see the headless exit codes above (stderr tells before start from while running) | Look with `capture <id> --instance <id> --pane --tail 80`; **do not resend** (`--headless` shows nothing in `capture`: follow the headless exit codes above) |

### Related sections

The finer behaviour of `ask` is in these sections under [`commandmate wait`](#commandmate-wait) (headings unchanged):

- Do not stack `ask`s on one instance (Issue #3955)
- Relay delivery bound to its send (Issue #3957)
- `ask` upstream faults and `id=context-limit` (Issue #3011)

---

## commandmate relays

Shows, withdraws and settles the **waits (relays)** that `ask --async` / `send --reply-to` create.

> **Antigravity (agy) caution (#4438)**: do not send tasks from another AI agent to agy on a consumer-plan sign-in through relays (`ask`, `send --reply-to`) (from an AI, ask with [`ask --headless`](#headless-ask---headless-issue-4698)). Section 6 of the [Google Antigravity Additional Terms of Service](https://antigravity.google/terms) and the [official FAQ](https://antigravity.google/docs/faq) restrict using it through third-party software or agents (a caution from the terms as of 2026-11-16). If you use agy with an API key or Gemini Enterprise, declare it by setting the server's environment variable `CM_ANTIGRAVITY_USAGE` to `api-key` or `enterprise` (unset means a consumer plan). The server reads it at startup, so restart the server after changing it (`commandmate stop`, then `commandmate start --daemon`). Setting it only in the environment where you run the `commandmate` CLI has no effect. The declaration is your own: CommandMate does not read your credentials to check it.

> **Since #4437**: on a server with no declaration, a relay with antigravity at either end cannot be opened (exit 33; the first stderr line is `Error [RELAY_TOOL_POLICY_DENIED]: …`; nothing is sent). See [Guard on sends to Antigravity](#guard-on-sends-to-antigravity-issue-4437).

### Usage

```bash
commandmate relays [--worktree <id>] [--instance <id>] [--id <relay-id>] [--json]
commandmate relays cancel <relay-id> [--json]
commandmate relays resolve <relay-id> --payload <id> --attempt <id> (--confirm | --retry | --discard) [--json]
```

| Option | Description |
|--------|-------------|
| `--worktree <id>` | Worktree to list (defaults to the session running the command) |
| `--instance <id>` | Agent instance inside `--worktree` (id or roster alias) |
| `--id <relay-id>` | Show one relay, closed ones too (`send=` / `overlap=` / `hold=`) |
| `--json` | JSON output |
| `--token <token>` | Auth token (works on `relays` and on its subcommands) |

### Subcommands

| Subcommand | Description |
|------------|-------------|
| `relays cancel <relay-id>` | Withdraw an open relay and stop its later deliveries. A relay being delivered right now is 409 (exit 2); a closed one is exit 2 too. It cannot take back a delivery already held as uncertain, which may have reached the composer |
| `relays resolve <relay-id>` | Settle a delivery held as **uncertain** after looking at the requester's pane. Needs `--payload <id>` and `--attempt <id>` (`payload=<kind>:<id>` and `attempt=<id>` from `relays --id`) and exactly one of `--confirm` (it arrived), `--retry` (it did not: queue it again) or `--discard` (drop it, send nothing) (Issue #4082; npm 0.49.3 and later) |

The listing's columns are `<relay-id> <state> <requester> <- <worker> hops=<n> expires=<iso>`, followed as needed by `send=` /
`overlap=` / `hold=` / `delivery=` / `payload=` / `attempt=` / `reason=` / `check=` / `pending=` / `blocked=` (`pending=` /
`blocked=` are #4105, and the `# closed, notice not delivered yet` group for an expiry notice that is still stopped is #4193;
both npm 0.50.0 and later). States are `pending` / `prompt` / `delivered` / `expired` / `cancelled`.

Exit codes: 0 on success, 2 (CONFIG_ERROR) for a bad argument or a refused relay operation, 1 when the server is not running, 99 for an unexpected error.

### Related sections

The finer behaviour of relays is in these sections under [`commandmate wait`](#commandmate-wait) (headings unchanged):

- Relay delivery bound to its send (Issue #3957)
- An uncertain delivery is never resent automatically (Issue #4064)
- Resolving a hold (Issue #4082)
- Telling, showing and counting holds (Issue #4082)
- A delivery stopped by the requester's confirmation dialog (Issue #4105)

---

## commandmate prompt

Observe, once and in a machine-readable form, the screen an agent is stopped on (Issue #3755). Use it instead of guessing from `capture --pane`.

### Usage

```bash
commandmate prompt <worktree-id> --instance antigravity          # human-readable
commandmate prompt <worktree-id> --instance antigravity --json   # schemaVersion-tagged JSON
```

Without `--instance` the worktree's default (primary) instance is read. There is no `--agent`.
The payload is `promptObservation` of `GET /api/worktrees/<id>/current-output?observe=1` (present only with `observe=1`).

### Screen kinds (`screen.kind`)

| kind | Screen |
|------|--------|
| `antigravity-trust` | agy's launch-time folder trust screen (`Do you trust the contents of this project?` / `> Yes, I trust this folder` / `No, exit`). `approvalTarget` is the folder |
| `antigravity-model-picker` | agy's `/model` picker (`Switch Model`) |
| `antigravity-permission` | agy's numbered permission dialog (running a command, creating a file). `approvalTarget` is the command block |
| `antigravity-slash-menu` | agy's slash-command popup |
| `composer` | No confirmation (at the input box) |
| `none` | No confirmation (working, not at the input box either) |
| `unknown` | Something waits on a human and no measured reading names it. Check it with `capture --pane` |

The kinds are a vocabulary of their own, separate from `promptData.type` and `sessionStatusReason` (`antigravity_selection_list`, …). Do not make those values a send condition.

To answer a screen only while it is still the one observed, pass its kind and token to [the strict `respond`](#strict-mode-answer-only-the-screen-you-observed---expect-screen-issue-3756).

### Main fields

| Field | Meaning |
|-------|---------|
| `schemaVersion` / `observedAt` | Payload version / when the observation was made (epoch ms) |
| `target` | What the server resolved (`worktreeId` / `cliToolId` / `instanceId` / `sessionName` = the pane / `resolvedBy`) |
| `session.generation` | The agent process generation this server launched (epoch ms); null for one running since before a server restart |
| `status` | `observed` (the screen was read, including when nothing asks) / `unavailable` (no running session) |
| `screen.token` | The observation token. Short-lived (120 s), single use, and bound to the instance, session generation, pane, appearance of the screen, kind, question, options, approval target and highlighted option. Null for `composer` / `none`, for `unknown`, and when the session generation is not known (an agent running since before a server restart). A screen that goes away and comes back with the same words between two observations counts as the same appearance |
| `screen.tokenWithheld` | Why `token` is null: `no-decision` (nothing asks) / `unknown-screen` / `no-session-generation`. Null when a token was issued |
| `screen.appearedAt` | When this appearance of the screen was first observed (epoch ms; bound by the token). Null with no token |
| `screen.question` / `options` / `selectedPosition` / `approvalTarget` | Question, options (1-based), current selection, approval target |
| `screen.answerVia` | How it is answered: `screen` (keys via `respond`) / `api` (a decision) / `strict` (agy's folder-trust screen: answered by `respond --expect-screen`) / `terminal` (`respond` cannot answer it today) / `none` |
| `autoYes.enabled` / `pollerActive` | Whether Auto-Yes is on / whether the server's poller runs |
| `autoYes.pollerRecord` | What the poller (or the permission hook) last recorded as withheld. `screenCorrelation` relates it to this screen; the record names no screen, so it is `unknown` / `type-mismatch` / `no-prompt-on-screen` |
| `autoYes.contractEvaluation` | The contract's policy applied to this screen **now** (`policy-withholds` + reason / `base-withholds` + reason / `policy-permits` / `no-base-answer` / `not-evaluated`). `base-withholds` (Issue #3822) means the base rules withheld the answer before the contract was read, with or without a contract (today only `allow-once-unidentified`; changing the contract does not bring the answer back). Reasons use the `AutoYesSuppressionReason` words ([reason table](#autoyeslastsuppression-observing-a-policy-suppression-issue-1684)) |
| `lastSend` | How the last send to this instance ended (Issue #3759): `{ at, state, reason }`. `state` is `not-sent` (it failed before any key of the body was typed, e.g. `prompt-not-ready`) / `sent` (the submit was confirmed) / `indeterminate` (it failed after part of it may have been typed, or the outcome could not be read back; `reason: composer-residue` when the body is still in the composer; `prompt-unreported` when, on a new claude session's first send, the composer no longer showed the body after Enter but claude never reported the prompt with `UserPromptSubmit` (Issue #4035) — the body may still have been submitted (for example where only `SessionStart` arrives and the http `UserPromptSubmit` hook does not), so check with `commandmate capture <worktree-id> --pane` before resending; the screen is read once more right before failing and a generating screen makes it `sent` (Issue #4048); a session recreated while the send waits after its Enter is `indeterminate`, not `not-sent` (`session-replaced`), since the old process may have taken it (Issue #4048); a `sent` record turns `found-in-composer` when the next send finds that body still in the composer (claude only, and only the record of the send whose body it is; other tools only log the warning and keep `lastSend`, Issue #4048) — only while that send runs; the lasting record is the warn log `pre-send-found-submitted-body`); `dispatch-unknown` when opencode's HTTP delivery could not say whether it arrived and the send stopped without keyboard input or a second HTTP send (Issue #4535 — the body may be there, so check with `commandmate capture <worktree-id> --pane` before resending). Null when this server has no record since it started; absent from an older server . The `not-sent` reasons include, besides `prompt-not-ready`, those from the input lock (Issue #3945): `input-lock-timeout` (the wait limit passed) / `session-replaced` (the session was recreated while waiting) / `input-lock-lost` (the lock's ownership was lost mid-input), `recheck-failed` (the re-read just before typing failed), `agent-not-in-foreground` (Issue #4300: the agent has exited and the pane is back at its shell, so nothing was typed; stop the instance's session with `commandmate instances <worktree-id> kill <instance-id>` and send again), `opencode-v2-model-unconfirmed` (Issue #4775: on an OpenCode V2 session CommandMate had just launched, the composer's model row did not settle within the limit (15 s), so nothing was typed; the send API answers 500 with `sendOutcome: not_sent` and the CLI exits 99; check the model with `commandmate capture <worktree-id> --pane` and send again — [see the note](#input-that-overlaps-a-send-input-lock-3952)), `opencode-v2-model-launch-refused` (an OpenCode V2 `--model` launch could not open its TUI on a conversation with that model) and `opencode-v2-session-model-unconfirmed` (that conversation's model or the composer's model row could not be confirmed right before typing; Issue #4775 — [opencode-v2's `--model`](#opencode-v2s---model)), `relay-reservation-lost` (Issue #3992: the reservation of the bound relay a `--reply-to` / `ask --async` send went in under was lost — cancelled, expired or taken by another send — right before the body), `tool-policy-denied` (Issue #4437: the tool usage policy refused a send to antigravity; the CLI exits 33), `target-changed` (Issue #4534: the target changed, or could not be confirmed, mid-send and the send was stopped — `not-sent` when no body input had started and no dispatch with an unknown result was outstanding, `indeterminate` otherwise; the CLI exits 34 for `not-sent`), `fence-misuse` (Issue #4534: the send's fence was used wrongly — a CommandMate bug, not the target's; the state is decided as for `target-changed`), and `paste-not-started` (Issue #4031: a long body sent as one paste could not be loaded into the tmux buffer — `load-buffer` failed, so `paste-buffer` never ran; `not-sent` with or without a relay, and the send API's `sendOutcome` is `not_sent`; a failed `paste-buffer` stays `indeterminate` (`send-error`) / `unknown`); none of them typed any key of the body. The unsent bar's Clear (`POST /api/worktrees/:id/clear-composer`) returns 409 `INSTANCE_INPUT_BUSY` when it cannot get the same input lock or the session was recreated (wait a moment and retry), and returns HTTP 200 with `cleared: false` when the text could not be cleared |

**`lastSend` is not "the send that finished last" (Issue #4065).** When sends overlap, it follows the order in which the input lock was granted (its generation). It is not necessarily the reading request's own outcome (a request's own outcome is in the `send` error and the send API's `sendOutcome`).
- The record of a send that was granted the lock (including a `not-sent` refused after the grant, before the body) is not kept when a send granted the lock later already has a record for the same instance.
- A `not-sent` refused before any lock was granted to it (another server's session, a session still starting, a failed start, the prompt guard, a failed copilot `/model`, a lock wait that ran out, and the like) is not kept when a send granted the lock after that request began already has a record. A refusal on its own is recorded as before.
- When an old send fails late, after its Enter, its outcome is kept unless a send granted the lock after it already has a record (also after the session was recreated).
- **Paths kept in the order they finish**: copilot's selection-list commands and `/model`, and opencode's HTTP delivery (including its switch to keyboard input once the dispatch is confirmed not sent) have no lock order, so they are recorded in the order they finish (and do not move the lock order either).
- The order lives only in the server process and is forgotten with the records on a restart. A worktree ID migration drops them rather than moving them. At most 1024 instances are tracked; an instance pushed out loses its record and its order together. The published fields stay `{ at, state, reason }`, and `at` is not an order.

**When opencode's HTTP delivery cannot say whether it arrived (Issue #4535).** When the post to the opencode server (`prompt_async`) gets no answer, a 5xx, a 3xx or a 2xx other than 204 and the shell's `200 text/html`, or the read-back finds other text under the same id or never settles, the body may already be there, so CommandMate neither switches to keyboard input nor makes a second HTTP send (the path text sent when an image could not be attached). The send fails: `lastSend` is `indeterminate` (`reason` `dispatch-unknown`) and the send API answers 500 with `sendOutcome: "unknown"` (the CLI exits 99). Check with `commandmate capture <worktree-id> --pane` before resending. It switches to keyboard input only when opencode refused the post (a 4xx, or the web UI's shell `200 text/html`; any other HTML 2xx, such as a 201 or 202, counts as "cannot say") or all four read-backs (the waits between them add up to 350 ms, and each read is bounded at 5 s) answered "no message with that id" (404). A target that changed during the send is still 409 `SEND_TARGET_CHANGED`: the answer's `reason` is why the fence refused (`target-gone` and the like) and `lastSend.reason` is `target-changed`. `sendOutcome` is `"not_sent"` when no body input has started and no dispatch with an unknown result is outstanding (a refusal before any dispatch, or the first POST refused with a 4xx and the fence stopping the send before the body is typed), and `"unknown"` once body input has started or while a dispatch with an unknown result is outstanding (a POST that got no answer, for one).

**Whatever `lastSend` says, CommandMate never resends.** The sender — you or the supervising agent — does. Resend a `not-sent` message yourself once the input prompt is back. **Do not resend an `indeterminate` one** before checking the pane with `commandmate capture <worktree-id> --pane` (is the body still in the composer, or was it already submitted?); resending blind can deliver it twice. A `send` that fails with `prompt not ready` and the like carries the same state in its error (`[send state: not-sent (prompt-not-ready): …]`). The send API's failure answer carries `sendOutcome` even when the send is not tied to a relay, whenever the failure was recorded as its `lastSend` (`not_sent` for `not-sent`, `unknown` otherwise; another server's session (409), a session still starting (503 `SESSION_STARTING`) and a failed start are `not_sent`; a refusal that records nothing carries one by the rule below since Issue #4535), and the CLI prints one stderr line saying either that it is safe to send again or to check with `commandmate capture <worktree-id> --pane` first (Issue #4011). **Refusals that record nothing, and a settle that failed (Issue #4535).** An answer the route gives before entering the send service (404 for a missing worktree, 400 for the body's reading and checks, 409 `ASK_ID_CONFLICT`, 400 `RELAY_BIND_INVALID` / 500 `RELAY_BIND_FAILED`, 400 `model_refused`, 400 `INVALID_PATH`, an unexpected 500 in the route, …; no attempt is recorded, so `lastSend` does not change) carries `sendOutcome: "not_sent"` from one rule, not one per refusal (status, `code` and message unchanged). 409 `RELAY_BIND_CONFLICT` (another attempt holds the bound relay) is `"unknown"` — that copy may have arrived, so the relay, the note and Auto-Yes are left alone until checked. The brief choice 409 carries `code: "brief_choice"` and `sendOutcome: "not_sent"` (`error` keeps its value). When the bound relay's ledger could not be written (the settle failed), `sendOutcome` stays the send's fact and the answer adds `relaySettled: false` (absent when it was written). When that write failed for a send that was not sent (`not_sent`), it is tried again, together with that send's brief and ask records, when the next `send`, `ask` or send from the screen to the same destination (worktree and instance) comes in — not on a relay reply's delivery or a Timer's send, and not after a server restart. At most 8 per destination wait for this; past that the oldest are given up and end as they did before there was a retry (Issue #4961). The ledger says `failed` only for an attempt that can say nothing was typed; a relay whose attempt was recorded `indeterminate`, even before the body's input started, stays `unknown`. A `/api/*` request that fails authentication gets 401 `{ error: "Unauthorized", code: "AUTH_REQUIRED" }`, and one the IP restriction refuses gets 403 `{ error: "Forbidden", code: "IP_DENIED" }` (neither reached a route, so nothing was sent; screen paths outside `/api/*` are unchanged).

**A missing record (`pollerRecord: null`) does not mean Auto-Yes can answer.** A poller that never reached the screen records nothing either (Issue #3746).
`policy-permits` says only that the contract would not stop it; the poller's other gates (the tool-specific dialog reader, …) are not part of it.

### Exit Codes

| Code | Meaning |
|:----:|---------|
| 0 | The screen was read (including no confirmation and `unknown`) |
| 21 | No running session (nothing to read) |
| 1 / 2 / 99 | Connection / argument / unexpected errors (99 also for a server too old to send `promptObservation`) |

---

## commandmate respond

Respond to an agent's prompt.

```bash
commandmate respond <worktree-id> "yes"          # Yes/No
commandmate respond <worktree-id> "2"            # Multiple choice (number)
commandmate respond <worktree-id> "text"         # Free text
commandmate respond <worktree-id> "yes" --instance codex     # Specific instance
```

### Strict Mode: Answer Only the Screen You Observed (`--expect-screen`, Issue #3756)

With `--expect-screen <kind> --observation <token>`, the server answers only when a capture it takes **just before
sending** still shows `<kind>` and the observation token printed by [`commandmate prompt`](#commandmate-prompt) still
verifies. Otherwise it sends **nothing** and exits 40.

A person's step: an AI agent does not respond to agy's screen (docs/orchestrate/antigravity.md).

```bash
commandmate prompt <worktree-id> --instance antigravity --json        # read kind, options, token, approvalTarget
commandmate respond <worktree-id> "Yes" --instance antigravity \
  --expect-screen antigravity-trust --observation <token> \
  --expect-target "<the folder approvalTarget showed>" --json
```

- It goes to its own endpoint, `POST /api/worktrees/<id>/prompt-response/strict`. An older server without it is a
  **stop** (exit 40, `strict_endpoint_missing`); it never falls back to the unchecked `/prompt-response`
- The kinds it answers are `antigravity-trust` (the folder trust screen) and `antigravity-permission` (the numbered
  permission dialog). `antigravity-model-picker` (its effort row is not read), `antigravity-slash-menu` and `unknown`
  are refused before any key
- **While the instance's Auto-Yes is on, `antigravity-permission` cannot be answered strictly** (exit 40,
  `auto_yes_active`): the poller answers the same dialog itself, and an Enter could land on the screen that follows.
  Turn it off first with `commandmate auto-yes <worktree-id> --disable`. While it is on, the same holds for a tool the
  server's settings stop (`CM_AUTOYES_DIALOG_GATE=…=stop`). `antigravity-trust`, which Auto-Yes never
  answers, can be answered with Auto-Yes on
- A trust screen also requires its **folder (`approvalTarget`) to equal `--expect-target`**. Without
  `--expect-target` nothing is sent and the folder on screen comes back as `observedTarget`. A trust screen whose
  folder could not be read is refused
- `--observation` is the observation token, not the auth `--token`. It is used up before the first key (a send that
  then fails cannot reuse it). After a refusal, observe again with `commandmate prompt`
- Before any key, the fresh capture is checked for: the kind, the token (pane, session generation, appearance of the
  screen, options, highlighted option), the folder, the option the answer names, **the screen being open at the
  bottom of the pane** (no input box under it, `↑/↓ Navigate` at the end — a trust screen quoted in a reply still
  being generated is not answered), and the launch not handling the trust screen itself. The launch's owed Enter
  (#3757) is dropped once the strict respond answers the trust screen, so the two never both answer it
- **This is not a way to get auto mode's permission.** It guarantees only that an answer cannot land on a screen it
  was not meant for; whether the approval may be given is for the user's permission rules. Do not retry an action
  auto mode refused through this flag

#### Answering an Unnumbered Screen

The trust screen numbers no option. Answer with the **option's label**; it is sent only when it matches exactly one
option visible on screen (case and spacing aside; with no exact match, a leading match up to a word boundary —
`Yes` → `Yes, I trust this folder`). What is sent is **Up/Down and Enter**, not text: the screen is read again after
every arrow, and the next key goes only while it is the same screen with the highlight where the keys put it.

- An option number and `--default` are refused (exit 2)
- A label matching two or more options, a screen with repeated labels, and an option outside the visible rows are refused
- On the numbered `antigravity-permission`, an option number works too

#### Outcome and Operation IDs

After the Enter the screen is read for a few seconds and `outcome` says what it did: `advanced` (nothing asks any
more: the input box, or working) / `next-prompt` (another confirmation) / `session-ended` (the session is gone — agy
exits when the trust screen is answered `No, exit`) / `unchanged` (the same screen) / `indeterminate` (unreadable, or
`unknown`). `advanced`, `next-prompt` and `session-ended` are success (exit 0); a screen that stayed is never answered
again automatically.

After an answer that itself exits agy (`No, exit`, the second of the trust screen's two options; a screen in another
order, with another number of options or other wording has none), the tmux session stays up with the shell in it and
the screen reads as `unknown`. When the pane's foreground command is a shell again (`zsh`, `bash`, ...), that is
`session-ended` even though the screen reads as `unknown`. After any other answer (`Yes`, or an answer to a permission
dialog) a shell in front is agy falling over, not the answer, and stays `indeterminate` (exit 41). A read after the
Enter that failed is never overridden: `indeterminate`. A foreground command
that cannot be read, or is still agy, is `indeterminate` too.

Without `--operation-id <id>` a new id is used each time. Ids are kept per worktree and instance (session), together
with what the request asked (kind, answer, token, `--expect-target`). Sending an operation that sent keys (exit 0 / 41)
again with the same id and the same arguments returns the stored result (`replayed: true`) and **sends nothing twice**
(for 10 minutes; a server restart forgets it). The same id with different arguments sends nothing and exits 41
(`operation_id_conflict`). An exit-40 result (nothing sent) is not kept, so the answer can be corrected and sent again
with the same id. When the answer was lost (exit 41, `response_unknown`), re-run with the same `--operation-id` and
arguments to read that operation's result. A server that could not be connected to at all (connection refused, …) never
got the request: exit 40 (`server_unreachable`).

`--json` prints exactly one result object on stdout (`code` / `delivery` (`not-sent` / `partial` / `sent` /
`indeterminate`) / `reason` / `expectedKind` / `observedKind` / `observedTarget` / `operationId` / `answer` /
`keysSent` / `outcome` / `highlightLeftAt`). Explanations go to stderr.

`highlightLeftAt` (`{ position, label }` or `null`) says, for an exit 41 that stopped before its Enter (`delivery:
partial`), where the arrow keys left the highlight, as the last read of the same screen showed it; the `message` ends
with it too. On agy's permission dialog it can be a `(Persist to settings.json)` option, which an Enter at the pane
would then choose. The keys are not walked back. It is `null` when the Enter was sent, when nothing was sent (exit 40),
and when the position is not known (the screen changed, or a key was sent and not read back). A result the CLI makes
itself (`response_unknown`, `server_unreachable`, …) and a result from an older server without the field leave it out.

Who answered (the agent the CLI runs in, `agent:<worktree>/<instance>`, or `cli`), which screen and which option are
recorded in server.log (`strict-prompt-answered` / `strict-prompt-response-refused`) and, once any key was sent, in
the task's history (`prompt_answered_human`, with the reason code when it stopped short). Who answered (`answeredBy`)
is **self-reported** by the CLI from its environment; the server does not verify it.

#### Residual Race

Checking and sending are not atomic. Strict answers to one instance are serialised on the server and the screen is
read again between keys, but a key typed at the pane, or a change on the tmux side, between the last check and the
next key is not seen. A screen that goes away and comes back with the same words between two observations counts as
the same appearance (`screen.token` of [`commandmate prompt`](#commandmate-prompt)).

### Exit Codes

| Code | Meaning |
|:----:|---------|
| 0 | Response sent successfully |
| 2 | Argument errors; in strict mode also `--default`, a number on an unnumbered screen, or only one of `--expect-screen` / `--observation` |
| 33 | The guard refused an answer to antigravity (plain and strict alike; checked before strict mode's 40 and 41). **Nothing was typed**. Strict mode's `--json` has `sent: false` and `refusal` ([Guard on sends to Antigravity](#guard-on-sends-to-antigravity-issue-4437)). Sending again gives the same result (`auto-yes --enable` refusals also exit 33) |
| 40 | Strict mode: the screen did not match or could not be checked. **Nothing was sent** (kind, token, folder or label mismatch, capture failure, an older server, …). Observe again with `commandmate prompt` |
| 41 | Strict mode: keys were sent (or may have been) and the result is not confirmed. **Do not send again**; look at the pane. Even at 41, when `reason` is `operation_in_progress` / `operation_id_conflict` nothing was sent (`keysSent` is 0; `delivery` reads `indeterminate` but nothing was sent); fetch the result again under a different ID |
| 99 | Prompt already dismissed (`prompt_no_longer_active`) / the answer was not sent (`answer_not_delivered`) or stopped part-way (`answer_input_lost`, see below) / the session's state could not be read (`session_state_unreadable`, Issue #5027; the answer was not sent) |

#### An answer not delivered, and one stopped part-way (Issue #3975)

An answer that waited while a send or another answer held the input lock ([input lock (#3952)](#input-that-overlaps-a-send-input-lock-3952)) can end in one of two ways. Both exit 99, but the next step is the opposite:

| Reason | Printed | Meaning and next step |
|--------|---------|-----------------------|
| `answer_not_delivered` | `Error: Answer was not sent. Reason: answer_not_delivered (…). Nothing was typed, so it is safe to run respond again.` | Stopped before the first key. **Not one key reached the pane**; running the same `respond` again is safe |
| `answer_input_lost` | ``Warning: The answer may have been only partly typed (reason: answer_input_lost): … Check the screen with `commandmate capture <id> --instance <instance> --pane --tail 40` before answering again.`` | The session was replaced part-way through the keys and the rest were not sent. **Some of it may have reached the agent**; look at the pane first, then decide whether to answer again. The suggested command reads the pane the answer went to (the `--instance` or `--agent` the answer resolved to; neither when you named neither) |

`answer_input_lost` comes back from both `/prompt-response` and `/respond` as a 500 with `reason: "answer_input_lost"` and `keysSent: true` (Issue #3982; the other answer errors carry `reason` and `keysSent` on both routes too). On a server whose `GET /api/capabilities` lists `prompt-answer-reason`, the CLI decides by `reason` alone and never searches the 500's `error` text, which can quote the answer. On an older server without that token it reads the `error` text as before. `respond --plan-review` answers the same way (Issue #4031): when the session is replaced part-way through the plan review's keys (after at least one step was sent) it is `answer_input_lost` (500, `keysSent: true`); before the first step it is `answer_not_delivered` (`keysSent: false`, nothing was typed). The Web UI's answer panel also tells `answer_input_lost` from other failures and says that some keys may have reached the agent and to check the screen before answering again.

The other hints `respond` prints (`send` after `prompt_no_longer_active`, the plan review Next / Note, `send` when the chosen row asks for text, and the option-number hint after `unresolvable_answer`), `send`'s `PROMPT_WAITING` fallback (when the server sent no sentence) and its "check the pane before resending" `capture`, and the `capture` hints of `wait` and `attach` all name the same resolved target: an `--instance` alias as the id it resolved to, `--agent` alone as given, nothing when neither was named. A `capture` that is there to read a dialog is `--pane --tail 40`.

The server's own `PROMPT_WAITING` sentence returned when a send is refused (`send` and the terminal send, e.g. their 409) names the target when the request named an `--instance` (Issue #4031, e.g. `` `commandmate respond <id> <answer> --instance codex-2` ``); a request that named only a tool other than the worktree default with `--agent` gets ` --agent <tool>` (Issue #4049, e.g. `` `commandmate respond <id> <answer> --agent codex` ``, since a `respond` with no target goes to the default tool). A request that named none, or named the default tool, gets the sentence as before. The structured prompt's guidance (the `respond <number>` for a dialog only the hooks saw, e.g. the structured prompt of `/current-output`) is outside this `--agent` rule: `/current-output` passes the instance the server resolved, so whether it is read with `--agent` or for the primary, the guidance carries that resolved instance as `--instance <id>` (e.g. `` `commandmate respond <id> <number> --instance codex` ``), as it has since Issue #4031. The WebSocket push, the push after an Auto-Yes answer and the prompt history row carry the same sentence (Issue #4063; the primary's id is the tool name). The strict respond's (`--expect-screen`) failure hints name the resolved target too (exit 40: `` `commandmate prompt <id> --instance <instance>` ``; exit 41: that plus `` `commandmate capture <id> --instance <instance> --pane` ``). `prompt` takes no `--agent`, so after an `--agent`-only request they name that tool's primary instance, whose id is the tool name (Issue #4049, e.g. `` `commandmate prompt <id> --instance codex` `` / `` `commandmate capture <id> --agent codex --pane` ``); with no target named they stay `` `commandmate prompt` `` / `` `capture --pane` ``. The sentence with which `send` is refused while Command Code shows a plan review (REVIEW) names the real worktree id and, for an instance other than the primary, ` --instance <id>` (Issue #4049, e.g. `` `commandmate respond <id> "<text>" --instance command-code-2` ``). For the primary on a worktree whose default is not Command Code it names ` --agent command-code` (Issue #4063; on a Command Code worktree it names no target, as before). The terminal send (`POST /api/worktrees/:id/terminal`) answers this refusal with the same sentence as a 409 with `code: "PLAN_REVIEW_SEND_REFUSED"`, not the fixed 500. When Codex answers `/new` with the "Where should the new conversation run?" worktree picker, the next body is not typed: `send` is refused with the same 409 `PROMPT_WAITING` until a person has chosen in the picker, then send it again (when the branch's mem is `on` / `derived` and `injectOnStart` is enabled (see "Session brief" above), the reset brief is sent with that body, not before; Issue #4313).

---

## commandmate verify

Run the verification gates declared in `.commandmate/verify.yaml` in the worktree's working
directory, and return the verdict as an exit code.

The server answers a verification request with 202 and a runId only (gates are test suites and
builds, so they take minutes), so the CLI polls every 5 seconds until the run reaches a terminal
status.

### Usage

```bash
commandmate verify <worktree-id>                       # Run every gate
commandmate verify <worktree-id> --gates lint,unit     # Run a subset
commandmate verify <worktree-id> --json                # Print run + gate results as JSON
commandmate verify <worktree-id> --timeout 1800        # exit 124 when exceeded

commandmate verify history                             # List past runs (read-only)
commandmate verify show <run-id>                       # Show one run (read-only)
```

### Options

| Option | Description | Default |
|--------|-------------|---------|
| `--gates <id1,id2>` | Gate IDs to run (comma separated). The task status moves only when everything the contract asks for was run; the result of a part stays in the run record | work-evidence + every declared gate |
| `--instance <id>` | Agent instance ID to attach the run to | none (a worktree-level run) |
| `--timeout <sec>` | Seconds before polling is abandoned, counted from before the start POST. The start POST and the run reads are included: one that does not answer is cut at the deadline, exit 124 (Issue #3983). So that a run finishing just before the deadline still reports its verdict, the last read is taken at the deadline itself (a read that starts within 2 s of the deadline may run until 2 s past it) | unlimited |
| `--json` | Print the run and gate results to stdout as JSON | off |

### Exit Codes

| Code | Meaning | Next Action |
|:----:|---------|-------------|
| 0 | Every gate passed | - |
| 20 | A gate failed (failed / timeout / error) | Read the failing gate's logTail and fix it |
| 21 | work-evidence failed (neither a commit nor an uncommitted change) | The agent never started |
| 99 | No verdict possible (invalid verify.yaml, every gate skipped, cancelled) | Check verify.yaml and the working directory |
| 124 | `--timeout` exceeded (the run continues on the server) | Check again later |

`error` / `cancelled` map to 99 rather than 20 so that "could not judge" is never read as
"judged, and it failed".

### Output

Progress (the `GATE` lines) goes to stderr; the verdict (the `RESULT` line) goes to stdout. A
failing gate's logTail follows on stderr. Display is capped at the **last 40 lines** (the excess
collapses into a single `... (+N more lines; run \`commandmate verify show <run-id>\` for the full log)`,
Issue #1683).

The logTail of a failing scope gate contains **the list of violating paths** (up to 100, the excess
as `... and N more`) plus fixed guidance: if the diff was intended, add the paths to the contract's
`scope.allow` (that is, the files the Issue covers) and **re-send** with `send --contract` — scope is
judged against a snapshot taken at send time, so editing the contract YAML alone changes no verdict.

```
# stderr:
Verifying: commandmate-issue-101 (run 42)
GATE work-evidence PASS (commits=3, uncommitted=2)
GATE lint PASS (exit=0, 12.3s)
GATE unit FAIL (exit=1, 45.0s)

# stdout:
RESULT failed
```

### Concurrent Run Conflict (409)

Only one run may be in flight per worktree. If one already is, the command exits with a message
naming the running runId.

```
Error: A verification run is already in progress for 'commandmate-issue-101' (run 41). Wait for it to finish, then retry.
```

### It Does Not Run in the Serving Checkout

`options.skipInPrimaryCheckout: true` in `verify.yaml` marks command gates as `skipped` for the
worktree that matches the server process's own working directory. This prevents `npm run build` from
replacing the build output that is currently being served and breaking the screen.

A run containing a skipped gate ends as `error` (exit 99), not `passed` — so that "did not verify" is
never read as "verified and fine".

### Contract Files Do Not Count as Work Evidence

Everything under `.commandmate/tasks/` is excluded both from work-evidence (commits / uncommitted)
and from the scope gate's change set (Issue #1580). That means a contract may be left in the worktree
**uncommitted and sent straight away** — it never has to be merged into the base branch first. A
worktree holding nothing but a contract stays at `commits=0 uncommitted=0` and exits 21 (no work
evidence).

`.commandmate/verify.yaml` is **not** excluded. The contract itself is snapshotted at send time, so
editing it later cannot change a verdict; but verify.yaml's gate definitions are re-read on every
run, so it stays visible to the scope gate's `deny` if an agent weakens its own gates.

### Reading Verification History (Issue #1593)

List past runs with `verify history` and inspect one with `verify show <run-id>`. Both are
**read-only** and never start a new verification.

```bash
commandmate verify history                             # The last 50 runs across all worktrees
commandmate verify history --worktree <worktree-id>    # Narrow to one worktree
commandmate verify history --days 14 --limit 100       # Narrow by window and count
commandmate verify history --json                      # Print a JSON array
commandmate verify show 42                             # Run 42 in detail (with logTail)
commandmate verify show 42 --json                      # As JSON
```

#### verify history Options

| Option | Description | Default |
|--------|-------------|---------|
| `--worktree <id>` | Narrow to a single worktree | every worktree |
| `--days <n>` | How many days back to look (1..90) | unbounded (only `--limit` applies) |
| `--limit <n>` | Maximum number of runs to fetch (1..500) | 50 |
| `--json` | Print the run array to stdout as JSON | off |

The human-readable output is one run per line. The leading `#<run-id>` is the ID to pass to
`verify show`.

```
#42  2026-07-31T04:12:00.000Z  myrepo-feature-101  manual  failed  failed: unit,build
#41  2026-07-31T03:58:00.000Z  myrepo-feature-101  wait    passed
```

The listing **does not include gate log bodies (logTail)**: returning the log tail of 500 runs every
time would make a listing megabytes long. Use `verify show` when you need logs. There is no
`logTail` field in the `--json` listing at all (it is absent, not `null`).

`verify show` lays out status / exit code / duration per gate and expands the logTail with a `| `
prefix.

```
run #42  failed  worktree=myrepo-feature-101  trigger=manual
started=2026-07-31T04:12:00.000Z  finished=2026-07-31T04:15:20.000Z
baseRef=origin/develop  instance=-  task=-
  work-evidence  passed  exit=0  0.2s
  unit  failed  exit=1  45.0s
    | 2 tests failed
    | expected 1 to be 2
```

#### Exit Codes

`history` / `show` **never return 20 or 21**. Those two mean "the tree in front of you failed
verification", and a query about a past run is not a verdict on the current tree.

| Code | Meaning |
|:----:|---------|
| 0 | Fetched successfully (including zero matches — stderr says `No verification runs found.`, `--json` prints `[]`) |
| 2 | Bad arguments (`--days` / `--limit` out of range, malformed worktree ID, run ID that is not a positive integer). Rejected before any HTTP call |
| 99 | The requested run does not exist (404), or any other unexpected error |

---

## commandmate task

Send an **execution contract** declared in `.commandmate/tasks/<name>.yaml`, and inspect the tasks
that were recorded.

A contract **declares, before the message is sent**, the goal, the paths that may change, the pass
condition, and the Auto-Yes policy. It is embedded verbatim in the message that reaches the agent,
and it becomes the default gate set for `verify`.
The canonical specification is [docs/design/task-contract.md](../../design/task-contract.md).

> The contract of this phase (#1545) is a **declaration**, not an **enforcement**.
> Gating on scope is #1546; enforcing `autoYes` is #1547.

### Sending with a Contract (`send --contract`)

```bash
# Send a contract. There is no message argument (the contract's goal becomes the body)
commandmate send myrepo-feature-101 --contract .commandmate/tasks/loader.yaml

# The task id goes to stdout, so it can be captured in a variable
TASK=$(commandmate send myrepo-feature-101 --contract .commandmate/tasks/loader.yaml)

# It composes with the existing options
commandmate send myrepo-feature-101 --contract .commandmate/tasks/loader.yaml \
  --instance codex-2 --auto-yes --duration 3h
```

The agent receives the contract preamble followed by the goal. The "completion condition" line of
the preamble is written with the **actual commands** resolved from `gates[].command` in
`verify.yaml`.

The preamble is emitted in Japanese, verbatim, by `composeContractMessage()`
(`src/lib/tasks/contract-message.ts`); the sample below is the real output, so it is reproduced
unchanged. The two headings mean "Execution contract" and "Task", and the bullets read: only these
paths may change / commit when the work is done (uncommitted work counts as unfinished) / the
completion condition is that all of these verification commands succeed.

```
## 実行契約
- 変更してよいのは次のパスのみ: src/lib/tasks/**, tests/unit/tasks/**
- 作業完了後は必ず commit すること（未 commit の作業は未完了とみなされる）
- 完了条件: 次の検証コマンドがすべて成功すること: npm run lint / npx tsc --noEmit

## タスク
（契約の goal）
```

An invalid contract exits **2** and prints **every** violation (no task is created). A
`verify.gates` entry naming a gate that exists in neither `verify.yaml` nor the contract's own
`verify.gateDefinitions` is rejected here too.

```
Error: invalid task contract:
  - version: must be 1 (got 3)
  - scope.allow: at least one pattern is required while success.requireScopeClean is true
```

Pass the `--contract` path **relative to the worktree root**. The server joins it onto the worktree path, so an absolute
path exits 2 with `contract file not found in <worktree>` even when the file exists (`loadTaskContract` in
`src/lib/tasks/contract-parser.ts`). If `ls` shows the file and you still get this, suspect the form of the path first.
The contract's `goal` is a YAML block scalar, so continuation lines need an indent of two spaces or more. Pouring shared text
in through shell variable expansion drops it to column 0 and makes it a YAML syntax error.

### `verify.gateDefinitions`: Gates the Contract Carries Itself (Issue #1791)

`gates` **selects**; `gateDefinitions` **defines**. They play different roles, and the meaning of
`gates` did not change.

```yaml
verify:
  gates: [lint, issue-1234-repro]   # Omit for "every gate"
  gateDefinitions:                  # Optional. Gates valid only for this contract
    - id: issue-1234-repro
      command: "node scripts/repro-1234.mjs"
      timeoutSec: 300               # Defaults to DEFAULT_TIMEOUT_SEC=600
```

**Why the contract carries them.** The only route for an Issue-specific throwaway gate used to be
"the orchestrator rewrites `.commandmate/verify.yaml`". But `verify.yaml` deliberately **stays** in
the work-evidence change set (only `.commandmate/tasks/` is excluded), so a worktree holding nothing
but that edit looks "worked on" and **exit 21 loses its meaning**. Widening the exclusion instead
would hide an agent weakening the gates that judge it. The contract is already snapshotted into
`tasks.contract_json` and already excluded from the change set, so putting the definitions there
**creates no new tampering surface**.

- Shape and validation go through the **same function** as `verify.yaml`'s `gates[]`
  (`validateGateEntries`): the id pattern `^[a-z0-9][a-z0-9-]{0,31}$`, the ban on reserved ids,
  the ban on duplicates within the list, and `timeoutSec` as an integer in 1..7200
- With `gates` omitted, the set is "every gate in verify.yaml **plus** every `gateDefinitions` entry
  of this contract"
- An empty `gateDefinitions: []` means the same as omitting the key (unlike `gates: []`, its reading
  is unambiguous, so it is not an error — an orchestrator generating YAML needs no empty-case branch)
- **Writing `gates` without selecting a gate you defined is a contract error.** The contract is the
  only place that gate is declared, so an unselected definition would **never run** — a check you
  meant to add but did not
- Execution order is **verify.yaml's declaration order, then the contract's**. Issue-specific gates
  run after the repository-wide ones
- Whether the built-in `work-evidence` / `scope` gates run is decided by
  `success.requireWorkEvidence` / `success.requireScopeClean`, **not** by this list
- Maximum 32 entries. `.commandmate/verify.yaml` is **read and never written** — that is the premise
  of the feature

### Use an allow-listed Auto-Yes Policy for Unattended Runs (Issue #1684)

A contract's `autoYes.mode: safe` **only answers `yes_no` prompts automatically**.
On a tool whose dialog gate is `enforce` (claude, codex, copilot, opencode, opencode-v2) it also
**does not answer a `yes_no` the tool's own dialog detector does not vouch for** (Issue #3822: a `(y/n)` quoted in a reply,
or a generic `(y/n)` already open when Auto-Yes was turned on; recorded as `unclassified-frame`).
A tool whose dialog gate is `legacy` by default (command-code, unless `CM_AUTOYES_DIALOG_GATE` sets it to
`enforce`) answers a generic `(y/n)` as before; antigravity answers a dialog its hook asked about.
gemini and vibe-local are **not supported** by Auto-Yes: none of their confirmations is answered, whatever the contract, the answer mode or the environment variable say (`tool-not-supported`, Issue #3823).
A tool the server's settings stop (`CM_AUTOYES_DIALOG_GATE=<tool>=stop`) likewise has none of its confirmations answered, whatever the contract or the answer mode say (`stopped-by-operator`, Issue #3823).
**Claude's edit confirmation (`Do you want to make this edit …?`) is a `multiple_choice` prompt**
(effectively Yes/No plus allow-all, three options), so under `safe` the worker stops on every edit.
Widen an unattended contract to `allow-listed` and escalate dangerous operations with `denyPatterns`.

> **Antigravity (agy) caution (#4438)**: do not use agy on a consumer-plan sign-in for unattended runs (contract workers, Schedules, the daily summary) (an AI may ask only with [`ask --headless`](#headless-ask---headless-issue-4698); the conditions for using it are in [the operating rule of the guard on sends](#guard-on-sends-to-antigravity-issue-4437); it is refused from Schedules). Section 6 of the [Google Antigravity Additional Terms of Service](https://antigravity.google/terms) and the [official FAQ](https://antigravity.google/docs/faq) restrict running agy from third-party applications (a caution from the terms as of 2026-11-16). From the release with #4436, antigravity Schedules and the daily summary do not run without the declaration. If you use agy with an API key or Gemini Enterprise, declare it by setting the server's environment variable `CM_ANTIGRAVITY_USAGE` to `api-key` or `enterprise` (unset means a consumer plan). The server reads it at startup, so restart the server after changing it (`commandmate stop`, then `commandmate start --daemon`). Setting it only in the environment where you run the `commandmate` CLI has no effect. The declaration is your own: CommandMate does not read your credentials to check it.

```yaml
autoYes:
  mode: allow-listed
  allowPromptTypes: [yes_no, multiple_choice]
  denyPatterns: ['rm -rf', 'git push.*--force', 'sudo ']
```

The fact that the policy suppressed an automatic answer shows up in
`autoYes.lastSuppression` of `commandmate capture --json`
(see [JSON Output Fields](#json-output-fields)).

### Recommended Contract Template for Unattended Runs (Issue #1686)

Start unattended worker contracts from this template. It carries the full set — goal, permitted
change scope, pass condition, Auto-Yes policy — and drops straight into the
`send --contract` → `wait --verify` → `capture --json` / `capture --prompts` pipeline for judging
and observing the run.

```yaml
# .commandmate/tasks/issue-123.yaml — recommended contract template for unattended runs
version: 1
title: "Issue #123: <one-line summary>"
goal: |
  Implement https://github.com/<org>/<repo>/issues/123.
  Acceptance: satisfy every item on the Issue's acceptance checklist.
  Commit when the work is done.
scope:
  allow:                              # List the files the Issue covers (an omission fails the scope gate)
    - "src/**"
    - "tests/**"
    - "docs/**"
    - "CHANGELOG.md"
  deny: []
verify:
  gates: [lint, typecheck, unit]      # Gate ids from verify.yaml. Omitted: every gate
autoYes:
  mode: allow-listed                  # safe covers yes_no only; unattended runs want allow-listed (above)
  allowPromptTypes: [yes_no, multiple_choice]
  denyPatterns: ['rm -rf', 'git push.*--force', 'sudo ']
success:
  requireWorkEvidence: true
  requireScopeClean: true
```

```bash
commandmate send <worktree-id> --contract .commandmate/tasks/issue-123.yaml
commandmate wait <worktree-id> --verify          # pass 0 / fail 20 / no work evidence 21
commandmate capture <worktree-id> --json         # watch autoYes.lastSuppression for suppressions
commandmate capture <worktree-id> --prompts      # the audit trail of prompts auto-yes resolved
```

The canonical field specification is [docs/design/task-contract.md](../../design/task-contract.md),
and the design principle behind making verdicts observable is
[docs/design/discoverability-principle.md](../../design/discoverability-principle.md).

### Listing and Inspecting

```bash
commandmate task list <worktree-id>              # Newest first (TSV: id / status / agent / gates / title)
commandmate task list <worktree-id> --limit 5
commandmate task list <worktree-id> --json
commandmate task show <task-id>                  # The contract plus a summary of the last judging run
commandmate task show <task-id> --json
```

### What `status` Means

| status | Meaning |
|--------|---------|
| `pending` | The task row exists but has not been sent |
| `running` | Sent. The agent is working |
| `waiting_input` | Waiting on a prompt (used from Phase 3-1) |
| `verifying` | A verification run is in flight |
| `succeeded` | A verification run came back `passed` |
| `failed` | A verification run came back `failed`, or sending / verifying never completed |
| `not_started` | The verification run came back `not_started` (no work evidence) |
| `cancelled` | Explicitly aborted |

`succeeded` is a verdict only a verification run can hand out. Neither the CLI nor any other client
can report `succeeded` (the API rejects it with 400).

### Interaction with `wait --verify`

`wait --verify` needs nothing extra on the CLI side. **At the moment it starts waiting** it reads the
worktree's active task (the newest of `running` / `waiting_input` / `verifying`) and passes that id
to the verification run that follows. The contract's `verify.gates` becomes the default gate set, and
the result transitions the task.

The id is read **when the wait begins** because an agent that runs the gates itself before reporting
completion (as the contract asks it to) moves the task to `succeeded` with that run. Starting a
verification later from the worktree id alone could not resolve the contract, and **returned `passed`
with an unjudged scope still in it** (Issue #1620). Holding the id from the start means the
contract's scope is judged properly even if the task closes while you are waiting.

Consequently, running `commandmate verify <id>` on its own after the task has reached a terminal
state surfaces the unjudgeable scope in the exit code (the run is `error` = exit 99). The
`GATE scope SKIP` line in the log names **which task could not be judged**, with its id and status. A
bare `commandmate verify` in a worktree that holds no contract at all still passes, as before.

```bash
commandmate send <id> --contract .commandmate/tasks/loader.yaml
commandmate wait <id> --on-prompt human --verify   # pass 0 / fail 20 / no work evidence 21
commandmate task show "$TASK"                      # succeeded / failed / not_started
```

An explicit `verify --gates` wins over the contract (the built-in gates the contract's `success.*` requires
run even when you do not name them).

**Only a run of every gate the contract asks for moves the task status** (Issue #4978). A run of a part —
`verify --gates`, `wait --require-work`, or the web pane's "re-run only the failed gates" — leaves the task
as it was however it ends (passed, failed, no work evidence, cancelled, no verdict). Its result stays in
the run record (`verify show` / `verify history`) and the exit code. "Every gate" is the contract's
`verify.gates` (every declared gate when it lists none) plus the built-in gates the contract or verify.yaml
requires. As far as moving the task goes, a run that names all of them is the same as a run that names none
(except when verify.yaml cannot be read: then only a run that names none moves the task). Re-running only the failed gates and passing
leaves the task `failed`, so run without `--gates` to get it to `succeeded`.

Contract files are excluded from a verification gate's change set, so they can be sent while sitting
in the worktree, even uncommitted. See
[Contract Files Do Not Count as Work Evidence](#contract-files-do-not-count-as-work-evidence).

---

## commandmate capture

Get the current terminal output from a worktree.

```bash
commandmate capture <worktree-id>                    # Plain text
commandmate capture <worktree-id> --json             # JSON with status info
commandmate capture <worktree-id> --instance codex   # Specific instance
```

### JSON Output Fields

Everything the server sends except `fullOutput` is printed verbatim.

```json
{
  "isRunning": true,
  "isPromptWaiting": false,
  "content": "",
  "realtimeSnippet": "(last 100 rows)",
  "lineCount": 42,
  "lastCapturedLine": 42,
  "promptData": null,
  "promptView": null,
  "autoYes": {
    "enabled": false,
    "expiresAt": null,
    "lastSuppression": null,
    "lastEnterFallback": null
  },
  "thinking": true,
  "cliToolId": "claude",
  "isSelectionListActive": false,
  "isPagerActive": false,
  "isDismissablePanelActive": false,
  "isUnclassifiedActive": false,
  "startingSince": null,
  "statusEvidence": "positive",
  "lastKnownStatus": "running",
  "lastKnownStatusAt": 1754296400123,
  "lastServerResponseTimestamp": null,
  "serverPollerActive": true,
  "sessionStatus": "running",
  "sessionStatusReason": "hook_prompt_submit",
  "lastStopEventAt": null,
  "structuredEvents": {
    "lastEventType": "user_prompt_submit",
    "lastEventAt": 1754296400000,
    "lastEventDetail": null,
    "promptWaitingSince": null,
    "promptWaitingSource": null,
    "source": {
      "cliToolId": "claude",
      "kind": "hooks",
      "capabilities": {
        "supportedEvents": ["stop", "notification", "session_start", "user_prompt_submit", "session_end", "pre_tool_use", "post_tool_use"],
        "configScope": "per-instance",
        "decisionTimeoutSeconds": 5,
        "permissionHookPredictsDialog": true,
        "sessionStartMayArriveLate": false,
        "permissionReplyReleasesPrompt": false,
        "permissionAllowSuppressesDialog": true,
        "eventIdentity": null,
        "resync": "none",
        "transcriptHistory": "pull",
        "stopReportsSelfResume": true
      },
      "probedActivity": null
    }
  },
  "model": "claude-opus-5[1m]",
  "reasoningEffort": null,
  "promptDedup": {
    "skippedCount": 0,
    "lastSkippedAt": null
  },
  "composerText": null,
  "composerState": "empty",
  "agentMode": "accept-edits"
}
```

What each field actually means. The line numbers were measured on 2026-08-20; following the
function names (`buildCurrentOutput` / `isClaudeRunning`) is the safer way to find them (no line numbers are given below; they go stale).

| Field | Meaning |
|---|---|
| `content` | Whatever the poller has not saved yet (`buildCurrentOutput`). **It is a delta only for tools whose line count is a usable cursor** — the scrollback tools (codex / gemini / vibe-local / antigravity) while the 10000-line capture window is unsaturated; there it is empty even on a healthy session once the poller has saved it. For the **alternate-screen tools (claude / opencode / copilot), and for any saturated window, it is the WHOLE capture** (the line count is pinned at the pane height / window size and no longer denotes a read position — Issues #1910 / #1670 / #1268) |
| `realtimeSnippet` | The last 100 rows of the pane — the screen itself. When those 100 rows are all blank (a top-anchored pane such as codex, Command Code), the 100 rows ending at the last row with content instead (#2768). `selectRealtimeSnippetRows` in `src/lib/realtime-snippet.ts` |
| `lineCount` | The row count of the whole capture, blank rows included. A TUI is drawn on a 1000-row pane, so even a blank pane can report 1001 |
| `isRunning` | The tmux session exists and is healthy (`isClaudeRunning` / `isSessionHealthy` in `src/lib/session/claude-session.ts`). **It does not mean a turn is in progress** |
| `sessionStatus` / `sessionStatusReason` | The state and what it rests on: a `hook_*` reason came from hooks, anything else from the scraper (`HOOK_STATUS_REASON` in `src/lib/session/status-mapping.ts`) |
| `promptData` / `promptView` / `promptAnswerable` | The confirmation prompt parsed off the screen, and how it is shown and answered. `promptView` is a reading of `promptData` (Issue #3184): `null` with no prompt, absent from an older server. `promptAnswerable` says whether `/prompt-response` would answer it right now (Issue #2870) and is present **only for a prompt parsed off the screen** — with no prompt, or for the structured (hook / degraded) forms, the key is absent |
| `isSelectionListActive` / `isPagerActive` / `isDismissablePanelActive` / `isUnclassifiedActive` | Flags for the shape of the screen. `isDismissablePanelActive` is a dismiss-only overlay whose footer offers `Esc to close` and nothing else (Issue #2369; disjoint from `isSelectionListActive`). Absent from an older server |
| `startingSince` | Epoch ms at which the agent's launch began, while it is still starting; `null` otherwise (Issue #3179). While it is a number the session is `running` / `starting` and every dialog flag is `false` |
| `promptDedup` | How many times the prompt de-duplication dropped a prompt, `{ skippedCount, lastSkippedAt }` (Issue #1695). `skippedCount` is cumulative for the life of the server process, not per turn. Absent from an older server |
| `statusEvidence` / `lastKnownStatus` / `lastKnownStatusAt` | Whether the verdict rests on positive evidence (`'positive'` / `'none'`), and the last status that was positively confirmed with its time (Issue #1926). `lastKnownStatus` is held in server memory (TTL 30 minutes, cleared on restart, dropped when the session stops) |
| `structuredEvents.*` / `lastStopEventAt` | The last hook event and the last `stop` timestamp. `null` when no hooks have arrived |
| `structuredEvents.turnId` / `openedAt` / `closedAt` / `closedBy` | A provisional turn boundary (Issue #1926). **Not yet a stable turn identity** |
| `structuredEvents.closedDetail` | The detail of the `stop` that closed the turn (Issue #4613). Set only when `closedBy` is `'stop'` (`self_resume_pending` means the agent ended its turn with background work of its own still running); `null` while the turn is open, when it was closed by anything but `stop`, or when the stop carried no detail. Unlike `lastEventDetail`, Claude's `idle_prompt` 60 s after the stop does not change it. `null` when no turn is known; absent from a server older than #4613 |
| `structuredEvents.source` | The identifier and **declared** values of the tool's structured-event source (Issue #1924). It describes the source, not the session, so it is present even with no hooks and with the session stopped. `kind` / `liveness` / `degradedReason` / `probedActivity` say whether the source is alive right now (Issue #2054) |
| `structuredEvents.sessionContext` / `sessionDiff` / `session` | Context-window usage (Issue #2042), the files this turn touched with their revert state (Issue #2043), and the conversation the agent says it is in (Issue #2040). `null` for tools that do not publish them |
| `structuredEvents.pendingDecisions[]` | The dialogs the instance is holding (Issue #1930; `kind` / `questionOptions` from Issue #2040) |
| `upstreamFault` | `{id, matchedText, at}` when the screen carries an upstream-fault signature, else `null` (Issue #1839). `id` is `overloaded` / `retrying` / `context-limit` (#3011) / `model-capacity` (codex's `■ Selected model is at capacity` row, #3936) / `limit-reached` / `api-error` (only at a line start: claude's `⏺ API Error: …` or column 0, so a reply that quotes it mid-line or on an indented row does not match, #3946). Judged on the `realtimeSnippet` rows; on codex's split screen (transcript at the top, composer at the bottom) the transcript's last row above them is read too, for `model-capacity` only — `matchedText` then shows a row that is not in `realtimeSnippet` (#3946). **`null` means "no known signature", not "healthy"** |
| `resolvedBy` / `conflict` | Which stage of the server's precedence chain chose `cliToolId`, and a contradiction between the roster and an explicit `--instance` / `cliTool` (Issue #1884) |
| `composerText` | Text sitting **unsent** in the agent's input box, or `null` (Issue #1879). Only text a human typed is returned; a dim suggestion or placeholder never is. `composerState` says why a `null` is `null`. claude / codex only |
| `composerState` | Why `composerText` is what it is (Issue #1879): `content` (real text is there) / `ghost` (only a suggestion or placeholder) / `empty` (the input box is empty) / `unsupported_tool` (this tool's input box has not been measured) / `no_composer` (no input box on the screen — also the answer for a session that is not running) |
| `agentMode` | The agent's permission mode (Issue #2592), read off the screen: `default` / `manual` / `accept-edits` / `plan` / `auto` / `autopilot` / `bypass` / `dont-ask` / `build`, or `unknown` when it could not be read. **`unknown` does not mean "the default mode"; it means "not determined"** — the tool has no mode cycle, the screen shows no mode indicator, or the session is not running. Most tools draw nothing in their default mode, so the absence of an indicator cannot be read as `default` |

To tell whether the screen is empty, **look at `isRunning` first**.

- `isRunning: false` — the session is not running. There is no screen at all, and `realtimeSnippet`
  is an absent key (`lineCount` is `0`). That is a different state from "the screen is empty"
- `isRunning: true` and `(realtimeSnippet ?? '').trim() === ''` — the session is running and its
  screen is empty. Read it together with `lineCount` (a blank pane can still report 1001)

Calling `.trim()` on `realtimeSnippet` directly throws for a session that is not running, because
the key is not there. `content` is a delta, so it never answers that on its own.

**Removed in v0.45.0 (#3395)**: `isComplete` / `isGenerating` / `thinkingMessage` (deprecated in #3394) are no longer returned. Replacements: `isComplete` → `isPromptWaiting` (same value; it actually means "waiting for approval", so the name does not match), `isGenerating` → `thinking`, `thinkingMessage` → `thinking` and `cliToolId`.

**When the session is not running (`isRunning: false`), the fields read off the screen are
absent keys** — not `false`, not `null` (Issue #3300). That covers `autoYes` / `isPromptWaiting` /
`promptData` / `thinking` / `realtimeSnippet` /
`lastCapturedLine` / `isSelectionListActive` / `lastServerResponseTimestamp` /
`serverPollerActive`. With `jq`, state what absence means (`.isPromptWaiting // false`). Auto-Yes
can be enabled for an instance that is not running, so read whether it is on from the `AUTO_YES`
column of `commandmate instances <id>` (or `autoYesByInstance` in `commandmate ls --json`).

#### `model` / `reasoningEffort` (Issue #1785)

The model and reasoning effort the session is running. `null` when nothing knows,
but **the keys are always present**, so `capture <id> --json | jq '.model'` answers
`null` rather than nothing at all.

```bash
commandmate capture <worktree-id> --json | jq -r '.model // "unknown"'
```

- Reported verbatim — the CLI never reformats a model name, so the value can be
  compared directly against what the agent says about itself
- `null` for a session that is not running: the retention layer deliberately never
  expires (an eight-hour turn is on the same model at the end as at the start), so
  the server drops it rather than report a dead process's model
- `reasoningEffort` is `null` for every session until Issue #1784 (effort extraction
  from the terminal frame) lands — no agent puts effort in its hook payload
- **No existing field changed.** `content` / `realtimeSnippet` / `sessionStatus` /
  `sessionStatusReason` are exactly as before

`commandmate instances <worktree-id>` shows the same two values as `MODEL` / `EFFORT`
columns (and as `model` / `reasoningEffort` with `--json`):

```
INSTANCE_ID  ALIAS   CLI_TOOL  RUNNING  AUTO_YES  MODEL              EFFORT  TMUX_SESSION
-----------  ------  --------  -------  --------  -----------------  ------  ---------------------
claude       Claude  claude    yes      no        claude-opus-5[1m]          mcbd-claude-myrepo-x
codex-2      Review  codex     yes      yes       gpt-5.6-sol                mcbd-codex-myrepo-x-2
gemini       Gemini  gemini    no       no                                   mcbd-gemini-myrepo-x
```

> `TMUX_SESSION` (Issue #2317) is the tmux session that instance runs in — the one
> `commandmate attach <id> --instance <instance-id>` opens, and usable directly as
> `tmux attach -t '=<name>:'`. It is **derived** from the roster row (no extra request), by the same
> function `BaseCLITool.getSessionName()` delegates to, so a name printed here is never a name the
> server would not open. The rule is `mcbd-<ns>-<tool>-<worktree>[-<suffix>]` (legacy: `mcbd-<tool>-<worktree>[-<suffix>]`, see "Finding the session name"): a primary instance has no
> suffix, an additional one carries its instance ID with the tool prefix removed (`codex-2` → `-2`).
> The column is appended, so anything reading this table by column position keeps working.

---


#### `autoYes.stopReason`: Why Auto-Yes Stopped

On an instance whose Auto-Yes is off, the reason it stopped, when there is one (otherwise the key is
absent): `expired`, `stop_pattern_matched`, `consecutive_errors`, and **`server-restart`**
(Issue #3730) — the grant was live when the server stopped gracefully (SIGINT / SIGTERM, including
`/rebuild` and `commandmate stop`).

- A restart **never turns the grant back on** (`enabled: false`). The reason stays until the original
  grant's deadline, including across another restart inside it, and goes on `--enable` or `--disable`
- A SIGKILL or a crash records nothing; those grants come back as a plain off
- `commandmate update` also stops the old server before swapping it, so a live Auto-Yes is released there. After an update, enable Auto-Yes again if you want automatic answers to continue
- The same reason reads `off(restart)` in `commandmate ls`, `no(restart)` in `commandmate instances`,
  and "Released by restart" in the UI. On exit 10, `commandmate wait` adds one stderr line naming the
  re-enable command with the waited-on `--instance`

#### `autoYes.lastSuppression`: Observing a Policy Suppression (Issue #1684)

The last time a contract's `autoYes` policy **suppressed** an automatic answer (`null` if it never
did). Suppressions used to appear only in the server log (`poller:auto-yes-suppressed-by-policy`),
which left the CLI unable to explain why a worker was stalled while Auto-Yes was on.

```json
"autoYes": {
  "enabled": true,
  "expiresAt": 1754300000000,
  "lastSuppression": {
    "reason": "type-not-allowed",
    "mode": "safe",
    "promptType": "multiple_choice",
    "at": 1754296400000
  }
}
```

| Field | Meaning |
|-------|---------|
| `reason` | `type-not-allowed` (the mode disallows that prompt type) / `deny-pattern` (a denyPattern matched) / `deny-pattern-unusable` (fail-closed when the patterns could not be evaluated: a pattern that could not be evaluated, or no pattern matched but what was matched is not the whole request — an approval target that begins at the top of a capture that may have been cut, an upward scan that stopped at its 12-row cap or at a `>` row (a here-document's continuation cannot be told from the previous turn's echo), another yes/no prompt inside a yes/no prompt's own block, or a text cut at the 20,000-character limit per field; no `pattern` then. Issue #3881) / `mode-off` / `policy-lookup-failed` (the contract lookup failed; see the table below) |
| `mode` | The policy mode at suppression time (`off` / `safe` / `allow-listed`, or `null` if the contract states no mode) |
| `promptType` | The type of the suppressed prompt (Claude's edit confirmation, for instance, is `multiple_choice`) |
| `pattern` | For the `deny-pattern` reasons, the denyPattern that matched |
| `at` | When it was suppressed (epoch ms). Refreshed on every poll while the suppressed prompt is still on screen |

Reasons other than the policy land in the same field. `partial-answer` (Issue #3706 / #3713 / #3880) means an
earlier answer left input behind, or the outcome of its send could not be confirmed, so Auto-Yes does not type
at the same prompt again and leaves it to a human (`mode` is `null`). The first is an answer stopped after some
of its keys (a `y` before its Enter, for instance) had reached the pane; the second is a send to tmux that ended
without an exit status (a timeout, for instance), where possibly no key arrived at all. A person's answer
(`commandmate respond`, or one given on screen) whose send fails the same way leads to it too (or keeps it).
When a worktree ID move carries the session to a new ID, this carries on under the new ID. `commandmate wait`
prints it as "because an earlier answer left partial input; Auto-Yes is waiting for a human (or that answer's
send could not be confirmed, so the input may hold it: check the pane, then answer; an answer that goes through
releases the hold)" (exit 10 and the JSON `reason` are handled as for any other reason). Check the input before
answering. A person's answer that goes through (or is refused with nothing sent) releases it, and so does the
screen moving to another prompt, the prompt leaving the screen, or the session being relaunched.

The remaining words of the type `AutoYesSuppressionReason` are not policy verdicts either, so `mode` can be `null`. The wording `commandmate wait` prints is quoted alongside.

| `reason` | Meaning | `commandmate wait` prints |
|----------|---------|---------------------------|
| `policy-lookup-failed` (Issue #3822) | Reading the contract (the database lookup) failed, so what the contract states is not known. It is not treated as "no contract" and nothing is answered (the poller sends no keys, and the `PermissionRequest` hook does not return `allow`, leaving it to the ordinary approval dialog). `mode` is `null`. The failure is not cached, so once the lookup works again the next poll follows the contract again (and answers if there is none). The server log line `policy-lookup-failed` carries the failure | "because the server could not read the execution contract (the database lookup failed), so Auto-Yes does not answer until it can; check the server log for policy-lookup-failed" |
| `agent-launch-dialog` (Issue #1829) | The confirmation on screen is a dialog of the CLI's launch sequence (a trust confirmation, for instance); its answer belongs to the tool's own launch sequence, so Auto-Yes does not answer it. If it stays after the launch with the cursor off the safe row (copilot's on `2.` or `3.`, gemini's on anything but `1. Trust folder`; Issue #3790), nobody answers it, so answer it at the pane. When gemini's trust confirmation appears (or is still up) after the launch window, a person answers it even with the cursor on `1. Trust folder` (the reason is then `tool-not-supported`; before Issue #3823 Auto-Yes sent `1`) | "while the agent's launch dialog was on screen; if it stays after the launch (copilot's cursor on 2. or 3., gemini's not on 1. Trust folder), answer it at the pane" |
| `unclassified-frame` (Issue #1924) | The generic estimator read a numbered list, but the tool's own dialog detector did not accept it as a confirmation, so nothing is sent. This is the position that stops answering `1` to a numbered list inside a reply (#1896) | "because no tool-specific dialog detector recognised the frame" |
| `startup-trust-unhandled` (Issue #3757) | agy's startup folder-trust confirmation (`Do you trust the contents of this project?`) is on screen. It belongs to the launch sequence and is unnumbered, so the poller cannot read it as a prompt. If it was drawn after the launch window ended, the next send's readiness wait answers it | "because agy's startup folder-trust confirmation is the launch's to answer, not Auto-Yes's; the next send confirms it once, or answer it at the pane" |
| `question-confirm-page` (Issue #3748) | The `AskUserQuestion` confirm page (`Submit` / `Cancel`) of Command Code and Claude. `Submit` picks nothing; it commits the answers as they stand, so Auto-Yes does not answer and leaves it to a human | "because the question's Submit/Cancel confirmation commits the answers as they stand, so Auto-Yes leaves it to a human" |
| `question-left-to-human` (Issue #3822 / #3863) | A question the tool asks the operator is on the pane and the answer mode is `careful`, so nothing is sent (claude's `AskUserQuestion` picker and command-code's question). OpenCode V2's question form is withheld under this reason in either mode. Not a contract verdict, so naming `multiple_choice` in `allowPromptTypes` does not make it answered. A tool whose dialog gate is `legacy` by default (command-code and others) is no exception: under `careful` the question is withheld (Issue #3863 took the question reading off the dialog gate). Copilot's question (`ask_user`) and codex's (`request_user_input`) carry no question marker on screen, so under `careful` a copilot / codex numbered list whose rows do not read as permission wording (the measured `Yes` / `Allow` and so on) is withheld under this reason as possibly a question (answered as before under `recommended`; Issue #3881). The `Submit` / `Cancel` confirm page after a question stays `question-confirm-page`. Under `recommended` a question is answered with its recommended option ([Answer Modes](#answer-modes-recommended-and-careful-issue-3863)) | "because the agent is asking a question, and Auto-Yes answers permissions only (the careful answer mode, or a question form no mode answers); answer it at the pane (prompt --json, respond), or turn Auto-Yes on with --answer-mode recommended to have it pick the recommended option" |
| `allow-once-unidentified` (Issue #3822) | A permission dialog is on screen, but no single option reads as "allow this call only" (there is none, or there are two or more), so nothing is sent. Auto-Yes picks only the allow-once option, and sends its number wherever the cursor or the default is. It never picks a persistent allow (`don't ask again`, `always allow`, `Persist to settings.json`, …), a mode change (`allow all edits`, `Full Access`, …) or a denial. The options are read from the wording of live captures of claude, codex, agy (antigravity), command-code and copilot; a numbered list none of whose rows is recognised is answered as before (the default option, or 1). Not a contract verdict, so `mode` is recorded as the contract states it, and `autoYes.contractEvaluation` in `commandmate prompt --json` is `base-withholds`, not `policy-withholds` | "because no single option of the permission dialog allows this call only (the others save a rule, change the permission mode, or deny); Auto-Yes does not pick those, so answer it at the pane (prompt --json, respond)" |
| `recommended-option-unidentified` (Issue #3863) | The answer mode is `recommended` and a question is on the pane, but which option to answer with cannot be told, so nothing is sent: two or more options are recommended (a title ending in `(Recommended)` / `（推奨）` / `(推奨)`), an option's title cannot be told from its description, the option to pick takes typed text, or the question is multi-select. Not a contract verdict (a withholding of the base rules). `autoYes.contractEvaluation` in `commandmate prompt --json` reads the same screen under the same mode and reports `base-withholds` with this `reason` too (and `base-withholds` with `question-left-to-human` for a question under `careful`). Judged again on every poll | "because the question's recommended option could not be told (two or more marked recommended, a title it could not tell from its description, a typed-text or multi-select answer); answer it at the pane (prompt --json, respond)" |
| `no-hook-receipt` (Issue #3767) | agy's approval dialog is on screen but there is no matching hook question (`PreToolUse`) on record: (1) none was ever received, (2) the dialog appeared after the window (8 s) from the last one, (3) the dialog was already up before the question arrived (a quotation in a reply, for instance), (4) the questions stopped arriving, (5) the question was already spent on an earlier dialog, or (6) a dialog is still up 18 s (window + observation slack + post-answer cooldown) after Auto-Yes sent keys to the one its question was for — the keys did not clear it, or a dialog with no question of its own replaced it (Issue #3789). Even if sending is cut short part-way, the grace (18 s) is counted from that point, and if the confirmation remains after it has passed, it is recorded as no-hook-receipt. Part of the keys may remain in the input. However, if a more specific suppression reason (partial-answer) was recorded after the interruption, that reason is kept and it is not recorded as no-hook-receipt. The `hint` of the server log line `antigravity-autoyes-withheld-no-hook-receipt` tells them apart. **When it stalls**: `commandmate auto-yes <worktree-id> --disable`, then `commandmate prompt <worktree-id> --json`, then `commandmate respond <worktree-id> --expect-screen …` (or answer in the UI). If no question was ever received or they stopped, check where `~/.gemini/config/hooks.json` points | "because there is no unused agy hook permission question for this dialog (none arrived in time, or the last one was spent on keys that did not clear it); answer it yourself (auto-yes --disable, prompt --json, respond --expect-screen) or check hooks.json" |
| `tool-not-supported` (Issue #3823) | The tool is one Auto-Yes does not support (gemini, vibe-local), so nothing is sent to any of its confirmations: there are no rules that tell one from ordinary text of the same shape. Not a contract verdict, and no contract, answer mode or value of `CM_AUTOYES_DIALOG_GATE` changes it. **A person answers** (`prompt --json`, `respond`, or the UI). On gemini that includes two Auto-Yes used to answer: a trust confirmation still up, or drawn, after the launch window, and the choice of sign-in method (inside the launch window too). `autoYes.contractEvaluation` in `commandmate prompt --json` is `base-withholds` with this `reason` | "because Auto-Yes does not support this tool and answers none of its confirmations; answer it yourself (prompt --json, respond)" |
| `stopped-by-operator` (Issue #3823) | The server's settings (`CM_AUTOYES_DIALOG_GATE=<tool>=stop` or `*=stop`) stop the tool, so nothing is sent to any of its confirmations or questions and its permission hook gets no `allow`. Not a contract verdict, and no contract or answer mode changes it. **A person answers** (`prompt --json`, `respond`, or the UI). To have Auto-Yes answer again, change the variable and restart the server ([Stopping Automatic Answers](#stopping-automatic-answers-cm_autoyes_dialog_gate-issue-3823)). The trust confirmation during a launch and the `Submit` / `Cancel` confirm page after a question keep their own reasons. `autoYes.contractEvaluation` in `commandmate prompt --json` is `base-withholds` with this `reason` | "because the server's settings stop Auto-Yes for this tool (CM_AUTOYES_DIALOG_GATE=…=stop); answer it yourself (prompt --json, respond), or change that environment variable and restart the server to have Auto-Yes answer again" |

In [`commandmate prompt --json`](#commandmate-prompt), `autoYes.pollerRecord` (the poller's record) and `autoYes.contractEvaluation` (the contract re-evaluated now) are separate fields, but both use the same words as this table and the `reason` row above.

If `isPromptWaiting: true` and `lastSuppression.at` is recent, that session is **stalled on a policy
suppression right now**. Either answer it as a human with `commandmate respond`, or revisit the
contract's `autoYes` (when `mode: safe` is suppressing `multiple_choice`, switching to
[allow-listed](#use-an-allow-listed-auto-yes-policy-for-unattended-runs-issue-1684) is recommended).

#### `autoYesDecision`: What Auto-Yes Is Doing About the Confirmation (Issue #3821)

The `current-output` response (`capture --json`) carries Auto-Yes's decision about the `promptData` of the same response.

```json
"autoYesDecision": {
  "state": "withheld",
  "reason": "server-poller-inactive",
  "observedAt": 1754296400000,
  "confirmation": "3f1c…"
}
```

| `state` | Meaning |
|---------|---------|
| `answering` | The server's poller is answering this confirmation (sending, or sent and the screen not redrawn yet) |
| `withheld` | Auto-Yes left this confirmation to a human; `reason` says why (the words of the table above, plus `server-poller-inactive` = Auto-Yes is on but no poller runs for this instance (the concurrent limit, for one), `no-auto-answer` = the base rules have no answer (typed text, a checkbox list), `answered-by-human` = for about 10 seconds after a person began answering from the panel, `foreign-session` / `moved-send-in-flight`) |
| `none` | No confirmation, Auto-Yes off, or not judged yet. Never read as `answering` |

The decision is what the poller actually judged, and it carries over none of: enabling Auto-Yes again (OFF→ON with the same screen up, or an expiry), a session relaunch, another confirmation, a person's answer (it reads `none` until the next judgement). Whether it is another confirmation is judged on the question and the options, plus what is being approved (`approvalTarget`, compared as read except for where the cursor sits on the option rows: the body's indentation, `>` and blank rows count, so two commands that differ only by indentation are two confirmations) and, for agy, the hook call. A reading whose approval target cannot be compared to its end (cut from the top, fewer rows) is not taken for the same confirmation, even under the same agy hook call, and reads `none` (the rows left may not tell it from another confirmation that differs only in its file name; this only shows the answer panel and does not change what is sent automatically). When the match cannot be confirmed otherwise it reads `none` too. `confirmation` names the confirmation the decision is about (an opaque key: readings the server judges to be the same confirmation carry the same value, and different values are different confirmations; the same screen read with a different number of rows gives a different value; `null` with no prompt). The PC screen keeps the later of two decisions only when they carry the same `confirmation`, and carries no decision over to another confirmation. While the duplicate guard waits after a send, `answering` stands only for the confirmation that was sent to. Two confirmations with the same text in a row, with no screen without a confirmation between them, cannot be told apart from the screen alone. The field is absent when the session is not running.

With Auto-Yes on, the PC and phone answer panels are shown whenever `state` is not `answering` (and for a response from an older server without the field). A question OpenCode / V2 asks over its API always shows its panel under Auto-Yes. Answering by hand leaves Auto-Yes on.

`commandmate wait` reports a `withheld` prompt at once instead of holding it for the Auto-Yes grace (`--auto-yes-grace`), with `auto-yes is not answering this prompt (reason=…)` on stderr. The prompt Push notification still arrives after its grace, as before.

#### `autoYes.lastEnterFallback`: An Enter on an Unreadable Choice Screen (Issue #3397, retired in Issue #3821)

The single Enter Auto-Yes sent to a choice screen CommandMate cannot read is **retired** (Issue #3821): a bare Enter confirms whatever happens to be selected, and on a screen nothing can read, nobody can check what that is. Setting `CM_AUTOYES_ENTER_FALLBACK` does not bring it back. Such a screen is answered by a person under Auto-Yes too (`lastSuppression.reason` is `unclassified-frame`, `autoYesDecision` is `withheld`).

The `autoYes.lastEnterFallback` field stays for compatibility and is always `null`. Past `[Enter]` answers in the audit log and the History, and the `enter-fallback` basis in the Auto-Yes measurement log, still read as they were.

### `--pane`: Reading the Transcript (Issue #1623)

Without `--pane`, `capture` returns "what the agent has accumulated in its current answer", so it is
**an empty string while the session is idle**. Use `--pane` when a human wants to read what is on the
screen.

```bash
commandmate capture <worktree-id> --pane              # Transcript with blank lines collapsed (paged on a TTY)
commandmate capture <worktree-id> --pane --tail 80    # Only the last 80 lines
commandmate capture <worktree-id> --pane --raw        # The raw pane, uncompressed
commandmate capture <worktree-id> --pane --json       # JSON with line counts before and after compression
commandmate capture <worktree-id> --pane --instance codex-2
commandmate capture <worktree-id> --pane --follow     # Follow along (Ctrl-C to stop, Issue #2317)
```

- **`--tail N` counts the last N lines *after* compression.** A TUI session is drawn on a 200x1000
  canvas and the blank space collects **between** the transcript and the composer, so the tail of a
  raw frame is mostly empty lines (measured: 4 readable lines in the raw last 20, 13 in the
  compressed last 20)
- When stdout is a terminal, output is paged through `CM_PAGER` → `PAGER` → `less -R`. Pipes and
  redirects get the plain text, so `| grep` and `> file` keep working
- The number of lines fetched is always 1000 (there is no `--lines`). It stays identical to what the
  detection layer asks for, so the server does not behave differently just because a human is reading
- **Neither an attach nor tmux 3.2+ is required**, which makes this the fallback where `prefix + g`
  (below) is unavailable

### `--pane --follow`: Following a Reply as It Is Generated (Issue #2317)

`--pane` is a snapshot. Add `--follow` to **watch** a reply being generated: the screen is cleared and
redrawn on an interval, and `Ctrl-C` ends it.

```bash
commandmate capture <worktree-id> --pane --follow                  # 2000ms interval by default
commandmate capture <worktree-id> --pane --follow --interval 1000  # 250-60000ms
commandmate capture <worktree-id> --pane --follow --tail 80        # Follow only the compressed last 80 lines
```

- **No tmux client and no key binding are needed.** That is what makes this the answer under
  `tmux attach -r` (read-only), where `prefix + g` does **not** work: tmux delivers no keys but the
  detach one to a read-only client, so the popup cannot open (measured)
- Anywhere that is not a terminal (a pipe, a redirect) it errors out. Loop over `--pane --tail N`
  there instead
- It cannot be combined with `--json` or `--raw` — both mean "give me the bytes", which has no meaning
  for a screen overwritten every two seconds
- **The session's geometry never changes.** Nothing about reading touches the window

### `--prompts`: The Audit Trail of Resolved Prompts (Issue #1685)

When auto-yes answers a prompt within `wait`'s polling interval, `wait` never exits 10 and
`promptData` in `capture --json` is already `null`. `--prompts` reads the prompt messages out of the
chat history, so **what was asked and what was answered can be recovered after the fact**.

```bash
commandmate capture <worktree-id> --prompts                    # The last 20, as text
commandmate capture <worktree-id> --prompts --limit 5          # The last 5
commandmate capture <worktree-id> --prompts --json             # As JSON
commandmate capture <worktree-id> --prompts --instance codex-2 # Narrowed to one instance
```

JSON output (`prompts` is oldest first):

```json
{
  "worktreeId": "myrepo-feature-x",
  "count": 1,
  "prompts": [
    {
      "id": "…",
      "timestamp": "2026-08-04T10:00:00.000Z",
      "cliToolId": "claude",
      "instanceId": "claude",
      "type": "yes_no",
      "question": "Allow tool use?",
      "options": ["yes", "no"],
      "status": "answered",
      "answer": "yes",
      "answeredAt": "2026-08-04T10:00:02.000Z",
      "answeredBy": "auto"
    }
  ]
}
```

- **`answeredBy` names who answered**: `auto` (the server-side auto-yes), `human` (an explicit answer
  through the respond API or the chat UI — before Issue #3821 the browser-side auto-yes fallback counted as `human` too),
  or `terminal` (a sweep record inferring that somebody answered directly in the terminal). Rows
  resolved before this feature landed are `null`
- It cannot be combined with `--pane` (`--prompts` reads history, `--pane` reads the current screen)
- `--limit` is capped by the server's history limit (1000)

#### Frames That Could Not Be Classified Are Recorded Too (Issue #1708)

**The failure to detect is itself a fact worth recording.** Both write paths used to be gated on
`isPrompt === true`, so a dialog that slipped past the detection layer was stored nowhere and "why
did it stop" could only be answered by looking at the raw pane — and only until the screen scrolled.

When `isUnclassifiedActive` stays set for 60 consecutive seconds, exactly one row is recorded (the
row does not multiply per poll while the frame persists). **It is rendered differently so it never
blends in with detected prompts**:

```
2026-08-06T12:00:00.000Z  claude/claude  [unclassified:detection-failed]
  Q: Unclassified interactive frame (running/default) held for 60s. …
```

- In `--json` it is identified by `"type": "unclassified"` / `"status": "unclassified"`
- Because `status` is not `pending`, the `markPendingPromptsAsAnswered()` sweep never marks it
  answered (a frame nobody could read never gets an `answered` stamp)
- It cannot be answered. Look at the raw pane with `capture <id> --pane`
- **Recording only happens while somebody is observing.** The write goes through the payload assembly
  of `current-output`, so it needs `wait` to be polling, a terminal open in the browser, or a
  `capture --json` call. **The server-side Auto-Yes poller alone does not record it.** That a stall
  nobody waited on leaves no trace is deliberate: the stall this feature exists to explain — one where
  something was waiting — is always under observation

---

## commandmate reply

Prints the **latest reply** an instance wrote, read from the chat ledger rows the transcript readers write (Issue #3039).
Use it to read the answer to a turn you did not send with `ask` (for example a supervisor's "stop and report" nudge)
without knowing where the tool keeps its transcript file.

### Usage

```bash
commandmate reply <worktree-id> --instance cc-1                                  # Reply body
commandmate reply <worktree-id> --instance cc-1 --since 2026-09-30T12:00:00Z     # Only a reply at or after this time
commandmate reply <worktree-id> --instance cc-1 --json
```

### Rules

- Only rows a transcript reader wrote (`<tool>-turn:<id>`) count as a reply. `ask` reads through the same shared function,
  so both mean the same thing by "reply". Furniture rows (`relay-sys:` / `model-changed:`) are skipped; ANSI and control
  characters are stripped
- Tools with a transcript reader: claude / codex / antigravity / command-code / opencode / opencode-v2. Any other tool always reports
  "no reply"
- **The pane is never read**: a screen line cannot be attributed to a turn (the nudge's own echo is on it)
- `--since` takes ISO 8601 and returns only a reply written **at or after** that time. `--instance` / `--agent` resolve as in `ask`

### Output and exit codes

| State | stdout | stderr | exit |
|-------|--------|--------|------|
| A reply exists | Body | Nothing | 0 |
| No reply (no transcript row yet, or none after `--since`) | Empty | One line | 0 |
| Server unreachable, etc. | Empty | Error | Same as the other CLI commands |

`--json` prints `{ worktreeId, instanceId, cliToolId, reply, requestId, at }`; with no reply, `reply` / `requestId` / `at` are `null`.

---

## commandmate attach

Attach **this terminal** to the tmux session a worktree's agent is running in (Issue #2317).

### Usage

```bash
commandmate attach <worktree-id>                      # the worktree's default agent
commandmate attach <worktree-id> --instance codex-2   # a specific instance's session
commandmate attach <worktree-id> --read-only          # look without sending any input
commandmate attach <worktree-id> --live               # re-lay out to this terminal (claude only)
```

### Why this and not a bare `tmux attach`

Three separate things go wrong when you attach by hand, and this command absorbs each of them.

| Attaching by hand | This command |
|---|---|
| The session name `mcbd-<ns>-<tool>-<worktree>[-<suffix>]` (a legacy session keeps `mcbd-<tool>-<worktree>[-<suffix>]`) has to be assembled yourself, and `<ns>` lives in the server's DB, so it cannot be computed locally | Uses the name the server **actually uses** (`agentInstances[].sessionName` on `GET /api/worktrees/<id>`, adopted legacy sessions included). Against an older server that sends no `sessionName`, the legacy name is assembled |
| `tmux attach -t =mcbd-…:` is **eaten by zsh's equals expansion and fails with `not found`** (measured). The `'=mcbd-…:'` quoting is mandatory | The target is passed as argv with no shell in the path, so the quoting problem cannot arise |
| For an alternate-screen agent (claude / opencode / copilot) you see **nothing but blank space and the input box**. It looks broken; it is the 1000-row canvas | A hint on stderr before attaching says why, and names three ways to read anyway |

When the session does not exist it exits non-zero and points at `commandmate ls` /
`commandmate instances <id>`.

When `$TMUX` is set (you called it from inside tmux) it uses `switch-client` instead. If the current
client is on a **different tmux server** and cannot switch, it prints the quoted
`tmux attach -t '=mcbd-…:'` and exits non-zero.

When the session under that name belongs to **another CommandMate server** (the server answers 409
`session_owned_by_other_server`), it changes course so that no key reaches it (Issue #3334):

- A plain attach is **made read-only (`-r`)**, and says so on stderr. You can look; nothing you type
  arrives
- `--live` would change the other session's geometry, so it **does not attach** and exits non-zero
- From inside tmux, `switch-client` has no read-only form, so it **does not switch**; it prints
  `tmux attach -r -t '=mcbd-…:'` to run outside tmux and exits non-zero

The server's answer only counts when it is about **the very name being attached**. When the roster
cannot be read and the name falls back to the legacy form (`mcbd-<tool>-…`), the server checks the
namespaced name, so its answer is about a different session (both names can exist at once). That is
treated as **ownership not confirmed**: the attach is made read-only as above, and `--live` and the
switch from inside tmux are refused. No ownership answer at all — any non-2xx such as a 404, a
stopped server, or an older server with no ownership check — is treated the same way. Only a session
the server **confirms as its own** gets an attach that can send keys.

When `send` / `capture` / `respond` and the other commands get the same 409, they exit with a message
saying the session is another CommandMate server's and nothing was sent to it, read from it or stopped
(the exit code is the one a 409 always had, 99).

When tmux does not answer and the session's state is simply not known, the answer is a different one (Issue #5027): a 503 with
the `code` `session_state_unreadable`. The session was not stopped. When a command that sends or answers is refused with this 503,
nothing was sent (the wait for a reply in `ask` comes after its send, so there the request was delivered).

- `capture` (without `--pane`), `prompt` and `instances` do not wait: they print `Server error: tmux did not answer, ...` and exit 99.
  Run them again a little later. Only `wait`, and the wait for a reply in `ask`, keep asking for up to 60 seconds
  ([While the session's state cannot be read](#while-the-sessions-state-cannot-be-read-wait-keeps-asking-for-up-to-60-seconds-issue-5027))
- One session whose state cannot be read ends the whole `instances` listing with exit 99 (before, that session was listed as not running)
- `send` is refused with this 503 when the screen of a running claude cannot be read. The message was not delivered
  (`sendOutcome: not_sent`, exit 99)
- `respond` exits 99 without waiting when the read it makes before answering gets this 503. The answer was not sent
- `send --new-conversation` exits 99 without waiting too, when the read that checks the session is stopped gets this 503. Nothing was
  sent (before, the session was taken for stopped and the send went ahead)
- The strict `respond` (`--expect-screen`) ends with 40 or 41, not 99. When tmux does not answer before a key, it exits 40
  (`capture_failed`; not one key was typed). When it still does not answer by the deadline after the Enter, it exits 41 (whether the
  answer arrived is not known; look at the screen before typing it again). When it still does not answer by the deadline after an
  arrow key, it exits 41 without typing the Enter (`highlight_not_reached`; the answer was not confirmed, and only the highlight may
  have moved)
- A terminal pane just opened in the browser stays on its connecting display until a read works (it does not say "not running")
- When tmux does not answer the **ownership check** made before a send and the like, the refusal is not a 503 but the same 409 as
  above (with the same `code`, `session_owned_by_other_server`). Its body then carries `unreadable: true`, and `send`,
  `capture --pane`, a stop and the like do not say "another CommandMate server": they say that there was no answer from tmux and it
  could not be confirmed which server the session belongs to (still exit 99). What the refused request asked for was
  not done. Run the command again a little later. `attach` gives the same reason, and does what it does
  above when ownership is not confirmed: the attach is made read-only, and `--live` and the switch from inside tmux are refused.
  When either the CLI or the server is older than this version, the message is still "another CommandMate server"

### Finding the session name

```bash
commandmate ls --json | jq -r '.[] | "\(.id)\t\(.tmuxSession)"'   # the worktree's default agent
commandmate instances <worktree-id>                                # every instance (TMUX_SESSION column)
```

A session name comes in two forms (Issue #2866 / #2867):

- **Namespaced** `mcbd-<ns>-<tool>-<worktree>[-<suffix>]` — `<ns>` is a per-server namespace (8 hex
  digits), so two CommandMate servers with the same worktree ID never share a session name
- **Legacy** `mcbd-<tool>-<worktree>[-<suffix>]` — a session that predates the namespace and was
  adopted by the server

`tmuxSession` in `ls --json` is built from the `tmuxSessionNamespace` that `GET /api/worktrees`
returns, as a **list-wide approximation**: a legacy session the server adopted is still printed under
its namespaced name (`ls` makes no per-worktree request). `commandmate attach` asks the server for
the name it actually uses, so it opens the right session in either form. Keep the CLI and the server
on the same version — an older CLI cannot build the namespaced name.

### `--live`: borrow this terminal's size while attached (claude only)

With `--live` the window **follows this terminal's size** for as long as you are attached
(`window-size latest`). The TUI re-lays out, so **a plain attach shows the transcript**. On detach it
goes back to 200x1000 and `manual`.

```bash
commandmate attach <worktree-id> --live
# From another terminal:
tmux display-message -p -t '=mcbd-claude-<worktree-id>:' '#{window_width}x#{window_height}'
tmux show-window-options -t '=mcbd-claude-<worktree-id>:' -v window-size
```

- **claude only.** Any other agent is refused. Two reasons — where the reply text comes from, and
  the width the detection rules were measured at: claude writes History from its transcript JSONL, so
  a smaller frame during delegation loses no reply text. copilot / gemini / vibe-local have no source
  for a reply except the pane; codex / antigravity / command-code have detection rules measured only
  at 200x1000; and opencode paints a sidebar into the transcript rows at 121 columns and wider (#2047)
- While delegated the session carries `@cm_delegated=1`, and the server **does not save a reply
  scraped off the pane** for the duration (History is written from the transcript instead).
  `send` / `wait` / Auto-Yes keep working as usual
- There are three ways back: the CLI, when it returns from the attach; the server's status poll, when
  it finds a session delegated with zero human clients; and by hand
  (`sh ~/.commandmate/bin/cm-live-restore.sh <session>`). **A control-mode client — CommandMate's own
  connection — does not count as a human**, so your detach restores the canvas even while one is
  still attached
- While delegated, the browser's terminal view shows the smaller frame too

> **No `client-detached` hook is used.** Measured on tmux 3.5a: a session-scoped `client-detached`
> hook **never fires** (a global one does, but `#{session_name}` then names a different session and
> `#{client_control_mode}` is empty). The restore runs from the server's poll instead, which also
> covers the CLI being killed, the terminal window being closed, and a detach from another client.

### Delegating on a hand-rolled attach (opt-in)

Start the server with `CM_LIVE_ATTACH_HOOK=on` and a session-scoped `client-attached` hook is
installed on claude sessions, so **a plain `tmux attach` delegates too**. Off by default: a bare
`tmux attach` silently changing a session's geometry is the behaviour #2317 決定事項 1 forbids.

### Reading the State From tmux (Issue #2317 Phase B)

The server writes a session's state onto that session whenever it **changes**, so running / waiting /
ready / idle can be read from `tmux ls` without attaching at all.

```bash
# Every CommandMate session and its state
tmux ls -F '#{session_name} #{@cm_status} #{@cm_tool}/#{@cm_instance} #{@cm_worktree}'

# Just one session
tmux show-options -v -t '=mcbd-claude-<worktree-id>:' @cm_status
```

| User option | Meaning |
|---|---|
| `@cm_status` | `idle` / `ready` / `running` / `waiting`. **The same vocabulary as `commandmate ls`'s STATUS column** (it comes from the same function) |
| `@cm_worktree` | Worktree ID |
| `@cm_tool` | Agent (`claude`, …) |
| `@cm_instance` | Instance ID |
| `@cm_updated` | When it was last written (ISO 8601) |
| `@cm_delegated` | `1` only while `--live` has delegated the geometry |

While attached it also shows on the right of the status line:
`[CommandMate claude/claude waiting] 200x1000`.

- **Written on a transition only.** No `set-option` is issued per poll
- **Everything is session-scoped** (`set-option -t`). The global `status-right` / `status-left` / key
  table do not change. #1623's `bind-key` remains the one and only global intervention
- **A `status-right` you set on that session yourself is never overwritten** (if a session-scoped
  value comes back, nothing is written)
- `@cm_status` never says `exited`. In `ls` too, `exited` is a REASON and not a STATUS — the STATUS
  beside it is `idle` (#2070). Matching `ls`'s vocabulary is the requirement that wins here

To turn it off, set `CM_TMUX_STATUS=off` and restart. **The next poll then REMOVES the `@cm_*`
options and CommandMate's `status-right` from each session** — it uninstalls rather than merely
stopping.

---

## Read Mode: Reading the Transcript While Attached (Issue #1623)

A CommandMate session is pinned to a canvas of 200 columns x **1000 rows** (#1163). tmux keeps the
cursor in view, and the cursor sits around row 997, so `tmux attach` shows **nothing but blank space
and the input box — not one line of the transcript you wanted to read**. Typing still works today;
the broken half is reading.

### `prefix + g` (read inside tmux)

While attached to a CommandMate session, pressing `prefix + g` (by default `Ctrl-b` followed by `g`)
opens the transcript, with blank lines collapsed, in a popup. `less` search and scrolling work as
usual, and `q` closes it and returns you straight to typing. No window is resized.

```bash
# Quote the session name with a leading `=` (to defeat zsh's equals expansion)
tmux attach -t '=mcbd-claude-<worktree-id>:'
```

- **The popup content is a snapshot.** It does not follow along as output is generated.
  Press **`prefix + g` again** to refresh it
- It can also be run by hand:
  `sh ~/.commandmate/bin/cm-read-pane.sh mcbd-claude-<worktree-id>`

### Installation, Configuration, Disabling

The key binding is installed automatically when the server starts. Because a tmux **key table is
shared across the whole tmux server**, **no binding is installed at all** in any of the following
cases (your tmux is left untouched).

| Condition | Behavior |
|-----------|----------|
| tmux has no `display-popup` (older than 3.2) | Not installed. Use `capture --pane` |
| The key is already bound to something else | Not installed (nothing is overwritten). Choose another key with `CM_READ_MODE_KEY` |
| Pressed in a session that is not CommandMate's | Nothing happens (guarded on the `mcbd-*` session name) |

| Environment Variable | Default | Description |
|----------------------|---------|-------------|
| `CM_READ_MODE` | (enabled) | `off` / `0` / `false` disables it. **On the next server start, the previously installed binding is removed** |
| `CM_READ_MODE_KEY` | `g` | The key that follows the prefix. One alphanumeric character or `F1`–`F12`, optionally with a `C-` / `M-` / `S-` modifier |
| `CM_READ_MODE_FOLLOW` | (off) | `on` makes `prefix + <key>` open the **following** popup (Issue #2317, below) |
| `CM_READ_MODE_AUTO_POPUP` | (off) | `on` opens the following popup **automatically when a human attaches** (Issue #2317, below) |
| `CM_READ_LINES` | `1000` | How many lines the popup looks back (script side) |
| `CM_READ_FOLLOW_INTERVAL` | `2` | Redraw interval of the following popup, in seconds (script side) |
| `CM_READ_PAGER` | `less -R +G` | The pager used inside the popup (script side, snapshot mode only) |

### The Following Popup (Issue #2317 Phase C)

Start the server with `CM_READ_MODE_FOLLOW=on` and `prefix + g` opens a **following** popup: a redraw
loop instead of `less`, closed with `q`. The composer is typeable the instant it closes.

- **No second key was added.** Issue #2317 allows either a separate key (default `G`) or a switch;
  `bind-key` writes the tmux server's **global** key table, so a second binding would double the one
  global intervention 決定事項 2 exists to minimise. An environment variable costs no key table at all
- **The window is not resized.** A popup is per-client and leaves nothing behind when it closes
- It can be run by hand too:
  `sh ~/.commandmate/bin/cm-read-pane.sh --follow mcbd-claude-<worktree-id>`

### Opening It Automatically on Attach (opt-in, Issue #2317 Phase C)

Start the server with `CM_READ_MODE_AUTO_POPUP=on` and a session-scoped `client-attached` hook is
installed on CommandMate sessions, **opening the following popup when a human client attaches**.

- **Off by default.** The popup owns the keyboard until `q` is pressed, so opening it unasked turns
  "I attached" into "I cannot type"
- **It never opens for a control-mode client** (CommandMate's own connection). Measured: a
  session-scoped `client-attached` hook does not fire for a control-mode client at all, and the script
  checks `#{client_control_mode}` on top of that

> **Stopping the server does not remove the binding.** `commandmate start --issue N` lets several
> servers share one tmux server, so removing on one server's shutdown would steal the other's key.
> To remove it, set `CM_READ_MODE=off` and restart.

---

## commandmate auto-yes

Control auto-yes (automatic prompt response) individually.

> **Antigravity (agy) caution (#4438)**: do not turn on Auto-Yes for agy on a consumer-plan sign-in (from an AI, ask with [`ask --headless`](#headless-ask---headless-issue-4698)) (taking the person out makes it an unattended run, which Section 6 of the [Google Antigravity Additional Terms of Service](https://antigravity.google/terms) and the [official FAQ](https://antigravity.google/docs/faq) restrict; a caution from the terms as of 2026-11-16). From the release with #4436, turning it on for an antigravity instance is refused without the declaration. If you use agy with an API key or Gemini Enterprise, declare it by setting the server's environment variable `CM_ANTIGRAVITY_USAGE` to `api-key` or `enterprise` (unset means a consumer plan). The server reads it at startup, so restart the server after changing it (`commandmate stop`, then `commandmate start --daemon`). Setting it only in the environment where you run the `commandmate` CLI has no effect. The declaration is your own: CommandMate does not read your credentials to check it.

```bash
commandmate auto-yes <worktree-id> --enable --duration 3h
commandmate auto-yes <worktree-id> --enable --stop-pattern "error"
commandmate auto-yes <worktree-id> --disable
commandmate auto-yes <worktree-id> --enable --instance codex-2  # Scoped to one instance
commandmate auto-yes <worktree-id> --enable --answer-mode careful  # Questions are yours (careful)
```

### Options

| Option | Description |
|--------|-------------|
| `--enable` | Turn Auto-Yes on |
| `--disable` | Turn Auto-Yes off |
| `--duration <d>` | How long it stays on (`1h`-`24h`, whole hours; e.g. `1h` / `3h` / `8h`; default `1h`). Lower-case `h` only; `01h`, `1.5h`, `90m` and the like exit 2 |
| `--stop-pattern <p>` | Stop automatically when the pattern appears in terminal output |
| `--answer-mode <m>` | The answer mode (`recommended` / `careful`; see [Answer Modes](#answer-modes-recommended-and-careful-issue-3863) below). With `--enable` only. Omitted: `recommended` for a new grant, the current mode for a grant that is on (Issue #3863) |
| `--instance <id>` | **The recommended way to name the target.** The instance ID; Auto-Yes is controlled independently of the other instances |
| `--agent <id>` | A helper for instances that are not in the roster (unnecessary when `--instance` alone is enough) |

**Exit code 33**: `--enable` on an antigravity instance of a server with no declaration is refused by the API with 409 `TOOL_POLICY_DENIED`; Auto-Yes is not enabled (exit 33, the reason on the first stderr line; `--disable` is never refused). Running it again gives the same result (see 33 in the [Exit Codes](#exit-codes) and [Guard on sends to Antigravity](#guard-on-sends-to-antigravity-issue-4437)).

Enabled for an instance whose session is not running, Auto-Yes stays on until it expires (`--duration`) and answers once the session starts (Issue #3329); while it waits it checks once a minute. It stops with `consecutive_errors` only when failures keep coming in a row: the session exists but its screen cannot be read or the answer cannot be sent, or tmux itself cannot be asked.

### Stopping Automatic Answers (`CM_AUTOYES_DIALOG_GATE`, Issue #3823)

Write `<tool>=stop` in the server's environment variable `CM_AUTOYES_DIALOG_GATE` and Auto-Yes answers none of
that tool's confirmations or questions. It stays ON and leaves them to a person.

How to write it depends on where. Each form below shows two examples: write only the one line you want.
Write it in `.env` or with `export`, not both (with both, which one wins depends on how the server is started).

**To paste into `.env`.** Put no quotes and no comment at the end of the line in `.env`: `scripts/start.sh` and `restart-nobuild.sh` read them as part of the value, and then **nothing is stopped**.

```dotenv
# stop codex only
CM_AUTOYES_DIALOG_GATE=codex=stop
# stop every tool but claude
CM_AUTOYES_DIALOG_GATE=*=stop,claude=enforce
```

**To `export` in the shell that starts the server.** A value with `*` in it needs the quotes.

```bash
# stop codex only
export CM_AUTOYES_DIALOG_GATE=codex=stop
# stop every tool but claude
export CM_AUTOYES_DIALOG_GATE='*=stop,claude=enforce'
```

- The values are `stop` and `enforce` (answer only a confirmation the tool's own dialog rules vouch for). A tool's name
  wins over `*`, and the later of two entries for one name wins (`claude=enforce,*=stop` does not stop claude). Names and
  values are lower case
- `opencode=stop` does not stop `opencode-v2`. They are two tools' names: to stop both, write both
- **It takes effect when the server restarts.** To stop right now, use `commandmate auto-yes <worktree-id> --disable`
- **After writing it and restarting, check that the tool is reported as stopped.** Turn Auto-Yes on for it: it is stopped if
  `auto-yes --enable` prints `Warning: Auto-Yes is stopped for <tool> …`, or `AUTO_YES` in `ls` reads `stopped`. If neither
  appears it is not stopped, and the Auto-Yes you turned on starts answering: run `--disable` at once
- A misspelling (`claude=stpo`, `cluade=stop`, `claude=STOP`) is read as though it were not written, so **nothing is stopped**.
  The server log names the entries that could not be read, once, as `auto-yes:dialog-gate-entries-ignored`. That notice comes
  when Auto-Yes first reads the setting, so **a clean log right after a restart does not show that the tool is stopped**
- While a tool is stopped, `AUTO_YES` in `ls` / `instances` reads `stopped`, `auto-yes --enable` / `send --auto-yes` print one
  `Warning:` line (exit stays 0), the toggle on screen shows "Stopped (server setting)", and the reason in `wait` /
  `capture --json` / `prompt --json` is `stopped-by-operator`
- **What it does not stop**: a person's answer (`respond`, the answer panel), CommandMate answering the trust confirmation
  during a launch, and the tool's own permission settings (a tool started to run without confirming still does)
- **The one exception for a person's answer**: agy's strict answer (`respond --expect-screen antigravity-permission`) is refused
  with `auto_yes_active` while Auto-Yes is ON, as before, for a stopped tool too. Run `--disable` first. For a stopped
  tool only, a `respond` without `--expect-screen`, or an answer on screen, works as well

**`legacy` is no longer accepted.** It is read as though it were not written (not turned into `enforce`), and the notice
above appears once. Leaving it in does no harm. Only these two groups are affected; everyone else has nothing to do.

| What was written | What changes | Instead |
|------|------|------|
| `=legacy` for claude, codex, copilot, opencode or opencode-v2 (`*=legacy` included) | A `(y/n)` or a numbered list the tool's rules do not vouch for is no longer answered automatically | Answer the `(y/n)` with `commandmate respond` or on screen. **`respond` refuses a numbered list the rules do not vouch for (as it did before): answer that one directly in the terminal** |
| An `enforce` that applies to command-code (`*=enforce` or `command-code=enforce`), cancelled with `legacy` (`*=enforce` together with `command-code=legacy`, or `legacy` after an `enforce` of the same name, as in `*=enforce,*=legacy`) | `enforce` applies to command-code: its questions, and a `(y/n)` its rules do not vouch for, are no longer answered automatically (its permission dialogs are) | Drop the `enforce` that applies to command-code (for `*=enforce`, name the tools you want on `enforce`) |

### Answer Modes: Recommended and Careful (Issue #3863)

When you turn Auto-Yes on you choose how it treats a **question** the agent asks.

| Mode | A question (claude's `AskUserQuestion`, command-code's question) | A permission |
|------|------------------------------------------------------------------|--------------|
| `recommended` (the default) | Answered with its recommended option (rules below) | Only the "allow this call once" option is picked (Issue #3822) |
| `careful` | Not answered; a person answers it (`question-left-to-human`) | The same |

The option `recommended` picks:

- exactly one option whose **title** (told apart from its description line; a wrapped title is read joined) ends in a standalone `(Recommended)`, `（推奨）` or `(推奨)`: that option, wherever it is in the list and wherever the cursor is;
- no recommended option: the default (the cursor's option, else option 1);
- nothing — the question is left to a person (`recommended-option-unidentified`) — when two or more are recommended, an option's title cannot be told from its description, the option to pick takes typed text (`Type something` and the like), or the question is multi-select. The same words at the end of a description do not count.

Under either mode these are never answered automatically: the `Submit` / `Cancel` confirm page after a question (`question-confirm-page`), OpenCode / V2's questions (the question form and the API question), and anything the contract withholds. Copilot's question (`ask_user`) and codex's (`request_user_input`) cannot be told from their other pickers on screen. So under `careful`, a copilot / codex numbered list whose rows do not read as permission wording (the measured `Yes` / `Allow` / `Always allow` and so on) is not answered and is left to a person as something that cannot be decided to be a question or not (`question-left-to-human`; Issue #3881). A permission dialog whose wording reads is still answered with its "allow this call once" row. Under `recommended`, such a list is answered as before. On a tool stopped with `CM_AUTOYES_DIALOG_GATE=<tool>=stop`, neither questions nor permissions are answered under either mode (`stopped-by-operator`).

- **The mode is set each time Auto-Yes is turned on** (worktree × instance). From off (an expiry included) it starts afresh, `recommended` when omitted; turning it on again while it is on keeps the current mode when omitted. After a mode change no decision made under the old mode carries over, even with the same screen up
- **The contract**: the contract's `autoYes` is the ceiling and the answer mode sits below it ([task-contract.md](../../design/task-contract.md) §2.4)
- **Where it shows**: `auto-yes --enable` and `send --auto-yes` print one `Answer mode: …` line when a mode was given or it is not the default (`recommended`). It is also `autoYesAnswerMode` in `capture --json` (while on), `autoYesAnswerMode` on an `instances --json` row (while on), and `answerMode=…` on `wait`'s withholding line and `autoYesSuppression.answerMode` in the exit-10 JSON
- **API**: `answerMode` in the body of `POST /api/worktrees/<id>/auto-yes` (`recommended` / `careful`; anything else is 400). The responses (the POST, `GET …/auto-yes?cliToolId=` and the top level of `GET …/auto-yes`) carry `answerMode` while on. `GET …/auto-yes` gives each instance's mode in `answerModeByInstance` (the `agents` / `instances` entries keep their shape)
- **Records**: the Auto-Yes measurement records (decision lines, send attempts, withheld intervals, checkpoints) carry the `answerMode` of the moment. Older records have none, and the daily count reads them as "unknown"

```console
$ commandmate auto-yes proj-cc --enable --answer-mode careful
Auto-yes enabled for proj-cc (claude).
Answer mode: careful (questions are left to you; permissions are still answered).
```

### The Target Agent Is the Worktree's Default (Issue #1909)

`auto-yes <id> --enable` with neither `--instance` nor `--agent` targets the **worktree's default
agent** — the same target `send` / `wait` / `capture` address. Before Issue #1909 it was hard-coded
to claude, so on a worktree whose default is copilot or opencode a claude poller started, logged
`Claude Code session ... does not exist` every 2 seconds, and left the real dialogs unanswered.

The command now names the agent it armed:

```console
$ commandmate auto-yes proj-cp --enable
Auto-yes enabled for proj-cp (copilot).
```

A non-primary `--instance` reads as `(opencode, instance oc-2)`. If no agent is named at all
(`Auto-yes enabled for proj-cp.`), the **running server is older than the CLI** and is still
hard-coding claude; restart it with `commandmate stop && commandmate start`.

### A Contract With `autoYes.mode: off` Is Warned About When Arming (Issue #3723)

On an instance whose running contract sets `autoYes.mode: off`, Auto-Yes **never answers**, however
it is enabled. `auto-yes --enable` and `send --auto-yes` then print a warning on stderr (the exit
code stays 0: the arming itself succeeded).

```console
$ commandmate auto-yes proj-cc --enable --instance claude-2
Auto-yes enabled for proj-cc (claude, instance claude-2).
Warning: the contract of task 7f3c… sets autoYes.mode: off, so Auto-Yes is armed but will answer no prompt. Prompts on this instance wait for a human (commandmate respond).
```

- `safe` / `allow-listed` are not blocked; one `Note:` line names what gets answered
  (e.g. `Note: … sets autoYes.mode: safe; Auto-Yes answers yes_no prompts only (on claude, codex, copilot, opencode and opencode-v2, only those the tool itself shows as a confirmation, not a generic (y/n)).`)
- With no contract, or a contract that states no `mode`, the output is what it was
- The verdict goes through the poller's own policy read (`getSessionAutoYesPolicy`). On the API it
  is `contractPolicy` (`{ taskId, mode, allowPromptTypes, denyPatternCount }` or `null`) on the
  responses of `POST /api/worktrees/<id>/auto-yes` (enabling) and `GET …/auto-yes?cliToolId=`
- The verdict is about the contract **running at that moment**. With `send --contract … --auto-yes`,
  though, the task is still `pending` when Auto-Yes is armed (the server does not count it as
  running), so when the server's `contractPolicy` is `null` the `autoYes` of **the contract being
  sent** is judged instead. The same `Warning:` / `Note:` is printed once, including when `--model`
  moves the arming after the send (a value from the server takes precedence)
- Once armed, the `AUTO_YES` column of `commandmate ls` / `commandmate instances` reads `blocked`,
  and the Auto Yes toggle on the worktree detail screen shows "Blocked by contract (mode: off)"

Arming a session that is already stuck on a dialog adds a second line reporting what it re-judged
for **that resolved agent** (Issue #1898-2 — only sources with a `resync` capability, which today
means opencode; the five hook tools print nothing).

```console
$ commandmate auto-yes proj-oc --enable
Auto-yes enabled for proj-oc (opencode).
Re-judged 2 pending approval(s): 2 answered.
```

### `--stop-pattern` Matches Terminal Output (It Cannot Suppress a Command)

`--stop-pattern` **does not watch the commands the agent runs**. It is a regular expression matched
against newly appended terminal output (the delta). It cannot stop a command from executing, and
conversely it fires when the pattern merely **appears** in output such as a build log (specify
`rm -rf` and an npm script that logs `rm -rf dist` during cleanup will stop Auto-Yes).

To suppress automatic answers for dangerous commands, use the execution contract's
`autoYes.denyPatterns` ([docs/design/task-contract.md](../../design/task-contract.md)) instead. That
one matches against the **question text and options** of the confirmation prompt, and on a match it
declines to answer and escalates to a human.

### Two Approval Routes, and command-code Only Has the Screen One

"Answering automatically" is not one mechanism. **Which route is used is a property of the agent**,
not of how you spell `--enable`.

| Route | What happens | Agents |
|-------|--------------|--------|
| **Hook approval** | The agent asks CommandMate **before** it runs the tool, and CommandMate adjudicates. When the answer is "allow", the dialog is **never drawn** | claude / codex / copilot / antigravity (opencode does the same thing over SSE rather than hooks) |
| **Screen-based (TUI numbered response)** | The dialog **is actually drawn**, then CommandMate reads the terminal and sends back the option's number key | **command-code** |
| **Not supported** (Issue #3823) | Auto-Yes answers no confirmation. It can be turned on, but `auto-yes --enable` and `send --auto-yes` print one `Warning:` line on stderr (exit stays 0), `AUTO_YES` in `ls` and `instances` reads `unsupported`, and the API answers carry `notAnswering: "tool-not-supported"`. A person answers gemini's (`respond`, or on screen). vibe-local is started with the setting that runs without confirming (`-y`) | gemini / vibe-local |

**command-code cannot use hook approval, structurally.** Its `PreToolUse` hook fires **after** the
permission dialog has been answered, so no hook reply can dismiss one (measured on Command Code
v1.49.0: dialog detected `23:02:19.398Z` → number sent `23:02:19.919Z` → `PreToolUse` delivered
`23:02:20.120Z`). That is why command-code's `PreToolUse` is registered against
`/api/hooks/agent-event` as an **ordinary observation** and is never consulted for an approval.
See [Agent event hooks](./agent-event-hooks.md) for the per-tool details.

Three consequences are visible from the CLI:

- **The dialog is drawn on the terminal, once.** Measured, it stands for 3–4 seconds before it is
  answered and disappears (0.1–0.6 s of that is detection → keystroke). On the four hook-approval
  tools no dialog appears at all as long as the request is allowed
- **Nothing is answered when the terminal cannot be read.** A pane capture is the only input this
  route has, so a frame that cannot be captured — or that slips past detection — is left standing
  (the same gap `wait` reports as `unclassified`)
- **`auto-yes --enable` never prints its second line here.** Re-judging pending approvals needs the
  `resync` capability, which today only opencode has — neither the three screen-based tools nor the
  four hook-approval ones print it

Either way, **`capture --prompts` is where you find out who answered** (`answeredBy` is `auto` for
the server-side Auto-Yes, `human` for `respond` or the chat UI).

```console
$ commandmate capture <worktree-id> --instance command-code --prompts --json
{
  "prompts": [
    {
      "question": "… Execute Shell Command Command Code needs to execute rm -f probe.txt. …",
      "options": [{ "number": 1, "label": "Yes", "isDefault": true }, …],
      "status": "answered", "answer": "1", "answeredBy": "auto"
    }
  ]
}
```

> **This does not mean Auto-Yes is weaker on command-code.** In an isolated live check both a
> `Create File` and an `Execute Shell Command` dialog were answered with `answeredBy: auto` while
> Auto-Yes was on, and with it off the same dialog was still standing 45 seconds later (the control).
> What differs is the **route**, and the three consequences above that follow from the dialog being
> drawn at all.

---

## commandmate instances

List, add, remove, and rename the worktree's "agent instances" (the roster, Issue #1000).
The roster is the source-of-truth data managed by the Agent pane of the browser UI
(`AgentInstancesPane`); it is tracked separately from the ad-hoc sessions that `send --instance`
starts.

### Usage

```bash
commandmate instances <worktree-id>                                    # List (the default action)
commandmate instances <worktree-id> --json                             # JSON output

commandmate instances <worktree-id> add --agent codex                  # Add (the ID is assigned, e.g. codex-2)
commandmate instances <worktree-id> add --agent codex --alias "For review"
commandmate instances <worktree-id> add --agent codex --id codex-3     # Explicit ID

commandmate instances <worktree-id> remove <instance-id>               # Remove from the roster
commandmate instances <worktree-id> remove <instance-id> --kill        # Remove and stop the session

commandmate instances <worktree-id> alias <instance-id> "New name"     # Rename

commandmate instances <worktree-id> kill <instance-id>                 # Stop just that instance's session

commandmate instances <worktree-id> add --agent codex --role reviewer  # Add an instance and set its role together (--no-role for no role)
commandmate instances <worktree-id> set-role <instance-id> --role reviewer  # Save the role for its next start (also --none / --inherit)
```

`add`, `remove`, `alias` and `send --register` save with the revision of the roster they read (Issue #4132). If the roster changed after the read, the change is rebuilt on the current roster, up to 2 more times, so another add or change is not erased. The id is one that is free in the current roster. If the roster keeps changing, `add`, `remove` and `alias` end in exit 31 (`roster_changed`) and other changes stay (`remove --kill` stops the session and then saves, so the session may have been stopped). `send --register` has sent its message by then, so this and any other failure to register (Issue #4159) warn, exit 0 and name the command that registers it.

`kill` also disables Auto-Yes for the instances it stops (Auto-Yes of instances it did not stop is kept).
A successful `instances <worktree-id> kill <instance-id>` prints one line to stderr saying that Auto-Yes for that instance was also disabled and how to resume it (`commandmate auto-yes <worktree-id> --instance <instance-id> --enable`; the default `--duration` is 1h). It does not query whether Auto-Yes was on before; stdout and the exit code are unchanged.
If the instance is not running, it stops nothing, says so on stderr and ends in exit 30 (`NO_ACTIVE_SESSIONS`, Issue #4765; a worktree that is not found is still exit 99). `remove --kill` of an instance that is not running still removes it from the roster and exits 0.
A successful `kill` (and `remove --kill`) appends one line to `~/.commandmate/session-kills/<UTC date>.jsonl`
(kept 30 days): the worktree and instance, the tmux sessions the server says it stopped (`killedSessions`),
and where it was asked from (cwd and tmux session). The server records its own kills there too — the
kill-session API (the UI's stop button) and the cleanup of worktrees that sync or a repository removal dropped.

The env-clean verification gate sets a vanished sibling session apart as `external` instead of failing on it
only when a CLI line names exactly that session and its caller is known not to be the worker: its cwd is a
sibling directory of the task's worktree (the primary checkout, another worktree or any other directory next to it; it need not be a worktree), or it ran inside another
worktree's tmux session, and neither is the task's. Still a failure (Issue #3993, #1624): a worker stopping its
neighbour itself; a caller outside tmux in a directory that is not next to the worktree (`/tmp`, `$HOME`); the UI's stop
button, the server's cleanup (`commandmate sync`, repository removal) and bare API calls such as curl — a
worker can cause each of these, so the report only notes `· mcbd-…: kill recorded but counted (…)`; another
instance of the same worktree the line does not name; and any kill that bypassed CommandMate
(`tmux kill-session`). A worker that `cd`s into the neighbour and stops it from outside tmux cannot be told
apart by the record and is excused. A CLI kill is written twice (the CLI's line and the server's), and only the
CLI's line can excuse.

### Output Example (list)

`commandmate instances <worktree-id>`:

```
INSTANCE_ID  ALIAS   CLI_TOOL  RUNNING  AUTO_YES  MODEL              EFFORT
-----------  ------  --------  -------  --------  -----------------  ------
claude       Claude  claude    yes      no        claude-opus-5[1m]        
codex-2      Review  codex     yes      yes       gpt-5.6-sol              
gemini       Gemini  gemini    no       no                                 
```

`commandmate instances <worktree-id> --json`:

```json
[
  {
    "instanceId": "claude",
    "alias": "Claude",
    "cliTool": "claude",
    "running": true,
    "autoYes": false,
    "model": "claude-opus-5[1m]",
    "reasoningEffort": null
  },
  {
    "instanceId": "codex-2",
    "alias": "Review",
    "cliTool": "codex",
    "running": true,
    "autoYes": true,
    "model": "gpt-5.6-sol",
    "reasoningEffort": null
  },
  {
    "instanceId": "gemini",
    "alias": "Gemini",
    "cliTool": "gemini",
    "running": false,
    "autoYes": false,
    "model": null,
    "reasoningEffort": null
  }
]
```

#### The `AUTO_YES` Column (Issue #3300)

Whether Auto-Yes is on for that instance. Auto-Yes is kept per worktree × instance and can be
enabled with no session running (`commandmate auto-yes <id> --enable --instance <instance-id>`), so
a `RUNNING no` row can read `yes`.

- It is read from the server's Auto-Yes state (`instances` in `GET /api/worktrees/<id>/auto-yes`) —
  the same source as `autoYesByInstance` in `commandmate ls --json`. A listing makes one more
  request for it, whatever the number of instances
- Against an older server that does not answer that request, it is read from each session's
  `current-output` `autoYes` as before; there, an instance that is not running reads `no` even when
  Auto-Yes is on
- `autoYes` in `--json` is the same value
- An armed instance whose running contract sets `autoYes.mode: off` reads `blocked` (Issue #3723).
  In `--json`, `autoYes` stays `true` and `autoYesBlockedByContract: true` is added (absent on every other row)
- An armed instance of a tool Auto-Yes does not support (gemini, vibe-local) reads `unsupported` (Issue #3823).
  In `--json`, `autoYes` stays `true` and `autoYesNotAnswering: "tool-not-supported"` is added (absent on every other row)
- An armed instance of a tool the server's settings stop (`CM_AUTOYES_DIALOG_GATE=<tool>=stop`) reads `stopped` (Issue #3823).
  In `--json`, `autoYes` stays `true` and `autoYesNotAnswering: "stopped-by-operator"` is added
- An armed instance the server says is not answered, for a reason this CLI does not know, reads `not-answering` (Issue #3823). The reason is `autoYesNotAnswering` in `--json`
- An instance whose grant a server restart released reads `no(restart)` (Issue #3730). In `--json`,
  `autoYes: false` gains `autoYesStopReason: "server-restart"` (absent on every other row). It reads
  so until the original grant's deadline, or until `--enable` / `--disable`

#### The `MODEL` / `EFFORT` Columns (Issue #1785)

These show **which model a running instance is on right now**. `CLI_TOOL` only answers "which
agent"; "which model inside it" is known to the session alone. The columns exist so that, running
parallel workers, "four are running" can be told apart from "four are running and one of them
dropped to a cheap model".

| State | Displayed as |
|-------|--------------|
| The agent reports a model | The reported value verbatim (`claude-opus-5[1m]`, `gpt-5.6-sol`, …) |
| The session is not running (`RUNNING no`) | Empty (`null` with `--json`) |
| A tool that does not report a model (gemini / copilot) | Empty (`null` with `--json`) |
| claude has not emitted `SessionStart` yet after a server restart | Empty (it comes back on the next session start) |

- The value is **the agent's own claim, verbatim**. The CLI neither reformats nor normalizes it, so
  it lines up directly with what `/status` or `agy models` displays
- `EFFORT` is always empty / `null` until Issue #1784 (extracting effort from a capture) lands: no
  agent puts effort in its hooks payload, and the TUI display is the only source
- The columns were **appended at the end**. Scripts reading `INSTANCE_ID` through `AUTO_YES` by
  column position keep working

### Options

| Option | Description | Applies to |
|--------|-------------|------------|
| `--json` | JSON output | list, add |
| `--agent <tool>` | The CLI tool the new instance runs | add (required) |
| `--alias <name>` | Display name (generated from the tool name if omitted) | add |
| `--id <instance-id>` | An explicit instance ID (assigned automatically if omitted) | add |
| `--kill` | Stop the session as well as removing it from the roster | remove |

### Exit Codes

| Code | Meaning |
|:----:|---------|
| 0 | Success |
| 2 | Validation error (bad `--agent`/`--id`, over the limit, removing the last remaining instance, …) |
| 99 | The named instance is not in the roster |

---

## Multi-Session (Several Sessions of One Agent)

One worktree can run several sessions of the same CLI tool at once (Issue #868).

### Instance ID Convention

| Form | Meaning |
|------|---------|
| `<agent>` | The primary instance (e.g. `claude`, `codex`) |
| `<agent>-<n>` (n >= 2) | An additional instance (e.g. `claude-2`, `codex-3`) |

`--instance` is accepted by `send` / `wait` / `respond` / `capture` / `auto-yes` alike.

> **Name the target with the bare `--instance` form (Issue #1638).** `--agent` is accepted only by
> `send` / `respond` / `capture` / `auto-yes`; `wait` does not take it (`wait --agent` is an
> `unknown option` and exits 1). That asymmetry does real damage in exactly one case —
> **writing the agent on `send` but not on `wait`** — because `wait` then watches the worktree's
> **default** agent and silently waits for Claude Code to finish in a worktree set up for Codex.
> All five commands accept `--instance`, so one flag covers the whole workflow.
>
> **`--agent` is not deprecated (the decision recorded in Issue #1638)**: breaking shipped CLIs,
> existing scripts, and embedded documentation is not worth it, and **`--register` has no other way
> to name the CLI tool for an ID that is not in the roster** (`codex-3` alone does not imply one).
> So `--agent` stays, positioned as **the helper for ad-hoc starts of instances outside the roster**.
> Parsing and precedence (see the table below) did not change at all.
>
> Adding `wait --agent` was considered and rejected in Issue #1629 (a bare `--agent codex` with no
> instance cannot decide *which* codex session to wait for).

### Relationship with the Roster

- The **roster** is the formal instance list managed in the browser UI's Agent pane (with ordering
  and aliases). `commandmate instances` lists, adds, removes, and renames its entries.
- `send --instance <id>` starts a session **even for an ID that is not registered** (an ad-hoc run).
  Instances outside the roster do not appear in the UI sidebar or tabs, though.
- Adding `--register` to `send ... --instance <id>` registers that instance in the roster after
  sending. Use it when you want the UI and the actual state to agree.
- To find valid `--instance` values, check the roster and the running sessions with
  `commandmate instances <worktree-id>`.

### Precedence Between `--agent` and `--instance` (Issue #1629)

`--instance` is an instance ID, not a CLI tool name, so which CLI tool starts has to be decided
separately. The CLI tool ID is part of the tmux session name
(`mcbd-[<ns>-]<agent>-<worktree>[-<suffix>]`), so getting it wrong leaves you with "claude running in a
session named codex". The resolution order below is shared by `send` / `respond` / `capture` /
`auto-yes`.

| Case | CLI tool used |
|------|---------------|
| `--instance` **is** in the roster / `--agent` omitted | The roster's `CLI_TOOL` |
| `--instance` **is** in the roster / `--agent` **matches** the roster | That value |
| `--instance` **is** in the roster / `--agent` **conflicts** with the roster | **Error (exit 2)**. The roster is the source of truth, so it is never silently overridden |
| `--instance` is **not** in the roster / `--agent` given | The `--agent` value (an ad-hoc start) |
| `--instance` is **not** in the roster / `--agent` omitted, ID is a CLI tool name (e.g. `codex`) | That CLI tool (its primary instance) |
| `--instance` is **not** in the roster / `--agent` omitted, ID is a custom name (e.g. `codex-9`) | The worktree's default agent |

To clear a conflict error, drop `--agent`, set it to the roster's value, or re-register the roster
entry with `commandmate instances <worktree-id> remove/add`.

> When the roster cannot be read (an old daemon, for instance), a warning is printed and `--agent`
> is used as given.

### Per-Instance Auto-Yes

Running `--auto-yes` / `auto-yes --enable` together with `--instance` enables and stops Auto-Yes for
that instance independently of the others.

### Examples

```bash
WT=$(commandmate ls --branch feature/101 --quiet)

# Check the roster (to find valid --instance values)
commandmate instances "$WT"

# Register the extra instance before using it
# Once it is in the roster, --agent can be omitted (the roster's CLI_TOOL is used)
commandmate instances "$WT" add --agent codex --alias "For review"
commandmate send "$WT" "Review the diff" --instance codex-2 --auto-yes
commandmate wait "$WT" --instance codex-2 --timeout 600
commandmate capture "$WT" --instance codex-2 --json

# Start ad-hoc and register on the spot
# --agent is required here: codex-3 is not in the roster yet, and the ID alone cannot decide the tool
commandmate send "$WT" "Give this a quick check" --agent codex --instance codex-3 --register

# Remove it when it is no longer needed (stopping the session too)
commandmate instances "$WT" remove codex-2 --kill
```

---

## commandmate roles

Manage role definitions and defaults without the screen (Issue #4116). The body comes from `--file` or stdin, and nothing is interactive.

### The three operations

| Operation | What changes | Running sessions |
|-----------|--------------|------------------|
| `roles edit` | The role's text. Every setting pointing at it follows, from its next start | Unchanged |
| `roles default` | The default per tool (`--repo` for that repository, otherwise the system level). Schedules follow too | Unchanged |
| `instances <wt> set-role` / `send --role` | That instance's setting | Unchanged. A role is fixed when the process starts: stop it (`instances <wt> kill <id>`) and send again to apply |

### A role is not a permission

A role is an instruction to the model. It limits nothing. The text sent with it at the start says that the request, an execution contract and the project instructions (`AGENTS.md` and the like) come first.

For example, send an implementation contract under a "do not edit" role and the agent edits and commits, and `wait --verify` sees the real work and returns exit 0 (checked with Claude on 2026-11-04). To be sure nothing is edited, do not rely on a role: use the CLI's own permission settings, and do not send an implementation contract.

### Usage

```bash
commandmate roles list [--json]
commandmate roles show <role> [--json]
commandmate roles add <name> (--file <path> | --stdin) [--json]
commandmate roles edit <role> [--name <name>] [--file <path> | --stdin] [--if-version <n>] [--json]
commandmate roles rm <role> [--force] [--json]
commandmate roles default <tool> (--role <role> | --none) [--json]
commandmate roles default <tool> --repo <repository> (--role <role> | --none | --inherit) [--json]
commandmate roles defaults [--repo <repository>] [--tool <tool>] [--json]
commandmate instances <worktree-id> set-role <instance-id> (--role <role> | --none | --inherit) [--json]
commandmate instances <worktree-id> add --agent <tool> [--role <role> | --no-role]
commandmate send <worktree-id> "..." --instance <id> [--role <role> | --no-role]
```

Example: define a reviewer and make it this repository's Codex default.

```bash
commandmate roles add reviewer --file ./reviewer.md
commandmate roles default codex --repo . --role reviewer
```

### Naming

- `<role>` is an ID or a name. An exact match wins; failing that, one ignoring case and Unicode form. Two candidates is exit 2 with both listed, never a pick
- Nothing is reserved. "No role" and "follow the defaults" are the flags `--none` / `--no-role` / `--inherit`, so a role can be called `none`
- Tools are claude, codex, command-code, opencode, opencode-v2, copilot and antigravity. Any other is exit 2 (`tool_not_supported`)
- Antigravity (Issue #4385): with a role set, the definition (with the 13 `tools` checked on agy 1.5.8) is written to `~/.gemini/config/agents/<name>/agent.md`, and before a new process is started `agy agent` is asked whether it lists that name; it then starts with `--agent <name>`. Only when it is listed can the role be confirmed on agy's screen after the start, and no body is sent from CommandMate until it is. When it is not listed, `agy agent` does not answer, or the list could not be checked (`agy agent` is not run under `CM_UAT_ISOLATION=1`), the process still starts (under `CM_UAT_ISOLATION=1`, only when the shared home already holds the role's definition and agy's hook config as this build writes them; without the definition the start is refused and nothing is written, #3360), but every body to it is refused, not sent, with a reason that says which of these it was. When it cannot be confirmed, or there is no record of it (after a server restart or rebuild, or a role set on a session that was running without one), the send is refused with the reason ("the role could not be confirmed ... nothing was sent"), not sent, exit 32 (`roleRefusal` is `not-confirmed` or `not-applied`). The process is left running: stop it with `commandmate instances <worktree-id> kill <instance-id>` and send again. Auto-Yes answers and `respond` are not a body and are not held
- Deleting a role does not remove its Antigravity artifact (Issue #4419): the definition written when the role launched stays at `~/.gemini/config/agents/cm-role-<namespace>-<role id>-<fingerprint>/agent.md`, and agy's list keeps showing a definition nothing points to (a running process or a resumable conversation may still read it, so CommandMate never deletes it; automatic cleanup is designed in a separate Issue). It is not removed automatically. To remove it by hand: (0) Before deleting, note the role's id from `commandmate roles list` (you cannot look it up after `roles rm`). (1) What to stop: stop every instance that uses the role, and also the Schedule runs that use the role (a Schedule prepares the same definition and uses it in a separate child process started with `--agent`; wait for a running one to finish and disable the Schedule while you delete so no new run starts). Never delete a definition that a running or starting instance uses. (2) Identify the target: check each part of the directory name `cm-role-<namespace>-<role id>-<fingerprint>`. The role id must equal the id you noted. The namespace differs per server: it is the first 8 hex digits of the SHA-256 of the DB path string the server has open (for example `printf '%s' '<DB path>' | shasum -a 256 | cut -c1-8`; any difference in how the path is written gives another value). If you run several servers on the same home and cannot confirm that a definition's namespace is your server's, do not delete it. The fingerprint is 12 hex digits that change with each version of the role's body and settings; ones with the same id and namespace are older versions. (3) Delete only what you identified, as a whole `cm-role-…/` directory. The `description: CommandMate role` line in `agent.md` is shared by every role and every server, so it is not a marker. Do not touch what you cannot identify, or definitions made by something other than CommandMate. The Copilot (`~/.copilot/agents/cm-role-*.agent.md`) and Codex (`~/.codex/cm-role-*.config.toml`) artifacts stay in the same way
- `adapterEnabled` is always `true` for every tool (kept for compatibility). The "roles are not enabled" warning on setting a role appears only against an older server that answers `false`

### `--repo` forms and precedence

1. A repository ID
2. A path (a value containing `/` or starting with `.`). A registered repository, or a registered worktree's path, which means its repository (so `--repo .` works inside a worktree)
3. A name (a value with no `/` is never read as a path)

See what is registered with `commandmate roles defaults`. Errors say which: `unknown_repository` (no match), `repository_not_registered` (a directory with no row), `ambiguous_repository` (several, listed). A repository with no setting for a tool is not an error: it reads `stored: { state: "inherit" }`, and `effective` says what it gets instead.

### `send --role` and `--register`

`send --role` is a condition, not a switch.

- The setting is saved first. A session that is not running starts with it
- A running one gets the message only if its startup fingerprint matches. Another role, or no record of its start (after a server restart, say), is exit 32 with nothing typed. The setting stays saved, so stop the session and send again without `--role`
- Only an instance on the roster can hold a role. An ad-hoc id needs `--register` as well
- `--register --role` creates the instance and its role **before** sending, so the first start has it. Repeating it creates nothing: `--role` replaces what the instance holds and is a condition as above. A roster changed after it was read is exit 31, nothing sent
- `--register` without `--role` keeps its old order (sent, then registered) and leaves any role alone. The message has gone out by then, so a roster that keeps changing is a warning and exit 0, not exit 31. So is any other failure to register: a failed roster read, a 5xx, another 409 (Issue #4159; a 5xx or no answer may have saved it, so check with `commandmate instances <worktree-id>`, as the warning says). Do not send the message again: the warning's command (`commandmate instances <worktree-id> add --agent <tool> --id <instance-id>`) registers it
- `--contract --role` ends the same way. If the contract's own check would refuse for the old setting, the role is saved and the check runs again. A broken contract saves nothing. The save is conditional on the revision of the roster just read (Issue #4132): if the roster changed after that, nothing is saved and it exits 31 (`roster_changed`)
- When a send with a role or a pin types nothing, the `--auto-yes` it armed is withdrawn, naming the tool and instance, and only if it reads back as that grant. A grant already on stays as it was until the message is in. A grant updated since, or a send that cannot be said to have typed nothing, leaves it on, and the command to stop it is printed. With no target named, the default it read is named in every later request, so a default changed meanwhile neither overwrites nor withdraws another target's Auto-Yes (a server answering for another target than the one read gets no withdrawal, only the command to stop it)
- Withdrawing and arming are conditional requests that go by the grant's id (Issue #4132). A grant another operation armed after the read-back is not turned off, even with the same expiry and answer mode. If another operation armed one first, its terms are not overwritten: this send's terms apply once the message is in. A server too old to return a grant's id is sent no unconditional withdrawal: the grant stays on, and the command to stop it is printed (Issue #4159)
- `--auto-yes` with no role, pin or `--reply-to` reads nothing first (decided in Issue #4159). It cannot tell a grant it armed from one already on, so a send that types nothing leaves it on, and the command to stop it is printed. Reading first would add a request to every such send, and would move the new terms of a grant already on to after the message
- A refusal that can be checked before the save (`--model` on a running session, a bad image path) leaves no setting. A refusal after the save says the setting stayed saved, whatever refused it
- OpenCode V1 goes on with the conversation it remembers, even under another role, and what the earlier role said stays in its history. Stopping the session does not forget it. To start a new one, stop the session and send with `--new-conversation`. Another tool, or a session running or starting when this checks, is exit 2 with nothing sent (a start between that check and the send is not detected)
- `--expect-role-generation <g>` with `--expect-role-fingerprint <f>` / `--expect-no-role` pin the send to what the caller read (`capture --json`'s `roleLaunch`), saving nothing. The server reads them again right before the first key, so a process replaced in between, even with the same role, gets nothing: exit 32. They combine with `--contract` and `--role`
- `send --contract` to a running session with no evidence of its start (this server did not start it, or started it before restarting) is not refused. Only when the settings give that session a role, one `Warning:` line goes to stderr and `POST tasks` answers with `roleWarning` (Issue #4132). The task id on stdout and the exit code do not change. To apply the role, stop the session and send again. To refuse such a session, pass `--role` or `--expect-*` (not sent, exit 32)

### `set-role` and `instances --json`

`set-role` saves for the next start, running or not, and leaves a running process alone. It compares the two, and only a difference gives `applyPending: true` (`Pending:` in text). `restartPending` is `yes`, `no` or `unknown` (nothing known about the process).

Each `instances --json` row has `role` when the server has roles:

```json
{
  "role": {
    "stored": { "state": "role", "roleId": "...", "roleName": "reviewer" },
    "effectiveNext": { "kind": "role", "source": "instance", "role": { "id": "...", "name": "reviewer" }, "injectionFingerprint": "..." },
    "launched": { "roleName": "writer", "source": "system", "sessionGeneration": "...", "injectionFingerprint": "..." },
    "requested": { "roleName": "writer", "source": "system" },
    "restartPending": "yes"
  }
}
```

With `--require-roles` a role that cannot be read fails the command instead of being left out (a server older than roles says `role_api_unavailable`). A null `launched` means not known, which is not "no role". The table appends `ROLE_AT_START`, `ROLE_NEXT` and `RESTART_PENDING`.

### `--json` shapes

Failures included, on stdout (the same sentence goes to stderr). A failure with no role code of its own says `internal_error`, `request_failed`, `no_response` (no server), `role_api_unavailable` (a server older than roles) or `unexpected_error`, with the exit codes below. A missing argument or unknown option is commander's: stderr only, exit 1 — except a missing `<tool>` of `roles default`, which is exit 2 (it was 1 before Issue #4473). A request changing a role setting (`roles add` / `edit` / `rm` / `default`, `set-role`, `add --role`) that ends in a 5xx or no answer may have saved, so it says that is not known and how to check (`--json`: `saved: "unknown"` and `check`). A 4xx saved nothing. `send` has no `--json`; `send --register --role` and `--contract --role` print the same sentence on stderr.

| Command | Shape |
|---------|-------|
| `list` | `{ success, roles: [{ id, name, bodyVersion, bodyFingerprint, bodyBytes, createdAt, updatedAt }] }` |
| `show` | `{ success, role: { ..., body }, references: { instances, repositories, system } }` |
| `add` | `{ success, role }` |
| `edit` | `{ success, before, after, bodyVersion, affected, impact: { schedules, runningSessions, message } }` |
| `rm` | `{ success, deleted: { id, name }, affected }` |
| `default` | `{ success, level: "system" \| "repository", cliToolId, repository?, before, after, impact: { repositories, schedules, runningSessions, message } }`; `before` / `after` are `{ stored, effective }` |
| `defaults` | `{ success, system: [{ cliToolId, adapterEnabled, stored, effective }], repositories }`; with `--repo`, `{ success, repository, defaults: [{ cliToolId, adapterEnabled, stored, effective }] }` |
| `set-role`, `add --role` | `{ success, instanceId, cliToolId, adapterEnabled, stored, effectiveNext, launched, requested, restartPending, applyPending, rosterRevision }` |
| Failure | `{ success: false, error: <code>, message, candidates? \| references? \| currentBodyVersion? \| saved?: "unknown", check? }` |

`stored.state` is `role`, `none`, `inherit` (no row) or `unset` (system, no row). `effective.kind` is `role`, `none` or `ambiguous`. `effective.source` is `repository`, `system` or `fallback`.

### Exit Codes

| Code | Meaning |
|:----:|---------|
| 0 | Done |
| 1 | The server is not running |
| 2 | Bad arguments, a body that cannot be stored, an unknown or ambiguous role or repository, an instance not on the roster, a tool outside the feature |
| 31 | A conflict; nothing changed or sent: `name_conflict`, `name_changed` (another rename landed during `edit --name`), `version_conflict` (`--if-version`), `role_in_use` (`rm` without `--force`), `instance_exists`, `roster_changed` (also from `instances add` / `remove` / `alias` without a role, when the roster keeps changing and cannot be saved). The exception: `remove --kill` stops the session and then saves, so the session may have been stopped even though the roster did not change |
| 32 | The body was not typed: the role condition does not hold (`ROLE_CONDITION_UNMET`), or the start was refused because of its role (`ROLE_LAUNCH_REFUSED`, `SESSION_LAUNCH_ROLE_MISMATCH`). `send` / `ask` |
| 36 | The body was not typed: `send` / `ask` tried to start a stopped session other than an open contract task's session (`EXTRA_SESSION_REFUSED`, `sendOutcome: not_sent`). Send to that task's session with `--agent <tool> --instance <id>`, or pass `--allow-extra-session` |
| 99 | Anything else |

---

## commandmate mem

Typed items that carry the state of a piece of work across sessions (Issue #4221, Epic #4220). Only what CommandMate cannot know itself (intent, the next step, who you are waiting for, decisions, outside state) is kept, each with a condition that closes it. Items belong to a registered repository and a branch, so they survive a worktree made again for the same branch.

### Turning it on (the screen only)

Off by default. The mode (`off` / `derived` / `on`) is set on **the "mem" of each row of the Repositories screen**, as branch-name rules (the first that matches from the top; `*` stays within `/`, `**` crosses it; a `detached HEAD` row) and per-branch overrides. Precedence: the branch override → the rules → `off`. **The CLI has no way to change the mode** (`mem mode` only reads it). Writes (`now` / `add` / `update` / `close`) go through only on a branch whose mode is `on`; `off` and `derived` answer exit 50 and store nothing.

### Usage

```bash
commandmate mem now "<text>" [--close-when <cond>] [--evidence <ref>]
commandmate mem add --kind <kind> (--text "<text>" | --stdin) [--close-when <cond> | --expires-at <ts>] [--promote-to <dest>] [--quote "<words>" --quote-at <ts>] [--evidence <ref>] [--key <key>]
commandmate mem update <id> --if-version <n> [--text … | --stdin] [--close-when … | --expires-at <ts>] [--evidence …] [--promote-to <dest>] [--quote "<words>" --quote-at <ts>]
commandmate mem close <id> [--reason "<text>"]
commandmate mem list [--all] [--branch <name>] [--json]
commandmate mem check [--branch <name>] [--json]
commandmate mem check --suggest [--instance <id>] [--json]
commandmate mem check --suggest --quiet [--hook <event>]
commandmate mem mode [--json]
commandmate mem purge --branch <name> [--closed-only] [--kind <kind>] [--before <ts>] [--include-decisions] --confirm
commandmate mem decisions [--worktree <id> [--branch <name>] | --repository <id> --branch <name>] [--pending] [--json]
commandmate mem decisions <itemId> [--worktree <id> | --repository <id>] [--effect spec|record_only] [--json]
```

- Inside a session the target is your own instance (`whoami`). In an ordinary shell, writes need `--worktree <id> --instance <id>`, and `list` / `mode` / `purge` need `--worktree <id>` or `--repository <id> --branch <name>` (otherwise exit 2 `target_required`)
- `now` is the session's note (#2427). Up to 100 characters. The next `now` replaces it; the previous content is kept as `superseded` (the newest 20 per slot)
- Kinds: `now` / `waiting` / `decision` / `next` / `external` / `note`.

--close-when of "mem add": required for kind waiting / next / external (without it: exit 2, nothing stored); optional for decision / note.

- With `--close-when` omitted, `now` → `replaced`, `note` → `manual`, `decision` → open until promoted
- **A decision needs a destination or an expiry** (Issue #4354, **Breaking**): a decision with neither `--promote-to` (`issue:#N`, `pr:#N`, `path:docs/<name>.md`) nor `--expires-at <ISO 8601 with an offset>` is refused with exit 2 (`destination_required`, `field=promoteTo`) and nothing is stored. A decision with an expiry and no destination is a **grant**. A grant's expiry is from 5 minutes to 7 days from now on `add`, and from 5 minutes from now to 7 days after its creation on `update` (outside, exit 2 `invalid_close_when`, `reason=expiry_out_of_range`). The expiry of a decision with a destination has no range. A grant past its expiry is closed by the next `list`, `check` or brief as `condition` (end reason `time-passed`); a decision with a destination is not closed by its expiry (it stays unreflected, as before). `--expires-at` is not given with `--close-when` (exit 2 `invalid_request`, `field=expiresAt`) nor to another kind. Only a decision made with an expiry takes a new one; on another decision's `update` it is exit 2 (`invalid_close_when`, `reason=expiry_not_allowed`). The rule applies to `add` and to an `update` that changes the destination, the condition or the expiry, so a decision stored without a destination before it is still edited as before by a text-only `update`. The screen's add and handoff send no expiry
- `--close-when`: `manual` · `replaced` (now only) · `issue:[host/owner/repo]#N` · `pr:[host/owner/repo]#N[?state=merged|closed]` · `branch:<name>?merged=<ref>[&scope=local|remote]` · `branch:<name>?deleted` · `relay:<id>` · `worktree:<id>` · `session:task:<id>` · `session:verify:<run id>` · `session:schedule:<execution log id>` · `at:<ISO 8601 with an offset>`. `session:` takes only the three runs CommandMate records the end of (no tmux session name, no PID). `branch:…?deleted` also stores the tip at the time of writing (empty when the ref does not exist)
- Only the instance that wrote an item (its same incarnation) and a person (on the screen) may `update` / `close` it. An instance removed and made again under the same id is another incarnation and cannot change the earlier items (exit 55)
- `update`'s `--promote-to`, `--quote` and `--quote-at` correct a decision's destination and quote before it is approved (Issue #4354). They are checked as `add` checks them (a `path:` goes through the one check under "Checks on the free fields" below). `--quote` and `--quote-at` go together: one of them alone is exit 2 (`invalid_request`, `field` naming the missing one). **A destination can be replaced, not removed**: `--promote-to ''` (the API's `promoteTo: ''` or `null`) is exit 2 (`invalid_promote_to`, `reason=destination_removal`) whether or not the item has a destination now, and changes nothing. **The three are a decision's only**: on any other kind (`now` included) they are exit 2 (`invalid_request`, `field` naming the first one given) and nothing changes (another kind's `--text`, `--close-when` and `--evidence` are corrected as before). Only an `open` decision can be corrected (`recorded`, `promoted` and `closed` are exit 55 `state_forbids`). A correction raises the version by one, so an approval diff made before it can no longer be used (`reapproval_required`). The screen's edit does not send the three
- `add` with `--key` answers the first item to a retry with the same key and content (`replayed: true`); different content is exit 54
- `purge` deletes nothing without `--confirm` and shows the counts. Recorded / promoted decisions are left out unless `--include-decisions`. **A decision closed within the last 24 hours is never purged, whatever the options (`--include-decisions` too), and is not counted** (the window in which a person can see the grants that ended and the decisions withdrawn; it can be purged once 24 hours have passed. Issue #4354). Refused from inside an agent session (exit 55)
- The warning counts (`mem list`'s `warnings`, `check --suggest`'s `open_count`) count a decision only while `open` or `recorded`; a `promoted` (reflected) one and a grant past its expiry (closed or not yet) are not counted (Issue #4354)
- Marks on a `mem list` line: `expired` — the time of a decision's `at` has passed (a comparison of times on reading; nothing is closed). `promote-to-refused:<reason>` — the stored destination cannot be used (see "Checks on the free fields"; `--json` carries `expired: true` and `promoteToRefusal`. Issue #4354)

### Evaluating the close conditions (Issue #4222)

Conditions are **evaluated when read** (`mem list`, `mem check`, the brief); nothing watches in the background and nothing polls. Only a branch in mode `on` is evaluated; `off` / `derived` ask nothing and close nothing (`mem check` exits 50). Each result is one of three, with a fixed reason word (`reason`): `list --json` carries `conditions` (by item ID), `check --json` carries `results`.

| Result | Closes? | Examples |
|---|---|---|
| `met` | Yes (`close_reason=condition`, `updated_by=server`), with one end record (condition, what was observed, end reason, outcome) and one "it ended" notice | `issue-closed`, `pr-merged`, `branch-deleted`, `relay-delivered`, `task-succeeded`, `worktree-deleted`, `time-passed` |
| `not-met` | No | `issue-open`, `not-merged`, `no-new-commits`, `relay-delivery-attempting`, `task-running` |
| `unknown` | **No** | `not_found` (404), `unauthenticated`, `forbidden`, `rate_limited`, `offline`, `query_timeout`, `gh_unavailable`, `host_not_allowed`, `branch-diverged`, `branch-order-uncertain`, `relay-delivery-uncertain`, `session_kind_unknown`, `query_budget_exhausted`, `deadline_exceeded`, … |

- **Met, per type**: `issue` closed (the outcome from `state_reason`); `pr` merged (closed with `?state=closed`); `branch … merged` means it reached `into` with commits after the tip it had when written (merged into another ref, or a new branch with no change yet, is not met; `scope=remote` sees a squash merge through the GitHub PR); `deleted` means the ref is gone (not "could not be read"); `relay` delivered (`expired` / `cancelled` are met with outcome `failure`; never closed while a delivery hold or an undelivered payload remains); `worktree` deleted (a rename is not met); `session` a terminal task / verify / schedule state (`running`, `waiting_input` are not met); `at` the time has passed
- **Query limits**: per evaluation, 8 GitHub / `git ls-remote` queries (5 s each), 24 local git queries (3 s each), 10 s in all. The same target is asked once. Items past a limit are unknown
- **GitHub hosts**: only `github.com` and the host of the item's repository's `origin` are asked (others: `host_not_allowed`). No `git fetch`
- **Re-created branches**: a branch deleted and made again under the same name is another branch (locally told apart by its reflog's creation time; one made in the same second as the item cannot be ordered and stays unknown). Use `pr:` to follow a remote one exactly
- **Decisions**: a decision met before it is promoted stays open, marked `unreflected`
- **The "it ended" notice**: the author's session (the same instance incarnation) gets it once, in its next brief. A `check`, another instance's brief or the screen's preview evaluating first does not use it up. If the author's incarnation has ended, the next session of the same branch gets it; if none, it stays in the screen's undelivered list (`GET /api/repositories/:id/mem/notices?branch=`) for a person to take

### Prompts to update (`check --suggest`, Issue #4226)

`mem check --suggest` applies the prompt rules to your own items and your own `now`. It runs no model, adds no watcher and changes no hook settings (no hook hands a line back to the agent's context; at a conversation boundary the brief does, and before a summary or at the end of a turn a skill's steps call this command).

| code | When |
|---|---|
| `now_missing` | Your instance has no `now` (instances on the roster only) |
| `now_stale` | Your `now` has not been updated for a day |
| `now_condition_met` | Your `now` closed because its condition was met (not with `--quiet`) |
| `decision_unreflected` | An `open` / `recorded` decision is stale (14 days), or met but not reflected |
| `manual_stale` | A `next` / `external` / `note` closed by `manual` is stale |
| `open_count` | The open items of the branch reached the warning count (the same formula as `mem list`'s warning) |
| `ref_unknown` | A condition's reference is not found (`not_found` / `relay_not_found`; not with `--quiet`) |
| `evidence_missing` | A `path:` of `evidence` is gone (a symbolic link counts as gone) |
| `decision_no_destination` | An `open` decision has neither a destination (`promote_to`) nor an expiry (grants are left out) |
| `decision_grant_expired` | One's own grant (a decision with an expiry and no destination) is past its expiry; one this `check --suggest`'s evaluation closed by its expiry (only one open before it) is named in the same answer. The message says "closed by its expiry; make a new one to go on" only when every named grant is closed; one still open (its expiry came after the evaluation) is told to extend its expiry or close it, and both are said when both are named (not with `--quiet`; Issue #4354) |

- It looks at items you wrote (the same incarnation of the instance; a rename of the worktree id keeps them) and items a person wrote on the screen. **It does not find an intention that should have been written and was not** (it sees the state of what is written, and an empty `now`)
- What it prints is a fixed sentence per code with ids and versions; never an item's text or a branch name. `branch` in `--json` is replaced as the brief does (`null` for a branch with a secret-like value or invisible characters)
- **Exit codes**: **57** when there is at least one prompt, 0 otherwise. Mode `off` / `derived`: nothing on stdout, exit 50. With `promptOnEvents` (the screen's mem settings) off, no prompt and exit 0 (`disabledBy: "promptOnEvents"` in `--json`). When the mode, the settings, the branch, the registration or the lifetime of the instance or worktree changed during the evaluation: nothing, exit 0 (`discarded` in `--json`, one line on stderr saying to run it again)
- `--suggest` evaluates the conditions (like `mem list`, it may close what is met). It says whether a prompt was shown (`shown`) and prints everything every time
- `--quiet` is what a skill's steps call. It **always exits 0**, prints only the prompts this instance has not been shown, in one line (280 bytes at most), and records them. It asks no condition. The record is in the database: **the same state is not prompted again, a server restart included** (going back to a branch, or to another registered root of the same Git, prompts nothing while their state is unchanged). A new conversation boundary, a new incarnation of the instance or a new state (an item's version, ...) prompts once. No identity, or an `--instance` that is not yours: nothing. `--json` loses to quiet. A flag error commander refuses (an unknown flag) is exit 1 as ever
- Known limits: a prompt recorded by the server whose answer did not reach the CLI within its deadline (4 seconds) is recorded and never shown (the server's 3-second deadline counts from when it takes the request, not the time the CLI spent before that, such as resolving the session identity, so it does not close this gap). The records of an instance off the roster, a branch git no longer has, or a root whose registration was removed stay until the next `--quiet` in that worktree or until the worktree is deleted
- `--hook <event>` (`session_start` / `pre_compact` / `turn_end` / `manual`) marks where it was called; it is logged and echoed in `--json` only
- A process with the same OS rights can call the API (`POST /api/worktrees/<id>/mem/suggest`) directly and use up another instance's record. Like the author check, this stops mistakes, not intent

### Checks on the free fields

Every free field (`text`, `quote`, `evidence`, `promote_to`, `reason`) is checked on the server for its length limit, secret-like strings (tokens, keys, `password=`, …) and control characters. `path:` in `evidence` and `promote_to` takes repository-relative paths only, and refuses absolute paths, `..` leaving the repository, a symlink on the way and files like `.env`. A `promote_to` `path:` also goes through **the one check** the approval's diff and the write use: an agent's instruction file (the list under the decision screen below, case-insensitive) and a file that is not a `.md` are refused when written (`mem add`, `mem update`, the screen's add, a handoff proposal) with `invalid_promote_to` (exit 2, `reason` `agent_instructions` / `not_markdown`), and the CLI adds one sentence on what to do (a path under `.git` is refused when written as before, with `sensitive_path`, exit 2). The write does not look at the disk (whether the parent directory exists, whether an existing entry is a regular file, at most 1 MiB), so for example `path:docs/decisions/x.md` with no parent directory is accepted when written and refused by the approval's diff with `invalid_destination` (a known gap). A row stored before this is kept and listed with its reason (`promoteToRefusal`), and the decision screen shows that reason under its destination; its diff is refused as before (Issue #4354). A refusal shows only `code`, `field` and `rule` in the error, `--json` and the log — **never the refused text itself**.

### Exit codes

| Code | Meaning |
|:----:|---------|
| 0 | Done (also a `--key` retry answering the existing item) |
| 1 | The server cannot be reached |
| 2 | Invalid input (`invalid_close_when` / `control_char` / `secret_like` / `too_long` / `absolute_path` / `outside_repository` / `symlink` / `sensitive_path` / `invalid_evidence` / `invalid_promote_to` / `destination_required` / `invalid_key` / `target_required`, …); nothing stored |
| 50 | `disabled`: the branch's mode is `off` or `derived`; nothing stored (`check` asks nothing either) |
| 51 | `version_conflict`: `--if-version` is not the current version; the stored item is returned |
| 52 | `not_registered` / `item_not_found` / `instance_not_found` / `branch_unresolved` |
| 53 | `ambiguous`: registered roots of one git whose settings differ, a root git cannot identify, or a registration that kept changing |
| 54 | `duplicate_key`: the same `--key` with different content |
| 55 | `not_owner` / `state_forbids`: not the author (another incarnation included), a state that does not allow it, or `purge` inside a session |
| 56 | `limit_exceeded`: too many open items on the branch (30 for `waiting` / `next` / `external`, 50 for `note`; `decision` only warns) |
| 57 | `check --suggest`: there is at least one prompt (Issue #4226; `--quiet` always exits 0) |

### Recording a decision in its canonical place (screen only, Issue #4225)

A `decision` is written to an Issue / PR comment or a worktree document (`promote_to`) **only when a person approves the diff on the screen** (the "mem" of each row of the Repositories screen → "Record decisions in their canonical place", `/repositories/<id>/mem/decisions?branch=<name>`). **The CLI has no way to write it** (`commandmate mem` has no promote / approve sub-command; `mem decisions`, which only reads, is the next section). No other path — the brief, `check`, prompts, Schedules — writes.

At the top of the screen you choose **the repository, then the branch** (Issue #4355).

**The badge of decisions waiting** (Issue #4354): the decisions of the branches whose mem mode is `on` are shown as a badge on the sidebar's Repositories row (PC and the phone's drawer) and on the rail when the sidebar is closed (not in the header). Its number is the sum of "N awaiting approval · R awaiting reflection · M grants" (with "(K expired)" when there are expired grants, and "E grants ended · W withdrawn" when grants ended or decisions were withdrawn in the last 24 hours); the breakdown is its tooltip (in the phone's drawer, a line under the row). Decisions without a destination are not on the badge; see line 2 of the decision screen. Nothing is shown when everything is 0. A branch whose roots of the same git disagree on the mode or whose roots cannot be determined, or a repository whose registration did not settle, shows "?" with the reason (never 0). Pressing it opens that branch's decision screen when only one branch has some, that repository's decision screen when its several branches do (choose the branch there), and the first row's repository's decision screen when several repositories do. It is read again on the beat of the worktree list's polling, never sooner than 30 seconds after the last read. It reads `GET /api/mem/decisions/summary` (reads the database only: no condition is evaluated, no `gh`, nothing is written; the only git is the membership check `git rev-parse --git-common-dir`, once per root); branches whose mode is `off` or `derived` are rows there but not counted on the badge.

- Choosing another repository moves to that repository's screen and drops the branch (a branch of the same name in another repository is not carried over)
- The branch select lists the repository's worktrees' branches, the branches holding a decision not closed, and the branches still holding an operation to reconcile (unknown, in flight, or waiting for its transition — even when its decision was closed or purged, or the branch has no worktree), those whose mode is `on` first. Each row is the branch's name only (no count; the count of decisions awaiting approval is the line above the chosen branch's list)
- Choosing gives the URL of the same shape, `/repositories/<id>/mem/decisions?branch=<name>`. Existing links still open, with the repository and the branch chosen (a branch the list does not hold is chosen with the mark "not in the list")
- Above the list, the counts are shown in three lines (Issue #4354; each is the server's value from the one count `mem decisions --json`'s `counts` uses, never counted again on the screen): line 1 "N awaiting approval · M awaiting reflection" (awaiting approval is an `open` decision with a destination; it goes down when the list is read again after an approval), line 2 "K without a destination · L grants (J expired)" (the expired part only when J is 1 or more), line 3 "In the last 24 hours: E grants ended · W decisions withdrawn" (a withdrawal by an agent's `mem close` and a close by a person on the screen both count). The items of line 3 are in the fold "Grants ended and decisions withdrawn in the last 24 hours", with their text, author, how they ended and when (24 hours is the same constant as the window `mem purge` keeps). Above the counts, three sentences give the working rules (an agent cannot settle a decision; a decision not approved and a grant not seen are not a basis for work; a grant with an expiry is not approved and closes at its expiry). The recorded (awaiting reflection) and the reflected decisions are each folded (closed by default); "Awaiting approval only" hides the folded ones. A decision with an operation whose outcome is unknown, in flight or waiting for its transition is never folded, and "Awaiting approval only" does not hide it

1. Choose the item and a worktree and press "Make the diff". The whole body, the destination as resolved (`Issue <host>/<owner>/<repo>#N`, or `<worktree> (<branch>): <path>`), the account that posts, the effect ("changes the specification" by default / "record only") and the expiry (30 minutes) are shown. Changing the worktree, the effect or the quote's check drops the diff shown (make it again before approving). A quote an agent wrote is shown beside its check and written as "recorded by the agent (unchecked)"; it becomes "checked by a person on the screen" only when you tick the check after comparing it with the original (the check is cleared when you choose another item). Free text (the decision, the quote) goes inside code blocks, and invisible characters are shown as `[U+XXXX]`
2. Press "Approve and write". Right before writing, the item's version, the destination (host, repository and number, or worktree, branch and path), the fingerprint of the content the diff was made from, the worktree's lifetime, the mode and the poster are checked again; if any changed, **nothing is written** and a new diff is asked for (another session changed the document after the approval, the worktree was deleted or switched to another branch, the same item was approved in parallel, …)
3. Once written, "changes the specification" leaves the item `recorded` (**not reflected**: only recorded as a comment or in a document, not yet reflected in the canonical place such as the Issue body), and "record only" makes it `promoted`. A `recorded` item becomes `promoted` when a person reflects it and presses "I checked it is reflected in the canonical place"

- **Documents**: a marked block is appended at the end of an existing document (never rewritten or replaced). `.md` only, up to 1 MiB. A path outside the repository, an absolute path, a symlink, `.git`, `.env` and the like are refused. **Agents' instruction files are refused too** (a record an agent wrote is never read as an instruction by the agents after it): anything under `.claude/`, `.agents/`, `.codex/`, `.gemini/`, `.agent/`, `.cursor/`, `.windsurf/`, `.clinerules/`, `.commandcode/` or `.opencode/` at any depth, files named `CLAUDE.md`, `CLAUDE.local.md`, `AGENTS.md`, `AGENTS.override.md`, `GEMINI.md` or `CMATE.md`, and `.github/copilot-instructions.md` and anything under `.github/instructions/`, `.github/prompts/`, `.github/chatmodes/`, `.github/skills/` or `.config/opencode/` (case-insensitive; every root an agent was measured to discover Skills from is always among them). A new document appears whole through `link` from a temporary file (a `.commandmate-promote-<id>.tmp` left behind is taken back by the reconcile). **Nothing is committed or pushed** (the change stays in the worktree)
- **Comments**: the body starts with a mark naming the operation (`<!-- commandmate-promote:op=…; item=… -->`). The poster is fixed by the token read once with `gh auth token --hostname <host>`, given to both the check and the post (the token is never stored or shown)
- **Unknown outcomes**: a lost answer, a timeout, a database update that failed after the write, a restart and the like are kept as "outcome unknown" and **never sent again by themselves**. "Reconcile" on the screen looks for the mark (for a comment: the poster and the body's fingerprint; for a document: the block). If it is not found, the outcome stays unknown until a person presses "I checked it is not there" (on GitHub or in the worktree)
- **The mark is found but not what was written** (the comment was edited, the document's block was changed by hand): the outcome stays unknown, and the reconcile shows "What was found (as it is now)" beside "What was meant to be written (the approved body)". If you judge from both that it was written, press "Treat as written" (recorded as succeeded and the item moves; nothing is written outside). Pressing "I checked it is not there" here lets the next approval write the same decision again
- When the write succeeded but the item did not move (the worktree was re-created, the version changed, the mode is not `on`), the screen says so, and "Treat as recorded" makes the transition only (nothing is written outside)
- The mode is that of **the item's branch** (not the chosen worktree's current branch). With several roots of the same Git, it is written only when every root agrees the item's branch is `on` (roots whose settings differ write nothing)
- An operation whose outcome is not settled stays on the screen under "Operations still unsettled after their item was closed or deleted" after the item was closed with `mem close` or deleted with `mem purge`, and can still be reconciled. A worktree whose id changed by a rename is reconciled as the same worktree (one deleted and made again is another)
- A write that succeeded after its item was closed or deleted cannot move the item (a closed item never moves). The screen offers only "Treat as recorded (the outcome only; the closed item does not move)", which records that a person checked the outcome (the item stays closed)
- When the roots of the same Git disagree on the setting of the item's branch, the screen warns and stops listing and approving decisions, but keeps showing the operations whose outcome is not settled; they can still be reconciled or checked as not there (the item does not move until the roots agree)
- The screen of any root of the same Git reconciles and settles the operations of that Git's roots (a root of another Git does not reach them)
- Invisible characters in the branch or the author are warned about too. A branch is written in its omitted form (`(省略 N bytes・reason)`)

### Reading the decisions (`mem decisions`, read only, Issue #4355)

The CLI can **read** a branch's decisions and one decision's diff. **Approving is on the screen only** (the CLI cannot approve; the person's decision of 2026-11-13). Both use GET only and write nothing to the database, GitHub or a worktree.

- `commandmate mem decisions`: one line per item (`<id> <state> v<version> by=<agent|human>(<instance>) to=<destination|-> quote="<first 40 characters of the quote>"|- approvals=<times a person approved it on the screen>`) and an indented line per approval operation (`op <id> <state>[ pending-transition(<reason>)][ concurrent-edit][ unknown(<reason>)] decided-by=<server|human|-> effect=<spec|record_only>`). The last line is the counts (`counts (before --pending): open=<N|unknown> recorded=<M|unknown> approvable=<yes|no>`); the line before it is the breakdown (Issue #4354, `breakdown: pending=<N> grants=<N> expired-grants=<N> no-destination=<N> ended-grants(24h)=<N> withdrawn(24h)=<N>`, `unknown` when not known or from an older server)
  - "Approved" is not folded into one flag: the item's state now (`open` / `recorded` / `promoted`), how many times a person approved it (`approvals`) and whether the write outside succeeded (the operation's state) are shown apart. An operation that wrote outside while the item did not move shows as `succeeded pending-transition(<reason>)` (moved with "treat as recorded" on the screen)
  - The counts are taken **before** `--pending`. `open` is the decisions not closed (the sum of `pending` awaiting approval = with a destination, `grants`, `expiredGrants` = grants past their expiry not closed yet, and `noDestination`), `recorded` waits for the reflection. `endedGrants` / `withdrawnDecisions` are the grants ended and the decisions withdrawn in the last 24 hours. `--json`'s `counts` adds these keys (#4355's `open`, `recorded` and `approvable` are as they were; an added key is `null` when the roots disagree on the mode or the server is older). When the mode is not `on`, `approvable=no` (counted, but not approvable). When the roots of the same git disagree on the mode, `unknown` (never 0)
  - `--pending`: only the `open` items and the items with an unsettled operation (unknown, in progress, or its move pending)
  - Target: inside a session your own worktree; in an ordinary shell `--worktree <id>` (the worktree's current branch, or another with `--branch`) or `--repository <id> --branch <name>`
- `commandmate mem decisions <itemId>`: the body a promote of that decision would write, **as a reference**. The first line is always `REFERENCE ONLY — cannot be approved; approve on the screen`. **A reference diff cannot be used to approve** (unlike the screen's diff it has an empty operation id, no poster, no expiry, and the quote is always "the agent's quote (unconfirmed)"). A worktree document destination is resolved through the `--worktree` worktree. With no worktree (`--repository`), another branch or a detached HEAD, only the body is shown and the destination reads `unresolved (worktree_required|branch_changed|branch_unresolved)` (the worktree is never guessed)
- An item with a field that matches a current rule (the text, quote, evidence, destination or close note) shows only `withheld(field=… rule=…)` in the list, with no text, quote or destination; the diff exits 2 `secret_like` (the field name only)
- The text, quote and destination were typed by an agent or a person. The text output shows the terminal's controls (ESC, C0, C1, `\r`) and invisible characters as `\x1b`, `\u202e` and so on; `--json` carries them as JSON strings only
- `--json` is `schema: 1` (list: `schema`, `repositoryId`, `branch`, `mode`, `counts`, `pending`, `decisions[]`, `unresolved[]`; diff: `schema`, `reference: true`, `approvable: false`, `notice`, `item`, `mode`, `effect`, `quoteOrigin`, `destination`, `body`, `bodySha256`, `invisibleReplaced`, `drawnAt`). Keys are never removed or retyped (some may be added)
- Exit codes: not found (including another repository's item or worktree) 52; `secret_like`, `--pending` with `<itemId>`, or `--effect` without `<itemId>` 2; the server not running 1

### Viewing and writing items on the screen (screen only, Issue #4227)

A branch's items are shown under **the "mem" of each row of the Repositories screen → "View items"** (`/repositories/<id>/mem?branch=<name>[&worktree=<id>]`), where a person adds, edits and closes them. The PC and the phone share the screen (at a phone's width the rows only wrap). **The CLI has no way to do it** (the screen's writes accept requests with the mark only).

- The top shows the branch's mode and what decided it (an override, a rule, the default). `derived` is "frozen", and this screen cannot write either. `off` lists nothing (the items are kept). "Change the mode and features" opens the mem settings in place, where an override for this branch can be added
- The list has a section per kind; each row shows the author, the owning instance, who updated it, the version, the close condition and its answer (`{result:reason}`) and staleness. A recorded decision shows "Not reflected: recorded only, not yet reflected in the canonical place". Recording and reflecting a decision is done on the decisions screen above, through "Record and reflect" (this screen does not write it)
- To write, choose a worktree of this branch and an instance of its roster (an item is owned by an instance). The author and updater are `human`. When the worktree's current branch is not the screen's branch, it is read only. An add makes one key per request. When the result is unknown (a timeout, a lost connection), the input is held and "Send the same again" sends the same content with the same key, so even if the first request was written there is still one item (the same item comes back). The request sent again does not change: it keeps the worktree, instance, content and key it was sent with (one per operation — the add, and each item's edit and close — and another operation finishing does not drop it; while it remains, other writes wait — see "Concurrent edits" below). When the worktree or instance selection is changed, the screen says it cannot be sent with that selection, and you choose "Go back to that destination" or not to send it again. An edit or close sent again has no key, so a 409 to it (whether the first request was written or someone else changed the item) is never shown as saved: it goes back to the concurrent-edit comparison. If the worktree's HEAD moved to another branch, nothing is written and the add is refused. For the kinds that need a close condition (the `--close-when` rule above) the field says "required"
- **Items a person wrote**: an item a person added on this screen (author `human`) cannot be changed or closed through `commandmate mem update` / `mem close`, even by the agent of the instance chosen as its owner (exit 55, `not_owner`). Only a person (this screen) changes or closes it. A close by its condition (the server's evaluation) still applies to any item
- **Buttons**: only what the current state allows is offered (a recorded decision has no "Edit"; a reflected decision closes with "Close", an open one with "Withdraw")
- `now` (each session's current state) is not added or edited here; write it from the session note on the worktree screen as before
- **Concurrent edits**: an edit and a close send the version read when they were opened (a read of the list meanwhile does not replace it). An edit sends only the fields you changed (emptying the evidence sends "no evidence"; a field you did not change is not sent, so what someone else wrote meanwhile stays). If it changed elsewhere (another page, an agent's `mem update`, a close by condition), nothing is written; for an edit, **your draft, the value you read and the current value** are shown side by side with the text and the evidence, along with the fields saving on top would send. Only pressing "Save my draft on top of the current value" sends it again with the new version (it is never laid on top by itself). For a close, what you read and the current value are shown, and "Close it again, having seen the current value" starts the confirmation again. The comparison is shown above the list, not inside the item's row. The resend of an edit or a close whose result is still unknown is in the item's row while the item is listed, and above the list once it is not (for example, it was closed and left the default list). Either way, when the item was closed and left the default list (closed items hidden), you can still check them without choosing "Show closed items" (for example, a close whose answer was lost and whose resend finds it already closed: the current value says closed, and no "close again" is offered). Opening or saving another item's edit or close does not remove a comparison. **While a request is being sent, or a request whose result is unknown remains, no other write (add, edit, close, save on top, close again) can be made: it waits** (the screen says why; this keeps anything from being written twice or mixed up). Send that request again or press "Do not send again", and writing is possible again. Reading again and changing the worktree or instance still work. A resend (and a request being sent) keeps the content it sent and cannot be changed; to give it up, press "Do not send again" (the list is read again, so you can check whether it was written)
- **Stale pages**: the screen reads the list again when it gets the focus back and every 30 seconds, and marks a row whose version moved as "Updated"
- **Closing a recorded decision**: a `recorded` decision you decide not to reflect closes only after a two-step confirmation ("This decision is recorded; it will be closed without being reflected in the canonical place. Comments and other records stay"), with the reason `withdrawn`. `commandmate mem close` still refuses `recorded` (exit 55). Closing an open decision is a withdrawal (`withdrawn`)
- **Undelivered notices**: the "it ended" notices no session took are listed, each with "Take it"
- Of the mem settings' features, "Pop-ups" is the attended or unattended (the default) setting. On a branch with it on and mode `on`, "end" shows the hand-off screen ("commandmate handoff" below). It is separate from auto-yes; neither changes the other
- **Asked when a session opens** (Issue #4227): on a branch with Pop-ups on, mode `on` or `derived` and "inject on start" on, the first send after a conversation boundary (a launch, a restart, a reset…) first shows three lines (open items and how many decisions are not reflected, questions waiting for a person, the last update) and three choices: **read the short brief** (the default, as before), **read it all** (entries that fit the budget are not cut at 512 bytes; the whole budget and the line limit still hold), **don't read this time** (this boundary's brief is not attached, nor on the next send; the note about how the last session ended is not delivered either). Closing sends nothing and leaves the text and the image in the composer; they are cleared only once sent. When the boundary changed after it was shown (another launch or reset, another send is delivering the brief, or the mode, inject on start or the branch changed while the send waited) nothing is typed (409 `boundary_changed`) and you are asked again with fresh lines. Questions that could not be read are shown as unknown, never as none. A command (a send starting with `/` or `!`) is not asked about (calling the API directly with "read it all" or "don't read" for a command, or for a tool without conversation boundaries, is a 400). When "read it all" or "don't read" did not get the text typed, the boundary is not used up (if putting it back fails too, this server's next choice is 409 `claimed`, and after a restart the boundary counts as used: you are not asked again, only the text is sent, and the screen says the brief was already used). Whether to ask is read afresh for every send, at the moment it is sent (not from what was read when the composer was focused): the send waits until it is read (at most 2 seconds), and a second Enter or send-button press meanwhile does not send twice. When it cannot be read, takes over 2 seconds, or the boundary changed while it was read (409 `boundary_changed`), nothing is sent: the text and the image stay, with the reason and "Try again" (with Pop-ups off, the send goes with the short brief as before). A send is not made either when the text or the image changed, another instance was selected, or a plan review began while it waited. Resending a message that failed (the resend button, the automatic resend when the connection comes back) is not asked about and goes with the short brief, as before

### What is not prevented

- Only the screen path changes the mode (the server checks a mark only the screen sends and a matching `Origin`). A process with the same OS rights (agents included) can still forge the mark with `curl`, or write the database file directly. CommandMate does not prevent or detect that
- What is prevented: the mode changing through the CLI's regular commands, a CLI user changing it without knowing, and a page of another origin changing it through the user's browser
- `--instance` can be claimed falsely too. The author check keeps a session from changing another's items by mistake; it does not stop a deliberate rewrite
- Approving a decision's record (promote) is limited to the screen path by the same mark. A process with the same OS rights can forge it, and can rewrite the operation records in the database to read "succeeded". That agents do not approve rests on the CLI having no way to and on the skills' instructions, not on a guarantee
- A person's item writes on the screen (Issue #4227) are limited to the screen path by the same mark. A person passes the author check (a person may change any item; conversely, an item a person wrote is not changed through an agent's entrance), so the worktree's and the instance's lifetimes, the branch, the mode and the version are checked right before the write. A process with the same OS rights that forges the mark writes as a person

---

## commandmate handoff

The **agent's side** of the hand-off before a session ends (Issue #4227). When a person starts the hand-off from the screen's "end" (only on a branch set to be attended, `popup` on, with mode `on`), the screen sends the agent a request, and the agent puts its mem updates up as **proposals** with this command. A proposal is not an update: only what a person approves on the screen, after seeing the difference, is confirmed against the item's version.

```bash
commandmate handoff propose --request <id> add --kind <kind> --text "…" [--close-when …] [--evidence …]
commandmate handoff propose --request <id> update <itemId> --base-version <v> --text "…"
commandmate handoff propose --request <id> close <itemId> --base-version <v> [--reason "…"]
commandmate handoff done --request <id>
```

--close-when of "propose add": required for kind waiting / next / external (without it: exit 2, nothing stored); optional for decision / note.

(This line is the one `commandmate handoff --help` prints, made from the same rule as the request text.)

- `--request` is the id in the request text. For `propose` it may stand before the operation (`add`, `update`, `close`) or after it; with neither it is 2 and nothing is sent. Inside a session the target is yourself (whoami); in an ordinary shell add `--worktree <id> --instance <id>`
- Which kinds need `--close-when` on `propose add` is the line above. The values a kind takes are fixed per kind (`--close-when` in `commandmate mem --help`; `at:` closes the item by itself at that time, written with `+09:00`). The request text also gives each kind's rule and an example
- If a `propose` fails (an exit code other than 0), fix it and propose again before `done`: nothing is taken after `done`. When `done` arrives with no proposal, the screen says that a failed proposal did not arrive, and a person can ask again with "Don't end" and then "End"
- **There is no way here to approve, cancel or end** (the screen's only, with its mark)
- Only the instance asked can propose (another gets `not_requested`). Past the agent's time (5 minutes; the screen can add 5 minutes twice), after `done`, after a forced stop or a cancel, nothing is taken (`request_closed`)
- A proposal never touches `now`. A decision is proposed as an add (open) or the withdrawal of an open one (close); closing a recorded decision is a person's, on the screen (`state_forbids`)
- If the session is started again after the request (a restart, reset or resume: a new D1 boundary), proposals to the old request are refused with `session_changed` and the request expires

### How a hand-off ends and what is recorded (a person stops it)

- The hand-off **never stops a session**. Only the existing stop a person presses does. The screen's "Stop" declares the stop, runs the existing stop, then asks the server to observe it; the server checks with `isRunning` and records it. Nothing stops anything from a deadline, a cancel, a confirmation or a read
- The record is `confirmed` (the agent's `done`, every proposal decided, every confirmation in, and the stop observed after the person's press — all of them) or `unconfirmed` with a reason: `forced`, `agent_timeout`, `request_failed`, `undecided_left`, `conflict_left`, `apply_failed`, `session_changed`. "Stop now" before confirming is always `unconfirmed(forced)`. When the stop cannot be confirmed nothing is recorded and the screen asks to press Stop again
- The screen's "end" (the PC header's and each split's, the phone's "…" → End) reads the mode when pressed: with attended on and mode `on` it opens this hand-off; otherwise (unattended, mode not `on`, the mode not readable or not answered in 5 seconds) the usual confirmation as before. Opening either stops nothing. "Don't end" keeps the session
- The hand-off screen **does not close while a confirmation is being sent, a confirmation's result is unknown, a cancel waits for its answer, or the stop is in progress** — by Esc, ×, the backdrop, a button, another "end" or a switch of worktree (it says why). A confirmation whose result is unknown stays until you send it again or drop it; the stop can still be pressed meanwhile. Switching worktree keeps the screen: on the other worktree nothing can be stopped or confirmed and the confirmation can only be dropped; back on its own worktree it can be sent again. These stay, and no request is made again, when the screen switches between PC and phone (a turn of the device, a change of width) or disappears for a moment while a switch of worktree loads. A hand-off screen not closed is shown open again when you come back to its worktree from another page (also while the agent's proposals are awaited). The approve / discard choices on proposals not yet confirmed stay too when you come back to the same hand-off screen (from another worktree or another page; Issue #4346). After a confirmation's answer or refusal, and on a hand-off screen opened again, you choose afresh. After cancelling, neither a confirmation nor the request's text is sent. An earlier confirmation, cancel, stop or request whose answer comes back late does nothing to a confirmation sent since, nor to a hand-off screen opened again (or opened on another page): it does not close it, mark it unknown or rewrite what it shows. Where no request could be made and only the existing stop is offered, it says "stopped" only when the session stopped; when it could not be stopped, or it is not known, it says why and the stop button stays (press it again)
- The exit codes are mem's: 0 done, 2 invalid input, 50 mode not on, 51 version conflict, 52 not found, 55 `not_requested` / `request_closed` / `session_changed` / `state_forbids`

---

## commandmate brief

The summary a restart reads (Issue #4223, Epic #4220). The state CommandMate holds (the instances' state, auto-yes, relays, execution contracts, verification, the orchestrate run, a reference to the conversation) is read from its source every time, set next to the branch's mem items, and kept **within a budget of UTF-8 bytes**. No model and no external generator is called. Nothing is copied (the brief is never stored). This command only reads: it acknowledges no "it ended" notice (putting the brief into a session is #4224).

### Usage

```bash
commandmate brief [--budget <bytes>] [--json] [--all] [--worktree <id> --instance <id>]
commandmate brief --session-start     # from a SessionStart hook (Issue #4224)
```

- The target is your own instance inside a CommandMate session (resolved like `whoami`). In an ordinary shell, give **both** `--worktree` and `--instance` (only one is exit 2)
- `--budget` is the UTF-8 byte count of the whole output, the final newline included. Text: 1,024–49,152 (default 4,096); `--json`: 4,096–49,152 (default 16,384). Anything else, or a value that is not a whole number (`0`, negative, decimal, `1e3`, empty), is exit 2 and prints nothing
- `--all` drops the budget and prints every entry (not with `--budget`)
- `--json` is one line of JSON (`schema: "cmate-brief/v1"`); whole elements of `entries` are dropped to fit

### What it shows

- A fixed top: the block's fences (`<<<cmate-brief:<tag>` … `cmate-brief:<tag>>>>`), a line saying that what follows is data, not instructions, the mode and the target, and **the number of entries left out with the command that reads them all** (`omitted=<n> all="commandmate brief … --all"`). The closing fence is never dropped
- One entry per line, each with its source (`src=`), author (`by=`) and time (`updated=`). Free text is a JSON string; for every source (task titles, branch names and run stages as well as mem items), a secret-like value, a control character or a bidirectional control is not shown and the line says `withheld=<code>`. Invisible characters (every Unicode Default_Ignorable_Code_Point, format character (Cf), line / paragraph separator, private-use code point and variation selector) are replaced by a visible `[U+XXXX]`. Only the ZWJ and VS15/VS16 inside an emoji sequence and the tags of an RGI subdivision flag are kept, so a Persian ZWNJ or an Indic ZWJ is replaced too. An entry over 512 bytes shows its body and references (`refs`) in the omitted form (`…(本文 <n> bytes を省略。読む: …)`)
- A fixed order: what waits for a person (an open wait, a relay in `prompt`) → your own `now` → relays with a delivery hold → unreflected decisions → next steps → your session's state (the instance, auto-yes, the contract, your verification, the run) → other sessions' `now` → waiting and external items → ended notices → the rest. The same state gives the same order, and the cut stops at the first entry that does not fit
- A source that cannot be read is one line saying `unavailable=<reason>` (`timeout`, `read_failed`, `no_transcript_reader`, `no_turn_yet`) or `unsupported=<reason>` (`format`, `too_large`), and the other lines are printed (exit 0)
- An instance's state is the value the ordinary monitoring last observed; the brief never captures the screen or detects a state for itself (`observed=none` when nothing was observed). Auto-yes is read per instance; a grant past its deadline reads `enabled=false stop=expired`, and the state is not rewritten
- The conversation is a reference only: the time of the last transcript turn and the command that reads it (`commandmate reply <worktree-id> --instance <id>`), never its body
- On a `derived` branch only the derived state is shown; hand-written items and notices are not read. On `on`, the close conditions are evaluated when read (as `mem list` does)

### From a SessionStart hook (`--session-start`, Issue #4224)

- On a branch with `injectOnStart` enabled, the send path (claude, codex, command-code) puts the brief in front of a conversation's first send, once. A `SessionStart` hook that prints the brief should **use `commandmate brief --session-start`, not the plain `commandmate brief`**
- `--session-start` prints nothing to stdout and exits 0 (one line on stderr) when the branch is `derived` / `on` with `injectOnStart` enabled and the instance's tool is one the send path briefs. Otherwise it prints what the plain command prints (a tool the send path does not brief gets it from the hook)
- It is decided from the membership, the mode, `injectOnStart` and the tool alone: the boundary ledger is neither read nor written, and nothing is reserved or acknowledged. Not with `--json` (exit 2)
- No double brief is guaranteed for the hooks CommandMate installs and hooks that use `--session-start`. A hook of your own that prints the plain `commandmate brief`, or a hand-written handoff, at `SessionStart` cannot be stopped
- It does not look at the hook's `source` (`startup`, `resume`, `clear`, `compact`, …) or at whether the conversation goes through CommandMate's send. When the conditions hold it prints nothing after a `compact` or in a conversation started outside CommandMate too, and such a conversation gets the brief from neither side (the send path briefs only what is sent with CommandMate's `send`)
- When the worktree or the instance is deleted and made again while it decides, it prints no brief for the new one and evaluates no close condition (exit 52, `reason` is `lifetime_changed`)

### Exit codes

| Code | Meaning |
|:----:|---------|
| 0 | Printed (also when a source could not be read) |
| 1 | The server is not reachable |
| 2 | Invalid input (the budget's range or form, `--all` with `--budget`, only one of `--worktree` / `--instance`, an id's shape). Nothing printed |
| 50 | The branch's mode is `off` (also when it turned `off` while the brief was built). Nothing on stdout, one line on stderr |
| 52 | Not registered, no such worktree / instance, the branch cannot be read, or the worktree / instance was deleted and made again while the brief was built (`reason: lifetime_changed`; it is not rebuilt for the new one) |
| 53 | `ambiguous`, or the membership kept changing while it was rebuilt |
| 99 | Anything else |

---

## commandmate report

Generate, show, and list daily reports (a summary of the day's agent activity, Issue #636).
While the server is running, the selected AI tool generates the report from registered session history.

```bash
commandmate report generate                       # Generate today's report (claude)
commandmate report generate --date 2026-06-21      # Specific date
commandmate report generate --tool codex           # Choose AI tool
commandmate report generate --template <id>        # Use a template as the instruction
commandmate report generate --instruction "Summarize"  # Custom instruction

commandmate report show                            # Show today's report
commandmate report show --date 2026-06-21 --json   # Specific date + JSON

commandmate report list                            # List the last 7 days
commandmate report list --days 30                  # List the last 30 days
commandmate report list --json                     # JSON output

commandmate report metrics                         # Eval metrics for the last 7 days
commandmate report metrics --days 30               # Choose the window (1-90 days)
commandmate report metrics --json                  # JSON output
```

### Subcommands

| Subcommand | Purpose |
|------------|---------|
| `generate` | Generate the report for a date and print its content to stdout |
| `show` | Show an existing report (`No report found` if not generated) |
| `list` | List report presence, message count, and tool for the last N days |
| `metrics` | Aggregate task success rate, verification pass rate, and human interventions (Issue #1551) |

### generate Options

| Option | Description | Default |
|--------|-------------|---------|
| `--date <date>` | Target date (`YYYY-MM-DD`) | today |
| `--tool <tool>` | AI tool to use (claude, codex, copilot, antigravity, opencode, opencode-v2) | claude |
| `--model <model>` | Model name (copilot: the value of `--model`, opencode: `provider/model`) | - |
| `--template <id>` | Template ID used as the instruction | - |
| `--instruction <text>` | Custom instruction text (alternative to `--template`) | - |
| `--token <token>` | Auth token (prefer the `CM_AUTH_TOKEN` env var) | - |

### show / list Options

| Option | Description | Default |
|--------|-------------|---------|
| `--date <date>` (show) | Target date (`YYYY-MM-DD`) | today |
| `--days <days>` (list) | Number of days to list | 7 |
| `--json` | JSON output | - |
| `--token <token>` | Auth token (prefer the `CM_AUTH_TOKEN` env var) | - |

> **Note**: `--date` accepts only `YYYY-MM-DD`. An invalid format exits with code 2 (CONFIG_ERROR).
> `--tool` must be one of claude / codex / copilot / antigravity / opencode / opencode-v2, and `--days` must be at least 1.

> **opencode (Issue #2044)**: `--tool opencode` runs `opencode run --format json`, and the
> **text of the last assistant message** in the JSON event stream becomes the body. This is not
> stripping `--format default`'s decoration: even a run that calls tools adopts the answer side,
> not the "message that decided to call a tool". When you pass `--model`, write it as
> `provider/model` (for example `github-copilot/claude-sonnet-4.6`).

### list Output Example

```
2026-06-21  [report] tool=claude  messages=12
2026-06-20  [no report]  messages=3
2026-06-19  [report] tool=codex  messages=8
```

### metrics (Eval Metrics, Issue #1551)

Aggregates "how far the harness gets an agent through a run unattended" from the actual records in
`tasks` / `verification_runs` / `task_events`. It is **read-only**, and adds no table of its own.

| Option | Description | Default |
|--------|-------------|---------|
| `--days <days>` | Aggregation window (1..90). Out of range or non-integer exits 2 | 7 |
| `--json` | JSON output | - |
| `--token <token>` | Auth token (prefer the `CM_AUTH_TOKEN` env var) | - |

```
$ commandmate report metrics
Vibe Metrics (last 7 days)
Tasks:        12 total / 9 succeeded / 2 failed / 1 not-started  (success 75.0%)
Verification: 31 runs, pass 80.6%  (top fails: unit x4, lint x2)
Intervention: 5 human responds / 23 auto answered
Retry loops:  avg 1.3 per failed task
```

How to read it:

- **Tasks** — `tasks` rows created inside the window. `total` includes the unfinished ones
  (pending / running). `success` is `succeeded / total`
- **Verification** — verification runs started inside the window. `top fails` is the ten most common
  gates that ended `failed` / `timeout` (`skipped` and `error` are "not judged", so they are not
  counted)
- **Intervention** — the counts of `prompt_answered_human` (a human answered) and
  `prompt_answered_auto` (Auto-Yes answered). The count suppressed by policy (`suppressedByPolicy`)
  is not in the database yet, so it is always `null` in v1
- **Retry loops** — the average number of re-instructions per failed task (`message_sent` after
  `failed` / `not_started`)

> **A zero denominator prints `n/a`**, never `0.0%`, so that "0 of 12 succeeded" and "there were none
> to begin with" are not reported with the same string.

> **It works on older databases too.** On a database where migrations v49–v51 have not been applied,
> the relevant sections simply read 0 and `n/a` instead of erroring.

The daily report prompt (`report generate`) is handed the same aggregation for that day as a
`<verification_metrics>` section. On a day with no activity the section is omitted entirely.

---

## commandmate skill

Manage official Agent Skills from the CLI. This is a thin client over **the same API and domain
service** the browser UI uses; the CLI itself never downloads, extracts, writes, or deletes anything.

Filesystem paths, artifact URLs, file lists, and checksums are explicitly rejected by the API, so the
CLI never reconstructs them. The plan token the server issued during planning is passed straight
through to install / uninstall.

### Usage

```bash
# Browse the catalog
commandmate skill list                                    # List (table)
commandmate skill list --json                             # JSON (the API response verbatim)
commandmate skill list --prerelease                       # Include prereleases
commandmate skill info <skill-id>                         # Capabilities, provenance, version, compatibility
commandmate skill info <skill-id> --version 1.2.0

# Install plan (no writes)
commandmate skill plan <skill-id> --worktree <worktree-id>
commandmate skill plan <skill-id> --worktree <worktree-id> --version 1.2.0 --json

# Update plan (no writes)
commandmate skill update-plan <skill-id> --worktree <worktree-id>            # Plan against the recommended candidate
commandmate skill update-plan <skill-id> --worktree <worktree-id> --version 1.3.0
commandmate skill update-plan <skill-id> --worktree <worktree-id> --range "^1.0.0" --json

# update (plan, confirm, apply)
commandmate skill update <skill-id> --worktree <worktree-id>                 # Update to the recommended candidate
commandmate skill update <skill-id> --worktree <worktree-id> --version 1.3.0 --dry-run
commandmate skill update <skill-id> --worktree <worktree-id> --version 1.3.0 --yes
commandmate skill update <skill-id> --worktree <worktree-id> --version 1.3.0 \
  --yes --ack-risk <skill-id>@1.3.0 --ack-risk-increase   # high-risk, and the risk goes up

# install (plan, confirm, apply)
commandmate skill install <skill-id> --worktree <worktree-id> --version 1.2.0
commandmate skill install <skill-id> --worktree <worktree-id> --version 1.2.0 --dry-run
commandmate skill install <skill-id> --worktree <worktree-id> --version 1.2.0 --yes
commandmate skill install <skill-id> --worktree <worktree-id> --version 1.2.0 \
  --yes --ack-risk <skill-id>@1.2.0                       # A high-risk Skill

# uninstall / status
commandmate skill uninstall <skill-id> --worktree <worktree-id> --dry-run
commandmate skill uninstall <skill-id> --worktree <worktree-id> --yes
commandmate skill status <skill-id> --worktree <worktree-id> --json
```

### The Confirmation Contract (install / update / uninstall)

| Condition | Behavior |
|-----------|----------|
| Always | A plan is built and displayed first |
| `--dry-run` | Stops after the plan; nothing is written or deleted |
| A TTY, no `--yes` | Prints the plan summary, then a confirmation prompt (on stderr) |
| **No TTY, no `--yes`** | **Writes nothing and exits 12.** It never acts implicitly where it cannot prompt |
| **A high-risk Skill** | Requires an **exact** `--ack-risk <skill-id>@<version>` in addition to `--yes`. `--yes` alone does not pass (nor does agreeing at a TTY) |
| **An update whose effective risk goes up** | Requires `--ack-risk-increase` **separately from** `--ack-risk`. Accepting high risk and accepting a risk increase are independent confirmations; neither substitutes for the other |
| **An update with local changes** | The plan already reports updatable=false. Applying anyway rewrites **neither the old nor the new version** and exits 11 |

### Options

| Option | Subcommands | Description |
|--------|-------------|-------------|
| `--worktree <id>` | plan / update-plan / install / update / uninstall / status | Target worktree ID (find it with `commandmate ls`) |
| `--version <version>` | info / plan / update-plan / install / update | **Required** for install (an exact version). For update-plan / update, omitting it resolves to the recommended candidate |
| `--range <range>` | update-plan / update | Restrict candidates to this version range (e.g. `"^1.0.0"`) |
| `--dry-run` | install / update / uninstall | Stop after the plan |
| `-y, --yes` | install / update / uninstall | Skip the confirmation prompt (required without a TTY) |
| `--ack-risk <id>@<version>` | install / update | Explicit approval for a high-risk Skill |
| `--ack-risk-increase` | update | Explicit approval for an update whose effective risk goes up (separate from `--ack-risk`) |
| `--prerelease` | list / info / plan / update-plan / install / update | Include prerelease versions |
| `--json` | every subcommand | JSON output (the API response verbatim) |
| `--token <token>` | every subcommand | Auth token (prefer the `CM_AUTH_TOKEN` env var) |

### Exit Codes

| Code | Meaning | What to do |
|:----:|---------|------------|
| 0 | Success | - |
| 1 | The server or the Catalog is unreachable | Retryable |
| 2 | Bad arguments, or the Skill / version does not exist | Fix the argv |
| 11 | The worktree side refused (local changes, conflict, lock, plan drift) | Resolve the path in question and re-plan |
| 12 | The write was never confirmed (no `--yes`, declined, `--ack-risk` mismatch) | Approve explicitly and re-run |
| 13 | Files were changed but reconciliation is needed | Check the state (it converges on its own) |

> **stdout / stderr separation**: on success with `--json`, stdout holds parseable JSON and nothing
> else. Plan summaries, confirmation prompts, warnings, and errors (including the typed code and the
> blocker path) all go to stderr, so a failed `--json` run leaves stdout empty.

> **About `skill status`**: it reports the install state of one Skill in one worktree, read from the
> install receipt (the artifact on disk). There is no API yet that lists the installed Skills of a
> worktree, so `<skill-id>` is required.

> **The safety of `skill update`**: an update re-proves, immediately before applying, that the old
> version is unmodified according to CommandMate's own record. One edited, added, or missing file is
> enough to stop it at exit 11 **without writing anything**. The switch has a single commit point —
> one rename — so a failure part-way converges on either the complete old version or the complete new
> one, never a mixture. The old version is saved, verified, to
> `~/.commandmate/skills/backups/` before the switch (a restore command is planned in #1245).

---

## commandmate update

Update CommandMate itself to the latest version (Issue #1194).
In a global install it runs stop, `npm install -g commandmate@latest`, restart, and a readiness check in one command.
Unlike the other commands here, it acts on the **npm registry and the local daemon** rather than on a worktree (there is no `--token` flag; the readiness check resolves its URL from `.env` / `CM_PORT` and sends `CM_AUTH_TOKEN` as a bearer token when it is set).

```bash
commandmate update            # Update with a confirmation prompt
commandmate update --check    # Only report versions (changes nothing)
commandmate update --yes      # Skip the confirmation prompt (required without a TTY)
```

### Options

| Option | Description |
|--------|-------------|
| `--check` | Print versions only. No install, stop or restart (exits 5 only if the registry query fails) |
| `-y, --yes` | Skip the confirmation prompt. Required without a TTY (otherwise exits 2) |

### --check Output

```
Current: v0.9.0
Latest: v0.10.0
Update available: yes
```

### When the Update Is Skipped

Each of these prints a message and exits 0 without changing anything.

| Condition | Behavior |
|-----------|----------|
| Already up to date | Prints `Already up to date` |
| Local version is newer | Skips (never downgrades) |
| Local or latest is a prerelease | Skips (versions are not comparable) |
| Not installed globally (git clone) | Prints the manual steps (`git pull`, `npm install`, stop, `npm run build:all`, start; the server is down while it builds) |

### Exit Codes

| Code | Name | Meaning |
|:----:|------|---------|
| 0 | SUCCESS | Updated, skipped, cancelled, or `--check` (including a degraded readiness check) |
| 2 | CONFIG_ERROR | No TTY and `--yes` was not passed |
| 3 | START_FAILED | Update succeeded but the restarted server could not be verified (no rollback needed) |
| 4 | STOP_FAILED | The server could not be stopped; aborted / a `remote` session is left open and it cannot go on; aborted before stopping the server. In both cases **the new version was not installed** (the session may already be closed) |
| 5 | UPDATE_FAILED | Registry query, `npm install -g`, or version verification failed |
| 99 | UNEXPECTED_ERROR | Unexpected error |

### Caveats

- **Startup options are not restored**: after the restart the server uses only the settings in `.env`. If you used `--auth`, `--auth-expire`, `--cert`, `--key`, `--allow-http`, `--allowed-ips`, `--trust-proxy`, `--port` or `--dev`, start it again manually (`--auth` generates a new token on every start).
- **Worktree servers (`--issue`) are out of scope**: they are neither stopped nor restarted. `npm install -g` replaces the package directory (`dist/`, `.next/`), so a running worktree server may crash. Run `commandmate stop --issue <number>` **before** updating and `commandmate start --issue <number>` afterwards. The command warns when it detects running worktree servers.
- **If the main server was not running**: it is updated but not started.
- **If a `remote` session is left open (Issue #5021)**: if the restarted server would have no authentication and the session points at the same port, the session is closed before the server is stopped.
  - If it cannot go on, it does not stop the server, installs nothing and exits 4. With `Update aborted (nothing was changed).` the session was not touched either. With `Update aborted (the server was not stopped and nothing was installed).` it had already tried to close the session. For the reason line and what to do next, see [commandmate remote](#commandmate-remote).
  - If the server cannot be stopped after the session was closed, it prints `Failed to stop the server. Update aborted (the remote session is already closed).` and exits 4.
  - If the restart is refused after the new version was installed, it prints the reason after `Update failed:` and exits 99. The server is stopped and the new version is installed. Clean up the session, then start the server.
  - If the update fails after the session was closed, the session does not come back.
  - The first time you update from a version before this check was added, the CLI of that earlier version runs the update, so there is no check before the server is stopped. If you have ever used `commandmate remote`, even if the session has expired, do not use `commandmate update`; follow the steps in "Caveats" under [Upgrading](./cli-setup-guide.md#upgrading) in the CLI setup guide.
- **With auth, IP restrictions, or a self-signed certificate**: the readiness check degrades to "the server responds" and exits 0 with a warning. Set `CM_AUTH_TOKEN` for the strict check.
- **EACCES**: do not re-run with `sudo`. Fix the npm global directory permissions as described in the [CLI setup guide](./cli-setup-guide.md#permission-error-eacces).
- **The first update from v0.65.0 or earlier to v0.66.0 or later**: a session left open is not checked for, and it may exit 3 with the same message both when the server ended with a reason and when the database migration is still running. For what to do before upgrading and how to tell them apart, see "Caveats" under [Upgrading](./cli-setup-guide.md#upgrading) in the CLI setup guide.
- **Rollback**: on failure the command prints `npm install -g commandmate@<previous-version>`.

---

### commandmate remote

Make this server reachable from outside and pair a phone with it over a QR code. Unlike the other commands here, **what it acts on is not a worktree — it is this machine's server and a provider (tunnel)**.

> **All `remote` adds is an outward door.** It never writes `CM_BIND`, so the default `127.0.0.1` bind does not change (it **reads** it only under `--auth remote-only`, to decide whether that mode is allowed at all). There is no flag to enable Auto-Yes either, so on a server started by `remote` Auto-Yes stays off for every worktree.

#### Usage

```bash
commandmate remote          # up (default): start the server, publish it, print the QR code
commandmate remote status   # provider, URL, expiry, pairing state
commandmate remote stop     # close the provider session (the server keeps running)

commandmate remote --provider cloudflare        # force a provider
commandmate remote --expires 24h                # remote session TTL
commandmate remote --pairing-expires 3m         # pairing code TTL
commandmate remote --yes                        # approve a public tunnel (required when non-interactive)
commandmate remote --auth remote-only           # authenticate the provider route only; local stays open
commandmate remote status --json                # machine-readable output
```

Between starting the server and publishing it, `up` works like this:

- **When it publishes**: it waits up to 5 minutes for the server to start listening. It publishes only once the server is listening, is alive, and has been verified to be the one it started
- **When the server does not open**: if the server exits before listening, it prints the reason from the log and exits 3. If the server is still not listening after 5 minutes, it stops the server and exits 3. Nothing is published in either case
- **Ctrl+C before publishing starts**: nothing is published, the server it started is stopped, and it exits 3. The cleanup takes up to about 16 seconds; pressing Ctrl+C again meanwhile does not interrupt it
- **Ctrl+C after publishing starts**: if you press it after the outward door (the Cloudflare tunnel or the Tailscale Serve entry) has begun to open and before publishing is complete, `Cancelling: closing the remote session.` is printed. It tries to close the outward door first, then stops the server it started, and exits 3. The last line tells you what to do next
  - If it says `The remote session was closed.`: it has confirmed that the door is closed. There is nothing to do
  - If a line starts with `Could not confirm that the <provider> session is closed; it may still be reachable.`: it is not confirmed to be closed. If the line goes on with `Run "commandmate remote stop" before starting a server without authentication.`, close it with `commandmate remote stop` before you run `commandmate start` without authentication. If it goes on with `It is not recorded, so "commandmate remote stop" cannot close it.`, note the clue after `Check` on the same line and go to "What is not cleaned up" below. This line also appears when publishing failed rather than being cancelled. The reason it could not be closed may be shown in the lines before it
  - SIGTERM and closing the terminal are cleaned up in the same way as Ctrl+C, both before and after publishing starts (if you closed the terminal you cannot see these lines, so check with step 1 of "What is not cleaned up")
  - The outward door adds to the 16 seconds or so for the server. The wait for a tunnel is limited to about 10 seconds before the public URL is known, and to about 35 seconds after that (from the `URL:` line until the QR code is shown). With Tailscale, the limits of the individual commands can add up to more than a minute. Both figures are counted from the limits; they are not measured times
  - Once the QR code (or the link, on a narrow terminal) is shown, publishing is complete. Ctrl+C after that does not close it; use `commandmate remote stop`
- **When there is an earlier session**: if you run `commandmate remote` again while an earlier session is still recorded, it prints `Closing the earlier <provider> session before opening a new one.`, closes the earlier session, and then publishes a new one. If a server with authentication is still running (including one an earlier `remote` started), it stops with exit 2 before that and does not touch the earlier session. Run `commandmate stop` first
  - If it says `Waiting for the <provider> session to close. This can take about half a minute.`: it is waiting for the earlier tunnel to end. Just wait. The wait is limited to about 35 seconds (this is the limit, not a measured time)
  - If it says `The earlier <provider> session is no longer open.`: it goes on to publish the new session. With Cloudflare the earlier URL stops working and you get a new one. With Tailscale the URL keeps the same name, but a phone you paired earlier has to be paired again
  - If a line starts with `Could not confirm that the earlier <provider> session is closed; it may still be reachable. Nothing new was published.`: the earlier session is not confirmed to be closed, so it published nothing and exited 3. If the line goes on with `Run "commandmate remote stop"`, try `commandmate remote stop`, and if that cannot close it go to "What is not cleaned up" below. If it goes on with `It is no longer recorded`, note the clue after `Check` on the same line and go to "What is not cleaned up"
  - If a line starts with `Another "commandmate remote" recorded a session while the earlier one was being closed`: a session from another terminal was recorded, so it published nothing and exited 3. Check it with `commandmate remote status`
  - If a line contains `its record could not be removed, so nothing new was published.`: the earlier session is no longer open, but its record could not be removed, so it exited 3. Delete the file named after `Delete` on the same line and run the command again
  - If it also says `The CommandMate server that was running was stopped and has not been started again.`: the server that was running without authentication is still stopped. If you need it, start it again after you have confirmed that the earlier session is closed
  - If publishing the new session fails after the earlier one was closed, the earlier one does not come back. Even when it could not close the earlier session, a QR code from that session that has not been used yet stops working
  - Ctrl+C while the earlier session is being closed ends the command at once, without any cleanup. Until the session is confirmed to be closed its record is kept, so you can close it with `commandmate remote stop`
- **When you start a server without authentication while a session is left open (Issue #5021)**: before it starts the server, `commandmate start` (with or without `--daemon`, and `commandmate` with no arguments) checks whether a session left open points at the same port. If one does, it closes the session and then starts the server. If the session cannot be confirmed as closed, it does not start the server and exits 3. An expired session and one that was still being opened are treated the same way. With `--auth` the server can start, but the session left open is not closed. The line that refuses starts with `Refusing to start without authentication:` (with `--daemon` or no arguments, `Failed to start daemon:` comes before it), and the rest of it tells you what to do next. When this line is shown, the server was not started
  - If it says `The earlier <provider> session is no longer open.` and goes on to start: the session was closed before the server was started. There is nothing to do
  - If it says `the earlier <provider> session on port <port> could not be confirmed closed; it may still be reachable.`: it is not confirmed to be closed. If it goes on with `It is no longer recorded`, note the clue after `Check` on the same line and go to "What is not cleaned up" below. Otherwise try `commandmate remote stop`, and if that cannot close it go to "What is not cleaned up"
  - If it says `another "commandmate remote" recorded a session on port <port> while the earlier one was being closed.`: a session from another terminal was recorded. Check it with `commandmate remote status`
  - If it says `the earlier <provider> session is no longer open, but its record could not be removed.`: the session is no longer open. Delete the file named after `Delete` on the next line and start again
  - If it says `port <port> may still be published by <provider> (recorded in <path of the record>).`: the session was opened by a CLI installed in another way (the global one, or one in a checkout). It is not closed from here. The place is in the parentheses after `from the installation that opened it` on the next line. If it is `~/.commandmate`, run `commandmate remote stop` with the globally installed CLI; if it is anywhere else, use the CLI of that checkout: run `node bin/commandmate.js remote stop` in that directory (typing `commandmate` runs the globally installed CLI). If there is no `bin/commandmate.js` in that directory, stay in it and give the absolute path of the checkout's `bin/commandmate.js` (in any other directory the record may not be found, and the command can end normally with the session still open). If you have already removed that CLI, then only after you have confirmed with step 3 of "What is not cleaned up" below that no door is left open, delete the record file shown after `recorded in`
  - If it says `port <port> may still be published by <provider>, and something is already listening on 127.0.0.1:<port>, so the session was not closed.`: something is running where the session leads, so the session was not touched. Stop the server on that port first, or start on another port
  - If it says `the remote session record cannot be read (<path>).` or `a marker of a remote session record cannot be read (<path>).`: the record cannot be read, so it is not known whether a session is left open. See "If the record cannot be read because of its permissions" or "If the contents of the record are broken or of an unknown version" under "What is not cleaned up" below. The file to delete is the one in the parentheses
  - If it says `the list of remote session records cannot be read (<path>).`: fix the permissions of the directory in the parentheses
  - The server that `commandmate remote --auth remote-only` starts is checked in the same way, because the port you use on this machine has no authentication. When it refuses, only the `Refusing to start without authentication:` part is replaced, by `Refusing to start: port <port> would accept requests without authentication, and`. `Failed to start daemon:` still comes before it, as with `--daemon`. Nothing is published, and it exits 3. After cleaning up, run `commandmate remote` again as the screen says
  - When the server is started without the CLI (`npm start`, PM2, systemd), the server checks for itself. It does not close the session. If a session left open points at the same port, or a record cannot be read, it ends with exit code 78 without opening its port. Read the lines as above. If the session was recorded by the CLI of the same installation, it also prints `If that keeps failing, see "remote" in the CLI operations guide.` Because this stays in the log, it does not print the clue for finding the door (the process number, or where Serve points). For the clue, look at the screen when `commandmate remote stop` could not close the session (see "What is not cleaned up" below). If the check itself fails, it prints `The startup stopped before opening the port: could not check for an open remote session:` and also ends with 78
- **When you stop the server while a session is left open (Issue #5021)**: `commandmate stop` closes the session first and then stops the server. It goes on to stop the server even if the session cannot be confirmed as closed, and exits 4 in that case. It also closes a session left open when the server was not running. `commandmate stop --issue <number>` closes the session only when the session points at the port of that worktree server and the main server is not running on that port
  - If it says `The server was stopped, but the <provider> session could not be confirmed closed; it may still be reachable.` (`The <provider> session could not be confirmed closed; it may still be reachable.` when no server was stopped): clean up the session before you start a server without authentication. If it goes on with `It is no longer recorded`, note the clue after `Check` on the same line and go to "What is not cleaned up" below. Otherwise try `commandmate remote stop`, and if that cannot close it go to "What is not cleaned up"
  - If it says `Another "commandmate remote" recorded a session while the server was being stopped; it was not closed.`: a session from another terminal was recorded. Check it with `commandmate remote status`
  - If it says `The <provider> session is no longer open, but its record could not be removed.`: the session is no longer open. Delete the file named after `Delete` on the next line
  - If it says `The remote session record cannot be read (<path>), so it could not be confirmed that no session is open.`: the record cannot be read, so it is not known whether a session is left open. See "If the record cannot be read because of its permissions" or "If the contents of the record are broken or of an unknown version" under "What is not cleaned up" below. With `--issue` it is only a notice that ends with `so no session was closed.`, and the exit code does not change
  - It takes longer by the time needed to close the session. If a page is still open on your phone, the tunnel waits for its requests to end, so it may take about 30 seconds (counted from the limits of the waits, not measured; for the limit see "remote stop does not guess" below). If you press Ctrl+C meanwhile, the server is not stopped and the record is kept. Run `commandmate stop` again
- **When you run `commandmate update` in a terminal while a session is left open (Issue #5021)**: if the restarted server would have no authentication and the session points at the same port, it closes the session before it stops the server. If it cannot go on, it does not stop the server, installs nothing and exits 4. The line starts with `Cannot update: the restarted server would accept requests without authentication on port <port>, and`, and the rest reads as for `commandmate start`. The difference is what it tells you to do next: to run `commandmate update` again, not to start with `--auth` (when something is running where the session leads, what to do next is the same). If you started CommandMate with `npx`, update again from the screen in your browser, not with `commandmate update` in a terminal. A session of `commandmate remote --auth remote-only` points at a separate free port, not at the server's port, so this check does not apply to it and `update` does not close it. Run `commandmate remote stop` first
- **When this check does not reach a session, or keeps refusing (Issue #5021)**
  - **Sessions it cannot find**: the following are not found, so on the same port the server starts without authentication. Close them yourself first
    - One published from a checkout by a CLI from before this check was added (the globally installed CLI cannot see it)
    - One whose checkout directory was deleted while it was still published
    - One published by a user with a different HOME (a start with `sudo`, or from the PM2 or systemd of another user, cannot see it; the same goes for a start with HOME set to an empty value)
    - One that has no record left (step 3 of "What is not cleaned up" below)
  - **When it keeps refusing**: if the server is started by a user who cannot read `.commandmate` under HOME, a start without authentication is refused even if nothing was ever published. A session published with Tailscale cannot be confirmed as closed while Tailscale is disconnected, or while the name differs from the one you published under, so it keeps refusing even after the session has expired (to fix it, see the items below that start with "If a Tailscale warning says")
  - Publishing from a checkout leaves one small file in `~/.commandmate/remote-records/`. It lets a CLI installed in another way find where the record is. You do not need to delete it
- **If it stopped a server running without authentication in order to restart it**: cancelling or failing after that does not bring the earlier server back (you end up with nothing running). Start it again if you need it
- **What is not cleaned up**: if a line starting with `Could not confirm that` was printed, if `remote` was ended by `kill -9` or a power failure, or if an earlier version of the CLI was stopped while publishing, then besides the server it started, **the outward door (the Cloudflare tunnel or the Tailscale Serve entry) may also be left open**. If `Cancelling: nothing will be published.` was printed, you cancelled before publishing and `remote` does the cleanup. **Do not run `commandmate start` without authentication while the outward door is still open** (the current CLI and server close a session they find, or refuse to start. With an earlier version of the CLI, or with the "Sessions it cannot find" above, a server without authentication on the same port is reachable from outside). Clean up in this order
  1. Run `commandmate remote status` to see whether a session is recorded. If it says `This session was still being opened when it was recorded. If no "commandmate remote" is running, close it with "commandmate remote stop".`, the record is of a session that was still being opened. If no `commandmate remote` is running in another terminal, close it with step 2. A record file that exists but cannot be read looks the same as no record
  2. If one is recorded, close it with `commandmate remote stop`. The record may be from an earlier run, so still check for leftovers with step 3. If it exits 4, go to "If `remote stop` keeps exiting 4" below step 4
  3. If none is recorded, `commandmate remote stop` cleans up nothing. Check the provider you used
     - **Cloudflare**: look up the number in `~/.commandmate/cloudflared.pid` with `ps -ww -p <number> -o command=`. Only if it is still `cloudflared` and its `--pidfile` points at this file, stop that one process and nothing else. If it is a different process, the number is stale: do not stop it. The tunnel can still be open when the file is missing or the number is stale, so check with `ps -axww -o pid=,command=` whether a `cloudflared` with the same `--pidfile` is running
     - **Tailscale**: look while Tailscale is connected under the same name as when you published (while it is disconnected or on another account, an open door may not be shown in the configuration). First check with `tailscale serve status` whether the path `/` on port 443 points at your own server (`http://127.0.0.1:<port>`). `<port>` is normally the server's port. With `--auth remote-only` it is a separate free port, the number shown on screen as `Remote listener: 127.0.0.1:<port>`. If you cannot tell the number, for example because the screen is gone, do not remove the entry on a guess. Stopping the server in step 4 also stops what listens on that port. Only if it matches, run exactly this: `tailscale serve --https=443 --set-path / --yes off`. If it points anywhere else it is not yours, so do not remove it. Leaving out `--set-path /` removes every other entry on the same port as well
  4. Check the server with `commandmate status` and stop it with `commandmate stop`. If `~/.commandmate/remote-pairing.json` is still there, you may delete it after stopping the server (the next `commandmate remote` also deletes it)

  If the steps above do not clean it up, do the following for your case.

  - **If `remote stop` keeps exiting 4**: the screen shows why it could not be closed (warning lines, or `Failed to close the <provider> session: <reason>`) and what to do next. The last line decides
    - If it says `If that keeps failing, check <clue> yourself. Only after you know that the session is closed, delete <path of the record>.`: the line before it says `The state file was kept so "commandmate remote stop" can be retried.`, and the record is still there. If a Tailscale warning contains `could not confirm that it is closed:` or `Make sure Tailscale is running and connected, then try once more`, first see the two items below that start with "If a Tailscale warning says". Otherwise run `commandmate remote stop` again. If it still exits 4, use the clue after `check` (`process <number>`, or `<key> -> <where it points>` for Serve) to check for yourself, in the way step 3 describes, whether the door is still open. If it is open and it is yours, close it as in step 3 and run `commandmate remote stop` again. If it still exits 4, then **only after you know that the door is closed**, delete the file shown after `delete` (for example `~/.commandmate/remote.json`; the location depends on how CommandMate was installed)
    - If a line starts with `It is no longer recorded, so "commandmate remote stop" cannot close it.`: the record was replaced or removed while the session was being closed. The record there now may be of a session from another terminal, so **do not delete the record file, and do not run `commandmate remote stop` again**. Go to "If the screen says `It is not recorded` or `It is no longer recorded`" below
  - **If a Tailscale warning says `could not confirm that it is closed:`**: it could not confirm that this machine is connected to Tailscale under the name it had when you published. While Tailscale is disconnected or on another account, an open door may not be shown in the configuration, so the session is not reported as closed and its record is kept. `remote stop` exits 4 and `remote` exits 3 (`remote status` closing an expired session still exits 0). The rest of the warning decides
    - If it says `Connect Tailscale as <hostname> again, then try once more`: Tailscale is not connected, its status cannot be read, or this machine has no MagicDNS name. If the warning contains `this node has no MagicDNS name`, see "If you turned MagicDNS off" below. Otherwise connect it again under the name `<hostname>` and run `commandmate remote stop` again
    - If it says `this node is now <current name>, not <hostname>. Switch Tailscale back to the account that has <hostname>, then try once more. If you renamed this node, check it yourself with "tailscale serve status"`: Tailscale is on another account, or this machine was renamed. Reconnecting does not help. Switch back to the original account and run `commandmate remote stop` again. If you renamed the machine, check for yourself with `tailscale serve status` that no door is left open. In that case **do not run the `off` command from step 3**: it acts on the `/` of the current name, not of the original one. Change the machine back to its original name and run `commandmate remote stop` again
    - If you turned MagicDNS off: the original name is gone, so it cannot confirm that the session is closed. Turning MagicDNS back on should fix this. Do that first and run `commandmate remote stop` again
    - If you cannot go back to the original name (you left the tailnet, removed Tailscale, cannot undo a rename, cannot turn MagicDNS back on, and so on): it will not report the session as closed however often you run it. Only after you have confirmed for yourself that the door is closed, delete the file that `remote stop` shows after `delete` on screen
  - **If a Tailscale warning says `Make sure Tailscale is running and connected, then try once more`**: the Serve configuration could not be read, so the session is not confirmed to be closed. Check that the Tailscale app is running and connected, then run `commandmate remote stop` again. The record is still there (unless the last line says `It is not recorded` or `It is no longer recorded`; in that case see the next item). If you cannot fix it, for example because you removed Tailscale, do the same as in "If you cannot go back to the original name" above. The first half of the warning tells you how far it got
    - `the serve configuration could not be read, so it was left alone (<reason>).`: it could not be read before closing. The configuration was not touched, so the door may still be open
    - `could not check that it was removed: <reason>.`: it could not be read after the command that removes the entry was run. Whether the door is closed is not known. If that command failed as well, its reason follows `<reason>` as `(<reason>)`
  - **If the screen says `It is not recorded` or `It is no longer recorded`**: `remote stop` cannot close it. The only clue is after `Check` on the same line (`process <number>`, or `<key> -> <where it points>` for Serve). Note it down, and close the door only after you have confirmed, in the way step 3 describes, that it is yours
  - **If the record cannot be read because of its permissions**: `commandmate remote` publishes nothing, prints the reason and the path of the record after `Failed to record the remote session:`, and exits 3 (with `--auth remote-only` it refuses before that, with a line that contains `the remote session record cannot be read`). `commandmate start` without authentication does not start the server and exits 3, `commandmate stop` stops the server and exits 4, and a `commandmate update` that would restart without authentication exits 4 without stopping the server. Fix the permissions of that file and start again from step 1, or confirm with step 3 that the door is closed and then delete that file
  - **If the contents of the record are broken or of an unknown version**: `commandmate remote` (with the default `--auth all`) does not count it as an earlier session and goes on to publish a new one. The record is overwritten and the clue to the earlier door is lost, so check with step 3 first that no door is left open. With `--auth remote-only` it publishes nothing and refuses with exit 3. `commandmate start` without authentication does not start the server and exits 3, and a `commandmate update` that would restart without authentication exits 4 without stopping the server. `commandmate stop` stops the server and exits 4. `commandmate remote stop` cleans up nothing for a record it cannot read and exits 0, so it does not fix this. **Only after you have confirmed with step 3 that no door is left open**, delete the file shown on screen. Until you delete it, the result stays the same

- **If you restarted the server from another terminal**: the cleanup tries not to stop a server started from another terminal during the wait (in rare cases, such as right after you restarted it, it may still be stopped)

#### Options

| Option | Description | Default |
|--------|-------------|---------|
| `--provider <name>` | Force a provider (`tailscale` / `cloudflare`). If the named provider is unusable this exits 1; it never falls back to another one | Auto-selects the first ready provider in preference order |
| `--expires <duration>` | Remote session TTL (`1h`-`30d`) | `8h` |
| `--pairing-expires <duration>` | Pairing code TTL (`1m`-`24h`) | `10m` |
| `-p, --port <number>` | Port of the server to expose | Same resolution order as `commandmate start` |
| `--yes` | Approve creating a public tunnel. Required without a TTY | Off (asks interactively) |
| `--auth <scope>` | How far authentication reaches (`all` / `remote-only`). See [Authentication scope](#authentication-scope---auth) | `all` |
| `--json` | JSON output | Off |

> **There is no `--token` flag and no `--auto-yes` flag in any form.** `remote` is the side that mints the token, so one supplied from outside would have no matching hash on the server. For Auto-Yes, see the note above.

#### Exit Codes

| Code | Name | Meaning |
|:----:|------|---------|
| 0 | SUCCESS | Published, reported, or stopped successfully (including a `stop` that found nothing recorded to clean up) |
| 1 | DEPENDENCY_ERROR | No provider is usable / the provider named by `--provider` is unusable on this machine |
| 2 | CONFIG_ERROR | No TTY and no `--yes` for a public tunnel / an invalid `--expires`, `--pairing-expires`, `--provider` or `--auth` value / `--auth remote-only` with a non-loopback `CM_BIND` / a server with authentication is already running / restarting the running server was not approved / `pair` has no pairing to show (including when the only record is of a session that was still being opened) |
| 3 | START_FAILED | The server or the provider failed to start / cancelled after it began starting the server and before publishing was complete (Ctrl+C, SIGTERM, or closing the terminal) / nothing was published because an earlier session could not be closed or be confirmed as closed / with `--auth remote-only`, an earlier record could not be read, or a session of a CLI installed in another way points at the same port / the session could not be recorded. It tries to close anything already opened, and says so on screen when it cannot confirm that it is closed |
| 4 | STOP_FAILED | The provider session could not be closed, or could not be confirmed as closed (unless another record replaced it meanwhile, the state file is kept, so you can retry) |
| 99 | UNEXPECTED_ERROR | Unexpected error |

`remote` adds no new exit codes. The values mean the same as in [Exit Codes](#exit-codes).

#### Provider status

| Provider ID | `--provider` value | State |
|-------------|--------------------|-------|
| `tailscale-serve` | `tailscale` | **Implemented** (Issue #1937 R3). Ready when `tailscale` is installed, the node is logged in, and Serve/HTTPS is available. Publishes to your tailnet only, so it needs no public-tunnel approval |
| `cloudflare-quick` | `cloudflare` | **Implemented.** Ready whenever `cloudflared` is installed (measured: `available: true` / `version: 2025.4.0` / `ready: true`). Publishes to the public internet, so it needs approval |

Auto-selection walks the preference order (tailscale, then cloudflare) and takes the first provider that reports ready. If no provider is ready it stops with `DEPENDENCY_ERROR` (exit 1).

#### A public tunnel needs explicit approval

A Cloudflare Quick Tunnel creates `https://<random>.trycloudflare.com` — an address **on the public internet**. So approval is taken before it is created.

- **Interactive**: a warning describing what is about to be published, then a yes/no question (the default is **no**)
- **Non-interactive (no TTY)**: **refused** unless `--yes` was passed, exiting 2. This is what stops "it got published because nobody was watching"
- **Tailscale being unavailable is not a reason to switch to a public tunnel.** Choosing a provider and approving publication are separate decisions, and nothing is published without the approval

Only the CommandMate server running on 127.0.0.1 is published; nothing else on this machine is. CommandMate answers with token authentication enabled, so a visitor without the pairing code is refused — but **the listener itself is public**. See the [Security Guide](../security-guide.md) as well.

#### Authentication scope (`--auth`)

`remote` starts the server with token authentication enabled. `--auth` chooses **which routes** that authentication applies to.

| Value | Through the provider (your phone) | Local on this PC (`http://localhost:<port>`) |
|-------|----------------------------------|----------------------------------------------|
| `all` (default) | Authenticated | Authenticated |
| `remote-only` | Authenticated | **Not authenticated** |

Under the default `all`, a remote session also asks the browser on this machine to log in — and the plaintext token is deleted the instant pairing succeeds, so **there is no way to log in from the PC**. The CLI on this machine (`commandmate ls` / `send` / `wait` / `capture`) stops for the same reason. Use `--auth remote-only` when you want the phone and the PC at the same time (Issue #2489).

```bash
commandmate remote --auth remote-only
```

**The decision is made from which listener a request arrived on, never from its source address.** Tailscale Serve and the Cloudflare Quick Tunnel both connect to `http://127.0.0.1:<port>` as their upstream, so a tunnelled request reaches the server from `127.0.0.1` exactly like a local one; exempting loopback would publish an unauthenticated CommandMate to whoever has the URL. `Host` and `X-Forwarded-*` are not used either — the caller sets them, and a provider was measured rewriting `Host` to the upstream's own.

Under `remote-only` the server opens **a second listener on a separate `127.0.0.1` port** alongside the existing one, and the provider is pointed at that one alone. Authentication is decided per listener, and an internal header a request brings with it is always overwritten by the server.

- The provider's listener **always authenticates**. Before pairing: 307 for screens, 401 for the API, 401 for WebSocket
- Only the local listener is exempt. **IP restriction (`CM_ALLOWED_IPS`) is not exempt**
- `--auth remote-only` exits 2 when `CM_BIND` is not loopback (`127.0.0.1` / `localhost` / `::1`). An unauthenticated listener open to the LAN would extend "local means trusted" to every host that can reach this machine
- If the second listener cannot be opened, the server falls back to authenticating everything (fail-closed) and `remote` rolls the whole session back. **Publication never proceeds on its own**

> **The trade-off.** Under `remote-only`, any process on this PC — including the agents CommandMate itself runs in tmux — can reach the API without a token. That is the same exposure as a CommandMate used locally without `remote` at all, and weaker than `all`, which is why `all` remains the default.

> **`remote stop` does not close the second listener.** It closes the provider, as before. The listener is loopback-only and authenticates every request, so closing the provider is what removes the route from outside; the socket itself lives until the server is stopped (the same reason `--expires` does not stop the server — that would take your local session down with it).

#### Pairing code

- **Single-use**, and expires after 10 minutes by default (`--pairing-expires`). The time is counted from just before publishing, so waiting for the server to start does not use it up
- 26 Crockford Base32 characters (128 bits). **The plaintext is never stored anywhere**
- The QR code is shown **once**, during `up`. Only when the terminal is too narrow to draw a scannable QR code is the URL printed as text instead (that URL contains the code, so it stays in your scrollback)
- The handoff file `~/.commandmate/remote-pairing.json` is mode 0600. **"Already used" is the file's absence**, not a flag inside it — it is deleted the instant pairing succeeds

#### remote status output

```
Provider:        cloudflare-quick
URL:             https://<random>.trycloudflare.com
Auth scope:      all (every request needs the paired token)
Remote expires:  2026-08-29T21:00:00.000Z (in 6h 12m)
Pairing:         unused
Server:          running (pid 12345, http://localhost:3000, auth: on)
```

Started with `--auth remote-only`, the `Auth scope:` line names both the port that is exempt and the port that is not:

```
Auth scope:      remote-only (provider port 51234 needs the paired token; http://127.0.0.1:3000 on this machine does not)
```

`--json` carries the same information in `.remote.authScope` (`all` / `remote-only`) and `.remote.server.remoteIngressPort`. A session recorded before #2489 has no `authScope` field and reads as `all`.

`Pairing:` is one of `unused` / `consumed` / `expired`. With no remote session recorded it looks like this:

```
Provider:        (none - no remote session recorded)
Server:          stopped
```

For a session that was still being opened when it was recorded, the `URL:` line and the closing hint line (shown while the session has not expired) look like this. To close it, see "What is not cleaned up" above.

```
URL:             (not published yet)
This session was still being opened when it was recorded. If no "commandmate remote" is running, close it with "commandmate remote stop".
```

Only then does `.remote` in `--json` also carry `opening: true`. `.remote.url` is `null` if the URL is not known yet (with Tailscale it is known before publishing, so even this record has the URL). A session that was published gets no extra field.

**Neither the pairing code nor the session token ever appears in this output.** The URL does, because it is not a secret.

> Before the session expires, `status` reports what was recorded, not what is still alive: it does not probe the provider. If the URL stops answering while `status` still shows the session as valid, close it with `commandmate remote stop`. If that cannot close it, see "What is not cleaned up" above.

#### Expiry closes the outward door only

Running `commandmate remote status` after `--expires` (`8h` by default) has elapsed tries to close the provider session there and then. **The CommandMate server is not stopped** — stopping it would take your local use of the machine down with it. `up` starts the server as a daemon and returns, so no long-running process is left behind and the expiry is evaluated when `status` runs.

If it could not be closed, a warning that starts with `The remote session expired but could not be closed:` is shown, followed by the lines that give the reason, if there are any. **The outward door may still be open.** The exit code is still 0, so look at the last line.

- If it says `Run "commandmate remote stop" to try closing it again.`: the record is still there. Close it again with `commandmate remote stop`. If that cannot close it, see "What is not cleaned up" above
- If a line starts with `It is no longer recorded, so "commandmate remote stop" cannot close it.`: the record was replaced or removed while the session was being closed. Do not run `commandmate remote stop`. Note the clue after `Check` on the same line and go to "If the screen says `It is not recorded` or `It is no longer recorded`" under "What is not cleaned up" above

With `--json` these lines are not shown. If `.remote.closed` is `false`, the session was not closed.

The authentication expiry is counted from when the server starts, while the expiry shown on screen and by `remote status` is counted from after publishing. If the server is slow to start, authentication ends up to about 5 minutes before the expiry shown.

#### remote stop does not guess

- If the state file (`~/.commandmate/remote.json`, mode 0600) cannot be read, `remote stop` **does not guess which provider to tear down**. As when there is no record, it prints `No remote session is recorded, so there is nothing to clean up.` and exits 0. Some providers — Tailscale Serve above all — hold configuration of yours that cannot be restored once deleted
- CommandMate reverts **only what it created**. Anything the provider reports as having existed before this session is listed under `Left alone (existed before this session):` and is **reported, not removed**
- Before closing, it checks that the session is **still its own**. For a tunnel it checks that the process with the recorded number carries its own `--pidfile`; for Serve it checks that the entry points where the record says, and that this machine is connected to Tailscale under the name it had when you published. It closes only what matches. Even when the Serve configuration has no `/` of its own, it does not report the session as closed until it has confirmed that name; without that it exits 4. If it is something else by now, it leaves it alone, treats the session as already closed and exits 0. If it cannot tell, it leaves it alone and exits 4. A `/` that you pointed at the same port (`http://127.0.0.1:<port>`) yourself cannot be told apart from the recorded one, so it may be removed
- For a tunnel, it waits for the process to end after sending SIGTERM. The wait is limited to about 35 seconds. That limit allows for the 30 seconds that `cloudflared` is documented to wait by default for requests still open; it is not a measured time. If the process has not ended after 3 seconds, `Waiting for the cloudflare-quick session to close. This can take about half a minute.` is shown, so just wait (it is not shown with `stop --json` or `status --json`). The same applies when `status` closes an expired session
- If another `commandmate remote` replaced the record while it was closing, it does not delete that record
- If it cannot finish closing, or cannot confirm that the session is closed, it exits 4 (STOP_FAILED). If it cannot get the list of components that handle the providers, it prints `Failed to close the <provider> session: <reason>` and treats it the same way (the record is kept, and it exits 4, not 99). Unless another record replaced it meanwhile, the state file is kept, so `commandmate remote stop` can be retried. If it keeps exiting 4, see "What is not cleaned up" above
- On success, too, it **does not stop the CommandMate server**. When it closes a session that was still being opened, a server may or may not be left, so the screen says only `Closed the <provider> session.` Check the server with `commandmate status`

> **With Tailscale, tear down through `commandmate remote stop`.** After a successful `tailscale serve`, Tailscale itself suggests disabling the proxy by re-running `serve` with only the port and the word "off" and no path. That untargeted form removes **every** handler on that port — including your own — with exit status 0 and no warning. `remote stop` always passes the specific path it created. When nothing is recorded and `remote stop` does nothing, remove the entry with the steps under "What is not cleaned up" above.

#### When the server is already running

- **Running without authentication**: it has to be restarted with authentication enabled, so you are asked to confirm a stop and restart. Without a TTY this is refused with exit 2 unless `--yes` was passed
- **Running with authentication**: that server's token hash was fixed at start and the plaintext is not retained, so **this session cannot pair with it**. It stops with exit 2 — run `commandmate stop` first, then `commandmate remote`

#### The environment variables remote passes to the server

`CM_AUTH_TOKEN_HASH`, `CM_AUTH_EXPIRE`, `CM_REMOTE_PAIRING_FILE` and `CM_AUTH_SCOPE` — five with `CM_REMOTE_INGRESS_PORT`, which is added only under `--auth remote-only`. `CM_REMOTE_PAIRING_FILE` is a **path, not a secret**, and neither `CM_AUTH_SCOPE` nor `CM_REMOTE_INGRESS_PORT` is a secret either. No plaintext long-lived token goes into the environment, because a tmux pane inherits the server's environment wholesale — anything left there would be readable by the very agents CommandMate is driving. `CM_BIND` is never written, so your existing bind setting is untouched.

#### Reading `--json`

`status` and `stop` print JSON only, so they pipe directly. `up` mixes server start-up progress lines into stdout, so **the JSON is the last line of stdout**.

```bash
commandmate remote status --json | jq -r '.remote.url'
```

> **`up --json` puts the pairing code in `pairingUrl`.** Do not leave it in a log or a file. `status` does not emit that field — only `up` ever shows the code.

#### No `Secure` attribute on the cookie over a tunnel

The `Secure` attribute of the authentication cookie is decided by whether `CM_HTTPS_CERT` is set. A tunnel setup is **HTTPS on the outside and plain HTTP at the origin**, so `Secure` is not set. **This is correct behaviour**: setting it would make the browser refuse the cookie over HTTP to `127.0.0.1`, breaking local use. The outside of the tunnel is HTTPS, so the on-the-wire eavesdropping risk is already addressed.

---

## Typical Workflows

### Basic: send, wait, capture

```bash
WT=$(commandmate ls --branch feature/101 --quiet)
commandmate send "$WT" "Implement Issue #101 with TDD"
commandmate wait "$WT" --timeout 600
commandmate capture "$WT"
```

### With Auto-Yes

```bash
WT=$(commandmate ls --branch feature/101 --quiet)
commandmate send "$WT" "Implement Issue #101" --auto-yes --duration 3h
commandmate wait "$WT" --timeout 1800
commandmate auto-yes "$WT" --disable
commandmate capture "$WT" --json
```

### Prompt Response Loop

```bash
WT=$(commandmate ls --branch feature/101 --quiet)
commandmate send "$WT" "Refactor this module"

while true; do
  commandmate wait "$WT" --timeout 600 --on-prompt agent
  EXIT_CODE=$?

  if [ $EXIT_CODE -eq 0 ]; then
    echo "Done"
    break
  elif [ $EXIT_CODE -eq 10 ]; then
    # Prompt detected — auto-respond
    commandmate respond "$WT" "yes"
  elif [ $EXIT_CODE -eq 124 ]; then
    echo "Timeout"
    break
  fi
done

commandmate capture "$WT"
```

### Parallel Worktrees

```bash
WT1=$(commandmate ls --branch feature/101 --quiet)
WT2=$(commandmate ls --branch feature/102 --quiet)

commandmate send "$WT1" "Implement #101" --auto-yes
commandmate send "$WT2" "Implement #102" --auto-yes --instance codex

# One `wait` takes a single --instance and applies it to every worktree id, so
# worktrees on different instances need one wait each. Both agents keep running
# while the first wait blocks, so this costs no wall clock over a combined wait.
# A bare `wait "$WT2"` would watch WT2's DEFAULT agent, not the codex session.
commandmate wait "$WT1" --timeout 1800
commandmate wait "$WT2" --instance codex --timeout 1800

commandmate capture "$WT1" --json
commandmate capture "$WT2" --instance codex --json
```

---

## Troubleshooting

### Server not reachable

```
Error: Server is not running. Start it with: commandmate start
```

**Cause**: CommandMate server is not running, or the port is different.

**Fix**:
```bash
commandmate start --daemon

# If using a different port:
CM_PORT=3011 commandmate ls
```

### Worktree ID not found

```
Error: Resource not found. Check the worktree ID.
```

**Cause**: The specified ID is not registered in the server.

**Fix**:
```bash
# Check registered IDs
commandmate ls --quiet

# Sync worktrees (if newly created)
curl -s -X POST http://localhost:3000/api/repositories/sync
```

### wait keeps timing out

**Cause**: Agent is still processing, or has encountered an error.

**Fix**:
```bash
# Check current state
commandmate capture <id> --json

# Increase timeout
commandmate wait <id> --timeout 3600

# Check directly via browser UI at http://localhost:3000
```

### respond returns "prompt_no_longer_active"

```
Warning: Response may not have been applied. Reason: prompt_no_longer_active
```

**Cause**: The prompt has already been dismissed (auto-yes responded, or timing mismatch).

**Fix**: No action needed. The agent continues normally. Proceed with `wait`.

### Invalid duration / agent errors

```
Error: Invalid duration. Must be 1h-24h, whole hours (e.g. 5h).
Error: Invalid agent. Must be one of: claude, codex, gemini, vibe-local, opencode, copilot, antigravity, command-code, opencode-v2
```

**Fix**: Use one of the allowed values listed in the error message.

### Connecting to an authenticated server

If the server was started with `--auth`, pass the token via environment variable or flag:

```bash
# Recommended: environment variable (not visible in process list)
CM_AUTH_TOKEN=your-token commandmate ls

# Alternative: --token flag (visible in process list — use with caution)
commandmate ls --token your-token
```

---

## Exit Codes

| Code | Name | Meaning |
|:----:|------|---------|
| 0 | SUCCESS | Completed successfully |
| 1 | DEPENDENCY_ERROR | Server not running / no usable remote provider (`remote`) / `ask --headless`: agy failed, the lock could not be read, or agy's group could not be stopped ([Headless ask](#headless-ask---headless-issue-4698)) |
| 2 | CONFIG_ERROR | Validation error (invalid agent, duration, etc.) |
| 3 | START_FAILED | Failed to start or verify the server (`start` / `update` / `remote`) / a server without authentication was not started, because a `remote` session is left open or its record cannot be read (`start` / `remote --auth remote-only`) / cancelled before publishing was complete, an earlier session could not be closed, or the session could not be recorded (`remote`) |
| 3 | NOT_IN_SESSION | Run from outside an agent session (`whoami` / `peers`); unrelated to START_FAILED |
| 4 | STOP_FAILED | Failed to stop the server (`stop` / `update`) / the provider session could not be closed, or could not be confirmed as closed (`remote stop`) / a `remote` session could not be confirmed as closed, or its record could not be read or removed (`stop` still goes on to stop the server and exits 4; `update` aborts without stopping it) |
| 5 | UPDATE_FAILED | Update failed (`update`: registry query / `npm install -g` / version verification) |
| 10 | PROMPT_DETECTED | Prompt detected during wait |
| 11 | UPSTREAM_FAULT | An upstream API fault was on the screen when the turn ended (`wait --fail-on-upstream-fault`; `ask` always). stderr / `--json` carry `id=...`; `id=context-limit` means the conversation is over the model's context limit — kill the instance (`commandmate instances <wt> kill <instance>`) and send again in a fresh session; `id=model-capacity` means the selected model is at capacity and will not answer — send to another instance or model (#3936) |
| 20 | VERIFY_FAILED | A verification gate failed (`verify`, `wait --verify`) |
| 21 | NOT_STARTED | Nothing to verify: no commits and no uncommitted changes (`verify`, `wait --verify`); also `ask` when nothing was running |
| 30 | NO_ACTIVE_SESSIONS | `interrupt` / `instances <wt> kill` found no running session to interrupt or stop |
| 31 | ROLE CONFLICT | A role or roster conflict (`name_conflict` / `name_changed` / `version_conflict` / `role_in_use` / `instance_exists` / `roster_changed`); nothing changed or sent. Also from `instances add` / `remove` / `alias` without a role. The exception: `remove --kill` may have stopped the session |
| 32 | ROLE NOT_SENT | The role condition does not hold, or the start was refused because of its role; the body was not typed (`send` / `ask`) |
| 33 | TOOL POLICY DENIED | Refused by the tool usage policy; nothing was typed (`send` / `ask` / `respond` and relay creation: `TOOL_POLICY_DENIED` / `RELAY_TOOL_POLICY_DENIED`, see [Guard on sends to Antigravity](#guard-on-sends-to-antigravity-issue-4437)). Sending again gives the same result. A `send` refused this way (with `--auto-yes` too) writes no `--register` instance, no `--role` setting and no `--contract` task either (the write itself is refused, Issue #4449), except that with `--reply-to`, if the target changes mid-send, the task (or the role setting or roster entry) may be written and then the relay refused (the task is marked `failed`; nothing typed; a known limitation, to be fixed in Issue #4466). A refused `auto-yes --enable` (Auto-Yes is not enabled; [`commandmate auto-yes`](#commandmate-auto-yes)) is also 33 |
| 34 | SEND TARGET CHANGED | `send` / `ask`: the target changed (or could not be confirmed) mid-send, so the send was stopped and the message was not delivered (409 `SEND_TARGET_CHANGED` with `sendOutcome: not_sent` only; `unknown` is 99). Read the roster again, then send it again ([When the target changes mid-send](#when-the-target-changes-mid-send-issue-4534)) |
| 35 | HEADLESS BUSY | `ask --headless` only. For its meaning and the next step, see the headless exit codes in [Headless ask](#headless-ask---headless-issue-4698) |
| 36 | EXTRA_SESSION_REFUSED | `send` / `ask` tried to start a stopped session other than an open contract task's session; nothing was started or typed (`sendOutcome: not_sent`). Send to that task's session with `--agent <tool> --instance <id>`, or pass `--allow-extra-session` (`ask --headless` is not covered) |
| 50–57 | MEM | Refusals of `mem` (50 disabled / 51 version_conflict / 52 target not found / 53 ambiguous / 54 duplicate_key / 55 not_owner, state_forbids / 56 limit_exceeded), and a prompt from `mem check --suggest` (57); see the exit codes of [commandmate mem](#commandmate-mem). `send --note` refused by mem ends in 50–56 too |
| 99 | UNEXPECTED_ERROR | Unexpected error / resource not found |
| 124 | TIMEOUT | Wait timeout exceeded (`ask --headless`: before agy was started or while it ran, [Headless ask](#headless-ask---headless-issue-4698)) |

---

## Related Documentation

- [Quick Start Guide](./quick-start.md) - The basics of using CommandMate
- [Commands Guide](./commands-guide.md) - Slash commands in detail
- [Workflow Examples](./workflow-examples.md) - Practical usage examples
- [Agent Skills Distribution](./skills.md) - What `commandmate skill` installs, and its constraints
- [Agent Event Hooks](./agent-event-hooks.md) - The structured events behind `autoVerifyOnStop` and Auto-Yes v2
- [Task Contract](../../design/task-contract.md) - The canonical specification of `.commandmate/tasks/*.yaml`
- [Verification Config](../../design/verification-config.md) - The canonical specification of `.commandmate/verify.yaml`
