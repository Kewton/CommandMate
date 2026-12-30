/**
 * Data models for myCodeBranchDesk
 */

import type { AgentInstance, CLIToolType } from '@/lib/cli-tools/types';
// Type-only, and it has to stay that way: `lib/session/structured-prompt`
// imports UNCLASSIFIED_PROMPT_TYPE back from this module, so a value import
// here would close a runtime cycle. `import type` is erased, so there is none.
import type {
  StructuredPromptHistoryRecord,
  StructuredPromptWaitingData,
} from '@/lib/session/structured-prompt';
import type { AutoYesInstanceSummary } from '@/types/auto-yes';
import type { AutoYesStopReason } from '@/config/auto-yes-config';
import type { AutoYesAnswerMode } from '@/types/auto-yes-answer-mode';
import type { PromptReading } from '@/types/prompt-reading';

export type { AgentInstance };

/**
 * Remote ahead/behind counts relative to upstream
 * Issue #779: git status API + GitPane Current Status (Phase 1/5)
 */
export interface AheadBehind {
  /** Commits ahead of upstream */
  ahead: number;
  /** Commits behind upstream */
  behind: number;
}

/**
 * Why ahead/behind could not be computed (Issue #1515, B-1).
 *
 * A CLASSIFICATION CODE ONLY — never raw git stderr (which can carry a
 * credential-bearing remote URL or absolute paths). The API returns this so the
 * UI can say WHY the `↑N ↓N` chip is absent instead of rendering nothing:
 * - `no_upstream`:   the branch has no upstream configured (never pushed)
 * - `upstream_gone`: an upstream IS configured but its remote-tracking ref is
 *                    missing (`[gone]` — e.g. deleted after a merge)
 * - `detached`:      HEAD does not point to a branch
 * - `error`:         timeout / unparsable output / anything unclassified
 */
export type AheadBehindReason = 'no_upstream' | 'upstream_gone' | 'detached' | 'error';

/**
 * Git status information for a worktree
 * Issue #111: Branch visualization feature
 *
 * @remarks
 * New fields should be optional (?) for backward compatibility
 *
 * @future Potential extensions:
 * - stashCount?: number - Number of stashes
 * - lastCommitMessage?: string - Latest commit message
 */
export interface GitStatus {
  /** Current git branch name (e.g., "main", "feature/xxx", "(detached HEAD)", "(unknown)") */
  currentBranch: string;
  /** Branch name at session start (null if not recorded) */
  initialBranch: string | null;
  /** True if currentBranch differs from initialBranch */
  isBranchMismatch: boolean;
  /** Short commit hash (e.g., "abc1234") */
  commitHash: string;
  /**
   * True if there are uncommitted changes. False when the tree is clean OR when
   * `git status` could not be read — check `statusUnknown` before treating
   * false as "clean".
   */
  isDirty: boolean;
  /**
   * True when `git status --porcelain` failed (typically the 1s read timeout
   * under load), so `isDirty` carries no information (Issue #3435).
   * - undefined / false: `isDirty` is authoritative
   * Optional so existing readers and producers keep working unchanged.
   */
  statusUnknown?: boolean;
  /**
   * Remote difference (Issue #779).
   * - undefined: not computed (getGitStatus path / GET /api/worktrees/[id] payload)
   * - null: computed but no upstream / detached HEAD / error
   * - AheadBehind: successfully computed
   *
   * NOTE (Issue #1515): these counts compare HEAD against the LOCAL
   * remote-tracking ref, i.e. the last `git fetch` snapshot — not the live
   * remote. `lastFetchAt` tells the reader how old that snapshot is.
   */
  aheadBehind?: AheadBehind | null;
  /**
   * Why `aheadBehind` is null (Issue #1515, B-1). Non-null ONLY when
   * `aheadBehind` is null; a classification code, never raw git stderr.
   * - undefined: not computed (paths that do not compute aheadBehind at all)
   */
  aheadBehindReason?: AheadBehindReason | null;
  /**
   * When this worktree last fetched from a remote (Issue #1515, A-3), as epoch
   * milliseconds — the mtime of `FETCH_HEAD`. null means "never fetched" (no
   * FETCH_HEAD yet), undefined means "not computed".
   */
  lastFetchAt?: number | null;
}

/**
 * The waiting taxonomy published per agent instance (Issue #1786).
 *
 * Client mirror of `CliToolSessionStatus`'s waiting fields in
 * `lib/session/worktree-status-helper.ts`. Every field is optional here and
 * required there, deliberately: the server always fills them, but a payload from
 * an older server — and every fixture written before this Issue — has none of
 * them, and a consumer must go on compiling and rendering exactly as it did.
 * Read them null-safely; there is no UI change in #1786 itself.
 */
export interface SessionWaitingDetail {
  /**
   * What kind of wait: `prompt` is answerable from the app, `menu` needs the
   * terminal (selection list / pager), `unclassified` is a wait only the agent's
   * structured events reported. null / absent when not waiting.
   */
  waitingKind?: 'prompt' | 'menu' | 'unclassified' | null;
  /** Epoch ms the current wait began; stable for its whole duration. */
  waitingSince?: number | null;
  /** The agent said it is waiting for its next instruction (`idle_prompt`). */
  awaitingInstruction?: boolean;
}

