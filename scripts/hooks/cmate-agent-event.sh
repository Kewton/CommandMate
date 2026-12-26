#!/usr/bin/env bash
#
# cmate-agent-event.sh — post a structured agent lifecycle event to CommandMate.
#
# Wired into an agent CLI's own completion hook (Claude Code `Stop`, Codex
# `notify`) so the server learns that a turn ended from the agent itself rather
# than by reading the terminal. See docs/user-guide/agent-event-hooks.md.
#
# **This script is on the critical path for every tool except Claude Code.**
# Issue #1757 measured `type:"http"` handlers against codex, copilot, gemini and
# antigravity and none of the four accept them — codex is the worst case, where
# a single `"type":"http"` entry makes it discard the whole hooks.json and every
# event dies with one line on stderr. So `type:"command"` running this script is
# the only delivery mechanism those tools have, and a word this script refuses
# is a word that tool can never report.
#
# Which is what Issue #1759 fixed here. Before it, `--event` accepted five words
# while the API accepted seven: `pre_tool_use` and `post_tool_use`, added to
# `AGENT_EVENT_TYPES` by #1726, exited 2 rather than posting. `map_event_name`
# also knew only Claude's spellings, so gemini's `BeforeTool` / `AfterAgent`
# family died as "unrecognized hook event name". Both are now complete: seven
# words, and the native spellings of all five push-mode tools.
#
# Written for bash 3.2 — the version macOS still ships — so no associative
# arrays, `mapfile`, or `${var^^}`.
#
# Exits 0 even when the POST fails: a hook that breaks the agent's session
# because the CommandMate server happens to be down is worse than a missed
# event. Pass --strict to propagate the failure instead.

set -u

PROGRAM_NAME="cmate-agent-event.sh"

usage() {
  cat <<'USAGE'
Usage: cmate-agent-event.sh [options] [JSON]

Options:
  --tool ID          Agent CLI id (default: $CM_AGENT_TOOL, else "claude")
  --event EVENT      stop | notification | session_start | user_prompt_submit |
                     session_end | pre_tool_use | post_tool_use (default: "stop")
  --cwd PATH         Agent working directory (default: $CLAUDE_PROJECT_DIR, else $PWD)
  --session-id ID    Opaque agent session id
  --worktree-id ID   CommandMate worktree id; skips cwd-based resolution
  --instance-id ID   Agent instance id; without it the event lands on the primary
  --detail TEXT      Event subtype; without it, read from the payload
  --json JSON        Hook payload to read cwd/session/event from
  --stdin-json       Read that payload from stdin instead
  --url URL          Endpoint (default: http://$CM_HOST:$CM_PORT/api/hooks/agent-event)
  --strict           Exit non-zero when the POST fails
  -h, --help         Show this help

Environment:
  CM_HOST            Server host (default: 127.0.0.1)
  CM_PORT            Server port (default: 3000)
  CM_HOOK_URL        Full endpoint URL; overrides CM_HOST/CM_PORT
  CM_AUTH_TOKEN      Sent as "Authorization: Bearer <token>" when set
USAGE
}

die() {
  printf '%s: %s\n' "$PROGRAM_NAME" "$1" >&2
  exit 2
}

# Extract a flat JSON string field. Good enough for the small, machine-generated
# payloads agent CLIs pass; anything richer belongs in the --cwd flag.
json_string_field() {
  printf '%s' "$1" | tr -d '\n' |
    sed -n 's/.*"'"$2"'"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p'
}

# Extract a flat JSON non-negative integer field (digits only). A value that is
# not a bare run of digits — a string, a negative or fractional number — yields
# nothing. Text inside a string cannot produce the match: its quotes are escaped.
json_integer_field() {
  printf '%s' "$1" | tr -d '\n' |
    sed -n 's/.*"'"$2"'"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\)[[:space:]]*[,}].*/\1/p'
}

# Escape a value for embedding in a JSON string literal.
json_escape() {
  printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g'
}

# Map an agent's own event name onto the API vocabulary.
#
# The spellings come from Issue #1757's live capture of all four tools
# (docs/design/agent-hooks-phase4-live-verification.md §8.1) and #1721's of
# Claude. Three dialects share this function because a single relay serves every
# tool; a name that is not below is refused rather than guessed at, so a tool
# whose vocabulary grows fails loudly instead of filing an unknown event under
# something adjacent.
#
# Deliberately absent: `PreInvocation` / `PostInvocation` (antigravity),
# `BeforeModel` / `AfterModel` / `PreCompress` (gemini), `PreCompact` /
# `PostCompact` / `SubagentStart` (codex). They are real events with no word in
# AGENT_EVENT_TYPES, and inventing one for them here would put a meaning in the
# API that no consumer agreed to.
map_event_name() {
  case "$1" in
    # Claude Code / codex / copilot / antigravity — the CamelCase dialect.
    # (antigravity never reaches this function from a payload: its payloads carry
    # no event name at all, so its hooks must pass --event. #1757 R2.)
    Stop|SubagentStop|agent-turn-complete) printf 'stop' ;;
    Notification) printf 'notification' ;;
    SessionStart) printf 'session_start' ;;
    SessionEnd) printf 'session_end' ;;
    UserPromptSubmit) printf 'user_prompt_submit' ;;
    PreToolUse) printf 'pre_tool_use' ;;
    PostToolUse) printf 'post_tool_use' ;;
    # gemini renames four of the seven. The table is the CLI's own, read out of
    # `gemini hooks migrate --from-claude` rather than guessed (#1757 §5.3.1).
    BeforeAgent) printf 'user_prompt_submit' ;;
    AfterAgent) printf 'stop' ;;
    BeforeTool) printf 'pre_tool_use' ;;
    AfterTool) printf 'post_tool_use' ;;
    *) printf '' ;;
  esac
}

