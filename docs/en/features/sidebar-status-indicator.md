[日本語版](../../features/sidebar-status-indicator.md)

# Sidebar Status Indicator

> Real-time status detection feature implemented in Issue #31 "Sidebar UX Improvement"

## Overview

A feature that displays Claude CLI status in real-time for each branch in the sidebar.
It directly parses terminal output to accurately detect Claude's state (waiting for input, processing, waiting for response).

## Status List

| Status | Display | Color | Description |
|--------|---------|-------|-------------|
| `idle` | ● | Gray | Session not started |
| `ready` | ● | Green | Input prompt displayed (ready for new message) |
| `running` | ⟳ | Blue spinner | Claude processing (thinking indicator displayed) |
| `waiting` | ● | Yellow | Waiting for user input (yes/no, choices, etc.) |
| `generating` | ⟳ | Blue spinner | Generating response |

## Aggregated status icon to the left of the branch (Issue #867)

Each branch in the sidebar shows the status of all selected agents **aggregated into a single icon** to the left of the branch name (previously it rendered up to five separate dots).

### Aggregation logic

`aggregateCliStatus(cliStatus)` (`src/types/sidebar.ts`) picks the single most significant status across all agents. The priority order (distinct from the sort-only `STATUS_PRIORITY`) is:

```
waiting > running / generating > ready > idle
```

- If any agent is `waiting`, the icon is `waiting` (yellow dot).
- Otherwise, if any agent is `running` or `generating`, the icon is a spinner (`running` wins).
- Otherwise, if any agent is `ready`, the icon is `ready` (green dot).
- Otherwise, `idle` (gray dot).

### Per-agent breakdown

Aggregation does not lose per-agent detail. The icon's `title` / `aria-label` is set from
`formatCliStatusBreakdown(cliStatus)` (e.g. `Claude: running, Codex: idle`), so the breakdown is
revealed on hover/focus.

> Sorting (`STATUS_PRIORITY`, `waiting` first) operates on the per-branch `status`, so this
> aggregated icon does not change existing sort behavior.

## While tmux is not answering (Issue #5027)

While tmux does not answer in time, the **last confirmed status stays on screen for up to 60 seconds**.
It then carries the time it was confirmed, as in "Checked at 10:21:33" (your device's local time, 24-hour clock).
Where the time is shown, a status without one was either just read, or is what is shown when tmux does not answer and
there is no confirmed status to show (after the 60 seconds, or right after the server starts, for example).

- **Where the time appears**: branch rows and session rows in the sidebar, the header of the worktree screen on a PC,
  the header of the worktree screen on a phone, the Sessions list and tiles, the Review list, the rows of the command
  palette, and the "…" list of the repository tabs.
- **Where it is only in a tooltip or for screen readers**: a split title bar on a PC has it in the agent name's tooltip
  only, however wide the split is. The agent tabs on a phone carry it for screen readers only. A repository tab, and
  the large dot at the left end of the header on a PC, have it in the tooltip and for screen readers.
- **A branch row** shows the oldest time among its running agents. The dot's description gives each agent's own time.
  A row of the command palette, a repository tab and "+N" on the Sessions list show the oldest time too.
- The dot's description also says "tmux is not answering. This is the last confirmed status."
- Where there is little room, the time is shortened or left out rather than cut off.
  - A branch row or a session row in the sidebar: it is just "10:21:33".
  - The header on a PC (under 860px, or under about 968px with the "Large" display size): it is not on the current
    session's pill, but in the pill's tooltip and in the session list.
  - A narrow tile, such as on a phone: it is only in the dot's description.

**When the time disappears**:

- tmux answers. The new status takes its place.
- 60 seconds have passed since the last confirmation. The dot goes back to "not running" only when tmux cannot be asked
  for the list of sessions. When it can, but not whether the agent is running, the status becomes "Unknown", without a
  time. When only the screen cannot be read, it becomes "Running" or "Unknown", without a time.
- The session was stopped, recreated or renamed, its agent was started again, or tmux says that there is no such session.
  The old status is not shown.

**Remaining limits**:

- The lists and an opened terminal can seem to disagree. While tmux is not answering, the terminal keeps the last screen
  that was read. It stays there after the 60 seconds as well, when the lists go back to "not running". The opened terminal
  says in one line that this is not the current screen, and when that terminal's screen was last read, by the browser's
  clock (for example `Checked at 10:21:33 · …`). When it has not been read since it was opened, there is no time and the
  line says that it has not been read yet. The line goes when the screen is read again. It can take about 10 seconds to
  appear, and until then the previous screen shows without it. The tiles on the Sessions screen do not show it. On a
  phone, while the question sheet is open, the same line is shown inside the sheet as well. The time has no date.
- A session that was stopped outside CommandMate, or that ended by itself, keeps its dot for up to 60 seconds after
  the last confirmation while tmux is not answering. With the screen's refresh interval added, that can look like about
  85 seconds.
- What is shown is the status at the last confirmation. If you answer a question meanwhile, it stays "waiting" until
  tmux answers.
- A new wait may not show until tmux answers.
- Right after the server starts nothing has been confirmed yet, so the display is the same as after the 60 seconds.
- An agent that has ended can stay "running" for as long as its screen is cached, even while tmux is answering. That is up
  to 5 seconds; when capturing the screen is slow, that time (up to 5 seconds) is added. On the screen, the refresh
  interval is added to this. What `commandmate wait`, `commandmate send` and stopping go by is read on the spot, so they
  are not late.
- When the clock is set back by a lot, the time shown can be later than the real one.
- The header on a phone shows the oldest time of each tool. With a second agent of the same tool, it can differ from what
  the tab says to a screen reader.
- `commandmate ls` and `commandmate peers` show the time of the confirmation too (the `HELD_SINCE` column and `held since:`;
  `heldSince` in `--json`). In the tables it is in the time zone of the machine that runs the command. "Unknown" is `ready`
  in both tables.
  The reason column of `commandmate ls` has a reason marked `(no evidence)`, such as `default (no evidence)` (`-` with two
  or more agents of the same tool); `commandmate peers` has no such column.
- "+N" on the Sessions list shows only the oldest time among the agents folded into it.
- Right after a notice that an agent is waiting, the earlier time can stay until the next refresh (up to 20 seconds).
- In an environment that is not UTF-8, a running session whose folder name has non-ASCII characters shows as not running.

Sending, key operations and stopping do not go by this display. While tmux cannot be asked who owns the session, they
are refused even if a time is shown.

## Detection Logic

### Thinking Indicator Detection

When Claude is processing, the following patterns appear in the terminal:

```
✻ Philosophising… (ctrl+c to interrupt · thinking)
· Contemplating… (ctrl+c to interrupt)
✽ Wibbling… (ctrl+c to interrupt · thought for 1s)
```

Detection pattern (regex):
```typescript
const CLAUDE_SPINNER_CHARS = [
  '✻', '✽', '⏺', '·', '∴', '✢', '✳', '✶',
  '⦿', '◉', '●', '○', '◌', '◎', '⊙', '⊚',
  '⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏',
];

const CLAUDE_THINKING_PATTERN = new RegExp(
  `[${CLAUDE_SPINNER_CHARS.join('')}]\\s+.+…|to interrupt\\)`,
  'm'
);
```