/**
 * What the frame SAID, and how strongly (Issue #1926, extended by #2070).
 *
 * The server has published both fields inside `sessionStatusByCli` /
 * `sessionStatusByInstance` since #1926 — `commandmate ls` prints the reason in
 * its REASON column — but the client-side `Worktree` type never named them, so
 * a browser surface could not read a value that was already on the wire.
 *
 * `sessionStatusReason` is a plain `string` rather than a union, exactly as it
 * is in the CLI's mirror of this object: the detector's vocabulary grows, and a
 * newer server naming a reason this build has never heard of must not be a
 * parse error. Compare against `STATUS_REASON` where a specific token matters.
 *
 * Absent is ordinary: a server older than #1926 sends neither, a session that is
 * not running had no frame to read, an aggregate over two instances of one tool
 * has no single reason (see `mergeSessionStatus` server-side), and a capture that
 * failed left nothing to read.
 * Issue #2070's `exited` is the one exception to the second of those — it is
 * published precisely BECAUSE the session stopped running.
 */
export interface SessionStatusReadingDetail {
  /** Whether the status rests on something positive, or on nothing matching. */
  statusEvidence?: 'positive' | 'none';
  /** The detector's reason token, e.g. `input_prompt` / `exited`. */
  sessionStatusReason?: string;
  /**
   * What the session is doing could not be told: no rule could classify the
   * frame (Issue #2775, the server's `isUnclassifiedFrame`), or tmux did not say
   * whether the agent of a listed session is there and no earlier status is held
   * (Issue #5027). Neither raises an activity flag by itself, so the triple
   * alone derives `ready`; read it through
   * `isUnclassifiedCliStatus` (`@/types/sidebar`) to draw "cannot tell"
   * instead. Present only when true, and absent from a server older than #2775.
   */
  isUnclassified?: boolean;
  /**
   * tmux does not answer, and this is the last confirmed status rather than a
   * reading (Issue #5027): epoch ms at which it was confirmed. Present only
   * then. The per-tool entry has the oldest time of its instances.
   */
  heldSince?: number;
}

/**
 * What is reading one agent pane besides the terminal frame (Issue #2054).
 *
 * Client mirror of `AgentEventSourceStatus` in `lib/hooks/sources/types.ts`.
 * Declared here rather than imported for the mechanical reason the agent-session
 * views give: that module's graph reaches `fs` through the sources it defines,
 * so a `'use client'` component cannot import it.
 *
 * **Published for opencode and nothing else today.** Every push (hook) tool
 * answers "unknown" by construction — a hook that has not fired and an agent
 * that has died look identical — so the server omits the whole object for them
 * and every surface that renders it renders nothing. That is what keeps the
 * claude / codex header chips byte-identical to their pre-#2054 selves.
 */
export interface AgentEventSourceView {
  /**
   * `sse` — CommandMate holds the agent's own event stream.
   * `hooks` — the agent posts events at CommandMate.
   * `scraper` — nothing structured is left; the frame is the only reader.
   */
  kind?: 'sse' | 'hooks' | 'scraper';
  /**
   * Why the pane is not on the machinery its tool declares, as a token:
   * `port_identity_changed` (another process took the port), `heartbeat_stale`,
   * `not_subscribed`. Absent when nothing is degraded.
   */
  degradedReason?: string;
  /** Whether the stream is beating. Absent for a source with no heartbeat. */
  liveness?: 'live' | 'stale';
}

/**
 * Worktree representation
 */
