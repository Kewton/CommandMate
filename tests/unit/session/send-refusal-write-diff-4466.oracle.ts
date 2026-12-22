/**
 * What a `/send` refused before the first body character leaves behind (Issue #4466, form C).
 *
 * Measured by running today's `/send` (see the `.test.ts`), then written here by hand. Every
 * write is one line of {@link LEDGER}, and every line is in exactly one of three lists:
 *
 * - `ALLOWED` — may stay after a refusal. `§2-n` is the row of the comparison document
 *   (`compare-4466-shapes-v2.md` §2). `§2-16` is added here: the record of a launch, a fact
 *   like §2-3 (written on every claude / codex launch, with or without a role).
 *   The `relay …` and `ask …` lines (C and D: `session_relays`, `ask_correlations`) are the named
 *   exceptions to the promise: a refused send that carried a relay or an ask keeps the record of
 *   its refusal. Source: 人 12-22 20:24、#4466 の約束の名指しの例外.
 * - `CURRENT_EXTRA` — today's `/send` leaves it, and form C takes it away. Form C empties this list.
 * - `KNOWN_LIMIT` — the named exception to form C's promise. claude's wait for its composer ends
 *   with `Prompt detection timeout`, which is read as "may have been typed" although nothing was,
 *   so the brief, the relay and the ask of that send are used up as `unknown`. Same as today's `/send`.
 *   When #4950 is merged the brief's lines go away and claude's two lines of §2-12 (`attempts`
 *   +1, `last_outcome` "not_sent") take their place. §2-12 is already a row of §2, so adding
 *   them is not a new promise. #4950 のマージで relay の failed の行（ALLOWED の C）に置き換わる:
 *   the relay's `unknown` lines become claude's own `failed` line.
 *   #4950 のマージで ask の not_sent の行（ALLOWED の D）に置き換わる: the same for `#4950 ask`.
 *
 * `dependsOn` names the issue that changes or takes away a line, besides form C. claude's
 * `CURRENT_EXTRA` lines need it as well as form C. claude's `relay …` lines stay,
 * but are printed with `send_state="unknown"` until then.
 *
 * Adding an `ALLOWED` line for a write that is not in §2, or loosening an expectation, is a change
 * of the promise, not a fix of a test. A size and sha256 that move because the product's own hook
 * settings (`§2-6 claude hooks`, `§2-6 codex hooks`) or the text around a role (`§2-6 claude role`,
 * `§2-6 codex role`) changed are neither: look at the change, then write the new value. codex's
 * hook script is compared with the checkout's own ({@link COPIED_FILES}), so editing it moves nothing.
 * The permissions of a file are not compared.
 *
 * Not looked at here: §2 rows 7, 8, 11 and 13. No stage gives them a chance to be written, so
 * this gate says nothing about them (row 11, a notice given back, included).
 */

export type LedgerList = 'ALLOWED' | 'CURRENT_EXTRA' | 'KNOWN_LIMIT';

export interface LedgerEntry {
  list: LedgerList;
  /** The issue whose merge changes the line or takes it away, besides form C. */
  dependsOn?: string;
  /**
   * The write as the test prints it: every column of an added row, a file with its size and sha256
   * (`<same as …>` for a copy that equals its source, see {@link COPIED_FILES}).
   * Masked are the columns of {@link MASKED_COLUMNS}, the random names `<dir>` (the test's own
   * directory), `<checkout>`, `<repo>` and `<role>`, and the fingerprint in a file name.
   */
  line: string;
}

/** Tables of the migrated database, `sqlite_sequence` included. A new table is looked at before it is counted. */
export const TABLE_COUNT = 59;

/** Top-level directories of the test's own directory, all of them read. */
export const PLACES = ['db', 'home', 'logs', 'tmp', 'wt'];

/** The only files not read: the database is compared by its rows. */
export const DATABASE_FILES = ['db/cm.db', 'db/cm.db-journal', 'db/cm.db-shm', 'db/cm.db-wal'];

/** Files the product copies as they are → the file of the checkout they must equal. */
export const COPIED_FILES: Record<string, string> = {
  'home/.codex/commandmate/cmate-agent-event.sh': 'scripts/hooks/cmate-agent-event.sh',
};

export type Mask = 'id' | 'claim' | 'time' | 'hash' | 'bytes' | 'path';

/**
 * Every column whose value is not spelled out, and as what. A value that does not have the shape
 * of its mask is printed as it is, and so is every column not named here: an added row is
 * compared in all its columns.
 */
