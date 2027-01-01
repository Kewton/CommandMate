[日本語版](../../user-guide/webapp-guide.md)

# Web App Guide

This guide explains the basic operations of the CommandMate web app.
It's a step-by-step guide for first-time users.

> **For developers**: See the [UI/UX Guide](../../UI_UX_GUIDE.md) for UI implementation details.

---

## Table of Contents

1. [Launching and Accessing the App](#launching-and-accessing-the-app)
2. [Registering Repositories](#registering-repositories)
3. [Removing Repositories](#removing-repositories)
4. [Selecting a Worktree](#selecting-a-worktree)
5. [Sending Messages](#sending-messages)
6. [Auto Yes Mode](#auto-yes-mode)
7. [Viewing Chat History](#viewing-chat-history)
8. [Status Indicators](#status-indicators)
9. [Markdown Log Viewer](#markdown-log-viewer)
10. [Notes Feature](#notes-feature)
11. [Agent Settings](#agent-settings)
12. [Switching the Output Surface (Terminal / Chat)](#switching-the-output-surface-terminal--chat)
13. [The Default Output Surface (Terminal / Chat)](#the-default-output-surface-terminal--chat)
14. [Temporarily Maximizing One Split (Desktop)](#temporarily-maximizing-one-split-desktop)
15. [Execution Contract and Verification](#execution-contract-and-verification)
16. [Mobile Access](#mobile-access)
17. [Phone Notifications (Web Push)](#phone-notifications-web-push)

---

## Launching and Accessing the App

### 1. Starting the Server

#### npm Global Install (recommended)

```bash
# Start in background
commandmate start --daemon

# Check status
commandmate status

# Stop
commandmate stop
```

#### Development Environment (git clone)

```bash
cd CommandMate

# Development server
npm run dev

# Production build
npm run build
npm start
```

> **Note**: If this is your first time, run `commandmate init` for initial setup. See the [CLI Setup Guide](./cli-setup-guide.md) for details.

### 2. Accessing via Browser

Open your browser and navigate to:

```
http://127.0.0.1:3000
```

> **Port change**: Change the port with `commandmate start --port 3001` or set `CM_PORT=3001` in the `.env` file.

> **`127.0.0.1`, not `localhost`**: CommandMate binds `127.0.0.1` by default (`CM_BIND`).
> `localhost` can resolve to `::1` (IPv6) first, which CommandMate does not listen on — if
> another process holds that address, your browser silently talks to it instead.

### 3. Supported browsers

The web UI is built with Tailwind CSS 4, which targets modern browsers and relies on
`@property` and `color-mix()` for its color and theming layer. The minimum supported
versions are:

| Browser | Minimum version |
|---------|-----------------|
| Safari (macOS / iOS) | 16.4+ |
| Chrome / Edge | 111+ |
| Firefox | 128+ |

Older browsers will load the app but render it with degraded colors and spacing.
CommandMate is a local developer tool, so this matches the browsers a current
development machine or phone will already have.

---

## Registering Repositories

To manage worktrees with CommandMate, you first need to register a repository.
There are two registration methods.

### Method 1: Scan from Local Path

Scan and register an existing repository on your PC.

1. Click the **"Add Repository"** button at the top right of the homepage
2. Select the **"Local Path"** tab
3. Enter the repository path (e.g., `/Users/yourname/projects/my-repo`)
4. Click **"Scan"**
5. Review the detected worktree list and click **"Register"**

### Method 2: Clone from URL

Clone and register from a remote repository like GitHub.

1. Click the **"Add Repository"** button at the top right of the homepage
2. Select the **"URL Clone"** tab
3. Enter the repository URL
   - HTTPS: `https://github.com/username/repo.git`
   - SSH: `git@github.com:username/repo.git`
4. Click **"Clone"**
5. After cloning completes, the worktree is automatically registered

> **Note**: When using SSH URLs, SSH keys must be set up.

---

## Removing Repositories

You can remove repositories that are no longer needed.

1. In the repository list on the homepage, click the **"..."** menu for the repository you want to remove
2. Select **"Delete"**
3. Type `delete` in the confirmation dialog
4. Click the **"Delete"** button

> **Warning**: Removing a repository deletes all related worktree information, notes, and history. The repository's actual files are not deleted.

---

## Selecting a Worktree

Select a worktree (branch) from registered repositories to operate on.

### Desktop

1. A list of worktrees is displayed in the left sidebar
2. Click the worktree you want to operate on
3. The detail view appears on the right

### Mobile

1. A list of worktrees is displayed on the homepage
2. Tap the worktree you want to operate on
3. Navigate to the worktree detail view

![Desktop view](../../images/screenshot-worktree-desktop.png)
*Desktop: Two-column layout*

![Mobile view](../../images/screenshot-worktree-mobile.png)
*Mobile: Tab-based layout*

---

## Sending Messages

Send messages to Claude Code to give instructions.

### How to Send

1. Select a worktree
2. Type your message in the input field at the bottom
3. Click the **"Send"** button (or press Enter)

### A Send Whose Arrival Is Not Known, or That Stopped Because the Target Changed

- **When it is not known whether it arrived** (the server answered that it cannot tell, the send ran out of time or lost its connection, or an answer that does not state the outcome came back, such as a proxy's page), the screen says so and, instead of a plain retry, offers a way to check the destination's screen. If it did arrive, sending again puts the same text in twice, so it is sent again only after you confirm (the New task dialog too: pressing **Send** again asks "The same request is sent again. It may arrive twice." first; a later send of another request or to another destination failing does not change that when you go back to the same request and destination)
- **When a send from the composer of the [Terminal] surface is not known to have arrived** (the default surface of a PC split; the History column may stay closed), the composer says "Not sure whether this arrived" with the text it sent, even though it emptied when the text went. Sending the same text to the same target again — Enter, **Send**, **Yes** on the target check, or choosing the session brief — first asks in the composer, and only **Send again** sends it, once (a send of the same text to the same instance from another split of the worktree asks too). It is kept with the browser's draft, so it is still shown after moving to another page, after the screen comes back from an expired session, or when the composer is drawn again. It goes once that send is known to have arrived (an answer that says so, or that send's own record showing up in the conversation). Another send of the same text showing up does not clear it. When the server could not tell either, the notice stays even if the text arrived: check the terminal, then press **Checked, remove** next to the text (nothing is sent and the composer's text stays; the same text is then sent without asking). It is not shown for a send answered as arrived, nor for one known not to have been sent. On the [Chat] surface (PC and phone), the conversation's row says so as before, and the row's **Send again** asks first (a row the server could not tell about either goes with **Discard**). Typing the text of a send shown in a conversation row into the composer and sending it is not asked about. On the phone's [Terminal] surface the text stays in the composer, and sending it again asks there. When a send whose answer never came is sent again from its row and the earlier one turns out to have arrived, it is not sent twice and a message says so. More than 10 minutes after the earlier send, or after the server restarts, it is sent again unless there is a record that it arrived. A **Send again** covers that text and that one send only: if the send stops before it goes out (the text is edited, the target check or the session brief question is closed, the check before sending fails), the next send asks again, even of the same text. When the text shown by another split is confirmed and sent, that split's notice goes too once it arrives. Sending the same text again before the first answer comes is not asked about, and both may arrive. After you reopen the page, or when you sent the same text more than once, the notice can stay even though the text arrived. Check the terminal and remove it with the button. While another split still has the same notice, you are asked again before sending. When a notice goes or is added in another tab, a tab left open follows.
- **When the send stopped because its target changed on the way** (the instance left the roster, its tool was replaced, and so on), a toast gives the reason and the original target. When the text is known not to have been sent, it goes back into the composer on screen, once. The composer that takes the text remembers its original target: while that composer's target is not the original one, Enter or **Send** (choosing the session brief too) first asks, naming the original and the current target (cancel and nothing is sent). It does not look at what the draft holds, so after adding text, or deleting part or all of it and typing something else, the next send from that composer still asks (you may be asked once more than needed). Only a send from that composer lets the remembered target go: a send from another split, tile or tab does not, and it stays with the draft across a reload and a switch of the `/sessions` tile's instance. Another composer showing the same draft (a tile of the same instance) or another tab reads the original target saved in the browser before sending and asks the same way. When the browser's storage cannot be read, or this check could not be saved there, the draft is treated as having an unknown original target and every send asks (**Send** holds for that one send only; in a browser where storage never works, every send asks). A toast says when the check could not be saved. Only when storage is completely full and not even that mark can be written, another tab, or the page after a reload, may send without asking. A draft that was checked and sent in another tab is asked about again when it is sent from this tab; text that comes back after that check is asked about again. Right after switching a `/sessions` tile's instance, the previous instance's draft is never sent to the new instance. On a `/sessions` tile, after a send stopped because its target changed, nothing is sent to that target until the roster has been read again successfully, and the composer says "The target changed. Reading the roster again" (the text stays; the history's **Retry** and the automatic resend when the connection comes back do not send either — the row stays, saying it was not sent, and can be retried after the roster is read). When the instance a tile shows leaves the roster and the tile falls back to another, its draft (including what was just typed) moves after that instance's draft (and asks before it is sent); when it cannot be moved, a toast says so and the draft stays with the previous instance. When a draft cannot be read, the composer is left empty with "The draft could not be read". **Send** holds only for the target it was asked about (the instance and the tool): if the target changes while the question or the session brief is up (the same instance's tool alone too), nothing is sent and it asks again for the current target. A text copied to another composer through the clipboard and sent from there is not asked about. A send that keeps the text in the composer while it goes (the phone's terminal view, choosing the session brief) asks the same way about the text left there, and so does **Discard** on the row when it puts the text back. When this check cannot be saved in the browser, the text does not go back and a toast says so. When the worktree is gone, or the answer does not name the original target, the text does not go back. When it is not known whether it arrived, the text does not go back, and you are asked to check the original target's screen

### Responding to Claude's Confirmations

When Claude asks for yes/no or multiple-choice confirmations:

1. A confirmation dialog appears automatically
2. Click **"Yes"** or **"No"**
3. For multiple choices, click the options to respond

![Mobile Terminal](../../images/screenshot-worktree-mobile-terminal.png)
*Mobile: Sending messages in the Terminal tab*

---

## Auto Yes Mode

A mode that automatically approves Claude's confirmations.
Useful when you want to run continuous processes without interruption.

### How to Use

1. Open the worktree detail view
2. Turn on the **"Auto Yes"** toggle at the top of the screen
3. A confirmation dialog appears
4. **Select the active duration** (1-24 hours, in whole hours)
   - The common **1 hour / 3 hours / 8 hours** are buttons; for anything else press **Other** and pick from the 1-24 hour list
   - Every time the dialog opens it starts at **1 hour** (the previous choice is not remembered, so 24 hours and the like are chosen explicitly each time)
   - A longer duration also means more permission checks answered automatically (careful mode answers permission checks too)
   - Select the minimum time needed for your work
5. The description text changes dynamically based on your selection (e.g., "Will automatically turn OFF after 5 hours.")
6. **Choose how questions are answered** ("Answer questions with the recommended option (Recommended)" / "Answer questions yourself (Careful)"; see "Answer Modes" below)
7. Click **"Agree and Enable"**

### Answer Modes (Issue #3863)

The dialog that turns Auto Yes on asks how a question from the agent (one that picks a single option) is answered. You choose each time you turn it on, and the dialog always opens with **Recommended** selected.

| Option | Questions | Permission confirmations |
|--------|-----------|--------------------------|
| **Answer questions with the recommended option (Recommended)** (default) | Answered with the option marked as recommended (a title ending in `(Recommended)` / `（推奨）`), or the default option (the cursor, else option 1) when none is. A question with two or more recommended options, or one it cannot read that far, is left for you to answer from the answer panel | Answered automatically ("allow this once" is chosen) |
| **Answer questions yourself (Careful)** | Not answered. Auto Yes stays ON and you answer from the answer panel | Answered automatically ("allow this once" is chosen) |

- While ON, the mode (**Recommended** / **Careful**; 「おまかせ」 / 「慎重」 in the Japanese UI) is shown beside the toggle — in each PC split, under the phone's composer, and after a change made from another tab, which the periodic re-read picks up
- Connected to an older server that does not report the mode, no mode is shown (it is not assumed to be Recommended)
- A tile on the Sessions screen offers the same dialog and, while ON, shows the mode beside its toggle (a reload or a change from another tab shows up on the next list read)
- In the new-task dialog, picking an Auto Yes duration brings up the same two options (Recommended by default); Auto Yes is turned on in the chosen mode before the message is sent
- A question's Submit / Cancel page and OpenCode's API questions are answered by you in either mode. Copilot's and codex's questions carry no question marker on screen, so under Careful a copilot / codex numbered list whose options do not read as permission wording (`Yes` / `Allow` and so on) is left to you as possibly a question (under Recommended it is answered as before)
- The CLI and the API can choose it too ([CLI Operations Guide](./cli-operations-guide.md#answer-modes-recommended-and-careful-issue-3863))

### Active Duration

| Option (examples) | Milliseconds | Intended Use Case |
|--------|-------------|-------------------|
| **1 hour** (default, button) | 3,600,000 | Normal development work, short tasks |
| **3 hours** (button) | 10,800,000 | Medium-scale implementation work |
| **8 hours** (button) | 28,800,000 | Long batch-processing tasks (regular progress checks recommended) |
| **24 hours** (Other, the maximum) | 86,400,000 | Overnight work. It keeps answering while you are away, so narrowing it with a stop pattern or the contract's `autoYes` is recommended |

Any whole number of hours from 1 to 24 can be chosen (Issue #3913); the rows above are examples, and the millisecond value is hours × 3,600,000. The Auto Yes field of the New task dialog offers the same 1-24 hours ("Leave off" is unchanged).

A countdown timer always shows the remaining time.
- **Under 1 hour**: `MM:SS` format (e.g., `45:30`)
- **1 hour or more**: `H:MM:SS` format (e.g., `2:15:30`; a 24-hour grant starts at `24:00:00`)

### API Specification (for developers)

The Auto-Yes activation API accepts the following parameters:

```typescript
POST /api/worktrees/:id/auto-yes

{
  "enabled": true,
  "duration": 3600000,  // Optional. 1-24 hours (a multiple of 3600000, 3600000-86400000; default: 3600000)
  "answerMode": "recommended" | "careful"     // Optional (Issue #3863; recommended for a new grant, the current mode for one that is on)
}
```

- **When duration is omitted**: Defaults to 1 hour (3,600,000 ms) for backward compatibility
- **Invalid duration value**: Out of range, fractional or non-number values return a 400 error (checked only when enabling; `enabled: false` ignores duration)
- **Security**: 5-layer defense with worktreeId format validation -> JSON parse validation -> type validation -> whitelist validation

### Approval Routes Differ by Agent

There are two routes by which Auto Yes answers a confirmation, and **which one you get is a property
of the agent**, not of how you set the toggle.

| Route | What you see on screen | Agents |
|-------|------------------------|--------|
| **Hook approval** | The confirmation dialog **never appears**. The agent asks CommandMate before it runs the tool and proceeds straight away once allowed | Claude / Codex / Copilot / Antigravity (OpenCode does the same thing over SSE rather than hooks) |
| **Screen-based (TUI numbered response)** | The confirmation dialog **is drawn on the terminal surface**, then a few seconds later it is answered automatically and disappears | **Command Code** |
| **Not supported** (Issue #3823) | Auto Yes answers no confirmation. **"Not supported"** shows next to the toggle, ON or OFF. You answer Gemini's from the answer panel or on the terminal surface (including two Auto Yes used to answer: a trust confirmation that appears after the launch, and the choice of sign-in method). Vibe-Local is started with the setting that runs without confirming (`-y`) | Gemini / Vibe-Local |

On a tool the server's settings stop (the environment variable `CM_AUTOYES_DIALOG_GATE=<tool>=stop`), Auto Yes answers no
confirmation even while ON (Issue #3823). While it is ON, **"Stopped (server setting)"** shows next to the toggle, in place of
the answer mode and the contract's label. You answer the confirmations from the answer panel or on the terminal surface. Neither
the dialog shown before turning it ON nor the line in the new-task screen that says it is ON says that the tool is stopped.
To undo it, change the setting and restart the server
([how to write it, and the retired `legacy`](./cli-operations-guide.md#stopping-automatic-answers-cm_autoyes_dialog_gate-issue-3823)).

**Command Code cannot use hook approval, structurally.** It tells CommandMate that it is about to run
a tool only **after** the permission dialog has been answered — by then the dialog is gone, so the
reply cannot be an approval. Command Code's Auto Yes therefore runs entirely on the route that reads
the terminal surface and sends back the option's number key.

This does not mean Auto Yes is broken on Command Code: in a live check both a file-creation
confirmation and a shell-command confirmation were answered automatically. What differs is how it
looks and what it depends on.

- **The dialog is visible for a few seconds** (measured: 3–4 seconds before it is answered and
  disappears). On the four hook-approval tools no dialog appears at all as long as the request is
  allowed
- **Nothing is answered while the terminal cannot be read.** Reading the terminal surface is this
  route's only input, so a frame that cannot be read — or that slips past detection — leaves the
  dialog standing. Click the option manually when that happens
- **Who answered is recorded.** In the prompt history on the terminal surface (or
  `commandmate capture <worktree-id> --prompts` from the CLI), `answeredBy` is `auto` for the
  server-side Auto Yes and `human` for a manual answer

See [Agent event hooks](./agent-event-hooks.md) for the per-route technical detail.

### Confirmations Auto Yes Does Not Answer Are Yours to Answer (Issue #3821)

Only the **server** answers automatically (the poller that reads the screen, hooks approval, and the API adjudication). **The browser sends no automatic answers.**

- With Auto Yes on, a confirmation the server is not answering **shows its answer panel**: one the execution contract withholds, a screen CommandMate cannot read, a question from the agent, or a screen of an agent whose poller is not running (the concurrent poller limit was reached, for one). The panel stays hidden only while the server is answering that confirmation
- A question OpenCode asks over its API always shows its panel, Auto Yes or not. Command Code's Review page is still answered from its manual-action card
- Answering from the panel by hand leaves Auto Yes on. Once you start answering by hand, an automatic answer the server was in the middle of sends no further key, and for about 10 seconds after that the server does not answer that agent's confirmations (so your keys and its keys do not mix)
- Auto Yes does not answer the screen of an agent with no poller running (hooks approval and the API adjudication run apart from the poller)
- The single Enter Auto Yes used to send to an unreadable choice screen, and the "Auto responded" notice next to the toggle, are gone
- A tab opened before this release that still sends an automatic answer is refused by the server with 409. A tab on a bundle from before Auto Yes marked its answers with their origin (before Issue #3820), however, cannot be told from a person answering; reload old tabs

### Important Notes

- While Auto Yes is active, the server answers the agent's requests for permission to run a tool (editing, creating or deleting files, running commands, …). Important changes (file deletions, etc.) are also auto-approved, so use with caution
- It does not answer these, and leaves them to you (their answer panel shows): a confirmation the execution contract (`autoYes`) withholds, a question from the agent under the Careful mode (or one whose recommended option cannot be told under Recommended) and its Submit / Cancel page, a screen CommandMate cannot read, a confirmation that needs checkboxes or typed text, a CLI's launch confirmations, any confirmation of an agent whose poller is not running, and the few seconds after you answer from the panel by hand (see "Confirmations Auto Yes Does Not Answer Are Yours to Answer" above)
- You can disable it by turning off the toggle
- Auto Yes automatically turns OFF after the selected duration
- **When the server restarts (`/rebuild`, `commandmate stop`, etc.), an active Auto Yes is turned OFF and does not come back.** The affected instance shows **"Released by restart"** (「再起動で解除」 in the Japanese UI). The label stays until the original grant's deadline, and disappears when you turn the toggle on again or turn it off manually (it is not shown after SIGKILL or a crash). A manual OFF or an expiry does not show it
- **Security best practices**:
  - Select the **minimum time** needed for your work (1 hour recommended when in doubt)
  - Limit `CM_ROOT_DIR` to the target worktree directory
  - Manually turn OFF when stepping away for extended periods, regardless of remaining time
  - See [Trust & Safety](../../TRUST_AND_SAFETY.md#auto-yes-有効時間に関するリスクと推奨事項) for details

---

## Viewing Chat History

View past message history.

### Desktop

History is displayed in the **History column** on the left of each split.
- User messages and Claude's responses are shown chronologically
- Scroll to view past history

### Showing and hiding it (desktop)

The **[History]** and **[Open Files]** buttons on the right of the action bar
above the splits are the ONLY switches for their column / panel (Issue #2259).
Hiding the column used to leave a 36px vertical strip carrying a second copy of
the same button; that strip is **gone**, and the terminal takes the width back
(108px at three splits).

| Button | What it shows/hides | When it is disabled |
|--------|--------------------|---------------------|
| **[History]** | Each split's History column. **Applies to every split at once** | While every split shows the Chat surface (chat has no History column) |
| **[Open Files]** | The file panel on the right; the badge is the open tab count | With no tab open and no diff showing |

The arrow in the History column's header points the way it **folds** (left).
Bring it back with [History] in the action bar.

Note that the **"File Tree"** among the tools right after the header's identity group (repository › branch › session)
is for browsing the worktree, and is a different thing from the action bar's
**"Open Files"** (the panel showing files you opened).

### Mobile

Tap the **"History"** tab in the tab bar at the bottom.
- View a list of past interactions
- Tap for details

---

## Status Indicators

Indicators displayed on each worktree in the sidebar show the current state.

| Display | Status | Meaning |
|---------|--------|---------|
| Grey dot | idle | No active session |
| Green dot | ready | Waiting for input (ready to send a new message) |
| Blue spinner | running | Claude is processing |
| Yellow dot | waiting | Waiting for user input (yes/no confirmations, etc.) |
| Blue spinner | generating | Generating response |

The green **"Ready for work"** badge (the agent finished its turn and is waiting for your next instruction) appears on the sidebar row
and in the PC header. Both are **per worktree**: one badge when any one session of the worktree is waiting for an instruction
(Issue #4346). In the header it sits right after the pill of the session on screen, but it is not that session's state: shown next to
"Codex: Idle" with a split maximized, it means another session (Claude, say) is waiting.

> **Details**: See [Status Indicator Details](../../features/sidebar-status-indicator.md) for how status detection works.

---

## Markdown Log Viewer

View Claude's detailed output in Markdown format.

### Mobile

1. Tap the **"Logs"** tab in the tab bar at the bottom
2. Tap a log file from the list
3. View the content rendered in Markdown format

### Desktop

1. Click the **"Info"** button to open the modal
2. Select a log file from the list to view

---

## Notes Feature

Save notes for each worktree.
Useful for recording work details and TODOs.

### Editing Notes

#### Desktop

1. Click the **"Info"** button at the top right
2. Edit in the **"Notes"** section in the modal
3. Content is auto-saved

#### Mobile

1. Tap the **"Info"** tab in the tab bar at the bottom
2. Edit in the **"Notes"** section
3. Content is auto-saved

---

## Agent Settings

Each worktree has its own list of CLI agent sessions (instances).
The same agent can appear more than once under different names (e.g. "Claude" and "Claude review").

### Adding One (PC)

1. Select a worktree
2. Click the **[+]** right after [Sessions N ▾] at the right end of the header
   ("Add session…" in the [Sessions N ▾] list opens the same form)
3. Choose the agent (installed ones), a name (optional) and **where to open it** (a new split / replace the current split / add only), then click **[Add]**
4. Adding does not start a session: it starts when you send the first message from that split

Rename, reorder and delete in the **"Agent"** tool right after the header's identity group.

### Adding and Managing (Mobile)

1. Tap the **"CMATE"** tab
2. Tap the **"Agent"** sub-tab
3. Add with **"Add instance"** below the list; rename, reorder and delete on each row
4. Settings are saved automatically

### Available Agents

| Agent | Description |
|-------|-------------|
| **Claude** | Claude Code CLI |
| **Codex** | OpenAI Codex CLI |
| **Gemini** | Google Gemini CLI |
| **Vibe-Local** | Ollama local LLM |
| **OpenCode** | OpenCode CLI |
| **OpenCode V2** | OpenCode 2.0 (`opencode2`, [OpenCode V2 guide](./opencode-v2.md)) |
| **Copilot** | GitHub Copilot CLI |
| **Antigravity** | Antigravity CLI (`agy`) |
| **Command Code** | Command Code CLI (`commandcode`, Issue #2250) |

- A branch holds **1 to 10** of them (the last one cannot be deleted)
- **Choosing Antigravity shows a usage notice** (Issue #4438: the PC "+" form, and "Add instance" on PC and mobile). Section 6 of the [Google Antigravity Additional Terms of Service](https://antigravity.google/terms) and the [official FAQ](https://antigravity.google/docs/faq) restrict using it through third-party software or agents on consumer plans (a caution from the terms as of 2026-11-16). The notice is guidance and does not stop the add. After **Close**, that browser does not show it again (it is remembered per browser, and shown again when that cannot be read). The CLI's notice has a different unit: once per CLI environment, shown again when the terms' check date changes, on stderr only. The CLI records it in `antigravity-notice.json` under `~/.commandmate` for a global install, or in the CLI package's root for a local run (from a checkout of the repository); the place is not decided by the working directory (cwd). The API-key / Gemini Enterprise declaration is the server's environment variable `CM_ANTIGRAVITY_USAGE` and cannot be changed from the screen (the server needs a restart after it changes). See the [README](../../../README.md#before-you-use-antigravity-agy). An AI asks agy only through the CLI's `ask --headless` ([Headless ask](./cli-operations-guide.md#headless-ask---headless-issue-4698) in the CLI operations guide)
- **Auto Yes behaves differently per agent.** Command Code only has
  the screen-based route (the dialog is drawn once, then answered automatically). Gemini / Vibe-Local are not
  supported: Auto Yes answers none of their confirmations. See
  [Approval Routes Differ by Agent](#approval-routes-differ-by-agent)
- These sessions all appear in the [Sessions N ▾] list at the right end of the header (N counts them all. The session on screen comes first, marked "Showing", and also follows "repository › branch ›" on the left of the header)

### Roles

A role is the instructions given to a session when it starts. Create a name and a body, such as "Reviewer", then use it as a per-tool default or on one session. Roles apply to Claude, Codex, Command Code, OpenCode, OpenCode V2, Copilot and Antigravity (not Gemini or Vibe-Local). On Antigravity, a role writes its definition under `~/.gemini/config/agents/` and starts with it, and no body is sent from CommandMate until the role is seen on agy's screen. When it cannot be confirmed, or there is no record of it (including after a server restart), the send says the role could not be confirmed and nothing was sent. The process is left running, so stop it and start it again. Auto-Yes answers are not a body and are not held.

- **Create, edit, delete, and the system defaults**: under General in the gear's settings dialog on PC, and `/more` on a phone. Deleting a role in use lists where it is used, and goes ahead only if you choose "Remove the settings and delete". Deleting a role does not remove the definition generated for Antigravity (`~/.gemini/config/agents/cm-role-…/`); it is not removed automatically. To remove it by hand, first stop the instances and Schedule runs that use the role, and delete only a definition you can identify as your server's by its name (namespace and role id); leave anything you cannot identify. The steps are under `roles rm` in the [CLI operations guide](./cli-operations-guide.md)
- **Repository defaults**: **Roles** on each row of the Repositories screen, per tool: use the system default, none, or a role. Excluding a repository from scans keeps them, and they apply again when it is scanned again
- **When adding**: choose "Default (role name)", none, or another role in the add form. The line below says where the default comes from, such as `Inherited: Reviewer [system]` or `Inherited: None [set on the repository]`
- **Existing sessions**: open **Session roles** under Agents (the same on a phone). A session with no roster row yet can be changed too
- **When it cannot be determined**: if the roots of one git repository hold different settings, for example, the reason is shown, and starts are refused until they agree or the session names a role
- **Filtering `/sessions` by role**: under **Filter**, choose roles (several are fine), "No role" or "Cannot tell", and only branches with at least one session of those roles stay. A tile's switch offers only the matching sessions, and a list row names the matching sessions' roles in small text. Opening a row shows the first matching session (PC and phone). Choosing nothing filters nothing. When roles cannot be read, the role condition is not used and the screen says so
- **The `/sessions` default filter**: **Make this the default** under **Filter** saves the current condition (branch name and roles) on the server, so a condition saved on PC also applies on a phone. Opening `/sessions` applies the default; changes made there are not saved (go to another screen and back, and the default is back). While the condition differs from the default, the **Filter** button carries a mark. **Back to default** puts it back, and **Clear** only empties the condition without saving. If the default names a deleted role, that role is left out and "The default included deleted roles" is shown (it does not fall back to showing everything). When every chosen role was deleted and nothing else is set, it still filters and shows 0 sessions (no mark; **Clear** removes it and the mark appears). When roles cannot be read, saved roles are not treated as deleted

**Changing a setting does not reach a running session.** The split header (on a phone, Session roles) keeps the start and the next apart, such as `At start: Reviewer / Next: PM / Pending`. When it cannot be confirmed, after a server restart for example, it reads `At start: Unknown`. **Restart** ends that session, and the next message starts a new one with the current settings.

OpenCode's persona (build, plan, …) is not a role. A persona is the agent you switch inside OpenCode; a role is instructions CommandMate gives at startup. On OpenCode V2 a role replaces the agent's default instructions.

So that nothing is overwritten from an older roster when several screens or the CLI change it at once, the screen's saves always carry the roster's revision (`expectedRosterRevision` on `PATCH /api/worktrees/:id`; a mismatch is a 409). The screen then reads the latest roster and saves again. When the current roster cannot be read, it does not save and says why. When a save went through but the latest state could not be read back, it says so, apart from a failure, and asks for a page reload.

### Ollama Model Selection (Vibe-Local)

When Vibe-Local is selected, you can specify which Ollama model to use.

1. Choose a model from the **"Ollama Model"** selector in the Agent settings
2. If Ollama is not running, "Ollama is not running" is displayed

> **Note**: The selected model is also used for scheduled executions (CMATE.md).

---

## Switching the Output Surface (Terminal / Chat)

A session's screen is split into an **output surface** (where you watch what the agent is
doing) and an **input surface** (the composer and the answer buttons). Only the **output
surface** switches — the input surface stays exactly the same in either mode
(Issue #2193 / #2194).

| Mode | What you see | When it helps |
|------|--------------|---------------|
| **Terminal** | The tmux screen as it is drawn (TUI borders, cursor and pagers included) | Working a dialog, TUI-specific screens, reading output in detail |
| **Chat** | A flat column of bubbles (one message per row; your messages as bubbles on the right, the agent's replies in full across the row) | Following what was exchanged, watching progress from a phone |

### How to switch

| Screen | Action |
|--------|--------|
| **Desktop** | Click the **Terminal / Chat toggle** in each split's header (with a single split it is in the second-row action bar) |
| **Mobile** | Tap the **round toggle** floating over the top-right corner of the output area |
| **Keyboard** | **`Cmd/Ctrl + Shift + M`** (press `?` for the shortcut list) |

`Cmd/Ctrl + Shift + M` acts on the **split that holds focus**. With focus outside every
split, the first split switches — except while you are typing in a field elsewhere on the
page, where the chord is left alone.

A switch is remembered **per split on desktop, and per tab on the phone**. Which surface a
session *opens* in is set in
[The Default Output Surface](#the-default-output-surface-terminal--chat).

You can also deep-link a surface with **`?view=terminal`** / **`?view=chat`** (for example
`/worktrees/<id>?pane=terminal&view=chat`). It is independent of `?pane=`, and the value is
written back to that surface's stored preference, so a shared `?view=chat` link does not
quietly revert on the next visit.

### What the chat surface shows

The chat surface is **its own column of bubbles, separate from the History column**
(Issue #2232). One message is one row: **your messages are bubbles on the right**, and
**the agent's replies take the full width of the row** and are shown **in full**. There is
no 100-character clamp and no "show more" here — that is the History column's shape.

- **A generating indicator** — "Responding…" / "Thinking…" while the agent is working
- **The reply as it is written** — on agents that support it, the in-progress answer streams
  **in place at the end of the column** (Issue #2199 / #2233). When it is too long and the
  head had to be dropped, it says "Showing the latest part only"
- **In-flight becomes settled without moving** — when the reply is finished, the body stays
  in the **same place, in the same type**; the only thing that changes is the spinner going
  away (Issue #2233). Until the settled row reaches the transcript, the body is held with
  "Not saved to the conversation yet" beside it, so it never blinks out (Issue #2248)
- **Chips for tool calls, reasoning and approvals** — tool calls, the reasoning section and
  approval dialogs are taken out of the reply body and become **one-line chips that are
  folded by default** ("Tool calls · 3", "Tool approvals · 5"). Pressing a chip opens it in
  place (Issue #2245 / #2272 / #2284). The **"Show / Hide tool activity"** toggle at the top
  right of the column folds and unfolds the whole column at once
- **"Jump to latest"** — press it to return to the newest row while you are reading back
  through the transcript; it reads "Jump to latest (still responding)" while a reply is
  being written. At the tail it offers "Jump to the beginning" instead (Issue #2283)
- **The dialog card** — when a dialog or a selection list is up on the TUI side, a card that
  shows the **tail of the terminal screen** as-is with the controls for it underneath
  (Issue #2254). See the next section

> **Note**: the controls that **narrow the transcript** — the display-count select, "Show
> archived" and "User only" — **are not on the chat surface**. They belong to the History
> column; search is the only one of them chat keeps.

### The dialog card — answering a TUI without leaving chat

When something the chat surface **cannot drive** is on screen on the terminal side, this
surface used to raise an "Open terminal" banner and send you to the terminal. **That
behaviour was withdrawn by Issue #2254.** Below the banner there is now a card showing the
**tail of the terminal screen as it is** (12-20 rows; 12 on a phone), with the controls for
that kind of screen directly under it. You answer it without leaving chat.

| Kind of screen | What appears under the card |
|------|--------------------|
| A pager is open | Arrow keys plus PgUp / PgDn / Home / End / q |
| A selection list is open | Arrow keys plus Enter / Esc. Depending on the screen, number keys or "This session only" / "Set as default" are added (see "The buttons a selection list gets" below) |
| A screen nothing could classify | Arrows and Esc (Navigate) plus the digits 1-9, y / n and Enter |
| Waiting, with options nobody could read | The digits 1-9, y / n and Enter |
| Trust confirmation (agy) | The banner reads "Terminal action needed (trust confirmation). The agent will not continue until you answer whether to trust this folder, and Auto-Yes does not answer this screen. Pick with the arrows and press Enter, or answer it in the terminal." You can send the arrows and Enter from here |

**Press the number or y/n while reading the card.** Enter confirms whatever the CLI has
currently highlighted, so on a numbered dialog an Enter meant as "no" can land as an
approval (Issue #1681).

**The buttons a selection list gets** grow with the screen that is open (Issue #2297 / #3305).

- **A numbered list** (Codex's `/model`, for one) — one number key (1-9) per option, so you
  pick by number instead of stepping there with the arrows. They are left out on a list
  where a typed digit goes into a search box, and on a screen where pressing a number
  commits on the spot (Claude's `/model`)
- **Claude's `/model`** — the confirm button becomes two: **"This session only"** and
  **"Set as default"**. "Set as default" (Enter) rewrites the default model for every session
  you start from now on (`~/.claude/settings.json`). To change only the session in front of
  you, press "This session only" (`s`). A note saying the same thing appears under the
  buttons

**The terminal surface gets the same buttons.** The navigation buttons above the composer on
desktop, the ones docked above the composer on a phone, and the ones under the terminal of a
`/sessions` tile show the same number keys and the same "This session only" / "Set as
default". On the terminal surface the unlabelled Enter
(↵) is not drawn while "Set as default" is — two buttons for one key are not put side by
side. On a phone the docked buttons stay the same while a tab other than Terminal (History,
Files, Tools, Info) is open. Number keys are counted on the dialog the card shows, so a
numbered reply above a dialog with no numbers does not turn into number keys. For opencode,
while a selection list is open on the chat surface, the model keys appear only on the card:
the opencode quick-key strip under the composer is hidden until the list closes (the
terminal surface keeps it).

The "Open terminal" button **remains, as a secondary way out**. The card shows only the last
few rows, so switch to the terminal surface from here when you need scrollback or search.

While the card is up, **no control is duplicated**. The navigation buttons / Navigate pad
above the composer on desktop, and the navigation buttons docked above the composer on a
phone, defer to the card's copies while the chat surface is showing (while the terminal
surface is showing they are drawn above the composer, with the same buttons as the card).

**An ordinary yes/no or numbered prompt raises neither a card nor a banner.** The answer
panel on the input surface works as it is — the answer UI lives on the input surface rather
than the output one, so you can reply without leaving chat. Drawing a card there would put
two answer UIs on one dialog, so that one case is deliberately left alone.

---

## The Default Output Surface (Terminal / Chat)

A session's **output** half switches between the terminal (the tmux screen as it is drawn)
and chat (the conversation transcript) from the header toggle (Issue #2193). A switch is
remembered per split and per phone tab, but that is "how you last left it", not "what it
opens as". If you want to **always start in chat**, pick `Terminal` or `Chat` under
**More screen → Settings → "Default output surface"** (Issue #2201). The setting is stored
server-wide, and it applies **only to surfaces you have not switched yet**: a split or phone
tab you already toggled by hand keeps the mode you left it in, and saving the setting never
pulls it back.

Each browser picks the value up in the background the first time it opens any session
surface, and what that request buys is the **next** surface opened — including, after a
reload, the first one. Opening the More screen seeds it immediately on that device. A
browser that has never reached the server starts on `Terminal`.

---

## Temporarily Maximizing One Split (Desktop)

Two or three splits side by side means each one is narrow. When you only need the room
while reading a long dialog or a diff, you can **blow one split up to the full width and
put it back with the same gesture** (Issue #2261).

| Action | Where |
|--------|-------|
| **Maximize / restore** | The button in the second-row action bar (⤢ / ⤡; acts on the focused split) |
| **Maximize / restore** | Each split's "…" menu |
| **Maximize / restore** | With two or more splits, the button at the right end of each split's header (⤢ / ⤡) |
| **Maximize / restore** | `Cmd/Ctrl + Shift + Enter` |

`Cmd/Ctrl + Shift + Enter` follows the same rule as `Cmd/Ctrl + Shift + M` (the output
surface switch): it acts on the **split that holds focus**. With focus outside every split,
the first split answers — except while you are typing in a field outside the splits.

The hidden splits **keep their sessions and keep polling** while they are off screen, so
restoring shows the output that arrived in the meantime. While a split is maximized, the
label "Split 2 maximized" appears next to the action bar's layout icons (1 / 2 / 3 / 4),
which stay visible.

Because it is **temporary**, the layout comes back on its own when you:

- add or remove a split,
- press the equalize-widths button in the action bar,
- switch to another worktree, or
- reload the page (the maximized state is not persisted; the width ratios you dragged are,
  so restoring returns the exact proportions you had).

The file panel on the right is not part of this. Hide it with **[Open Files]** in the
action bar instead.

---

## Execution Contract and Verification

The **execution contract** handed to an agent with `commandmate send --contract`, and the
**gate verdicts** `commandmate verify` produced from it, are readable on screen — no CLI
stdout required (Issue #1816).

### The Verification chip (the second-row status chip)

The second row of the worktree screen (the action bar) carries the Verification chip (a status
chip) with the task title, its `TaskStatus`, and the `RESULT` of the most recent verification run.

- A worktree with no task row **still shows the chip**, with "Verification" in place of the title
  and "Not verified" in place of the RESULT (Issue #2064)
- The chip's ⓘ button shows the **reason** behind the verdict, on a touch device too
- Hovering the chip (or reading it with a screen reader) gives the **reason** behind the
  verdict, down to the ids of the gates that did not pass
- Clicking the chip opens the **Verification** pane (pressing it again while the pane is open closes it)

### The Verification pane

| Screen  | How to open |
|---------|-------------|
| Desktop | Press the Verification chip (the chip with the shield icon) on the second row. The pane opens from the right by default, over the body (the pane title's "Move to left" puts it on the left) |
| Mobile  | **Tools** tab in the bottom bar → **Verification** sub-tab |

The pane has three sections, top to bottom.

1. **Execution contract** — title, the start of `goal`, `scope.allow`, `verify.gates`,
   `autoYes.mode`, and the contract file path. With no contract, it says how to create one
   (`commandmate send --contract`, or the `cmate-task-contract` Skill)
2. **Verification runs** — newest first (start time, `RESULT`, run id, trigger), plus the
   **Re-verify** button. Selecting a run switches the third section to it
3. **Gates** — the selected run's gate table: gate id, `PASS` / `FAIL` / `TIMEOUT` / `SKIP`,
   exit code, duration, and the last 40 log lines. Gates that did not pass open with their
   log already expanded

### The Re-verify button

It calls `POST /api/worktrees/:id/verify` and re-reads the list as soon as the route answers
202 with a run id. Gates are whole suites and builds, so the request returns **before** any
verdict exists; progress then arrives on the worktree detail screen's existing poll. When a
run is already going, the pane says so and names it.

> **This surface is read-only.** There is no contract editor. Edit
> `.commandmate/tasks/<name>.yaml` directly and re-send with `commandmate send --contract` —
> scope is judged against the **snapshot taken at send time**, so editing the YAML alone
> changes no verdict.

---

## Mobile Access

How to access CommandMate from your smartphone.

There are two routes. **Try `commandmate remote` first.** Use
[Method 2: connect directly on the same LAN](#method-2-connect-directly-on-the-same-lan-without-cloudflared)
only if you would rather not install a provider tool, or you want to stay inside the LAN.

| | Method 1: `commandmate remote` | Method 2: direct on the same LAN |
|---|---|---|
| **Authentication** | Yes (only the paired phone) | **None** |
| **Encryption** | Yes (HTTPS on the outside) | **None** (plain HTTP) |
| **Reach** | Also from away (over the internet or your tailnet) | Only inside the same Wi-Fi |
| **Requires** | `tailscale` or `cloudflared` | Nothing |
| **Using the PC at the same time** | No login needed with `--auth remote-only` (below) | Works as it is |
| **Server bind** | Stays `127.0.0.1` | `0.0.0.0` (every interface) |

### Method 1 (recommended): `commandmate remote` with QR pairing

`commandmate remote` **starts the server, publishes it, and pairs your phone** in one
command. A QR code is printed in the terminal; point your phone's camera at it.

```bash
commandmate remote
```

It does four things:

1. Detects the providers (the ways out) and picks one
2. **Asks you before creating a public tunnel** (see "Approval before publishing" below)
3. Starts a CommandMate server with authentication enabled
4. Prints a QR code for `https://<published URL>/login#code=<code>`, carrying a one-time
   pairing code

Scanning that QR code on the phone completes the sign-in. **The pairing code is single-use
and expires after 10 minutes by default.** That is the only time the code is shown —
`commandmate remote status` shows the URL but never shows the code again.

#### Approval before publishing

`commandmate remote` can publish through either of two providers:

| Provider | `--provider` | What it publishes to |
|---|---|---|
| Tailscale Serve | `tailscale` | Your own tailnet — not the public internet. Tried first |
| Cloudflare Quick Tunnel | `cloudflare` | A temporary **public internet** address, `https://<random>.trycloudflare.com` |

Because the Cloudflare route puts this machine on the public internet, `commandmate remote`
prints a warning and asks y/n before creating that tunnel. In a non-interactive environment
(a script, CI) **there is no way to ask, so it refuses by default** and stops with
`CONFIG_ERROR` (exit 2). Pass `--yes` only when you mean to publish.

```bash
commandmate remote --yes    # skip the confirmation and create the public tunnel
```

> **If no provider is ready, `remote` stops with `DEPENDENCY_ERROR` (exit 1).**
> It never switches to a public tunnel on its own because Tailscale was unavailable.

> **Fixed — the Cloudflare route used to die together with the command
> ([#2146](https://github.com/Kewton/CommandMate/issues/2146), now closed).** As measured on
> 2026-08-29, `cloudflared` exited the moment `commandmate remote` returned and the URL it
> had just printed started answering HTTP 530 within seconds, leaving no time to scan the QR
> code (defect **D-1**). The cause was the shape of the spawn: the child's stderr stayed on a
> pipe that closed with the parent.
> [**#2148**](https://github.com/Kewton/CommandMate/pull/2148) **points fd 2 at a file
> (`~/.commandmate/cloudflared.log`) instead of a pipe, together with `detached: true` and
> `unref()`**, and [#2149](https://github.com/Kewton/CommandMate/pull/2149) re-ran the check
> against the real `cloudflared` 2025.4.0: the published URL answered **non-530 at t+22.6 /
> +56.7 / +60.3 seconds after `up` returned**, and went **530 within 2.3 seconds of
> `remote stop`** — alive while published, revoked on teardown. Both measurements are in
> [`docs/qa/1937-remote-uat-record.md`](../../qa/1937-remote-uat-record.md) (D-1 in §3.6, its
> resolution in §6).

#### Using the PC at the same time (`--auth remote-only`)

Under the default `--auth all`, a remote session **also asks the browser on this machine to
log in** — and because the plaintext token is deleted the instant pairing succeeds, there is
no way to log in from the PC. The CLI on this machine (`commandmate ls` / `send` / `wait` /
`capture`) stops for the same reason. Pass `--auth remote-only` when you want the phone and
the PC at once.

```bash
commandmate remote --auth remote-only
```

| Value | Through the provider (your phone) | Local on this PC (`http://localhost:<port>`) |
|-------|----------------------------------|----------------------------------------------|
| `all` (default) | Authenticated | Authenticated |
| `remote-only` | Authenticated | **Not authenticated** |

In this mode the server opens **a second listener on a separate `127.0.0.1` port** alongside
the existing one, and the provider is pointed at that one alone. Authentication is decided by
which listener a request arrived on, so forging a source IP or a `Host` header cannot make
the provider route unauthenticated (a tunnel's upstream is `127.0.0.1` too, which is exactly
why the source address cannot tell the two apart).

- The provider route stays authenticated (before pairing: 307 for screens, 401 for the API, 401 for WebSocket)
- **IP restriction (`CM_ALLOWED_IPS`) is not exempt**
- A non-loopback `CM_BIND` (`0.0.0.0` and friends) is refused with exit 2

> **The trade-off.** Under `remote-only`, any process on this PC — including the agents
> CommandMate runs in tmux — can reach the API without a token. That is the same exposure as
> ordinary local use without `remote`, and weaker than `all`, so `all` remains the default.

#### Checking the state, and packing up

```bash
commandmate remote status   # provider, URL, expiry, pairing state
commandmate remote stop     # close the outward door
```

`remote stop` reverts **only the settings CommandMate itself created**. When the state file
cannot be read it does not guess which provider to tear down — it says it does not know
what to clean up and exits successfully.

**When the session expires, only the outward door closes; the server is not stopped.**
Stopping it would take your local use of the machine down with it.

`commandmate stop` also closes a session left open, before it stops the server (Issue #5021).
While a session left open points at the same port and cannot be closed, `commandmate start`
without authentication is refused. For what to do next, see the
[CLI Operations Guide](./cli-operations-guide.md#commandmate-remote).

> **With Tailscale, always pack up with `commandmate remote stop`.** After a successful
> `tailscale serve`, Tailscale itself suggests disabling the proxy by re-running `serve`
> with only the port and the word "off" and no path. That form removes **every** handler on
> that port, including mappings you set up yourself, silently and with exit status 0.

#### Main options

| Option | Default | Description |
|--------|---------|-------------|
| `--provider <tailscale\|cloudflare>` | Auto | Force a provider |
| `--expires <duration>` | `8h` | Remote session TTL (`1h`-`30d`) |
| `--pairing-expires <duration>` | `10m` | Pairing code TTL (`1m`-`24h`) |
| `-p, --port <number>` | Auto | Port of the server to expose |
| `--yes` | — | Approve a public tunnel (required when non-interactive) |
| `--auth <all\|remote-only>` | `all` | How far authentication reaches (see "Using the PC at the same time" above) |
| `--json` | — | JSON output |

Exit codes: `0` success / `1` DEPENDENCY_ERROR / `2` CONFIG_ERROR / `3` START_FAILED /
`4` STOP_FAILED / `99` UNEXPECTED_ERROR.
For the CLI in full, see the [CLI Operations Guide](./cli-operations-guide.md#commandmate-remote).

#### Worth knowing

- **`CM_BIND` does not change.** `remote` never writes it and the server stays bound to
  `127.0.0.1`; it is **read** only under `--auth remote-only`, to decide whether that mode is
  allowed at all. All `remote` adds is one door out.
- **Auto-Yes stays off by default.** `remote` has no flag that enables Auto-Yes.
- **No plaintext long-lived token is stored anywhere.** The server is handed only
  `CM_AUTH_TOKEN_HASH`, `CM_AUTH_EXPIRE`, `CM_REMOTE_PAIRING_FILE` and `CM_AUTH_SCOPE` —
  five with `CM_REMOTE_INGRESS_PORT` under `--auth remote-only` — and none of them is a
  secret (`CM_REMOTE_PAIRING_FILE` is a file path). The pairing handoff file
  `~/.commandmate/remote-pairing.json` is mode 0600 and is **deleted the instant pairing
  succeeds**.
- **The login cookie carries no `Secure` attribute over a tunnel, and that is correct.**
  Setting `Secure` would make the browser refuse the cookie during local use over
  `http://127.0.0.1:3000`, breaking access from the PC. The outside of the tunnel is HTTPS,
  so the eavesdropping risk on the wire is already addressed. See the
  [Security Guide](../security-guide.md) for details.

#### OS support status

Measured as of 2026-08-29. **Read "measured" and "unverified" as the different things they
are.** The procedure and raw logs are under `dev-reports/issue/1937/u8-os-matrix.md`, and
the live acceptance run is in
[`docs/qa/1937-remote-uat-record.md`](../../qa/1937-remote-uat-record.md).

| OS | Provider detection | Approval flow | Reaching the published tunnel | Notes |
|----|--------------------|---------------|-------------------------------|-------|
| **macOS** (Darwin arm64) | ✅ Measured<br>`ready` once the provider tool is installed | ✅ Measured<br>non-interactive stops with exit 2 | ✅ Measured<br>Tailscale Serve passed; Cloudflare Quick Tunnel failed at first (**D-1**) and has passed since [#2148](https://github.com/Kewton/CommandMate/pull/2148), re-confirmed against the real `cloudflared` in [#2149](https://github.com/Kewton/CommandMate/pull/2149) | cloudflared 2025.4.0, Tailscale 1.102.3 |
| **Linux** (Debian 12 / aarch64) | ✅ Measured<br>`DEPENDENCY_ERROR` (exit 1) before install, `ready` after | ✅ Measured<br>identical to macOS | ⏭️ Not attempted | ⚠️ **Measured in a docker container, whose network setup can differ from bare-metal Linux** |
| **WSL2** | ❌ **Unverified** | ❌ **Unverified** | ❌ **Unverified** | **No test environment was available.** WSL2 varies widely in how `localhost` is forwarded, so **whether the tunnel's `127.0.0.1` upstream points inside WSL2 or at the Windows side is configuration-dependent** |

- ✅ **Measured** / ⏭️ **Not attempted** (deliberately skipped, to avoid creating a new
  public tunnel) / ❌ **Unverified** (no environment to test in)
- The "measured" entries in the detection and approval columns are the part that can be
  checked **without creating a public tunnel** (provider detection, the approval gate,
  `status` and `stop`).
- **End-to-end use from a real phone (scanning the QR code, pairing, the PWA, push
  notifications) is still outstanding on every OS.** The acceptance run covered the server
  side only, and the phone pass is tracked in
  [#2152](https://github.com/Kewton/CommandMate/issues/2152).

### Method 2: Connect directly on the same LAN (without `cloudflared`)

Use this if you would rather not install a provider tool, or you want nothing to leave the
LAN at all.

> ⚠️ **This method opens the server to the LAN with no authentication.**
> `CM_BIND=0.0.0.0` makes CommandMate listen on every network interface of your PC.
> **Anyone** on the same Wi-Fi who opens `http://<your PC's IP address>:3000` in a browser
> can operate your repositories, terminals and agents **without being asked to authenticate**.
> Do not use it on shared Wi-Fi (a cafe, a coworking space, a corporate guest network).
> If you need authentication and encryption, use
> [Method 1](#method-1-recommended-commandmate-remote-with-qr-pairing).

1. Connect your PC and smartphone to the same Wi-Fi
2. Edit the `.env` file:
   ```
   CM_BIND=0.0.0.0
   ```
3. Restart the server
4. Open `http://<your PC's IP address>:3000` in your smartphone's browser

When you are done, set `CM_BIND` back to `127.0.0.1` (the default) and restart the server.

#### Finding Your PC's IP Address

```bash
# macOS
ifconfig | grep "inet " | grep -v 127.0.0.1

# Linux
ip addr | grep "inet " | grep -v 127.0.0.1
```

#### Exposing to an external network

If you publish the server yourself rather than through `commandmate remote`, always pair it
with authentication at a reverse proxy. See the [Security Guide](../security-guide.md) and
the [Deployment Guide](../../DEPLOYMENT.md) for details.

### Mobile UI

On mobile, a tab bar is displayed at the bottom:

| Tab | Content |
|-----|---------|
| **Terminal** | Real-time output + message input |
| **History** | Chat history |
| **Files** | File tree view |
| **CMATE** | Notes + execution logs |
| **Info** | Worktree information |

![Mobile view](../../images/screenshot-mobile.png)
*Mobile: Homepage*

### Installing as an app (PWA)

CommandMate is a Progressive Web App. On a mobile browser, use **Add to Home Screen** to launch it
full-screen (standalone), which is ideal for monitoring agents on the go. A Service Worker precaches
static assets and shows an offline fallback screen; API responses, the login page, and WebSocket
traffic are never cached.

> **HTTPS is required for installation.** Browsers only register a Service Worker (and offer
> install) on `https://` or `http://127.0.0.1`. When accessing a self-hosted instance over plain HTTP
> on the LAN (e.g. `http://192.168.x.x:3000`), install and offline support are disabled by the
> browser — use `commandmate remote`, a tunnel or an HTTPS reverse proxy to enable them. The app
> itself remains fully usable without the PWA layer.

Once installed, the app can also receive push notifications while it is closed — see
[Phone Notifications (Web Push)](#phone-notifications-web-push).

---

## Phone Notifications (Web Push)

CommandMate can push a notification to your phone **while the app is closed** — when an
agent is waiting for you, when a verification gate fails, or when a session could not
start.

**No notification is sent until you finish every step in this section.** A fresh install
has no VAPID keys, and without them the whole push feature is off.

### 0. Prerequisites (check these first)

| Prerequisite | Why | How to check |
|---|---|---|
| **You reach the app over HTTPS** | Service Worker and PushManager require a secure context. `127.0.0.1` is exempt, but **your phone is not** — it is a different host. The subscribe button does not work over `http://<your PC's IP>:3000` on the same LAN | The address bar on the phone says `https://` |
| **iOS / iPadOS: add to Home Screen** | Web Push is unavailable in a Safari tab. You can only subscribe from an **installed** app, launched from the Home Screen icon | If you see "add this app to your Home Screen" instead of the subscribe button, this is why |
| **Android Chrome works in a normal tab** | No Home Screen install needed | — |

Three ways to get HTTPS:

- **`commandmate remote`** (simplest; recommended): the provider terminates TLS, so the
  phone reaches the app over HTTPS and the secure-context requirement is met as-is. See
  [Mobile Access](#method-1-recommended-commandmate-remote-with-qr-pairing)
- **A tunnel you set up yourself** (also works away from home): Cloudflare Tunnel and
  friends — see the [Deployment Guide](../../DEPLOYMENT.md)
- **A self-signed certificate** (same LAN only):
  ```bash
  brew install mkcert && mkcert -install && mkcert <your PC's IP address>
  commandmate start --cert ./<cert>.pem --key ./<key>.pem
  ```

### 1. Generate the VAPID keys

`commandmate init` generates the key pair and writes it into `.env`.
**You never have to type a `node -e "require('web-push')..."` one-liner.**

```bash
commandmate init
```

If `.env` already exists, `--force` rewrites it — and **an existing key pair is carried
across**. The public key is baked into the `PushSubscription` every subscribed browser
holds, so replacing the pair would silently cut off every device that had subscribed.

```bash
commandmate init --force
```

### 2. Check the three variables in `.env`

```bash
CM_VAPID_PUBLIC_KEY=<base64url, 65 bytes>
CM_VAPID_PRIVATE_KEY=<base64url, 32 bytes>
CM_VAPID_SUBJECT=https://github.com/Kewton/CommandMate
```

`CM_VAPID_SUBJECT` is the VAPID `sub` claim: who to contact about pushes from this server.
RFC 8292 allows both a `mailto:` address and an `https:` URL.

> **Important (only Apple checks this)**: **APNs validates `sub`.** A host that cannot
> resolve — `localhost`, a bare hostname with no dot, a reserved TLD such as `.local` — is
> answered with **403, and iPhone/iPad receive nothing.** Google (FCM) is permissive here,
> so **testing on Android alone cannot see the problem.** If you want your own address,
> use a **real domain**: `mailto:you@your-domain.example.org`.

**`CM_VAPID_PRIVATE_KEY` is a secret.** `.env` is git-ignored via
[`.gitignore`](../../../.gitignore), but **a copy of it is not.** Never paste it into a
commit or a chat.

### 3. Restart the server

```bash
commandmate stop && commandmate start
```

### 4. Verify the server side

```bash
curl -s http://127.0.0.1:3000/api/push/vapid
```

```json
{"configured":true,"publicKey":"BN..."}
```

If it says `"configured": false`, the keys were not read. The startup log and
`commandmate status` both name the reason in one line:

```bash
commandmate status
```

```
Push notifications are disabled: no VAPID keys are configured.
  Set CM_VAPID_PUBLIC_KEY and CM_VAPID_PRIVATE_KEY to enable them.
```

**A correctly configured server prints nothing here** — silence is the healthy state. A
`CM_VAPID_SUBJECT` that APNs will reject produces a line in the same two places.

### 5. Subscribe on the device

1. Open the **HTTPS URL** in the phone's browser
2. **iOS / iPadOS only**: Share menu -> "Add to Home Screen" -> **launch from that icon**
3. **More screen** (tab bar on mobile, sidebar on desktop) -> **Notifications**
4. Press **"Enable notifications"**
5. Answer "Allow" in the browser's permission dialog

> **The site does not appear in the OS notification list until you press that button.**
> Looking at iOS Settings -> Notifications, or Android's Apps & notifications, **before
> subscribing shows nothing** — it is easy to conclude "I already allowed it" from that.

> **Android note**: once you choose "Block", the permission dialog never appears again.
> Re-allow it from the browser's site settings.

After subscribing, the **Notifications** section of the More screen shows two switches:

| Switch | Covers | Default |
|---|---|---|
| When you need to act | Prompt waiting, failed verification gate, upstream API fault, session that could not start | On |
| Also tell me about completions | Ordinary completions that need nothing from you | **Off** |

### 6. When nothing arrives

The **Notifications** section shows a card saying this device is not receiving.

| Card | Meaning | What to do |
|---|---|---|
| **This device is not receiving notifications** | The push service is rejecting sends (HTTP 403 and similar). **Your subscription was not deleted** | On a 403, suspect `CM_VAPID_SUBJECT` first (see the Important note above) |
| **This device was dropped by the push service** | 404 / 410. The browser's subscription expired, so the server stopped sending to it | Press "Enable notifications" again to re-subscribe |

Server-side, with `CM_LOG_LEVEL=info`:

```
[WARN] [push/sender] push-send-failed {"statusCode":403,"consecutiveFailures":4}
[INFO] [push/sender] push-fanout-complete {"kind":"prompt","worktreeId":"my-feature","instanceId":"claude-2","delivered":1,"failed":1}
```

If `delivered` stays at 0, either no device is subscribed or every device is failing.

`worktreeId` and `instanceId` say **which worktree and which instance the fan-out was for**
(`instanceId` is omitted when the producer named no instance). With several worktrees running at
once their notifications interleave in the same second, so **filter by `worktreeId` whenever you
count one worktree's pushes**:

```bash
grep -a push-fanout-complete logs/server.log | grep -c '"worktreeId":"my-feature"'
```

---

## Related Documentation

- [CLI Setup Guide](./cli-setup-guide.md) - Installation and initial setup
- [UI/UX Guide](../../UI_UX_GUIDE.md) - UI implementation technical details
- [Status Indicator Details](../../features/sidebar-status-indicator.md) - How status detection works
- [Deployment Guide](../../DEPLOYMENT.md) - Production environment setup
- [Concept](../../concept.md) - CommandMate's vision
