[日本語版](../concept.md)

# CommandMate - Concept

> **From vibe coding to Vibe Engineering.**

CommandMate builds the engineering discipline into the workflow: a contract before the work,
verification gates after it, evidence throughout.
Any coding agent turns your requirement into a verified result.

This document is the **canonical source** for the Vision, the Mission, the core principle and the
implementation. Each public surface (landing page, README, tutorial, product highlights) words
itself; the facts none of them may get wrong (numbers, how agents are counted, exit codes, network
scope) and what they do not say are kept as a reference in
[docs/design/public-messaging.md](../design/public-messaging.md).

---

## The Four Rungs

Top to bottom, abstract to concrete. Each rung is the means by which the rung above it happens.

| Rung | Statement |
|---|---|
| **Vision** | Do not offload professional engineering knowledge to the AI — supply it as a system |
| **Mission** | Let anyone build a product with AI while following best practices |
| **Core principle** | With any coding agent, a requirement reaches a verified result reproducibly |
| **Implementation** | Task Contract / issue-driven work / Skills / parallel execution / independent verification / evidence / PR workflow |

The core principle is not the Mission itself; it is the **means** that makes the Mission hold.
"Anyone" only works if a different person, or a different agent, still arrives at the same
result — and that condition is what "reproducibly" names.

---

## The Loop

CommandMate sits between you and the agent and **hands over the method, the rules and the
verification criteria as a system**. It does not add intelligence; it adds the frame that keeps
intelligence from spinning in place.

```mermaid
flowchart LR
    A["Human requirement"] --> B["CommandMate<br/>supplies method, rules and<br/>verification criteria as a system"]
    B --> C["Coding agent executes"]
    C --> D["Verified result"]
    D --> A
```

- **Human requirement** — an issue, or a one-line request
- **CommandMate** — hands over a contract (allowed scope, definition of done), Skills (the method) and verification gates (the pass/fail criteria)
- **Coding agent** — Claude Code, Codex, Gemini CLI and others execute inside that frame
- **Verified result** — not "the agent said so", but what the exit code of a verification run returned

The last arrow matters. A verified result becomes the starting point of the next requirement, and
the evidence left behind along the way — commits, gate logs, history — becomes the material for
the next decision.

---

## Vibe Engineering

> **Vibe Engineering — the AI does the building; the system, not your expertise, guarantees the engineering.**

Vibe coding is building intuitively through conversation with an AI. It is fast, it is fun, and
something that actually runs comes out of it. CommandMate does not reject that.
**It treats it as the starting point.**

The problem is what is left behind when you hand the whole thing over: the only material for
judging whether it is really done is a chat transcript. Someone who can judge, judges.
Someone who cannot, cannot. At that moment the outcome starts depending on a person's expertise.

**We do not make the AI smarter. We make the software-engineering ability its user needed into a system.**

That is the core of CommandMate. Writing a contract, declaring the verification criteria, leaving
evidence — steps that used to live in an experienced person's head — become files, commands and
gates. Ride the system, and you arrive at the same result whether or not you have the expertise.