export const MASKED_COLUMNS: Record<string, Record<string, Mask>> = {
  agent_instance_roles: { updated_at: 'time' },
  agent_role_launch_records: {
    id: 'id', session_generation: 'id', recorded_at: 'time', body_fingerprint: 'hash', injection_fingerprint: 'hash', artifact_fingerprint: 'hash',
    artifact_path: 'path',
  },
  ask_correlations: { ask_id: 'id', body_digest: 'hash', created_at: 'time', updated_at: 'time' },
  chat_messages: { id: 'id', timestamp: 'time' },
  mem_worktree_incarnations: { incarnation: 'id', created_at: 'time' },
  session_brief_boundaries: { id: 'id', instance_incarnation: 'id', opened_at: 'time', opened_by_send: 'claim', settled_at: 'time', claim_token: 'claim', brief_bytes: 'bytes' },
  session_relays: { id: 'id', bind_attempt_id: 'id', bind_owner: 'id', updated_at: 'time' },
  worktrees: { updated_at: 'time', last_user_message_at: 'time' },
};

/** The part of each refusal's text that says which check refused. */
export const REFUSALS = [
  'belongs to another CommandMate server',
  'did not reach its input prompt within 60s',
  'Prompt detection timeout (10000ms)',
  'Codex prompt not ready: timed out waiting for the input prompt before sending',
  'This server has no record of what the running process was started with',
] as const;

/** Columns printed after a column that changed: whose row it is and how the row ended. */
export const CONTEXT_COLUMNS: Record<string, readonly string[]> = {
  chat_messages: ['worktree_id', 'instance_id', 'role'],
  session_brief_boundaries: ['worktree_id', 'instance_id', 'cli_tool_id', 'state'],
  session_relays: ['to_worktree_id', 'to_instance_id', 'send_state'],
};

/**
 * What an insert leaves in a new boundary row. The test compares an added row with it column by
 * column, so opening the row (§2-3, §2-14) and what this send did to it afterwards are apart.
 */
export const FRESH_ROWS: Record<string, Record<string, unknown>> = {
  session_brief_boundaries: {
    state: 'pending', settled_at: null, claim_token: null, attempts: 0, last_outcome: null,
    brief_bytes: null, brief_mode: null, skip_reason: null, included_ids: null,
  },
};

