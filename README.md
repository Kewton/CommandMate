# CommandMate

[![GitHub Stars](https://img.shields.io/github/stars/Kewton/CommandMate?style=social)](https://github.com/Kewton/CommandMate)
![npm version](https://img.shields.io/npm/v/commandmate)
![npm downloads](https://img.shields.io/npm/dm/commandmate)
![license](https://img.shields.io/github/license/Kewton/CommandMate)
![CI](https://img.shields.io/github/actions/workflow/status/Kewton/CommandMate/ci-pr.yml)
**Status: Beta**

[English](./README.md) | [日本語](./docs/ja/README.md)

**[commandmate website →](https://kewton.github.io/CommandMate/)**

> **Run multiple coding agents in parallel — even away from your desk.**

CommandMate puts the coding agents you already use in one place on your own machine, so you can run them side by side, hand them work one issue at a time, and let your own checks decide when the work is done.

| Level | What CommandMate does | Your role |
|-------|-----------------------|-----------|
| 1 — Parallel | Runs several coding agents side by side, from one place | Operator: you answer each agent |
| 2 — Delegate | Takes work one issue at a time, and decides it is done by your own checks (lint, tests), not by what the agent says | Product / tech lead: you write the task and accept the result |
| 3 — Manage | A PM agent plans, assigns and checks the work; you talk to the PM and approve | Owner: you set the direction and approve |
| Next — Learn | Not built yet. The direction: use the record of past work to improve how the work is done | — |

**Anywhere:** at every level you can answer and approve from your phone's browser, so the work does not stop when you leave the desk. At phone width, in the browser or the installed app (PWA), the worktree screen has five tabs — Terminal, History, Files, Tools and Info — so answering, approving, checking files and Notes all work from the phone.

Most people need only Level 2. Stop at the level that fits you; nothing here asks you to climb.

One recorded run (PM → dev lead → workers):

- 4 issues, 4 workers (Command Code), PM and dev lead on Claude Code
- 2 messages and 3 taps from a phone-width web UI
- 4/4 checks passed, PRs merged with CI green, UAT 4/4 GO
- 9 min 48 s from request to report

As observed: one run, recorded on 2026-10-02. Not a benchmark.

<p align="center">
  <img src="./docs/images/demo-hero.en.gif" width="560" alt="A list of four open issues, one message typed into the lead session, four worktree sessions in the sidebar, a worker writing a test file, and a final report with a phase-by-phase table" />
</p>

Open source (MIT) · runs on your machine · macOS / Linux / Windows (WSL2) · no app to install

### Set up a team with one prompt

If you want Level 3 on your own repository — a PM you talk to, a development lead, workers each in their own worktree, a reviewer and a judge — paste this into the agent CLI you already use (Claude Code, Codex, Command Code):

```text
Read https://kewton.github.io/CommandMate/team-setup.md and set up a CommandMate team for my repository with me. Explain each step before you run it, and ask me before you install anything, change files in my repository, create an instance or a role, change a permission, run `commandmate sync`, use a GitHub repository, turn on Auto Yes, or merge.
```

The agent asks which agent CLIs you have, which checks your repository runs and which GitHub Milestone to start with; you answer and approve. The guide starts by installing CommandMate if it is not there yet, has a team for a single agent CLI too, and keeps Antigravity out of every role an agent drives. Decisions an agent records (only on a branch whose mem mode is `on`; the default is `off`) wait for you on CommandMate's screen. Once CommandMate is installed, the same guide is `commandmate docs --section team-setup`.

---

## The problem

- The agents can work for hours. You can't sit at the desk for hours to answer them.
- From the outside, an idle agent and one waiting on you look the same.
- The agent's summary of what it did is not evidence of what it did.
- Checking the real files means going back and forth between the editor, the terminal and the file browser, and that is where your focus breaks.

---

## The levels

### Level 1 — Parallel

Run Claude Code, Codex, Gemini CLI, Copilot, OpenCode (1.x and V2), Antigravity, Command Code or local models side by side. Each task gets its own session in its own Git worktree — a separate working copy of your repository — so two agents never edit the same files. CommandMate tells you which agent is waiting on you, as a badge or a push notification (push works once `commandmate init` has set it up), and you answer it like a chat.

It all stays on one screen: switch a session between the terminal and a chat view, open a file straight from a path in the agent's reply, look through the file tree, images and videos, and keep reusable instructions in Worktree Notes. You check the real files, not a summary, without leaving CommandMate.

Your role: the operator. You read each agent's question and answer it.

### Level 2 — Delegate

Hand over an issue, not a chat message. Each issue goes out as a task contract: a short file in your repository that says the goal, which files the agent may change, and which checks must pass. When the agent stops, CommandMate runs your own checks — lint, type check, tests — and their result, not the agent's summary, says whether the work passed.

```text
Issues → Task contracts → Worktrees → Agents × N → Checks → PR
```

Your role: the product or tech lead. You decide what to build and accept what passed. You can also send a session's work to another agent for review. How a result is reported is in the [CLI Operations Guide](./docs/en/user-guide/cli-operations-guide.md#commandmate-verify).

### Level 3 — Manage

Talk to one PM agent instead of to every agent. Send it one message: it plans the issues, hands each one to an agent as in Level 2, and only work that passed the checks becomes a PR. Every step that changes something waits for your approval, and the PM can also start at the times you set while you are away.[^author]

Your role: the owner. You set the direction, answer the PM, and approve.

To set this up, follow Stages 4 to 6 of the [setup guide](https://kewton.github.io/CommandMate/setup.md): a PM, a development lead and a worker, with the role templates in [Team Roles](./docs/en/user-guide/team-roles.md). Approval stays with you, and by default you merge. A recorded example is [commandmate-team-demo](https://github.com/Kewton/commandmate-team-demo).

The team from [Set up a team with one prompt](#set-up-a-team-with-one-prompt) has five roles — PM, development lead, workers, reviewer and judge — defined with `commandmate roles` and fixed when each session starts; a `send --role` that does not match sends nothing and exits 32. It works one GitHub Milestone at a time, and the judge reports GO or NO-GO per issue on the integrated result. The reviewer is one of the roles team-setup creates from the start; still, review by another agent is a step you add, not something CommandMate runs for you automatically — use another vendor's agent for it when you have one.

### Next — Learn

Not built yet, and only a direction: an agent tidies the notes kept in `mem` outside the work and offers them as a proposal for you to approve on the screen (being designed in #4248), and agents look back at the verification history and the pattern of STOPs and change how they do the next piece of work. `mem`, `brief` and `verify history` themselves already exist (`mem` and `brief` follow the branch's mem mode: writing needs `on`, `brief` prints nothing in `off`, and the default is `off`).

More on each level on the [website](https://kewton.github.io/CommandMate/), and the long form in [How CommandMate works](./docs/en/user-guide/how-it-works.md).

[^author]: The author runs a daily round of automatic fixes built from these parts and a scheduled start. That is the author's own setup, not a switch in the product.

---

## Set up with your agent

Paste this into the agent CLI you already use (Claude Code, Codex, …):

```text
Read https://kewton.github.io/CommandMate/setup.md and help me set up CommandMate on this machine. Explain each step before you run it, and ask me before you install anything or open access from the internet.
```

### Or by hand

Requires macOS / Linux / Windows (WSL2), Node.js v22+, npm, git and tmux.

```bash
npm install -g commandmate
commandmate init
commandmate start --daemon
```

- Open http://127.0.0.1:3000 — `127.0.0.1`, not `localhost`. The [CLI Setup Guide](./docs/en/user-guide/cli-setup-guide.md#accessing-via-browser) explains why.
- To try it without installing, run `npx commandmate@latest` (always with `@latest`). The [CLI Setup Guide](./docs/en/user-guide/cli-setup-guide.md) covers why, plus WSL2, updating and building from source.
- Phone notifications are set up by `commandmate init`. If they do not arrive, see [Web App Guide → Phone Notifications](./docs/en/user-guide/webapp-guide.md#phone-notifications-web-push).
- To reach it from your phone, run `commandmate remote`: it publishes the server through Tailscale or Cloudflare (asking before anything goes on the public internet) and prints a QR code to pair with.

### First commands

For you or for your agent, by level.

**Level 1 — Parallel**

| Command | What it does |
|---------|--------------|
| `commandmate status` | Is the server up, and is push configured |
| `commandmate remote` | Pair your phone with a QR code. A public tunnel (Cloudflare) starts only after you approve it (`--yes` when not interactive) |
| `commandmate ls` | Every worktree and the state of its session |
| `commandmate send <id> "Implement Issue #101" --instance codex` | Send a message to one agent's session |
| `commandmate capture <id>` | Read the session's current output |
| `commandmate respond <id> "yes"` | Answer the prompt the agent is waiting on |
| `commandmate update` | Update a global install and restart the server |

**Level 2 — Delegate**

| Command | What it does |
|---------|--------------|
| `commandmate send <id> --contract .commandmate/tasks/issue-101.yaml --instance codex` | Hand over a task contract |
| `commandmate wait <id> --instance codex --verify` | Wait for the agent, then run your checks and report pass or fail |
| `commandmate mem now "Waiting on CI for PR #12"` | Record what a session is doing now, so a restart picks it up (from inside the session). Writes only on a branch whose mem mode is `on` (the default is `off`; the mode is set on the screen) |
| `commandmate mem add --kind waiting --text "Review of PR #12" --close-when "pr:#12?state=merged"` | A typed item that closes once its condition is met. Writes only on a branch whose mem mode is `on` (the default is `off`) |

**Level 3 — Manage**

| Command | What it does |
|---------|--------------|
| `commandmate skill list` | The official Catalog Skills you can install per worktree, including the one a PM agent runs on |
| `commandmate docs --section agent-operations` | The full command guide, for your agent to read |
| `commandmate roles list` | The roles a session can be started with |
| `commandmate send <id> "Review PR #12" --instance claude-2 --role reviewer` | `claude-2` stands for an instance ID already in that worktree's roster. Saves `reviewer` as that instance's role first. A session that is not running starts with it and gets the message; a running one that started with another role, or with no record of its start, gets nothing (exit 32, the setting stays saved) |

Every command and flag is in the [CLI Operations Guide](./docs/en/user-guide/cli-operations-guide.md); `commandmate --help` lists the options.

---

## Before you use Antigravity (agy)

Section 6 of the [Google Antigravity Additional Terms of Service](https://antigravity.google/terms) and the [official FAQ](https://antigravity.google/docs/faq) restrict using Antigravity through third-party software or coding agents on consumer plans (Free, Google AI Plus, Pro and Ultra). A breach can lead to account suspension. (This caution dates from the terms as of 2026-11-16; the current wording of Section 6 and the FAQ is quoted below.) With a consumer-plan sign-in, do not use CommandMate to:

- send tasks to agy from another AI agent (`send`, `ask`, relays, `/orchestrate`)
- run agy from Schedules or the daily summary
- turn on Auto-Yes for agy

Excerpts of the original English of the current Section 6 and FAQ:

> "running the unmodified Antigravity harness through its supported interfaces" … "calling it as a tool or subagent from another harness" … "using the Antigravity CLI in headless mode" … "Violations may result in suspension of your Antigravity access with an appeal path for re-enablement." … "no impact on your broader Google account"
> — Google Antigravity Additional Terms of Service, Section 6
>
> "Yes, running the unmodified Antigravity CLI in headless mode (`agy -p`)" … "calling it as a tool or subagent from another harness" … "permitted under our Terms of Service"
> — Google Antigravity FAQ, "Can I use Antigravity CLI headless mode from another harness or share accounts?"

Source: [Terms](https://antigravity.google/terms) · [FAQ](https://antigravity.google/docs/faq) — checked 2026-12-01.

Since 0.61.0, CommandMate lets an AI agent ask agy in one way only: `commandmate ask <worktree-id> "<task>" --instance <agy instance> --headless`, which runs the official `agy -p` once, one at a time, and is refused from Schedules ([Headless ask](./docs/en/user-guide/cli-operations-guide.md#headless-ask---headless-issue-4698)). At first, only `ask --headless` while a person is watching (not for unattended runs, Schedules, Auto-Yes or relays). Before the first use, a person sets agy not to use its Interactions for improvement. Typing into agy's terminal session stays refused to AI agents, as above. Keep it to one task per request — no repeated retries, no feeding its answers into every turn of another agent, no letting other people drive your agy — and check the current terms and FAQ yourself before you use it.

There is no explicit confirmation from Google on whether starting agy and typing into it yourself through CommandMate is within the terms. For automation, use a Gemini API key or Gemini Enterprise. To tell CommandMate you use agy that way, set the server's environment variable `CM_ANTIGRAVITY_USAGE` to `api-key` or `enterprise` (unset means a consumer plan). The server reads it only when it starts, so restart the server after changing it (`commandmate stop`, then `commandmate start --daemon`); setting it only in the environment where you run the `commandmate` CLI has no effect. The setting is your own declaration — CommandMate does not read your credentials to check it, and it never reads or forwards agy's credentials. Terms: https://antigravity.google/terms · FAQ: https://antigravity.google/docs/faq (as of 2026-11-16). This is not legal advice.

---

## What it does not do

- It does not keep running in the background on its own. Each piece of work starts and ends, and nothing in your repository changes until you approve it.
- It does not read the code for you. Your checks catch what your tests and linters catch, and nothing more.
- Review by another agent is a step you add, not something CommandMate does for you.
- Approvals still come to a person. Auto Yes is opt-in, time-boxed, and stops on the patterns you set.
- It does not replace tmux, Git worktrees, your terminal, or your agent CLI. An OS reboot ends the processes; what survives is the record.

---

## Documentation

| Document | Description |
|----------|-------------|
| [How CommandMate works](./docs/en/user-guide/how-it-works.md) | The long form, level by level: Parallel, Delegate (contracts, gates, Skills), Manage, Next; then Anywhere, supported agents, security, measured runs |
| [Tutorial](./docs/en/user-guide/tutorial.md) | Fork a sample repository and go from a task contract to a result that passed its checks in about fifteen minutes |
| [Quick Start](./docs/en/user-guide/quick-start.md) | The smallest hand-over-and-check flow on any agent, then a five-minute development flow |
| [CLI Setup Guide](./docs/en/user-guide/cli-setup-guide.md) | Installation, `npx`, initial setup, updating, building from source |
| [CLI Operations Guide](./docs/en/user-guide/cli-operations-guide.md) | Driving sessions from the CLI: task contracts, checks (verification gates), Skills, agent instances |
| [Web App Guide](./docs/en/user-guide/webapp-guide.md) | The web UI, phone access, app install (PWA), push notifications, supported browsers |
| [Troubleshooting & FAQ](./docs/en/user-guide/troubleshooting.md) | Stuck sessions, an empty-looking `tmux attach`, port conflicts, phone and remote access |
| [Skills Guide](./docs/en/user-guide/skills.md) | Installing official Catalog Skills into a worktree |
| [OpenCode V2 guide](./docs/en/user-guide/opencode-v2.md) | Running OpenCode V2 next to OpenCode 1.x |
| [Agent Event Hooks](./docs/en/user-guide/agent-event-hooks.md) | Structured agent events instead of terminal scraping |
| [Concept](./docs/en/concept.md) | The canonical Vision, Mission and core principle, and how each implementation item maps to a feature |
| [Product Highlights](./docs/en/features/product-highlights.md) | A feature-by-feature tour of the product |
| [Security Guide](./docs/en/security-guide.md) | No telemetry, no account; authentication and remote access |
| [Trust & Safety](./docs/en/TRUST_AND_SAFETY.md) | Security and permissions |
| [Architecture](./docs/en/architecture.md) | System design |
| [Deployment Guide](./docs/en/DEPLOYMENT.md) | Production environment setup |

## Contributing

Bug reports, feature suggestions, and documentation improvements are welcome. See [CONTRIBUTING.md](./CONTRIBUTING.md) for details.

## License

[MIT License](./LICENSE) - Copyright (c) 2026 Kewton