export interface Worktree {
  /** URL-safe ID (e.g., "main", "feature-foo") */
  id: string;
  /** Display name (e.g., "main", "feature/foo") */
  name: string;
  /** Absolute path to worktree directory */
  path: string;
  /** Repository root path (e.g., "/path/to/repo") */
  repositoryPath: string;
  /** Repository display name (e.g., "MyProject") */
  repositoryName: string;
  /**
   * Git branch captured at sync time (scanWorktrees), Issue #1003.
   *
   * This is a THIRD, distinct branch concept — do not conflate it with the
   * existing two:
   *   - {@link GitStatus.initialBranch}: branch recorded at session start.
   *   - {@link GitStatus.currentBranch}: the live branch resolved on read.
   *   - branch (this field): a `git worktree list` snapshot from the last sync.
   *
   * Freshness/meaning therefore differ: it lags behind a checkout until the
   * next sync. Optional and may be undefined for rows synced before Issue #1003
   * (NULL in DB) or written by non-sync paths; consumers should fall back to
   * {@link name}.
   */
  branch?: string;
  /** Repository user-defined alias (Issue #642) */
  repositoryDisplayName?: string;
  /** User description for this worktree */
  description?: string;
  /** Latest user message content (truncated to ~200 chars) */
  lastUserMessage?: string;
  /** Timestamp of latest user message */
  lastUserMessageAt?: Date;
  /** Summary of last message (for list view) - DEPRECATED: use lastUserMessage instead */
  lastMessageSummary?: string;
  /** Latest messages per CLI tool (truncated to 50 chars each) */
  lastMessagesByCli?: Partial<Record<CLIToolType, string>>;
  /** Last updated timestamp */
  updatedAt?: Date;
  /** Timestamp when user last viewed this worktree (for unread tracking) */
  lastViewedAt?: Date;
  /** Timestamp of the most recent assistant message (for unread tracking) */
  lastAssistantMessageAt?: Date;
  /** Whether a tmux session is currently running for this worktree */
  isSessionRunning?: boolean;
  /** Whether this worktree is waiting for Claude's response */
  isWaitingForResponse?: boolean;
  /** Whether Claude is actively processing a request (last message from user) */
  isProcessing?: boolean;
  /** Session status per CLI tool */
  sessionStatusByCli?: Partial<Record<CLIToolType, { isRunning: boolean; isWaitingForResponse: boolean; isProcessing: boolean } & SessionStatusReadingDetail & SessionWaitingDetail>>;
  /**
   * Session status per agent instance (Issue #875), keyed by instanceId.
   * Primary instances are keyed by their CLI tool id (instanceId === cliToolId);
   * alias instances by their own instanceId. Each entry is that instance's own
   * (un-aggregated) status, so the per-instance UI can resolve each independently.
   */
  sessionStatusByInstance?: Partial<Record<string, {
    isRunning: boolean;
    isWaitingForResponse: boolean;
    isProcessing: boolean;
    /**
     * The model this instance last reported running (Issue #1783), or absent.
     *
     * Read from the agent's own structured hook events, so it is present only
     * for the tools that publish one (claude / codex / antigravity / opencode)
     * and only once one has arrived. Absent means "nothing has said" — render
     * nothing rather than an "unknown" badge.
     */
    model?: string | null;
    /**
     * The reasoning effort this instance is running at (Issue #1784), or absent.
     *
     * One of `minimal | low | medium | high | xhigh`. Read off the CLI's own
     * status bar / startup banner — no hook payload of any tool publishes an
     * effort — so it exists for codex, claude and antigravity and is absent for
     * everything else, and absent for a claude session old enough to have
     * scrolled its banner out of tmux history. Render nothing when absent.
     */
    reasoningEffort?: string | null;
    /**
     * What is reading this instance besides the frame (Issue #2054), or absent.
     *
     * Absent is the ordinary state and means "nothing to say": the tool's source
     * is a hook source, or the session is not running. See
     * {@link AgentEventSourceView}.
     */
    eventSource?: AgentEventSourceView;
    /**
     * Epoch ms this instance's launch began, while it is still starting
     * (Issue #3179), or absent. The UI shows "<agent> を起動中…" instead of the
     * pane and keeps the stop button off while it is present.
     */
    startingSince?: number;
  } & SessionStatusReadingDetail & SessionWaitingDetail>>;
  /**
   * Armed Auto-Yes per agent instance (Issue #2512), keyed like
   * {@link sessionStatusByInstance}. Only `GET /api/worktrees` fills it in, on
   * both the status and the `?includeStatus=0` path, because the value is the
   * server's in-memory Auto-Yes map rather than a tmux reading.
   *
   * An instance is present only while its Auto-Yes is enabled; absence means
   * off, including an expiry the server resolved at read time. `{}` rather than
   * an omitted key when nothing is armed.
   */
  autoYesByInstance?: Partial<Record<string, AutoYesInstanceSummary>>;
  /**
   * Why an instance's Auto-Yes is OFF, when the reason is one to show
   * (Issue #3730): today only `server-restart` — the last server restart
   * released a grant that was live. Keyed like {@link autoYesByInstance} and
   * beside it rather than in it, because every reader of that map counts an
   * entry as armed. Only `GET /api/worktrees` fills it in, on both paths, and
   * omits the key from a row with none.
   */
  autoYesStopReasonByInstance?: Partial<Record<string, AutoYesStopReason>>;
  /**
   * The answer mode of each armed instance (Issue #3863), keyed like
   * {@link autoYesByInstance} and beside it rather than in it (that map's entry
   * shape is pinned, #2512). Only `GET /api/worktrees` fills it in, on both
   * paths, and omits the key from a row with nothing armed. A server older than
   * the field omits it always: an armed instance with no entry is "unknown".
   */
  autoYesAnswerModeByInstance?: Partial<Record<string, AutoYesAnswerMode>>;
  /**
   * Latest chat-message time per agent instance (Issue #2838), keyed like
   * {@link sessionStatusByInstance}. Only `GET /api/worktrees` fills it in, on
   * both paths (it is a DB value, not a tmux reading). An instance without any
   * message is absent; the sidebar falls back to {@link updatedAt} for it.
   */
  lastActivityByInstance?: Partial<Record<string, Date | string>>;
  /** Whether this worktree is marked as favorite */
  favorite?: boolean;
  /** Worktree status: ready, in_progress, in_review, done, or null if not set */
  status?: 'ready' | 'in_progress' | 'in_review' | 'done' | null;
  /** External link URL (e.g., issue tracker, PR, documentation) */
  link?: string;
  /** CLI tool type (claude, codex, gemini, vibe-local) - defaults to 'claude' */
  cliToolId?: CLIToolType;
  /** Selected agents for UI display (Issue #368) - 2-4 CLI tool IDs */
  selectedAgents?: CLIToolType[];
  /**
   * Agent instances for this worktree (Issue #868).
   * Replaces selectedAgents as the canonical model for the
   * 1-agent-multiple-sessions feature. Each entry maps a stable instanceId to a
   * CLI tool, with a user-facing alias and display order. When absent, callers
   * should derive primary instances from {@link selectedAgents}.
   */
  agentInstances?: AgentInstance[];
  /** Ollama model name for vibe-local (Issue #368) - null means default */
  vibeLocalModel?: string | null;
  /** Ollama context window size for vibe-local (Issue #374) - null means default */
  vibeLocalContextWindow?: number | null;
  /** Git status information (Issue #111) - optional for backward compatibility */
  gitStatus?: GitStatus;
  /** Review status derived from session state (Issue #600, ?include=review) */
  reviewStatus?: 'done' | 'approval' | 'stalled' | null;
  /** Whether the session is considered stalled (Issue #600, ?include=review) */
  isStalled?: boolean;
  /** Next action display string (Issue #600, ?include=review) */
  nextAction?: string;
}