export const LEDGER = {
  '§2-1 incarnation': { list: 'ALLOWED', line: 'row-added mem_worktree_incarnations["wt-4466"] worktree_id="wt-4466" incarnation=<id> created_at=<time>' },
  '§2-2 role claude': { list: 'ALLOWED', line: 'row-added agent_instance_roles["wt-4466","claude"] worktree_id="wt-4466" instance_id="claude" role_id="<role>" updated_at=<time>' },
  '§2-2 role codex': { list: 'ALLOWED', line: 'row-added agent_instance_roles["wt-4466","codex"] worktree_id="wt-4466" instance_id="codex" role_id="<role>" updated_at=<time>' },
  '§2-3 auto_restart codex': { list: 'ALLOWED', line: 'row-added session_brief_boundaries["<id>"] id=<id> worktree_id="wt-4466" instance_id="codex" cli_tool_id="codex" instance_incarnation=<id> on_roster=1 seq=2 kind="auto_restart" evidence="launch" conversation_id=null late=0 opened_at=<time> observation_key=null opened_by_send=<claim> reset_send_token=null' },
  '§2-3 launch claude': { list: 'ALLOWED', line: 'row-added session_brief_boundaries["<id>"] id=<id> worktree_id="wt-4466" instance_id="claude" cli_tool_id="claude" instance_incarnation=<id> on_roster=1 seq=1 kind="launch" evidence="launch" conversation_id=null late=0 opened_at=<time> observation_key=null opened_by_send=null reset_send_token=null' },
  '§2-3 launch claude again': { list: 'ALLOWED', line: 'row-added session_brief_boundaries["<id>"] id=<id> worktree_id="wt-4466" instance_id="claude" cli_tool_id="claude" instance_incarnation=<id> on_roster=1 seq=2 kind="launch" evidence="launch" conversation_id=null late=0 opened_at=<time> observation_key=null opened_by_send=null reset_send_token=null' },
  '§2-3 launch codex': { list: 'ALLOWED', line: 'row-added session_brief_boundaries["<id>"] id=<id> worktree_id="wt-4466" instance_id="codex" cli_tool_id="codex" instance_incarnation=<id> on_roster=1 seq=1 kind="launch" evidence="launch" conversation_id=null late=0 opened_at=<time> observation_key=null opened_by_send=null reset_send_token=null' },
  '§2-3 superseded at claude': { list: 'ALLOWED', line: 'session_brief_boundaries["<id>"].settled_at: null -> <time> (worktree_id="wt-4466" instance_id="claude" cli_tool_id="claude" state="superseded")' },
  '§2-3 superseded at codex': { list: 'ALLOWED', line: 'session_brief_boundaries["<id>"].settled_at: null -> <time> (worktree_id="wt-4466" instance_id="codex" cli_tool_id="codex" state="superseded")' },
  '§2-3 superseded claude': { list: 'ALLOWED', line: 'session_brief_boundaries["<id>"].state: "pending" -> "superseded" (worktree_id="wt-4466" instance_id="claude" cli_tool_id="claude" state="superseded")' },
  '§2-3 superseded codex': { list: 'ALLOWED', line: 'session_brief_boundaries["<id>"].state: "pending" -> "superseded" (worktree_id="wt-4466" instance_id="codex" cli_tool_id="codex" state="superseded")' },
  '§2-4 archived claude': { list: 'ALLOWED', line: 'chat_messages["<id>"].archived: 0 -> 1 (worktree_id="wt-4466" instance_id="claude" role="user")' },
  '§2-4 archived codex': { list: 'ALLOWED', line: 'chat_messages["<id>"].archived: 0 -> 1 (worktree_id="wt-4466" instance_id="codex" role="user")' },
  '§2-4 last message': { list: 'ALLOWED', line: 'worktrees["wt-4466"].last_user_message: "before" -> null' },
  '§2-4 last message at': { list: 'ALLOWED', line: 'worktrees["wt-4466"].last_user_message_at: <time> -> null' },
  '§2-5 initial branch': { list: 'ALLOWED', line: 'worktrees["wt-4466"].initial_branch: null -> "feature/a"' },
  '§2-6 claude dir': { list: 'ALLOWED', line: 'file-added home/.commandmate dir' },
  '§2-6 claude hooks': { list: 'ALLOWED', line: 'file-added home/.commandmate/hooks/claude-wt-4466-claude-<hash>.json 3791:66b53a5886caac1fbdb99e30229c7fbeb093727619fa3abe72438e981c4e361b' },
  '§2-6 claude hooks dir': { list: 'ALLOWED', line: 'file-added home/.commandmate/hooks dir' },
  '§2-6 claude role': { list: 'ALLOWED', line: 'file-added home/.commandmate/agent-roles/claude/cm-role-<hash>-<role>-<hash>.md 302:418dbbd94594c06f907dfd18b045a473cfbd6c3b51522c5e63d7a5b2723b38b7' },
  '§2-6 claude roles dir': { list: 'ALLOWED', line: 'file-added home/.commandmate/agent-roles dir' },
  '§2-6 claude roles tool dir': { list: 'ALLOWED', line: 'file-added home/.commandmate/agent-roles/claude dir' },
  '§2-6 codex dir': { list: 'ALLOWED', line: 'file-added home/.codex dir' },
  '§2-6 codex hooks': { list: 'ALLOWED', line: 'file-added home/.codex/hooks.json 1970:d91bdc591520e682b70eeda620120027cd4d0107ff134df542c62d9c3566ef6d' },
  '§2-6 codex role': { list: 'ALLOWED', line: 'file-added home/.codex/cm-role-<hash>-<role>-<hash>.config.toml 332:7435a8ab93a2ef0d269a1f48f2ac7737589779a874c3bc36a7f5e36811ed2dea' },
  '§2-6 codex script': { list: 'ALLOWED', line: 'file-added home/.codex/commandmate/cmate-agent-event.sh <same as scripts/hooks/cmate-agent-event.sh>' },
  '§2-6 codex script dir': { list: 'ALLOWED', line: 'file-added home/.codex/commandmate dir' },
  '§2-10 answer': { list: 'ALLOWED', line: 'row-added chat_messages["<id>"] id=<id> worktree_id="wt-4466" role="assistant" content="Loading the workspace, please wait" summary=null timestamp=<time> log_file_name=null request_id=null message_type="normal" prompt_data=null cli_tool_id="codex" archived=0 instance_id="codex"' },
  '§2-10 answer of the exited tool': { list: 'ALLOWED', line: 'row-added chat_messages["<id>"] id=<id> worktree_id="wt-4466" role="assistant" content="To continue this session, run codex resume 00000000-0000-4000-8000-000000000001\\nlocaluser@EXAMPLEMac-Studio work-codex %\\nlocaluser@EXAMPLEMac-Studio work-codex %" summary=null timestamp=<time> log_file_name=null request_id=null message_type="normal" prompt_data=null cli_tool_id="codex" archived=1 instance_id="codex"' },
  '§2-10 position': { list: 'ALLOWED', line: 'row-added session_states["wt-4466","codex"] worktree_id="wt-4466" cli_tool_id="codex" instance_id="codex" last_captured_line=1 in_progress_message_id=null' },
  '§2-10 position of the exited tool': { list: 'ALLOWED', line: 'row-added session_states["wt-4466","codex"] worktree_id="wt-4466" cli_tool_id="codex" instance_id="codex" last_captured_line=3 in_progress_message_id=null' },
  '§2-10 updated': { list: 'ALLOWED', line: 'worktrees["wt-4466"].updated_at: <time> -> <time>' },
  // §2-12: the claim goes back to `pending`, and the row keeps that it was tried.
  // `superseded`: the same on a row the relaunch inside the send had already superseded.
  '§2-12 attempts': { list: 'ALLOWED', line: 'session_brief_boundaries["<id>"].attempts: 0 -> 1 (worktree_id="wt-4466" instance_id="codex" cli_tool_id="codex" state="pending")' },
  '§2-12 attempts superseded': { list: 'ALLOWED', line: 'session_brief_boundaries["<id>"].attempts: 0 -> 1 (worktree_id="wt-4466" instance_id="codex" cli_tool_id="codex" state="superseded")' },
  '§2-12 outcome': { list: 'ALLOWED', line: 'session_brief_boundaries["<id>"].last_outcome: null -> "not_sent" (worktree_id="wt-4466" instance_id="codex" cli_tool_id="codex" state="pending")' },
  '§2-12 outcome superseded': { list: 'ALLOWED', line: 'session_brief_boundaries["<id>"].last_outcome: null -> "not_sent" (worktree_id="wt-4466" instance_id="codex" cli_tool_id="codex" state="superseded")' },
  '§2-14 explicit claude': { list: 'ALLOWED', line: 'row-added session_brief_boundaries["<id>"] id=<id> worktree_id="wt-4466" instance_id="claude" cli_tool_id="claude" instance_incarnation=<id> on_roster=1 seq=1 kind="explicit" evidence="explicit" conversation_id=null late=0 opened_at=<time> observation_key=null opened_by_send=null reset_send_token=null' },
  '§2-14 explicit codex': { list: 'ALLOWED', line: 'row-added session_brief_boundaries["<id>"] id=<id> worktree_id="wt-4466" instance_id="codex" cli_tool_id="codex" instance_incarnation=<id> on_roster=1 seq=1 kind="explicit" evidence="explicit" conversation_id=null late=0 opened_at=<time> observation_key=null opened_by_send=null reset_send_token=null' },
  '§2-16 launched claude': { list: 'ALLOWED', line: 'row-added agent_role_launch_records["<id>"] id=<id> worktree_id="wt-4466" instance_id="claude" cli_tool_id="claude" phase="launched" session_generation=<id> source="fallback" repository_id=null role_id=null role_name=null body_version=null body_fingerprint=null injection_fingerprint=null artifact_fingerprint=null adapter_id=null adapter_version=null wrapper_version=null artifact_path=null effective_agent=null composition_source_fingerprint=null no_role_reason="no-default" recorded_at=<time>' },
  '§2-16 launched claude with role': { list: 'ALLOWED', line: 'row-added agent_role_launch_records["<id>"] id=<id> worktree_id="wt-4466" instance_id="claude" cli_tool_id="claude" phase="launched" session_generation=<id> source="instance" repository_id="<repo>" role_id="<role>" role_name="r" body_version=1 body_fingerprint=<hash> injection_fingerprint=<hash> artifact_fingerprint=<hash> adapter_id="claude" adapter_version="1" wrapper_version="1" artifact_path="<dir>/home/.commandmate/agent-roles/claude/cm-role-<hash>-<role>-<hash>.md" effective_agent=null composition_source_fingerprint=null no_role_reason=null recorded_at=<time>' },
  '§2-16 launched codex': { list: 'ALLOWED', line: 'row-added agent_role_launch_records["<id>"] id=<id> worktree_id="wt-4466" instance_id="codex" cli_tool_id="codex" phase="launched" session_generation=<id> source="fallback" repository_id=null role_id=null role_name=null body_version=null body_fingerprint=null injection_fingerprint=null artifact_fingerprint=null adapter_id=null adapter_version=null wrapper_version=null artifact_path=null effective_agent=null composition_source_fingerprint=null no_role_reason="no-default" recorded_at=<time>' },
  '§2-16 launched codex with role': { list: 'ALLOWED', line: 'row-added agent_role_launch_records["<id>"] id=<id> worktree_id="wt-4466" instance_id="codex" cli_tool_id="codex" phase="launched" session_generation=<id> source="instance" repository_id="<repo>" role_id="<role>" role_name="r" body_version=1 body_fingerprint=<hash> injection_fingerprint=<hash> artifact_fingerprint=<hash> adapter_id="codex" adapter_version="1" wrapper_version="1" artifact_path="<dir>/home/.codex/cm-role-<hash>-<role>-<hash>.config.toml" effective_agent=null composition_source_fingerprint=null no_role_reason=null recorded_at=<time>' },
  '§2-16 requested claude': { list: 'ALLOWED', line: 'row-added agent_role_launch_records["<id>"] id=<id> worktree_id="wt-4466" instance_id="claude" cli_tool_id="claude" phase="requested" session_generation=<id> source="fallback" repository_id=null role_id=null role_name=null body_version=null body_fingerprint=null injection_fingerprint=null artifact_fingerprint=null adapter_id=null adapter_version=null wrapper_version=null artifact_path=null effective_agent=null composition_source_fingerprint=null no_role_reason="no-default" recorded_at=<time>' },
  '§2-16 requested claude with role': { list: 'ALLOWED', line: 'row-added agent_role_launch_records["<id>"] id=<id> worktree_id="wt-4466" instance_id="claude" cli_tool_id="claude" phase="requested" session_generation=<id> source="instance" repository_id="<repo>" role_id="<role>" role_name="r" body_version=1 body_fingerprint=<hash> injection_fingerprint=<hash> artifact_fingerprint=<hash> adapter_id="claude" adapter_version="1" wrapper_version="1" artifact_path="<dir>/home/.commandmate/agent-roles/claude/cm-role-<hash>-<role>-<hash>.md" effective_agent=null composition_source_fingerprint=null no_role_reason=null recorded_at=<time>' },
  '§2-16 requested codex': { list: 'ALLOWED', line: 'row-added agent_role_launch_records["<id>"] id=<id> worktree_id="wt-4466" instance_id="codex" cli_tool_id="codex" phase="requested" session_generation=<id> source="fallback" repository_id=null role_id=null role_name=null body_version=null body_fingerprint=null injection_fingerprint=null artifact_fingerprint=null adapter_id=null adapter_version=null wrapper_version=null artifact_path=null effective_agent=null composition_source_fingerprint=null no_role_reason="no-default" recorded_at=<time>' },
  '§2-16 requested codex with role': { list: 'ALLOWED', line: 'row-added agent_role_launch_records["<id>"] id=<id> worktree_id="wt-4466" instance_id="codex" cli_tool_id="codex" phase="requested" session_generation=<id> source="instance" repository_id="<repo>" role_id="<role>" role_name="r" body_version=1 body_fingerprint=<hash> injection_fingerprint=<hash> artifact_fingerprint=<hash> adapter_id="codex" adapter_version="1" wrapper_version="1" artifact_path="<dir>/home/.codex/cm-role-<hash>-<role>-<hash>.config.toml" effective_agent=null composition_source_fingerprint=null no_role_reason=null recorded_at=<time>' },
  // §2-9: a send with no brief uses the boundary up before it is known to have been sent.
  '§2-9 at claude': { list: 'CURRENT_EXTRA', dependsOn: '#4950', line: 'session_brief_boundaries["<id>"].settled_at: null -> <time> (worktree_id="wt-4466" instance_id="claude" cli_tool_id="claude" state="skipped")' },
  '§2-9 at codex': { list: 'CURRENT_EXTRA', line: 'session_brief_boundaries["<id>"].settled_at: null -> <time> (worktree_id="wt-4466" instance_id="codex" cli_tool_id="codex" state="skipped")' },
  '§2-9 reason claude': { list: 'CURRENT_EXTRA', dependsOn: '#4950', line: 'session_brief_boundaries["<id>"].skip_reason: null -> "off" (worktree_id="wt-4466" instance_id="claude" cli_tool_id="claude" state="skipped")' },
  '§2-9 reason codex': { list: 'CURRENT_EXTRA', line: 'session_brief_boundaries["<id>"].skip_reason: null -> "off" (worktree_id="wt-4466" instance_id="codex" cli_tool_id="codex" state="skipped")' },
  '§2-9 skipped claude': { list: 'CURRENT_EXTRA', dependsOn: '#4950', line: 'session_brief_boundaries["<id>"].state: "pending" -> "skipped" (worktree_id="wt-4466" instance_id="claude" cli_tool_id="claude" state="skipped")' },
  '§2-9 skipped codex': { list: 'CURRENT_EXTRA', line: 'session_brief_boundaries["<id>"].state: "pending" -> "skipped" (worktree_id="wt-4466" instance_id="codex" cli_tool_id="codex" state="skipped")' },
  // C, `relayId`: reserved before the launch, settled after the refusal.
  // 人 12-22 20:24、#4466 の約束の名指しの例外.
  'relay attempt claude': { list: 'ALLOWED', dependsOn: '#4950', line: 'session_relays["<id>"].bind_attempt_id: null -> <id> (to_worktree_id="wt-4466" to_instance_id="claude" send_state="unknown")' },
  'relay attempt codex': { list: 'ALLOWED', line: 'session_relays["<id>"].bind_attempt_id: null -> <id> (to_worktree_id="wt-4466" to_instance_id="codex" send_state="failed")' },
  'relay failed codex': { list: 'ALLOWED', line: 'session_relays["<id>"].send_state: "awaiting" -> "failed" (to_worktree_id="wt-4466" to_instance_id="codex" send_state="failed")' },
  'relay owner claude': { list: 'ALLOWED', dependsOn: '#4950', line: 'session_relays["<id>"].bind_owner: null -> <id> (to_worktree_id="wt-4466" to_instance_id="claude" send_state="unknown")' },
  'relay owner codex': { list: 'ALLOWED', line: 'session_relays["<id>"].bind_owner: null -> <id> (to_worktree_id="wt-4466" to_instance_id="codex" send_state="failed")' },
  'relay updated claude': { list: 'ALLOWED', dependsOn: '#4950', line: 'session_relays["<id>"].updated_at: <time> -> <time> (to_worktree_id="wt-4466" to_instance_id="claude" send_state="unknown")' },
  'relay updated codex': { list: 'ALLOWED', line: 'session_relays["<id>"].updated_at: <time> -> <time> (to_worktree_id="wt-4466" to_instance_id="codex" send_state="failed")' },
  // D, `ask`: reserved before the launch, settled after the refusal.
  // 人 12-22 20:24、#4466 の約束の名指しの例外.
  'ask codex': { list: 'ALLOWED', line: 'row-added ask_correlations["<id>"] ask_id=<id> worktree_id="wt-4466" instance_id="codex" cli_tool_id="codex" body_digest=<hash> send_state="not_sent" sent_message_id=null native_session_id=null native_input_id=null native_turn_key=null assistant_message_ids="[]" turn_open_at_send=null notified=0 duplicate_seen=0 absorbed_seen=0 reply_digest=null reply_length=null attribution_state="unmatched" reason="not_sent" created_at=<time> updated_at=<time>' },
  // Nothing was typed, and the send is read as `unknown`. claude only. The size of the brief follows
  // its wording, which is not this ledger's subject.
  '#4950 brief at': { list: 'KNOWN_LIMIT', dependsOn: '#4950', line: 'session_brief_boundaries["<id>"].settled_at: null -> <time> (worktree_id="wt-4466" instance_id="claude" cli_tool_id="claude" state="unknown")' },
  '#4950 brief bytes': { list: 'KNOWN_LIMIT', dependsOn: '#4950', line: 'session_brief_boundaries["<id>"].brief_bytes: null -> <bytes> (worktree_id="wt-4466" instance_id="claude" cli_tool_id="claude" state="unknown")' },
  '#4950 brief claim': { list: 'KNOWN_LIMIT', dependsOn: '#4950', line: 'session_brief_boundaries["<id>"].claim_token: null -> <claim> (worktree_id="wt-4466" instance_id="claude" cli_tool_id="claude" state="unknown")' },
  '#4950 brief mode': { list: 'KNOWN_LIMIT', dependsOn: '#4950', line: 'session_brief_boundaries["<id>"].brief_mode: null -> "on" (worktree_id="wt-4466" instance_id="claude" cli_tool_id="claude" state="unknown")' },
  '#4950 brief outcome': { list: 'KNOWN_LIMIT', dependsOn: '#4950', line: 'session_brief_boundaries["<id>"].last_outcome: null -> "unknown" (worktree_id="wt-4466" instance_id="claude" cli_tool_id="claude" state="unknown")' },
  '#4950 brief state': { list: 'KNOWN_LIMIT', dependsOn: '#4950', line: 'session_brief_boundaries["<id>"].state: "pending" -> "unknown" (worktree_id="wt-4466" instance_id="claude" cli_tool_id="claude" state="unknown")' },
  '#4950 relay hold': { list: 'KNOWN_LIMIT', dependsOn: '#4950', line: 'session_relays["<id>"].hold_reason: null -> "send_unknown" (to_worktree_id="wt-4466" to_instance_id="claude" send_state="unknown")' },
  '#4950 relay state': { list: 'KNOWN_LIMIT', dependsOn: '#4950', line: 'session_relays["<id>"].send_state: "awaiting" -> "unknown" (to_worktree_id="wt-4466" to_instance_id="claude" send_state="unknown")' },
  '#4950 ask': { list: 'KNOWN_LIMIT', dependsOn: '#4950', line: 'row-added ask_correlations["<id>"] ask_id=<id> worktree_id="wt-4466" instance_id="claude" cli_tool_id="claude" body_digest=<hash> send_state="send_unknown" sent_message_id=null native_session_id=null native_input_id=null native_turn_key=null assistant_message_ids="[]" turn_open_at_send=null notified=0 duplicate_seen=0 absorbed_seen=0 reply_digest=null reply_length=null attribution_state="pending" reason=null created_at=<time> updated_at=<time>' },
} as const satisfies Record<string, LedgerEntry>;

