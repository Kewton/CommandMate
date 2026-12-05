/**
 * The effects the oracles of Issue #4354 name (S19, plan A): the rows a write of mem or of a hand-off
 * leaves, with the value of every column that moves, written from the design alone (no src/ import).
 *
 * Bound names (the run binds them; `db-diff-4354.ts` {@link bound}):
 *   - `repo`: the repository the fixture registered; `item`: the item the answer names (or the fixture's);
 *   - `wtInc`, `inc`: the incarnation of the worktree and of the instance `claude` as their rows hold it
 *     after the row (each a random token, free in its own row: `ANY_COLUMNS`);
 *   - `request`, `proposal`, `fingerprint`: a hand-off's request and proposal as their answers name them;
 *     `boundary`: the conversation the fixture opened.
 */
import { ANY, bound, json, type Cell, type Effect } from './db-diff-4354';

/** `MEM_SECRET_RULES_VERSION` (`mem-store-4221.md` §8: the rules a write is checked under, version 1). */
export const RULES_VERSION = 1;
/** A hand-off's windows (`mem-ui-4227.md` §4.1: the agent has 5 minutes, the request lives an hour). */
export const AGENT_WINDOW_MS = 5 * 60 * 1000;
export const REQUEST_TTL_MS = 60 * 60 * 1000;

/** `lookupActor` / `getOrCreateWorktreeIncarnation`: the worktree's lifetime, made at `at` (PM's decision Q1). */
export const worktreeLifetimeAdded = (worktreeId: string, at: number): Effect => ({
  table: 'mem_worktree_incarnations',
  op: 'added',
  key: { worktree_id: worktreeId },
  values: { incarnation: ANY, created_at: at },
});

/** `settleActorIncarnation` for an instance with none (a row older than v66): `lazy`, made at `at`. */
export const instanceLifetimeAdded = (worktreeId: string, instanceId: string, cliToolId: string, at: number): Effect => ({
  table: 'mem_instance_incarnations',
  op: 'added',
  key: { worktree_id: worktreeId, instance_id: instanceId },
  values: { cli_tool_id: cliToolId, incarnation: ANY, created_at: at, issued_by: 'lazy' },
});

export interface NewItem {
  worktreeId: string;
  kind: string;
  text: string;
  /** The stored condition (compared parsed), or null. */
  closeWhen: Record<string, unknown> | null;
  promoteTo: string | null;
  quote?: string | null;
  quoteAt?: number | null;
  evidence?: string[];
  /** The writer (`agent` for the CLI, the API and a proposer; `human` for the screen). */
  by: 'agent' | 'human';
  instanceId: string;
  cliToolId: string;
  /** The idempotency key, or null; with a key the fingerprint is a hash ({@link ANY}). */
  key: Cell;
  at: number;
}

/** `createMemItem`: one `open` row, version 1, checked under the current rules, at `at`. */
export const itemAdded = (item: NewItem): Effect => ({
  table: 'mem_items',
  op: 'added',
  key: { id: bound('item') },
  values: {
    repository_id: bound('repo'),
    branch: 'main',
    kind: item.kind,
    state: 'open',
    text: item.text,
    close_when: item.closeWhen === null ? null : json(item.closeWhen),
    promote_to: item.promoteTo,
    quote: item.quote ?? null,
    quote_at: item.quoteAt ?? null,
    evidence: json(item.evidence ?? []),
    origin_worktree_id: item.worktreeId,
    origin_worktree_incarnation: bound('wtInc'),
    origin_instance_id: item.instanceId,
    origin_cli_tool_id: item.cliToolId,
    origin_incarnation: bound('inc'),
    origin_session_generation: null,
    created_by: item.by,
    updated_by: item.by,
    updated_by_instance: item.instanceId,
    version: 1,
    checked_rules_version: RULES_VERSION,
    created_at: item.at,
    updated_at: item.at,
    closed_at: null,
    close_reason: null,
    close_note: null,
    idempotency_key: item.key,
    request_fingerprint: item.key === null ? null : ANY,
  },
});