/**
 * Repository representation (for Phase 2 multi-repo management)
 */
export interface Repository {
  /** Repository ID (hash of path) */
  id: string;
  /** Repository display name */
  name: string;
  /** User-defined alias for display (Issue #642) */
  displayName?: string;
  /** Absolute path to repository root */
  path: string;
  /** Whether this repository is enabled for scanning */
  enabled: boolean;
  /** Creation timestamp */
  createdAt: Date;
  /** Last updated timestamp */
  updatedAt: Date;
}

/**
 * Chat message role
 */
export type ChatRole = 'user' | 'assistant';

/**
 * Message type discriminator
 *
 * Issue #2377 adds `relay`: a user row that another SESSION produced rather
 * than a person or a timer. It is a message type and not a role because the row
 * really is a user turn — it was typed into this agent's composer and the agent
 * answered it — and because `role` has exactly two values that every reader of
 * the column branches on. What the discriminator buys is the ability to tell
 * "somebody delegated this to me" from "my operator asked me this", which is
 * what History marks and what the loop guard reads (a session may not, by
 * default, open a new relay while answering a relayed message).
 */
export type MessageType = 'normal' | 'prompt' | 'prompt_response' | 'relay';

/**
 * Prompt type discriminator
 */
export type PromptType = 'yes_no' | 'multiple_choice' | 'approval' | 'choice' | 'input' | 'continue';

/**
 * Who resolved a prompt (Issue #1685 audit trail).
 * - 'auto': the server-side Auto-Yes poller answered it
 * - 'human': an explicit reply through the respond APIs (chat UI / CLI respond)
 * - 'terminal': inferred — the agent moved on, so someone must have answered in the terminal
 */
export type PromptAnsweredBy = 'auto' | 'human' | 'terminal';

/**
 * Base prompt data interface
 */
export interface BasePromptData {
  /** Type of prompt */
  type: PromptType;
  /** The question being asked */
  question: string;
  /**
   * Current status of the prompt.
   *
   * `unclassified` (Issue #1708) is deliberately NOT `pending`: it marks a row
   * that records a detection FAILURE, and `markPendingPromptsAsAnswered()`
   * selects on `status = 'pending'`, so keeping it out of that value is what
   * stops the sweep from stamping "(answered via terminal)" onto a frame nobody
   * ever answered — or could have.
   */
  status: 'pending' | 'answered' | 'unclassified';
  /** User's answer (if status is 'answered') */
  answer?: string;
  /** Timestamp when answered (ISO 8601) */
  answeredAt?: string;
  /** Who resolved the prompt (Issue #1685). Absent on rows answered before this field existed. */
  answeredBy?: PromptAnsweredBy;
  /** Instruction text preceding the prompt (context for the user) - Issue #235 */
  instructionText?: string;
  /**
   * What *this* prompt is asking approval for — Issue #1699.
   *
   * `instructionText` is a scrollback window sized for human reading, so it
   * carries whatever the previous turns happened to leave on the pane. Machine
   * judgements (the contract's `autoYes.denyPatterns`) must not be made against
   * that: a `rm -rf` approved three turns ago kept matching and suppressed every
   * later prompt until it scrolled off. This field is the same block cut down to
   * the current prompt's own panel — the upward scan stops at the previous
   * turn's transcript marker (see `findApprovalContextStart`).
   *
   * Display keeps reading `instructionText`; only the deny surface reads this.
   * Undefined when the frame gave no block to attribute to this prompt.
   */
  approvalTarget?: string;
  /**
   * Issue #3881: the approval target may not be the whole request, so the
   * resolver does not take a deny pattern's miss on it as a pass.
   *
   * - `truncated` (H-3) — the upward scan that bounds {@link approvalTarget}
   *   stopped at its line cap with rows still above it. Set by the detectors.
   * - `top-unknown` (review P2-1) — the scan reached the frame's first row
   *   without a boundary AND the capture filled its window, so the pane may
   *   hold the top of the request above the frame. Set only by a caller that
   *   knows how its capture was windowed (the Auto-Yes poller,
   *   `withCaptureTopCompleteness`); a capture that returned the pane's whole
   *   history leaves it absent.
   *
   * Absent means the scan stopped at a boundary, reached the confirmed top of
   * the pane's history, or never ran — every row before this field, too.
   */
  approvalTargetCompleteness?: 'truncated' | 'top-unknown';
  /**
   * Issue #3881: what the screen was read as when the row was saved — the
   * kind, the live rows, the target's completeness and the evidence. Written
   * by the response poller's save only; never on a live detection. Readers
   * take it as stated; a row without it is read by their compatibility rules.
   */
  reading?: PromptReading;
}