export type LedgerId = keyof typeof LEDGER;
export type Tool = 'claude' | 'codex';

export const STAGES = [
  'foreign session',
  'launched, composer never shown',
  'launched, composer gone',
  'role refused',
  'role launched, composer gone',
  'no brief, composer missing',
  'tool had exited, relaunched, composer never shown',
  'brief claimed, composer missing',
  'explicit brief, composer missing',
  'relay, composer missing',
  'ask, composer missing',
] as const;
export type Stage = (typeof STAGES)[number];

export interface Refusal {
  status: number;
  sendOutcome: 'not_sent' | 'unknown';
  /** The `reason` of the send's own record, and the part of the answer that says which check refused. */
  reason: string | null;
  refusal: string;
  /** The screens the product read, in order: a stage that collapses into another reads others. */
  screens: string[];
  tables: number;
  places: string[];
  /** Whether a transaction was left open: its rows would be read here and lost later. */
  inTransaction: boolean;
  /** Anything that reached a pane but a launch line and a named key. The stage did not refuse in time. */
  typed: string[];
  /** Writes that hold any character of the body, in a row or in a file. */
  bodyWrites: string[];
  /** Commands the fake does not know, and commands it knows that failed: the stage is void. */
  unknownCommands: string[];
  failedCommands: string[];
  /** Writes in none of the lists, or in two, with their content. */
  unlisted: string[];
  writes: Partial<Record<LedgerId, number>>;
}