export interface ItemUpdate {
  /** The columns the update writes (text, close_when, …), by their stored values. */
  values: Record<string, Cell>;
  version: number;
  /** `agent` (CLI, API) writes its instance; a person (the screen, an approved proposal) writes none. */
  by: 'agent' | 'human';
  instanceId: string;
  at: number;
  /** The checked version left (the current rules' unless a withheld field stays withheld). */
  checkedRulesVersion?: number;
}

/** `updateMemItem` on an item row: the fields, the version + 1, the writer, the time, the checked version. */
export const itemChanged = (update: ItemUpdate, id: Cell = bound('item')): Effect => ({
  table: 'mem_items',
  op: 'changed',
  key: { id },
  values: {
    ...update.values,
    updated_at: update.at,
    version: update.version,
    updated_by: update.by,
    updated_by_instance: update.by === 'agent' ? update.instanceId : null,
    checked_rules_version: update.checkedRulesVersion ?? RULES_VERSION,
  },
});

export interface HandoffRun {
  worktreeId: string;
  instanceId: string;
  at: number;
  /** The proposal: its op, item, kind, base version and stored payload; null when it was refused. */
  proposal: { op: 'add' | 'update'; itemId: Cell; kind: string; baseVersion: number | null; payload: Record<string, unknown> } | null;
  /**
   * What its approval left on the proposal: `applied` (the item and its version), or the store's
   * refusal as `failed` / `conflict` with the code as its reason.
   */
  outcome?: { state: 'applied'; itemId: Cell; version: number } | { state: 'failed' | 'conflict'; reason: string };
}

/**
 * A hand-off from the screen in one window (`request.ts`, `proposals.ts`, `decide.ts`): the request
 * (create), the proposal (propose: the request's version + 1), done (`reviewing`, version + 1), the
 * approval (the request `applying` then `reviewing`, version + 2; the proposal `approved` then settled).
 * The net rows are the request and the proposal added with their last values; the rewrites are the
 * request's four changes after its insert and the proposal's two after its own.
 */
export function handoffEffects(run: HandoffRun): { effects: Effect[]; rewrites: number } {
  const decided = run.proposal !== null;
  const request: Effect = {
    table: 'mem_handoff_requests',
    op: 'added',
    key: { id: bound('request') },
    values: {
      repository_id: bound('repo'),
      branch: 'main',
      detached: 0,
      target_worktree_id: run.worktreeId,
      target_worktree_incarnation: bound('wtInc'),
      instance_id: run.instanceId,
      cli_tool_id: 'claude',
      instance_incarnation: bound('inc'),
      instance_on_roster: 1,
      boundary_id: bound('boundary'),
      state: decided ? 'reviewing' : 'awaiting_agent',
      send_state: 'unsent',
      apply_token: null,
      end_token: null,
      end_forced: 0,
      outcome: null,
      outcome_reason: null,
      agent_deadline_at: run.at + AGENT_WINDOW_MS,
      extensions: 0,
      expires_at: run.at + REQUEST_TTL_MS,
      agent_done_at: decided ? run.at : null,
      ended_at: null,
      created_at: run.at,
      updated_at: run.at,
      version: decided ? 5 : 1,
    },
  };
  if (!run.proposal || !run.outcome) return { effects: [request], rewrites: 0 };
  const applied = run.outcome.state === 'applied';
  const proposal: Effect = {
    table: 'mem_handoff_proposals',
    op: 'added',
    key: { id: bound('proposal') },
    values: {
      request_id: bound('request'),
      op: run.proposal.op,
      item_id: run.proposal.itemId,
      kind: run.proposal.kind,
      base_version: run.proposal.baseVersion,
      revision: 1,
      payload: json(run.proposal.payload),
      fingerprint: bound('fingerprint'),
      author_instance_id: run.instanceId,
      author_incarnation: bound('inc'),
      state: run.outcome.state,
      state_reason: applied ? null : (run.outcome as { reason: string }).reason,
      apply_token: null,
      approved_fingerprint: applied ? bound('fingerprint') : null,
      applied_item_id: applied ? (run.outcome as { itemId: Cell }).itemId : null,
      applied_version: applied ? (run.outcome as { version: number }).version : null,
      checked_rules_version: RULES_VERSION,
      created_at: run.at,
      decided_at: run.at,
      updated_at: run.at,
    },
  };
  return { effects: [request, proposal], rewrites: 6 };
}