/**
 * Yes/No prompt data
 */
export interface YesNoPromptData extends BasePromptData {
  type: 'yes_no';
  /** Available options (always ['yes', 'no']) */
  options: ['yes', 'no'];
  /** Default option if user doesn't respond */
  defaultOption?: 'yes' | 'no';
}

/**
 * Multiple choice option
 */
export interface MultipleChoiceOption {
  /** Option number (e.g., 1, 2, 3) */
  number: number;
  /** Option text/label */
  label: string;
  /** Whether this is the default option (indicated by ❯) */
  isDefault?: boolean;
  /** Whether this option requires text input from the user */
  requiresTextInput?: boolean;
  /**
   * Whether this option is currently ticked — Issue #2755.
   *
   * Only ever set for a MULTI-select question (`multiSelect: true`), where the
   * row is drawn as `1. [ ] …` / `3. [x] …`. The brackets are stripped from
   * `label`, so this is the only place the state survives.
   */
  checked?: boolean;
  /**
   * The explanatory second line the option carries, when one is known — Issue
   * #1726.
   *
   * Only ever set from an `AskUserQuestion` `tool_input`, never from the screen:
   * the picker renders the description as its own indented line, which the
   * scraper deliberately treats as a continuation and drops (otherwise it would
   * be parsed as another option). So this is information the structured payload
   * adds rather than information it duplicates.
   */
  description?: string;
}

/**
 * What an `AskUserQuestion` picker is showing, from the tool call rather than
 * from the screen (Issue #1726).
 *
 * Present only when the structured `PreToolUse` payload could be lined up
 * against the options the scraper parsed — see
 * `lib/session/ask-user-question-prompt`. Its absence means the options are the
 * scraper's alone, which is also the state of every session on a machine where
 * hooks never fire.
 */
export interface AskUserQuestionPromptMeta {
  /** The short tab label Claude renders for this question, when it sent one. */
  header?: string;
  /** Whether this question accepts several answers (checkbox rendering). */
  multiSelect: boolean;
  /** 0-based index of the question the picker is on. */
  questionIndex: number;
  /** How many questions this one tool call carries. */
  questionCount: number;
  /**
   * Option numbers the picker appended itself — "Type something." / "Chat about
   * this". They are real and selectable, but no structured payload describes
   * them, so a reader that wants only what the agent offered filters them out.
   */
  metaOptionNumbers: number[];
}

/**
 * Submit mode for multiple choice prompts.
 * - 'answer_only': Send only the answer number (no Enter key). Used by Codex CLI "Press number to confirm" UI.
 * - 'answer_then_enter': Send the answer number followed by Enter key (default behavior).
 * Issue #616: Codex Reasoning Level selection requires answer_only mode.
 */
export type SubmitMode = 'answer_only' | 'answer_then_enter';

/**
 * Type guard for SubmitMode values.
 * Validates that a string is a valid SubmitMode ('answer_only' or 'answer_then_enter').
 * Used for allowlist validation of untrusted input from API requests.
 * Issue #616.
 */
export function isValidSubmitMode(value: unknown): value is SubmitMode {
  return value === 'answer_only' || value === 'answer_then_enter';
}

/**
 * Multiple choice prompt data
 */
export interface MultipleChoicePromptData extends BasePromptData {
  type: 'multiple_choice';
  /** Available options */
  options: MultipleChoiceOption[];
  /** How to submit the answer: 'answer_only' (no Enter) or 'answer_then_enter' (default). Issue #616. */
  submitMode?: SubmitMode;
  /**
   * Whether several options may be ticked before the question is submitted —
   * Issue #2755.
   *
   * Measured on Command Code 1.54.1: the rows are checkboxes and the confirm is
   * a separate `Submit` row, so an answer of "2" means "tick 2", not "the answer
   * is 2". Every consumer that turns a number into keys has to branch on this:
   * the answer UIs draw checkboxes, the sender ticks then submits, and Auto-Yes
   * refuses the prompt outright.
   */
  multiSelect?: boolean;
  /**
   * Whether this prompt is rendered as a Claude Code v2.x AskUserQuestion picker
   * (arrow-key navigation, "Enter to select … to navigate" footer). Issue #807.
   * When true, the answer sender engages the picker cursor with a net-zero
   * Down+Up nudge before confirming the already-highlighted default option, since
   * a bare Enter can fail to register on the picker. Absent/false for the legacy
   * numbered-confirmation format, whose response behavior is therefore unchanged.
   */
  isAskUserQuestion?: boolean;
  /**
   * The tool call behind this picker, when the agent's `PreToolUse` payload
   * could be matched to it (Issue #1726). See {@link AskUserQuestionPromptMeta}.
   *
   * Its presence is what tells `respond` the option list is authoritative — and
   * therefore that an out-of-range number may be refused before anything is sent
   * to the terminal. Absent means the options came from the screen alone and the
   * pre-#1726 behaviour applies.
   */
  askUserQuestion?: AskUserQuestionPromptMeta;
}

/**
 * Union type for all prompt data types (extensible for future prompt types)
 */
export type PromptData = YesNoPromptData | MultipleChoicePromptData;