> **Where the term comes from**: "vibe engineering" was coined by Simon Willison in 2025
> ([Vibe engineering, 2025-10-07](https://simonwillison.net/2025/Oct/7/vibe-engineering/)).
> His post describes seasoned professionals accelerating their work with LLMs while staying
> accountable for what they ship, so the discipline is assumed to live **in the person**.
> CommandMate puts that discipline **in the system instead**, which widens the audience to people
> without the expertise. The source is recorded in the sourcing section of
> [public-messaging.md](../design/public-messaging.md) (Japanese).

---

## From Implementation to Product Features

All seven implementation items map to features that actually exist. The three rows after them are what keeps those features usable over a long stretch and from anywhere; they exist too.

| Implementation | Product feature |
|---|---|
| **Task Contract** | `.commandmate/tasks/*.yaml`, `commandmate send --contract`, `commandmate task list` / `task show` ([design](../design/task-contract.md), Japanese) |
| **Issue-driven work** | Catalog Skills `cmate-issue-authoring` / `cmate-issue-refinement` / `cmate-task-contract` |
| **Skills** | Install and update from the official Catalog (`commandmate skill list` / `install` / `update`, [guide](../user-guide/skills.md), Japanese) |
| **Parallel execution** | An independent session per worktree, across several CLIs (claude / codex / gemini / vibe-local / opencode / copilot / antigravity / command-code / opencode-v2; opencode and opencode-v2 are OpenCode 1.x and V2, counted as one agent) |
| **Independent verification** | `.commandmate/verify.yaml`, `commandmate verify` / `wait --verify`, exit 0 / 20 / 21 ([design](../design/verification-config.md), Japanese) |
| **Evidence** | work-evidence and scope gates, `commandmate verify history` / `task show`, `commandmate report metrics` |
| **PR workflow** | Skills `cmate-orchestrate` / `cmate-acceptance-test`, `/create-pr` |
| **State across restarts** | `commandmate mem` (kinds `now` / `waiting` / `decision` / `next` / `external` / `note`, a closing condition in `--close-when`; writable on a branch whose mem mode is `on`; the default is `off`), `commandmate brief` (prints nothing while the mode is `off`, exit 50), and a promote that applies a decision only when approved on the screen (`screen_only`; agent instruction files such as `CLAUDE.md` / `AGENTS.md` / `.claude/` are never a destination) |
| **Role boundaries** | `commandmate roles` (`list` / `show` / `add` / `edit` / `rm` / `default` / `defaults`), `send --role` (the setting is saved to the instance; a session that is not running starts with that role and gets the message; one running as another role, or with no record of its start, gets nothing typed and it exits 32) |
| **One screen, and the phone** | Switching between the terminal and the chat, file links in the chat's replies, the File Tree, the file / image / video viewers, Notes, `commandmate remote` (Tailscale / Cloudflare Quick Tunnel; a public tunnel starts only after you approve it, `--yes` when not interactive) |

Three notes.

**A contract is a snapshot taken at send time.** The contents of the yaml at the moment you ran
`commandmate send --contract` are what that task is judged against. Editing the yaml afterwards
changes nothing until you re-cut the task with another `send --contract`.

**The verdict is always the real exit code.** Grepping the output to decide pass or fail hides
`$?`. `0` is a pass, `20` means a gate failed, and `21` means there is no evidence of work at all
(nothing was ever started). "We could not judge" and "we judged it and it failed" stay distinct.

**Evidence is readable afterwards.** `verify history` shows which verification run failed, when
and on what; `task show` shows which contract asked for what; `report metrics` shows the success
rate and how often a human had to step in.

---

## Who This Reaches

**Someone without the expertise still arrives at the same result, as long as they ride the
system.** That is how the audience is cut: not by job title or years of experience, but only by
whether you ride the system.

- **People about to build a product with AI** — the contract and `verify.yaml` state what to verify and how
- **People who want consistent quality across a team** — ship the method as a Skill and the steps stay the same when the person changes
- **People running several tasks at once** — one worktree and one contract per task, running in parallel without bleeding into each other

On top of that, CommandMate is built so you can **keep hold of the reins without sitting at your
PC**. When an agent starts waiting for input it reaches you through a badge, a toast, the tab
title and a push notification (push works once `commandmate init` has set it up), and you can answer straight from your phone's browser. Not having
a large block of time does not turn waiting into a stop. This is not the centre of the value —
it is the condition that lets the centre hold. Three things hold that condition up.

- **You check it on one screen** — switching between the terminal and the chat, opening a file from
  a path in the chat's reply, the File Tree, the image and video viewers and Notes are all on the same
  screen. You judge from the real files, not from the agent's summary, without going back and forth
  between an editor and a terminal. At phone width the screen has five tabs too — Terminal, History, Files,
  Tools and Info — so answering, approving, checking files and Notes work from your phone's browser, and a
  short time away from the desk does not stop your judgement.
- **A restart picks up where it left off** — instead of stretching one long chat by compacting it, the
  state goes into typed `mem` items (writable on a branch whose mem mode is `on`; the default is `off`; a closing condition goes in `--close-when` and is evaluated when the
  item is read). After a restart, `commandmate brief` hands it back in one piece (`brief` too prints nothing while the mode is `off`; it is put in front of a send automatically only when the mode is `derived` or `on` and `injectOnStart` is turned on in the mem settings on the screen; it is off by default, and it works only for `claude`, `codex` and `command-code` — the other tools have no conversation boundary to observe), so a session can be
  restarted freely and its context kept fresh. A decision (also written only on a branch in mode `on`) reaches a document only through an approval on
  the screen, and never goes into an agent instruction file such as `CLAUDE.md` or `AGENTS.md`.
- **A role is fixed when the session starts** — roles are defined with `commandmate roles`, and a
  session runs as the role it started with. `send --role` is a condition, "send only to a session that
  started as this role". The setting is saved to the instance; a session that is not running starts with that role and gets the
  message, and one running as another role, or with no record of its start, gets nothing typed and it stops with exit 32 (the setting stays saved).

---

## Related Documents

| Document | Contents |
|---|---|
| [Public messaging facts](../design/public-messaging.md) | Reference for public surfaces: numbers and sources, agent count, exit codes, network scope, what it does not do, banned terms (Japanese) |
| [Task Contract design](../design/task-contract.md) | Contract file format and how it is judged (Japanese) |
| [Verification config design](../design/verification-config.md) | `.commandmate/verify.yaml` and the gate specification (Japanese) |
| [Skills guide](../user-guide/skills.md) | Installing and updating Skills from the Catalog (Japanese) |
| [Tutorial](./user-guide/tutorial.md) | Work through contract to verification in fifteen minutes on a sample repository |
| [Quick Start](./user-guide/quick-start.md) | The development flow in five minutes |
| [Architecture](./architecture.md) | System design |

---

MIT License. CommandMate is released as open source.