/**
 * `closeMemItemByCondition` (`mem-db.ts`): the item `closed` by its condition at `at`, version + 1,
 * written by the server (no instance). Called straight it leaves this row only.
 */
export const itemClosedByCondition = (version: number, at: number, id: Cell = bound('item')): Effect => ({
  table: 'mem_items',
  op: 'changed',
  key: { id },
  values: { state: 'closed', closed_at: at, close_reason: 'condition', updated_at: at, version, updated_by: 'server', updated_by_instance: null },
});

export interface ConditionClose {
  /** The item's version the evaluation read (the version before the close). */
  evaluatedVersion: number;
  /** The stored condition, compared parsed (the record copies the item's text). */
  condition: Record<string, unknown>;
  type: string;
  /** The observation the record keeps (`mem-close-when-4222.md` §3.2: `{ source, observedAt, facts }`). */
  observation: unknown;
  endReason: string;
  outcome: 'success' | 'failure' | 'unknown';
  trigger: 'list' | 'check' | 'brief' | 'preview';
  triggeredBy: { worktreeId: string; instanceId: string | null } | null;
  /** The item's owner, as its row holds it (the notice copies it). */
  owner: { worktreeId: string; instanceId: string; cliToolId: string; worktreeInc?: Cell; inc?: Cell };
  itemCreatedAt: number;
  at: number;
  id?: Cell;
  /** The item's branch (the notice copies it); `main` by default. */
  branch?: string;
}

/**
 * The write's evaluation closing one item by its condition (`closeItemByCondition`, `mem-close-db.ts`,
 * design `mem-close-when-4222.md` §3.2): the item's row (above), its end record and its notice, in one
 * transaction. The notice's id is a random token ({@link ANY}); the retention's prune removes nothing here.
 */
export function closedByCondition(close: ConditionClose): Effect[] {
  const id = close.id ?? bound('item');
  return [
    itemClosedByCondition(close.evaluatedVersion + 1, close.at, id),
    {
      table: 'mem_close_records',
      op: 'added',
      key: { item_id: id },
      values: {
        condition_json: json(close.condition),
        condition_type: close.type,
        evaluated_version: close.evaluatedVersion,
        observation_json: json(close.observation),
        end_reason: close.endReason,
        outcome: close.outcome,
        trigger: close.trigger,
        triggered_by_worktree_ref: close.triggeredBy?.worktreeId ?? null,
        triggered_by_instance_id: close.triggeredBy?.instanceId ?? null,
        closed_at: close.at,
      },
    },
    {
      table: 'mem_notices',
      op: 'added',
      key: { item_id: id },
      values: {
        id: ANY,
        repository_id: bound('repo'),
        branch: close.branch ?? 'main',
        origin_worktree_ref: close.owner.worktreeId,
        origin_worktree_incarnation: close.owner.worktreeInc ?? bound('wtInc'),
        origin_instance_id: close.owner.instanceId,
        origin_cli_tool_id: close.owner.cliToolId,
        origin_incarnation: close.owner.inc ?? bound('inc'),
        item_created_at: close.itemCreatedAt,
        state: 'pending',
        attempt_id: null,
        attempt_audience: null,
        uncertain_count: 0,
        acknowledged_at: null,
        acknowledged_by: null,
        acknowledged_instance_id: null,
        acknowledged_incarnation: null,
        version: 1,
        created_at: close.at,
      },
    },
  ];
}
