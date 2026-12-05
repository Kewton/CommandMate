[日本語版](../../user-guide/mem-quick-start.md)

# mem quick start

`mem` carries a piece of work across sessions. This page is the short course for one person and one agent, after CommandMate is set up; the full reference is in [the CLI operations guide](./cli-operations-guide.md#commandmate-mem).

## What mem is for

An agent's context ends with its session, and what it was doing, what it waits for and what comes next go with it. `mem` is where the agent keeps those few things — per registered repository and branch — so a restarted session picks them up instead of starting over. CommandMate reads the same items back with `commandmate brief`, and the person can see them on the screen.

## Turn it on

The mode belongs to the person, and it is changed only on CommandMate's screen: **Repositories → the repository's "mem"**, as rules for branch names (for example `feature/**`). The default is `off`; `mem now` and `mem add` write only on a branch whose mode is `on`. On the same screen, "Insert at start" puts the brief in front of the first message after a session starts or restarts.

## One sentence to ask your agent

Paste this into the agent you use:

> Read `commandmate docs --section mem`, then keep your state in mem as it says.

## The first five commands

Run these from inside a CommandMate session; there, the target is the session's own instance.

| Command | What it shows |
|---|---|
| `commandmate mem mode` | This branch's mode and the rule that decided it (read only) |
| `commandmate brief` | The summary a restart reads; it prints nothing while the mode is `off` |
| `commandmate mem now "<what you are doing>"` | What this session is doing now; the next `now` replaces it. Writes only on a branch whose mem mode is `on` (the default is `off`; the person sets the mode on the screen) |
| `commandmate mem add --kind next --text "<next step>" --close-when "<condition>"` | The next step, with the condition that closes it (`--close-when` is required for `waiting`, `next` and `external`; for example `pr:#<n>?state=merged`). Writes only on a branch whose mem mode is `on` (the default is `off`) |
| `commandmate mem list` | The branch's open items, and every session's `now` on it |

Every value is the CLI's own: `commandmate mem --help`, and `commandmate mem <sub> --help` for one subcommand (for the brief, `commandmate brief --help`). The full reference — every kind, condition and exit code — is the [CLI operations guide's `commandmate mem` section](./cli-operations-guide.md#commandmate-mem).

How decisions are made is outside this page: a decision waits for the person on the screen, and the rest is in the [CLI operations guide's `commandmate mem` section](./cli-operations-guide.md#commandmate-mem).

## Is it working?

- `commandmate mem mode` says `on`, decided by the rule you set.
- `commandmate mem list` shows your session's `now`.
- In a session that started or restarted, the first message carries the brief when "Insert at start" is on; otherwise run `commandmate brief` and it prints the same summary.

## What mem is not

- An agent CLI's own memory (for example, Claude Code's auto memory) belongs to that CLI and is outside `mem`. The mem mode neither turns it on nor off.
- `mem` is kept per registered repository and branch. `commandmate brief` prints that branch's items and the state CommandMate derived; it does not read another branch.
- `mem` never runs anything in the background. An item closes only when its close condition is met and the brief or the list is read; nothing closes while nobody reads it.

## More

- [CLI operations guide: `commandmate mem`](./cli-operations-guide.md#commandmate-mem) — every subcommand, kind, condition and exit code.
- [Set up a team with your agent](https://kewton.github.io/CommandMate/team-setup.md) — the guide for a whole team, which uses `mem` too (it also prints with `commandmate docs --section team-setup`).
- [Team roles](./team-roles.md) — the PM, development lead and worker templates.