/**
 * `promptData.type` written for an interactive frame nothing could classify.
 *
 * Deliberately NOT a member of {@link PromptType}: the detectors can never
 * produce it, and widening that union would oblige every exhaustive map over it
 * (the contract parser's promptType allowlist among them) to grow a case for a
 * value no prompt-answering path is allowed to accept. Readers compare against
 * this constant instead.
 */
export const UNCLASSIFIED_PROMPT_TYPE = 'unclassified';

/**
 * A record that the detection layer FAILED on a frame (Issue #1708).
 *
 * Deliberately outside the {@link PromptData} union. It is stored in the same
 * `chat_messages.prompt_data` column and listed by `capture --prompts`, so the
 * failure itself is retrievable after the fact — before this, the two prompt
 * history writers were both gated on `isPrompt === true`, so a missed frame left
 * no trace anywhere and the only evidence a worker had stalled was the raw pane,
 * for as long as it stayed on screen.
 *
 * But it is not a prompt: it carries no options (by definition nothing was
 * parsed to put in them) and nothing may answer it. Keeping it out of the union
 * is what stops it being handed to `respond` / the answer sender by a path that
 * only checks `messageType === 'prompt'`.
 *
 * `status` is `'unclassified'` rather than `'pending'` for the same reason
 * `markPendingPromptsAsAnswered()` selects on `status = 'pending'`: a frame
 * nobody could read must never be stamped "(answered via terminal)".
 */
export interface UnclassifiedFrameRecord {
  type: typeof UNCLASSIFIED_PROMPT_TYPE;
  status: 'unclassified';
  /** Human-readable description of the frame and where to go look at it. */
  question: string;
  /** Always empty — nothing was parsed. */
  options: never[];
  /** How long the frame had been unclassified when it was recorded, in seconds. */
  dwellSeconds: number;
  /** The `status/reason` the detector settled on, e.g. `running/default`. */
  sessionStatusReason: string;
}

/**
 * What a LIVE `promptData` field may actually hold (Issue #1738).
 *
 * `currentOutput.promptData` has published the degraded
 * {@link StructuredPromptWaitingData} since Issue #1725, but every layer the
 * value travels through — the WebSocket snapshot, the polling hooks, the UI
 * reducer — went on typing the field as {@link PromptData} alone. Only
 * `PromptPanel`, at the very end, widened its prop. So the intermediate layers
 * held a value their own types said could not exist, and a reader that trusted
 * them could reach `options` on a payload that has none, pass the type checker,
 * and break at runtime for `unclassified` alone.
 *
 * {@link StructuredPromptWaitingData} stays OUT of the {@link PromptData} union
 * itself — see the note on {@link UNCLASSIFIED_PROMPT_TYPE} for why that union
 * must stay closed to values no prompt-answering path may accept. What is
 * closed here is the path the value travels, not the union.
 */
export type LivePromptData = PromptData | StructuredPromptWaitingData;

/**
 * What the shared `chat_messages.prompt_data` column may actually hold
 * (Issue #1738).
 *
 * Two degraded records land there beside the parsed prompts: #1708's
 * {@link UnclassifiedFrameRecord}, written when the detectors failed on a
 * frame, and #1725's {@link StructuredPromptHistoryRecord}, written when only
 * the structured layer saw a dialog. Both go in through the same `promptData`
 * field of `createMessage` — which is why the writer in
 * `lib/session/current-output-builder` needed an `as unknown as PromptData`
 * cast to get past the old type. Naming them here is what makes that cast
 * unnecessary and stops a reader assuming `answer` is always there.
 */
export type StoredPromptData =
  | PromptData
  | UnclassifiedFrameRecord
  | StructuredPromptHistoryRecord;

/**
 * Narrow a prompt payload to the answerable {@link PromptData} union.
 *
 * The one branch every reader of {@link LivePromptData} / {@link
 * StoredPromptData} needs, defined once: `true` means the options, the default
 * and `answer` are meaningful and the value may be answered by option number;
 * `false` narrows to the degraded form, which by construction carries none of
 * them. Both directions come out of this single predicate so no call site has
 * to re-derive "is `type` the unclassified sentinel?" for itself.
 *
 * Deliberately not `isStructuredPromptWaitingData` from
 * `lib/session/structured-prompt`: that one asserts the *live* degraded shape,
 * which would be unsound over {@link StoredPromptData}, whose degraded members
 * share its `type` but not its `status`/`source`.
 */
export function isAnswerablePromptData(
  value: LivePromptData | StoredPromptData | null | undefined,
): value is PromptData {
  return value != null && value.type !== UNCLASSIFIED_PROMPT_TYPE;
}

/**
 * Issue #1121: Client-only optimistic send state for a message shown in the UI
 * before the server confirms it. `sending` = awaiting the send API / server
 * echo; `error` = the send failed and the user can retry or discard. Never set
 * on messages returned by the API.
 *
 * Issue #4503: `unknown` = nobody knows whether it arrived (the server answered
 * `sendOutcome: 'unknown'`, a 5xx without `sendOutcome`, or the request never
 * completed). Not retried directly: only a confirmed resend sends it again.
 */
/*
 * Issue #4606 r4: `held` = a send gate held it back (the `/sessions` tile's To was held after the send
 * fence's 409) — not sent, not failed: it can be retried (or discarded) once the roster is read again.
 * Render only (a pending row's own status stays `sending`).
 */
export type OptimisticSendState = 'sending' | 'error' | 'unknown' | 'held';