const ARCHIVED = { '§2-4 last message': 1, '§2-4 last message at': 1 } as const;
const FILES_CLAUDE = { '§2-6 claude dir': 1, '§2-6 claude hooks dir': 1, '§2-6 claude hooks': 1 } as const;
const FILES_CODEX = { '§2-6 codex dir': 1, '§2-6 codex script dir': 1, '§2-6 codex script': 1, '§2-6 codex hooks': 1 } as const;
const ANSWER_CODEX = { '§2-10 answer': 1, '§2-10 position': 1, '§2-10 updated': 1 } as const;
const LAUNCH_CLAUDE = { '§2-1 incarnation': 1, '§2-4 archived claude': 1, ...ARCHIVED, ...FILES_CLAUDE } as const;
const LAUNCH_CODEX = {
  '§2-1 incarnation': 1, '§2-3 launch codex': 1, '§2-4 archived codex': 1, ...ARCHIVED, '§2-5 initial branch': 1,
  ...FILES_CODEX, ...ANSWER_CODEX, '§2-12 attempts': 1, '§2-12 outcome': 1,
} as const;
const RECORDS_CODEX = { '§2-16 requested codex': 1, '§2-16 launched codex': 1 } as const;
const UNKNOWN_BRIEF_CLAUDE = {
  '#4950 brief state': 1, '#4950 brief outcome': 1, '#4950 brief at': 1, '#4950 brief claim': 1, '#4950 brief mode': 1, '#4950 brief bytes': 1,
} as const;