# The event's subtype, where it has one. Each event spells it differently and
# none of them share a field. Notification is judged on notification_type, never
# on the human-facing "message" (Issue #1721, D3).
#
# pre_tool_use / post_tool_use carry `tool_name`, which is what the receiver
# stores as the detail and what a matcher is tested against (Issue #1726).
detail_field_for_event() {
  case "$1" in
    notification) printf 'notification_type' ;;
    session_end) printf 'reason' ;;
    session_start) printf 'source' ;;
    pre_tool_use|post_tool_use) printf 'tool_name' ;;
    *) printf '' ;;
  esac
}

TOOL="${CM_AGENT_TOOL:-claude}"
EVENT=""
CWD=""
SESSION_ID=""
WORKTREE_ID=""
INSTANCE_ID=""
DETAIL=""
HOOK_JSON=""
READ_STDIN=0
URL="${CM_HOOK_URL:-}"
STRICT=0

while [ $# -gt 0 ]; do
  case "$1" in
    --tool) [ $# -ge 2 ] || die "--tool requires a value"; TOOL="$2"; shift 2 ;;
    --event) [ $# -ge 2 ] || die "--event requires a value"; EVENT="$2"; shift 2 ;;
    --cwd) [ $# -ge 2 ] || die "--cwd requires a value"; CWD="$2"; shift 2 ;;
    --session-id) [ $# -ge 2 ] || die "--session-id requires a value"; SESSION_ID="$2"; shift 2 ;;
    --worktree-id) [ $# -ge 2 ] || die "--worktree-id requires a value"; WORKTREE_ID="$2"; shift 2 ;;
    --instance-id) [ $# -ge 2 ] || die "--instance-id requires a value"; INSTANCE_ID="$2"; shift 2 ;;
    --detail) [ $# -ge 2 ] || die "--detail requires a value"; DETAIL="$2"; shift 2 ;;
    --json) [ $# -ge 2 ] || die "--json requires a value"; HOOK_JSON="$2"; shift 2 ;;
    --url) [ $# -ge 2 ] || die "--url requires a value"; URL="$2"; shift 2 ;;
    --stdin-json) READ_STDIN=1; shift ;;
    --strict) STRICT=1; shift ;;
    -h|--help) usage; exit 0 ;;
    --) shift; break ;;
    -*) die "unknown option: $1" ;;
    # Codex passes its notify payload as a bare positional argument.
    *) HOOK_JSON="$1"; shift ;;
  esac