/**
 * Issue #4503: the second argument of a pending row's retry. `confirmedResend` is the person's
 * confirmation that an `unknown` row is to be sent again (a new send of the same text); without
 * it a retry of an `unknown` row sends nothing.
 */
export interface RetryPendingOptions {
  confirmedResend?: boolean;
}

/**
 * Chat message
 */
export interface ChatMessage {
  /** Unique message ID (UUID) */
  id: string;
  /** Associated worktree ID */
  worktreeId: string;
  /** Message author role */
  role: ChatRole;
  /** Message content */
  content: string;
  /** Optional summary */
  summary?: string;
  /** Message timestamp */
  timestamp: Date;
  /** Associated log file name (relative path) */
  logFileName?: string;
  /** Request ID for tracking (future use) */
  requestId?: string;
  /** Message type (normal, prompt, etc.) */
  messageType: MessageType;
  /**
   * Prompt data (only for prompt messages).
   *
   * Issue #1738: {@link StoredPromptData}, not {@link PromptData} — the column
   * also carries the two degraded records, and a row that is one of them must
   * not look answerable to a reader. Narrow with {@link isAnswerablePromptData}
   * before touching `options` / `answer`.
   */
  promptData?: StoredPromptData;
  /** CLI tool type (claude, codex, gemini, vibe-local) - defaults to 'claude' */
  cliToolId?: CLIToolType;
  /**
   * Agent instance ID (Issue #868). Identifies which instance of a CLI tool
   * produced/owns this message. Defaults to the primary instance (=== cliToolId).
   */
  instanceId?: string;
  /**
   * Issue #4962: the operation keys of the sends that wrote this row, own key
   * first, followed by the keys carried over from the earlier row of the same
   * body. The field itself is absent when the row has no keys.
   */
  operationKeys?: string[];
  /** Whether this message is archived (from a previous session) */
  archived: boolean;
  /**
   * Issue #1121: Optimistic send state. Present only on client-side pending
   * messages inserted before the server confirms the send; never set on
   * messages returned by the API.
   */
  optimisticState?: OptimisticSendState;
  /**
   * Issue #4385: why a failed optimistic send was refused by the server because of its role
   * (409 `roleRefusal`, nothing typed). Set only alongside `optimisticState: 'error'`.
   */
  optimisticRoleRefusal?: SendRoleRefusalReason;
  /**
   * Issue #4503: the send's clock ran out while its request is still in flight — the row waits
   * for the answer ("応答待ち") rather than failing. Set only alongside `optimisticState: 'sending'`.
   */
  optimisticAwaitingResponse?: boolean;
}

/**
 * Issue #4385: the reason the screen shows for a send the server refused because of its role
 * (409 with `roleRefusal`; nothing was typed). The server's own reasons this screen names one by
 * one — `not-applied` (the role is plainly not applied, e.g. `agy agent` did not list it),
 * `not-confirmed` (it could not be confirmed) and `artifact-failed` (the role's file could not be
 * prepared) — and `other` for any other role refusal.
 */
export type SendRoleRefusalReason = 'not-applied' | 'not-confirmed' | 'artifact-failed' | 'other';

/**
 * Individual memo item for a worktree
 * Supports up to 20 memos per worktree (position 0-19)
 */
export interface WorktreeMemo {
  /** Unique memo ID (UUID) */
  id: string;
  /** Associated worktree ID */
  worktreeId: string;
  /** Memo title (max 100 characters) */
  title: string;
  /** Memo content (max 10000 characters) */
  content: string;
  /** Position in the memo list (0-19) */
  position: number;
  /** Creation timestamp */
  createdAt: Date;
  /** Last updated timestamp */
  updatedAt: Date;
}

/**
 * Worktree session state for tmux capture
 */
export interface WorktreeSessionState {
  /** Associated worktree ID */
  worktreeId: string;
  /** CLI tool identifier for this session state */
  cliToolId: CLIToolType;
  /**
   * Agent instance ID (Issue #868). Together with worktreeId forms the
   * primary key of session_states. Defaults to the primary instance (=== cliToolId).
   */
  instanceId?: string;
  /** Last captured line number from tmux */
  lastCapturedLine: number;
  /** ID of the message currently being updated (null when no message is in progress) */
  inProgressMessageId?: string | null;
}

/**
 * File tree item representation
 */
export interface TreeItem {
  /** File or directory name */
  name: string;
  /** Item type: file or directory */
  type: 'file' | 'directory';
  /** File size in bytes (files only) */
  size?: number;
  /** File extension without dot (files only) */
  extension?: string;
  /** Number of items in directory (directories only) */
  itemCount?: number;
  /**
   * File creation time (ISO 8601 string) - files only [CO-001].
   * Platform note: not a reliable creation time on some Linux filesystems.
   */
  birthtime?: string;
  /** File last-modification time (ISO 8601 string) - files only [Issue #969] */
  mtime?: string;
}

/**
 * File tree response for directory listing
 */
export interface TreeResponse {
  /** Current directory path (relative to worktree root) */
  path: string;
  /** Current directory name */
  name: string;
  /** Directory items (files and subdirectories) */
  items: TreeItem[];
  /** Parent directory path (null for root) */
  parentPath: string | null;
}