### Input Prompt Detection

When Claude is ready to accept a new message:

```
❯
```

Or when a recommended command is preset:

```
❯ /work-plan
```

Detection pattern:
```typescript
// Issue #132: Matches both empty prompt lines and prompt lines with recommended commands
const CLAUDE_PROMPT_PATTERN = /^[>❯](\s*$|\s+\S)/m;
```

This pattern matches the following cases:
- Empty prompt: `❯ ` or `> `
- Prompt with recommended command: `❯ /work-plan` or `> npm install`

### Interactive Prompt Detection

When displaying yes/no confirmations or choices:

```
? Do you want to proceed? (y/N)
? Select an option:
  1. Option A
  2. Option B
```

## Detection Priority

1. **Interactive prompt** → `waiting` (yellow)
2. **Thinking indicator** → `running` (spinner)
3. **Input prompt only** → `ready` (green)
4. **Otherwise** → `running` (spinner) - assumed to be processing

## Polling Intervals

| Target | Interval |
|--------|----------|
| Sidebar status update | 2 seconds |
| Worktree detail (active) | 2 seconds |
| Worktree detail (idle) | 5 seconds |

## Implementation Files

### Configuration
- `src/config/status-colors.ts` - Centralized status color management

### Detection Logic
- `src/lib/cli-patterns.ts` - CLI tool-specific pattern definitions
- `src/lib/prompt-detector.ts` - Prompt detection logic

### API
- `src/app/api/worktrees/route.ts` - Worktree list status retrieval
- `src/app/api/worktrees/[id]/route.ts` - Individual worktree status retrieval
- `src/app/api/worktrees/[id]/current-output/route.ts` - Real-time output retrieval

### Frontend
- `src/components/sidebar/BranchStatusIndicator.tsx` - Status indicator component
- `src/types/sidebar.ts` - Status determination logic
- `src/contexts/WorktreeSelectionContext.tsx` - Polling management

## CLI Tool Support

| CLI Tool | Thinking Pattern | Prompt Pattern |
|----------|-----------------|----------------|
| Claude | `✻ Thinking…` | `❯` |

## Notes

- Empty lines are filtered before pattern matching
- The last 15 lines of terminal output (excluding empty lines) are inspected
- ANSI escape codes are stripped before detection