/** How each check answers: the HTTP status, the outcome, the send record's reason and the text. */
const FOREIGN = { status: 409, sendOutcome: 'not_sent', reason: 'foreign-session', refusal: 'belongs to another CommandMate server' } as const;
const STARTING = { status: 503, sendOutcome: 'not_sent', reason: 'session-starting', refusal: 'did not reach its input prompt within 60s' } as const;
const NO_ROLE = {
  status: 409, sendOutcome: 'not_sent', reason: 'role-condition-failed', refusal: 'This server has no record of what the running process was started with',
} as const;
/** #4950: nothing was typed, and it says `unknown`. */
const CLAUDE_WAIT = { status: 500, sendOutcome: 'unknown', reason: 'send-error', refusal: 'Prompt detection timeout (10000ms)' } as const;
const CODEX_WAIT = {
  status: 500, sendOutcome: 'not_sent', reason: 'prompt-not-ready',
  refusal: 'Codex prompt not ready: timed out waiting for the input prompt before sending',
} as const;

type Expected = Pick<Refusal, 'status' | 'sendOutcome' | 'reason' | 'refusal' | 'screens' | 'writes'>;

const EXPECTED: Record<Stage, Record<Tool, Expected>> = {
  'foreign session': {
    claude: { ...FOREIGN, screens: [], writes: { '§2-1 incarnation': 1 } },
    codex: { ...FOREIGN, screens: [], writes: { '§2-1 incarnation': 1 } },
  },
  'launched, composer never shown': {
    claude: { ...STARTING, screens: ['loading'], writes: { ...LAUNCH_CLAUDE, '§2-3 launch claude': 1, '§2-16 requested claude': 1 } },
    codex: { ...CODEX_WAIT, screens: ['loading'], writes: { ...LAUNCH_CODEX, ...RECORDS_CODEX } },
  },
  'launched, composer gone': {
    claude: {
      ...CLAUDE_WAIT, screens: ['composer', 'loading'],
      writes: {
        ...LAUNCH_CLAUDE, '§2-3 launch claude': 1, '§2-5 initial branch': 1,
        '§2-16 requested claude': 1, '§2-16 launched claude': 1, ...UNKNOWN_BRIEF_CLAUDE,
      },
    },
    codex: { ...CODEX_WAIT, screens: ['composer', 'loading'], writes: { ...LAUNCH_CODEX, ...RECORDS_CODEX } },
  },
  'role refused': {
    claude: { ...NO_ROLE, screens: ['composer'], writes: { '§2-1 incarnation': 1, '§2-2 role claude': 1 } },
    codex: { ...NO_ROLE, screens: ['composer'], writes: { '§2-1 incarnation': 1, '§2-2 role codex': 1 } },
  },
  'role launched, composer gone': {
    claude: {
      ...CLAUDE_WAIT, screens: ['composer', 'loading'],
      writes: {
        ...LAUNCH_CLAUDE, '§2-2 role claude': 1, '§2-3 launch claude': 1, '§2-5 initial branch': 1,
        '§2-6 claude roles dir': 1, '§2-6 claude roles tool dir': 1, '§2-6 claude role': 1,
        '§2-16 requested claude with role': 1, '§2-16 launched claude with role': 1, ...UNKNOWN_BRIEF_CLAUDE,
      },
    },
    codex: {
      ...CODEX_WAIT, screens: ['composer', 'loading'],
      writes: {
        ...LAUNCH_CODEX, '§2-2 role codex': 1, '§2-6 codex role': 1,
        '§2-16 requested codex with role': 1, '§2-16 launched codex with role': 1,
      },
    },
  },
  'no brief, composer missing': {
    claude: { ...CLAUDE_WAIT, screens: ['loading'], writes: { '§2-9 skipped claude': 1, '§2-9 reason claude': 1, '§2-9 at claude': 1 } },
    codex: { ...CODEX_WAIT, screens: ['loading'], writes: { ...ANSWER_CODEX, '§2-9 skipped codex': 1, '§2-9 reason codex': 1, '§2-9 at codex': 1 } },
  },
  // claude is started anew by the route (its `isRunning` reads the pane); codex relaunches inside the send (§2-15).
  'tool had exited, relaunched, composer never shown': {
    claude: {
      ...STARTING, screens: ['exited', 'loading'],
      writes: {
        ...LAUNCH_CLAUDE, '§2-3 launch claude again': 1, '§2-3 superseded claude': 1, '§2-3 superseded at claude': 1, '§2-16 requested claude': 1,
      },
    },
    codex: {
      ...CODEX_WAIT, screens: ['exited', 'loading'],
      writes: {
        '§2-1 incarnation': 1, '§2-3 auto_restart codex': 1, '§2-3 superseded codex': 1, '§2-3 superseded at codex': 1,
        '§2-4 archived codex': 1, ...ARCHIVED, ...FILES_CODEX,
        '§2-10 answer of the exited tool': 1, '§2-10 position of the exited tool': 1, '§2-10 updated': 1,
        '§2-12 attempts superseded': 1, '§2-12 outcome superseded': 1, ...RECORDS_CODEX,
      },
    },
  },
  'brief claimed, composer missing': {
    claude: { ...CLAUDE_WAIT, screens: ['loading'], writes: { '§2-1 incarnation': 1, ...UNKNOWN_BRIEF_CLAUDE } },
    codex: { ...CODEX_WAIT, screens: ['loading'], writes: { '§2-1 incarnation': 1, ...ANSWER_CODEX, '§2-12 attempts': 1, '§2-12 outcome': 1 } },
  },
  'explicit brief, composer missing': {
    claude: { ...CLAUDE_WAIT, screens: ['loading'], writes: { '§2-1 incarnation': 1, '§2-14 explicit claude': 1, ...UNKNOWN_BRIEF_CLAUDE } },
    codex: {
      ...CODEX_WAIT, screens: ['loading'],
      writes: { '§2-1 incarnation': 1, '§2-14 explicit codex': 1, ...ANSWER_CODEX, '§2-12 attempts': 1, '§2-12 outcome': 1 },
    },
  },
  'relay, composer missing': {
    claude: {
      ...CLAUDE_WAIT, screens: ['loading'],
      writes: {
        '§2-1 incarnation': 1, 'relay attempt claude': 1, 'relay owner claude': 1, 'relay updated claude': 1,
        '#4950 relay state': 1, '#4950 relay hold': 1,
      },
    },
    codex: {
      ...CODEX_WAIT, screens: ['loading'],
      writes: {
        '§2-1 incarnation': 1, ...ANSWER_CODEX, 'relay attempt codex': 1, 'relay owner codex': 1, 'relay updated codex': 1, 'relay failed codex': 1,
      },
    },
  },
  'ask, composer missing': {
    claude: { ...CLAUDE_WAIT, screens: ['loading'], writes: { '§2-1 incarnation': 1, '#4950 ask': 1 } },
    codex: { ...CODEX_WAIT, screens: ['loading'], writes: { '§2-1 incarnation': 1, ...ANSWER_CODEX, 'ask codex': 1 } },
  },
};

export function expectedRefusal(stage: Stage, tool: Tool): Refusal {
  const { screens, writes, ...answer } = EXPECTED[stage][tool];
  return {
    ...answer, screens: [...screens], tables: TABLE_COUNT, places: [...PLACES], inTransaction: false,
    typed: [], bodyWrites: [], unknownCommands: [], failedCommands: [], unlisted: [], writes: { ...writes },
  };
}

/** The expectation of one row of the table, as `defineTableTest` asks for it. */
export function refusalOracle(row: Readonly<Record<string, unknown>>): Refusal {
  return expectedRefusal(row.stage as Stage, row.tool as Tool);
}