/**
 * Why a file was opened read-only (Issue #2505).
 *
 * `FILE_TOO_LARGE` is currently the only code. It is a string union rather than
 * a bare `string` so that a consumer switching on it gets exhaustiveness
 * checking when the next reason is added (Issue #2506 makes `.txt` editable and
 * reuses this contract unchanged).
 */
export type FileReadOnlyReasonCode = 'FILE_TOO_LARGE';

/**
 * Structured explanation attached to a read-only {@link FileContent} (Issue #2505).
 *
 * Both the machine-readable `code` and the already-formatted `message` are
 * carried: the code is what callers branch on, while `message` is what the file
 * panel renders. The message is produced server-side because the server is the
 * only side that knows which ceiling applied (`.html` has its own 5MB limit,
 * everything else editable is 2MB), and duplicating that mapping in the client
 * is how the two drift apart.
 */
export interface FileReadOnlyReason {
  /** Machine-readable reason; branch on this, not on {@link message}. */
  code: FileReadOnlyReasonCode;
  /** Human-readable, already-formatted explanation for display. */
  message: string;
  /** The ceiling that was exceeded, in bytes. */
  limitBytes: number;
  /** Actual on-disk size of the file, in bytes. */
  sizeBytes: number;
}

/**
 * File content representation
 * [MF-001] Does not include 'success' field - API response is a wrapper
 * that returns { success: true, ...FileContent }
 *
 * [Issue #723] Added optional metadata fields (totalLines/totalBytes/encoding/range)
 * to support read-only large-file viewer with line-range fetch + virtualization.
 * All new fields are optional for backward compatibility with existing call sites.
 *
 * [Issue #2505] Added `readOnly` / `readOnlyReason`. A file over the editable
 * size ceiling is no longer refused with 413 on GET — it is returned in full and
 * flagged read-only, so it can still be viewed. PUT is unchanged and still
 * rejects oversize writes.
 */
export interface FileContent {
  /** File path relative to worktree root */
  path: string;
  /** File content (text or Base64 data URI for images, or partial range slice) */
  content: string;
  /** File extension without dot (e.g., 'md', 'png') */
  extension: string;
  /** Worktree root path */
  worktreePath: string;
  /** Whether the file is an image (optional, for image files) */
  isImage?: boolean;
  /** Whether the file is a video (optional, for video files) - Issue #302 */
  isVideo?: boolean;
  /** Whether the file is an HTML file (optional, for HTML files) - Issue #490 */
  isHtml?: boolean;
  /** Whether the file is a PDF file (optional, for PDF files) - Issue #673 */
  isPdf?: boolean;
  /** MIME type (optional, for image/video/pdf files) */
  mimeType?: string;
  /** Total line count in the file (Issue #723, set on line-range and full-text reads of plain text files) */
  totalLines?: number;
  /** Total file size in bytes (Issue #723, set on plain text reads to support polling-throttle decisions) */
  totalBytes?: number;
  /** Encoding label, currently always 'utf-8' for text reads (Issue #723) */
  encoding?: string;
  /** Line range actually returned when {@link content} is a partial slice (Issue #723, 1-based inclusive) */
  range?: { start: number; end: number };
  /**
   * True when the file may be viewed but not saved (Issue #2505).
   *
   * Absent/false means the normal rules apply — i.e. it is editable iff its
   * extension is in `EDITABLE_EXTENSIONS`. When true, {@link readOnlyReason} is
   * always present, and the file panel must route the file to the virtualized
   * code viewer instead of a textarea-backed editor.
   */
  readOnly?: boolean;
  /** Why {@link readOnly} is true. Present iff `readOnly` is true (Issue #2505). */
  readOnlyReason?: FileReadOnlyReason;
}

/**
 * API response type for file content (success wrapper)
 * [MF-001] Explicit wrapper type for API responses
 */
export type FileContentResponse = { success: true } & FileContent;

// ============================================================================
// Search Types (Issue #21)
// ============================================================================

/**
 * Search mode - determines whether to search by filename or file content
 * [Issue #21] File tree search functionality
 */
export type SearchMode = 'name' | 'content';

/**
 * Search query parameters
 * [Issue #21] File tree search functionality
 */
export interface SearchQuery {
  /** Search query string */
  query: string;
  /** Search mode: 'name' for filename, 'content' for file content */
  mode: SearchMode;
}

/**
 * Search result containing all matching files
 * [Issue #21] File tree search functionality
 */
export interface SearchResult {
  /** Search mode used */
  mode: SearchMode;
  /** Original search query */
  query: string;
  /** List of matching files */
  results: SearchResultItem[];
  /** Total number of matches found */
  totalMatches: number;
  /** Whether results were truncated (exceeds 100 items) */
  truncated: boolean;
  /** Time taken to execute search in milliseconds */
  executionTimeMs: number;
}

/**
 * Individual search result item
 * [Issue #21] File tree search functionality
 * [SEC-SF-001] filePath is relative path only (no absolute paths exposed)
 * [SEC-SF-002] content is truncated to 500 characters max
 */
export interface SearchResultItem {
  /** File path relative to worktree root (security: no absolute paths) */
  filePath: string;
  /** File name without path */
  fileName: string;
  /** Matching lines with content (for content search mode) */
  matches?: Array<{
    /** Line number (1-based) */
    line: number;
    /** Line content (truncated to 500 characters for security) */
    content: string;
  }>;
}