done

if [ "$READ_STDIN" -eq 1 ]; then
  HOOK_JSON="$(cat)"
fi

if [ -n "$HOOK_JSON" ]; then
  if [ -z "$EVENT" ]; then
    JSON_EVENT="$(json_string_field "$HOOK_JSON" 'hook_event_name')"
    if [ -z "$JSON_EVENT" ]; then
      JSON_EVENT="$(json_string_field "$HOOK_JSON" 'type')"
    fi
    if [ -n "$JSON_EVENT" ]; then
      EVENT="$(map_event_name "$JSON_EVENT")"
      [ -n "$EVENT" ] || die "unrecognized hook event name: $JSON_EVENT"
    fi
  fi
  # Session id spellings, in preference order. `session_id` covers Claude,
  # codex, copilot and gemini; `conversationId` is antigravity's protojson name
  # for the same thing (#1757 R4). The two turn-ids are last because they
  # identify a turn rather than a session and are only worth sending when
  # nothing better exists: `turn_id` is codex's, `turn-id` predates #1757 and is
  # kept so a hook configured against an older release keeps working.
  if [ -z "$SESSION_ID" ]; then
    SESSION_ID="$(json_string_field "$HOOK_JSON" 'session_id')"
  fi
  if [ -z "$SESSION_ID" ]; then
    SESSION_ID="$(json_string_field "$HOOK_JSON" 'conversationId')"
  fi
  if [ -z "$SESSION_ID" ]; then
    SESSION_ID="$(json_string_field "$HOOK_JSON" 'turn_id')"
  fi
  if [ -z "$SESSION_ID" ]; then
    SESSION_ID="$(json_string_field "$HOOK_JSON" 'turn-id')"
  fi
fi

[ -n "$EVENT" ] || EVENT="stop"

# All seven words of AGENT_EVENT_TYPES. Kept in the same order as
# src/lib/hooks/agent-event-types.ts so the two are read side by side; a word
# missing here is a word the API accepts and the relay silently cannot send.
case "$EVENT" in
  stop|notification|session_start|user_prompt_submit|session_end|pre_tool_use|post_tool_use) ;;
  *) die "--event must be one of: stop, notification, session_start, user_prompt_submit, session_end, pre_tool_use, post_tool_use (got \"$EVENT\")" ;;
esac

if [ -z "$DETAIL" ] && [ -n "$HOOK_JSON" ]; then
  DETAIL_FIELD="$(detail_field_for_event "$EVENT")"
  if [ -n "$DETAIL_FIELD" ]; then
    DETAIL="$(json_string_field "$HOOK_JSON" "$DETAIL_FIELD")"
  fi
fi

# antigravity nests the tool name under `toolCall.name` and has no `tool_name`
# at all (#1757 R3: its payload is camelCase protojson throughout). Only
# consulted when the flat field produced nothing, so no other tool's payload can
# reach it.
if [ -z "$DETAIL" ] && [ -n "$HOOK_JSON" ]; then
  case "$EVENT" in
    pre_tool_use|post_tool_use) DETAIL="$(json_string_field "$HOOK_JSON" 'name')" ;;
  esac
fi

[ -n "$TOOL" ] || die "--tool must not be empty"

if [ -z "$CWD" ]; then
  CWD="${CM_AGENT_CWD:-}"
fi
if [ -z "$CWD" ]; then
  CWD="${CLAUDE_PROJECT_DIR:-}"
fi
if [ -z "$CWD" ] && [ -n "$HOOK_JSON" ]; then
  CWD="$(json_string_field "$HOOK_JSON" 'cwd')"
fi
if [ -z "$CWD" ]; then
  CWD="$PWD"
fi

case "$CWD" in
  /*) ;;
  *) die "--cwd must be an absolute path (got \"$CWD\")" ;;
esac

if [ -z "$URL" ]; then
  URL="http://${CM_HOST:-127.0.0.1}:${CM_PORT:-3000}/api/hooks/agent-event"
fi

BODY="{\"tool\":\"$(json_escape "$TOOL")\""
BODY="$BODY,\"event\":\"$(json_escape "$EVENT")\""
BODY="$BODY,\"cwd\":\"$(json_escape "$CWD")\""
if [ -n "$SESSION_ID" ]; then
  BODY="$BODY,\"sessionId\":\"$(json_escape "$SESSION_ID")\""
fi
# Correlation keys are omitted when unset rather than sent empty: the receiver
# falls back to resolving the worktree from cwd and to the primary instance,
# which is exactly what a hand-configured hook from Issue #1549 wants.
if [ -n "$WORKTREE_ID" ]; then
  BODY="$BODY,\"worktreeId\":\"$(json_escape "$WORKTREE_ID")\""
fi
if [ -n "$INSTANCE_ID" ]; then
  BODY="$BODY,\"instanceId\":\"$(json_escape "$INSTANCE_ID")\""
fi
if [ -n "$DETAIL" ]; then
  BODY="$BODY,\"detail\":\"$(json_escape "$DETAIL")\""
fi
# Issue #2955. Claude names its model on `SessionStart` (`"model":
# "claude-sonnet-5-5"`, measured on 2.1.284), and `SessionStart` is the one
# Claude event that has to come through this script (http hooks are not
# supported there). Before #2955 the value was dropped here, so the server's
# model latch was never written for any claude session. Forwarded on
# session_start only — other tools' payloads keep the body they had — and
# omitted when the payload has none (`claude -p`, the `SessionStart` of
# `/clear`), where an empty value would read as "the model is unknown".
if [ "$EVENT" = "session_start" ] && [ -n "$HOOK_JSON" ]; then
  MODEL="$(json_string_field "$HOOK_JSON" 'model')"
  if [ -n "$MODEL" ]; then
    BODY="$BODY,\"model\":\"$(json_escape "$MODEL")\""
  fi
fi
# Issue #3330. Claude Code fires `UserPromptSubmit` for each background-task
# notice it attaches to a turn that is already running, and the prompt it
# reports is the notice, which starts with `<task-notification>`. The receiver
# keeps the running turn for those instead of opening a new one — but it needs
# only that one bit, so the bit is what is sent: the prompt itself is the
# operator's text and is never forwarded. Claude only, so codex (whose shared
# relay is a copy of this script) and every other tool keep the body they had.
#
# Matched on the raw payload: `"prompt"` immediately followed by its value, with
# leading whitespace (raw or as a JSON escape) allowed. Text inside a string
# cannot produce the match — its quotes are escaped — so a prompt that merely
# mentions the tag, or a field of that name, does not set it.
if [ "$EVENT" = "user_prompt_submit" ] && [ "$TOOL" = "claude" ] && [ -n "$HOOK_JSON" ]; then
  if printf '%s' "$HOOK_JSON" | tr -d '\n' |
    grep -Eq '"prompt"[[:space:]]*:[[:space:]]*"([[:space:]]|\\[nrt])*<task-notification>'; then
    BODY="$BODY,\"queuedNotice\":true"
  fi
fi
# Issue #3450. On a Claude `Stop` the receiver reads the session's transcript
# for background work that has not been notified yet (#3430), and it finds the
# transcript by the payload's `transcript_path`. An injected `type: "http"` Stop
# hook posts the payload verbatim, but a hand-configured Stop hook (§3 of
# docs/user-guide/agent-event-hooks.md, Issue #1549) comes through here, so the
# field is forwarded under its own name — the one field, never the rest of the
# payload. Claude's `stop` only, so codex (whose shared relay is a copy of this
# script) and every other tool keep the body they had.
#
# Only a path the receiver could accept is sent: absolute, under a
# `.claude/projects` directory and ending in `.jsonl`. The receiver checks it
# again against its own home; anything else would be ignored there anyway.
if [ "$EVENT" = "stop" ] && [ "$TOOL" = "claude" ] && [ -n "$HOOK_JSON" ]; then
  TRANSCRIPT_PATH="$(json_string_field "$HOOK_JSON" 'transcript_path')"
  case "$TRANSCRIPT_PATH" in
    /*/.claude/projects/*.jsonl)
      BODY="$BODY,\"transcript_path\":\"$(json_escape "$TRANSCRIPT_PATH")\""
      ;;
  esac
fi
# Issue #3820 (design docs/design/auto-yes-measurement-3820.md §2.4). agy's
# `PostToolUse` names its call by `stepIdx` (unique within a conversation; the
# conversation is the `sessionId` above), and the server ties it to the
# `PreToolUse` of the same call — which reaches the permission route directly,
# not through here — to tell when the call ended. Forwarded as a number on
# antigravity's post_tool_use only, so every other tool and event keeps the
# body it had; omitted when the payload has none (an older agy), which the
# server reads as before. Bounded to 15 digits so it stays a safe integer.
if [ "$EVENT" = "post_tool_use" ] && [ "$TOOL" = "antigravity" ] && [ -n "$HOOK_JSON" ]; then
  STEP_IDX="$(json_integer_field "$HOOK_JSON" 'stepIdx')"
  if [ -n "$STEP_IDX" ] && [ "${#STEP_IDX}" -le 15 ]; then
    BODY="$BODY,\"stepIdx\":$STEP_IDX"
  fi
fi
# Issue #4839. codex names the turn a `UserPromptSubmit` or `Stop` is about
# (`turn_id`), and marks a subagent's prompt with `agent_id`. The server pairs the
# prompt with the end of that turn in codex's own record, and does not count a
# subagent's prompt as the instance's. Forwarded on those two events of codex only,
# and only when the payload has a value, so every other body is what it was. Text
# inside the prompt cannot produce either: its quotes are escaped.
if [ "$TOOL" = "codex" ] && [ -n "$HOOK_JSON" ]; then
  case "$EVENT" in
    user_prompt_submit|stop)
      TURN_ID="$(json_string_field "$HOOK_JSON" 'turn_id')"
      if [ -n "$TURN_ID" ]; then
        BODY="$BODY,\"turnId\":\"$(json_escape "$TURN_ID")\""
      fi
      ;;
  esac
  if [ "$EVENT" = "user_prompt_submit" ]; then
    AGENT_ID="$(json_string_field "$HOOK_JSON" 'agent_id')"
    if [ -n "$AGENT_ID" ]; then
      BODY="$BODY,\"agentId\":\"$(json_escape "$AGENT_ID")\""
    fi
  fi
fi
BODY="$BODY}"

# Token via --header rather than the command line of a subprocess: argv is world
# readable in `ps` on most systems.
set -- -fsS -X POST -H 'Content-Type: application/json' --max-time "${CM_HOOK_TIMEOUT:-5}"
if [ -n "${CM_AUTH_TOKEN:-}" ]; then
  set -- "$@" -H "Authorization: Bearer ${CM_AUTH_TOKEN}"
fi
set -- "$@" --data-binary "$BODY" "$URL"

if curl "$@" >/dev/null; then
  exit 0
fi

printf '%s: failed to POST %s to %s\n' "$PROGRAM_NAME" "$EVENT" "$URL" >&2
if [ "$STRICT" -eq 1 ]; then
  exit 1
fi
exit 0
