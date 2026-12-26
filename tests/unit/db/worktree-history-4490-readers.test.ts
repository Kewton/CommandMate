/**
 * Issue #4490 PR1 — who reads the history of a deleted worktree (design
 * `design-4490-pr1-v4.md` §4b・§6, invariants I5・I10).
 *
 * I10 (structural, syntactic): every SQL string in src/ (migrations aside) that
 * reads or deletes one of the history tables, and every caller of a by-id
 * reader of them, is listed here with the one treatment it gives an archived
 * row. The list is compared with what the TypeScript parser finds, in both
 * directions, and each treatment that can be seen in the source is checked in
 * the source (a `live-filter` row must carry the live predicate, a `live-id`
 * row must filter by a worktree column, …). The behaviour behind each
 * treatment is pinned by the other #4490 suites (named per treatment below).
 * Negative controls: an unlisted read and a row whose source does not carry its
 * treatment are both reported.
 *
 * I5 (behavioural): after a worktree is deleted and re-created at the same
 * path under the same ID, every reader that takes a live worktree ID answers
 * none of the old history.
 *
 * @vitest-environment node
 */

import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'fs';
import path from 'path';
import ts from 'typescript';
import Database from 'better-sqlite3';
import { runMigrations } from '@/lib/db/db-migrations';
import { deleteWorktreesByIds } from '@/lib/db/worktree-db';
import { getActiveTask, getActiveTaskForInstance, getVerifiableTask, listTasks, listTasksForExtraSession } from '@/lib/db/tasks-db';
import {
  getRunningVerificationRun,
  listVerificationRuns,
  listVerificationRunsForPeriod,
} from '@/lib/db/verification-db';
import { getPendingTimerCountByWorktree, getTimersByWorktree } from '@/lib/db/timer-db';
import {
  getLastAssistantMessageAt,
  getLastMessage,
  getLastUserMessage,
  getMessages,
  findMessageByRequestId,
  findUserMessageByOperationKey,
} from '@/lib/db/chat-db';
import { getMemosByWorktreeId } from '@/lib/db/memo-db';
import { getTodosByWorktreeId } from '@/lib/db/worktree-todo-db';
import { getLatestRoleLaunchRecords } from '@/lib/db/agent-roles-db';
import {
  countHeldRelays,
  countRelays,
  listOpenRelaysForWorktree,
  listOpenRelaysFrom,
  listOpenRelaysTo,
  listRelaysWithDeliveryHold,
} from '@/lib/db/relay-db';

// ---------------------------------------------------------------------------
// The scanner (syntactic)
// ---------------------------------------------------------------------------

const ROOT = process.cwd();

/** The history tables of design §1 (and gates, which follow their run). */
const HISTORY_TABLES = [
  'verification_runs',
  'verification_gate_results',
  'tasks',
  'execution_logs',
  'session_relays',
  'chat_messages',
  'agent_session_costs',
  'agent_role_launch_records',
  'ask_correlations',
  'worktree_memos',
  'worktree_todos',
  'timer_messages',
];

/** The by-id readers of history rows whose callers are listed too (§4b). */
const BY_ID_READERS = [
  'getTask',
  'getVerificationRun',
  'getMessageById',
  'getActiveMessageWithRowId',
  'getMemoById',
  'getTodoById',
  'getTimerById',
  'getAskCorrelation',
];

const TABLE_RE = new RegExp(`\\b(?:FROM|JOIN)\\s+"?(${HISTORY_TABLES.join('|')})\\b`, 'g');

interface Found {
  key: string;
  /** The SQL literal (sql rows) or the call expression (call rows). */
  text: string;
  /** The whole top-level declaration the hit is in. */
  scope: string;
}

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'migrations' && entry.name !== 'node_modules') sourceFiles(full, out);
    } else if (/\.tsx?$/.test(entry.name) && !entry.name.endsWith('.d.ts')) {
      out.push(full);
    }
  }
  return out;
}

/** The name of the top-level declaration `node` is in (`<top>` at module level). */
function topLevel(node: ts.Node, sf: ts.SourceFile): { name: string; text: string } {
  let current: ts.Node = node;
  while (current.parent && current.parent !== sf) current = current.parent;
  let name = '<top>';
  if (ts.isFunctionDeclaration(current) && current.name) name = current.name.text;
  else if (ts.isClassDeclaration(current) && current.name) name = current.name.text;
  else if (ts.isVariableStatement(current)) {
    const decl = current.declarationList.declarations[0];
    if (decl && ts.isIdentifier(decl.name)) name = decl.name.text;
  }
  return { name, text: current.getText(sf) };
}

/** Scan one source text: SQL literals reading a history table, and calls of the by-id readers. */
function scanSource(file: string, source: string): { sql: Found[]; calls: Found[] } {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const sql: Found[] = [];
  const calls: Found[] = [];
  const counts = new Map<string, number>();
  const keyed = (base: string): string => {
    const n = (counts.get(base) ?? 0) + 1;
    counts.set(base, n);
    return n === 1 ? base : `${base}#${n}`;
  };
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateExpression(node)) {
      const text = node.getText(sf);
      const tables = new Set<string>();
      for (const match of text.matchAll(TABLE_RE)) tables.add(match[1]);
      if (tables.size > 0) {
        const scope = topLevel(node, sf);
        for (const table of tables) sql.push({ key: keyed(`${file}::${scope.name}::${table}`), text, scope: scope.text });
      }
      return;
    }
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && BY_ID_READERS.includes(node.expression.text)) {
      const scope = topLevel(node, sf);
      calls.push({ key: keyed(`${file}::${scope.name}::${node.expression.text}()`), text: node.getText(sf), scope: scope.text });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { sql, calls };
}

let scanned: { sql: Found[]; calls: Found[] };
beforeAll(() => {
  const sql: Found[] = [];
  const calls: Found[] = [];
  for (const file of sourceFiles(path.join(ROOT, 'src'))) {
    const rel = path.relative(ROOT, file).split(path.sep).join('/');
    const found = scanSource(rel, fs.readFileSync(file, 'utf8'));
    sql.push(...found.sql);
    calls.push(...found.calls);
  }
  scanned = { sql, calls };
});

// ---------------------------------------------------------------------------
// The treatments, and what each looks like in the source
// ---------------------------------------------------------------------------

/**
 * What a reader does with an archived row. The behaviour behind each is pinned
 * by the suite named in its comment.
 */
type SqlTreatment =
  /** Filters by a worktree column bound to a live worktree ID the caller holds (I5 below). */
  | 'live-id'
  /** Carries the live predicate (`liveWorktreeSql` / `LIVE_RELAY_SQL`): -frozen, -relay, -api. */
  | 'live-filter'
  /** The judge of the 410 itself (`archived-record.ts`): -api. */
  | 'judge'
  /** By record id; its callers are listed in CALLS. */
  | 'by-id'
  /** Only rows in flight (running / pending), which the delete closed: the table test (oracle terminals). */
  | 'in-flight'
  /** Counts by period (metrics, the cost ledger by date): archived rows are counted (§6). */
  | 'counts'
  /** Grouped by worktree id; consumers look up live IDs only. */
  | 'keyed'
  /** By schedule id: a schedule is state and goes with its worktree. */
  | 'by-schedule'
  /** Gates read through a run already read. */
  | 'via-run'
  /** A person's delete by date (§4c: the cost ledger, archived included, as before). */
  | 'human-delete';

const SQL_LOOKS: Record<SqlTreatment, (row: Found) => boolean> = {
  'live-id': (row) =>
    /\b(?:\w+\.)?(?:worktree_id|from_worktree_id|to_worktree_id)\s*(?:=\s*(?:\?|@worktreeId|\w+\.id)|IN\s*\()/.test(row.text) ||
    /\$\{(?:where|clauses\.join|conditions\.join)/.test(row.text) && /worktree_id = \?/.test(row.scope),
  'live-filter': (row) => /LIVE_RELAY_SQL|liveWorktreeSql\(/.test(row.text) || /LIVE_RELAY_SQL|liveWorktreeSql\(/.test(row.scope),
  judge: (row) => /archivedWorktreeSql\(|archivedRelaySql\(/.test(row.text),
  'by-id': (row) => /WHERE\s+(?:\w+\.)?(?:id|ask_id)\s*=\s*\?/.test(row.text),
  'in-flight': (row) => /status\s*=\s*'(?:running|pending)'/.test(row.text),
  counts: (row) => /GROUP BY|WHERE date = \?|timestamp >= \?/.test(row.text) && !/worktree_id\s*=/.test(row.text),
  keyed: (row) => /(?:GROUP|PARTITION) BY worktree_id/.test(row.text),
  'by-schedule': (row) => /schedule_id\s*=\s*\?/.test(row.text),
  'via-run': (row) => /run_id\s*(?:=\s*\?|IN\s*\()/.test(row.text),
  'human-delete': (row) => /DELETE FROM \w+ WHERE date = \?/.test(row.text),
};

/** Every SQL read (or delete) of a history table in src/, with its treatment (I10). */
const SQL: Record<string, SqlTreatment> = {
  'src/app/api/worktrees/[id]/execution-logs/[logId]/route.ts::GET::execution_logs': 'live-id',
  'src/app/api/worktrees/[id]/execution-logs/route.ts::GET::execution_logs': 'live-id',
  'src/app/api/worktrees/[id]/schedules/[scheduleId]/route.ts::DELETE::execution_logs': 'by-schedule',
  'src/lib/brief/previous-end.ts::readPreviousEnd::chat_messages': 'live-id',
  'src/lib/db/agent-roles-db.ts::getAllLatestLaunchedRoles::agent_role_launch_records': 'keyed',
  'src/lib/db/agent-roles-db.ts::getLatestRoleLaunchRecords::agent_role_launch_records': 'live-id',
  'src/lib/db/agent-session-cost-db.ts::getAgentSessionCostsByDate::agent_session_costs': 'counts',
  'src/lib/db/agent-session-cost-db.ts::getDailyAgentCostSummary::agent_session_costs': 'counts',
  'src/lib/db/agent-session-cost-db.ts::deleteAgentSessionCostsByDate::agent_session_costs': 'human-delete',
  'src/lib/db/archived-record.ts::ARCHIVED_SQL::verification_runs': 'judge',
  'src/lib/db/archived-record.ts::ARCHIVED_SQL::tasks': 'judge',
  'src/lib/db/archived-record.ts::ARCHIVED_SQL::session_relays': 'judge',
  'src/lib/db/archived-record.ts::ARCHIVED_SQL::ask_correlations': 'judge',
  'src/lib/db/ask-correlation-db.ts::getAskCorrelation::ask_correlations': 'by-id',
  'src/lib/db/ask-correlation-db.ts::pruneAskCorrelations::ask_correlations': 'live-filter',
  'src/lib/db/ask-correlation-db.ts::pruneAskCorrelations::ask_correlations#2': 'live-id',
  'src/lib/db/chat-db.ts::getLastAssistantMessageAt::chat_messages': 'live-id',
  'src/lib/db/chat-db.ts::getLastMessageAtByInstance::chat_messages': 'keyed',
  'src/lib/db/chat-db.ts::getMessages::chat_messages': 'live-id',
  'src/lib/db/chat-db.ts::getLastUserMessage::chat_messages': 'live-id',
  'src/lib/db/chat-db.ts::findMessageByRequestId::chat_messages': 'live-id',
  'src/lib/db/chat-db.ts::findUserMessageByOperationKey::chat_messages': 'live-id',
  'src/lib/db/chat-db.ts::findUnkeyedUserMessages::chat_messages': 'live-id',
  'src/lib/db/chat-db.ts::getLastMessage::chat_messages': 'live-id',
  'src/lib/db/chat-db.ts::deleteMessageById::chat_messages': 'live-filter',
  // The daily summary: that day's messages, archived ones shown with "（削除済み）" (§6).
  'src/lib/db/chat-db.ts::getMessagesByDateRange::chat_messages': 'live-filter',
  'src/lib/db/chat-db.ts::getMessageById::chat_messages': 'by-id',
  'src/lib/db/chat-db.ts::markPendingPromptsAsAnswered::chat_messages': 'live-id',
  'src/lib/db/chat-db.ts::recordAnsweredPrompt::chat_messages': 'live-id',
  'src/lib/db/chat-db.ts::getActiveMessageWithRowId::chat_messages': 'by-id',
  'src/lib/db/chat-db.ts::RELAY_PARENT_RANGE_SQL::chat_messages': 'live-id',
  'src/lib/db/chat-db.ts::getLastUserMessageForInstance::chat_messages': 'live-id',
  'src/lib/db/chat-db.ts::getLatestOpenPromptMessage::chat_messages': 'live-id',
  'src/lib/db/mem-close-db.ts::readScheduleRunStatus::execution_logs': 'live-filter',
  'src/lib/db/memo-db.ts::getMemosByWorktreeId::worktree_memos': 'live-id',
  'src/lib/db/memo-db.ts::getMemoById::worktree_memos': 'by-id',
  'src/lib/db/memo-db.ts::deleteMemo::worktree_memos': 'live-filter',
  'src/lib/db/relay-bind-db-delivery.ts::isCurrentRelayPayloadAttempt::session_relays': 'live-filter',
  'src/lib/db/relay-bind-db-delivery.ts::recoverInterruptedRelayDeliveryRefs::session_relays': 'live-filter',
  'src/lib/db/relay-bind-db-delivery.ts::listRelaysWithDeliveryHold::session_relays': 'live-filter',
  'src/lib/db/relay-bind-db-pending.ts::replaceRelayPromptWithReply::session_relays': 'live-filter',
  'src/lib/db/relay-bind-db-pending.ts::promoteRelayPendingReply::session_relays': 'live-filter',
  'src/lib/db/relay-bind-db-pending.ts::replaceRelayPromptWithPendingReply::session_relays': 'live-filter',
  'src/lib/db/relay-bind-db-pending.ts::countHeldRelays::session_relays': 'live-filter',
  'src/lib/db/relay-bind-db.ts::listDeliverableRelayPayloads::session_relays': 'live-filter',
  'src/lib/db/relay-bind-db.ts::getRelayPendingPayload::session_relays': 'live-filter',
  'src/lib/db/relay-bind-db.ts::getRelayBinding::session_relays': 'live-filter',
  'src/lib/db/relay-bind-db.ts::listOpenBoundRelays::session_relays': 'live-filter',
  'src/lib/db/relay-bind-db.ts::appendRelayHeldCandidate::session_relays': 'live-filter',
  'src/lib/db/relay-db-base.ts::getRelayById::session_relays': 'live-filter',
  // Scoped to a worktree: live predicate; unscoped: the metric of what happened (counts).
  'src/lib/db/relay-db-count.ts::countRelays::session_relays': 'live-filter',
  'src/lib/db/relay-db-hold.ts::readResolvableHold::session_relays': 'live-filter',
  'src/lib/db/relay-db.ts::listOpenRelaysTo::session_relays': 'live-filter',
  'src/lib/db/relay-db.ts::listOpenRelaysFrom::session_relays': 'live-filter',
  'src/lib/db/relay-db.ts::listOpenRelaysForWorktree::session_relays': 'live-filter',
  'src/lib/db/relay-db.ts::countOpenRelaysBetween::session_relays': 'live-filter',
  'src/lib/db/relay-db.ts::getRelayPromptSignature::session_relays': 'live-filter',
  'src/lib/db/relay-db.ts::listExpiredOpenRelays::session_relays': 'live-filter',
  'src/lib/db/relay-db.ts::listClosedRelaysWithPendingPayload::session_relays': 'live-filter',
  'src/lib/db/tasks-db.ts::getTask::tasks': 'by-id',
  'src/lib/db/tasks-db.ts::listTasks::tasks': 'live-id',
  'src/lib/db/tasks-db.ts::getActiveTask::tasks': 'live-id',
  'src/lib/db/tasks-db.ts::getVerifiableTask::tasks': 'live-id',
  'src/lib/db/tasks-db.ts::listTasksForExtraSession::tasks': 'live-id',
  'src/lib/db/tasks-db.ts::getActiveTaskForInstance::tasks': 'live-id',
  'src/lib/db/timer-db.ts::getTimersByWorktree::timer_messages': 'live-id',
  'src/lib/db/timer-db.ts::getTimerById::timer_messages': 'by-id',
  'src/lib/db/timer-db.ts::getPendingTimers::timer_messages': 'in-flight',
  'src/lib/db/timer-db.ts::getPendingTimerCountByWorktree::timer_messages': 'live-id',
  'src/lib/db/timer-db.ts::cleanupOldTimers::timer_messages': 'live-filter',
  'src/lib/db/timer-db.ts::clearTimerHistory::timer_messages': 'live-id',
  'src/lib/db/verification-db.ts::createVerificationRun::verification_runs': 'by-id',
  'src/lib/db/verification-db.ts::createGateResult::verification_gate_results': 'by-id',
  'src/lib/db/verification-db.ts::getVerificationRun::verification_runs': 'by-id',
  'src/lib/db/verification-db.ts::getVerificationRun::verification_gate_results': 'via-run',
  'src/lib/db/verification-db.ts::getRunningVerificationRun::verification_runs': 'live-id',
  'src/lib/db/verification-db.ts::listRunningVerificationRuns::verification_runs': 'in-flight',
  'src/lib/db/verification-db.ts::listVerificationRuns::verification_runs': 'live-id',
  'src/lib/db/verification-db.ts::listVerificationRunsForPeriod::verification_runs': 'live-filter',
  'src/lib/db/verification-db.ts::listVerificationRunsForPeriod::verification_gate_results': 'via-run',
  'src/lib/db/worktree-db.ts::getLastMessagesByCliBatch::chat_messages': 'live-id',
  'src/lib/db/worktree-db.ts::getWorktrees::chat_messages': 'live-id',
  'src/lib/db/worktree-db.ts::getWorktreeById::chat_messages': 'live-id',
  'src/lib/db/worktree-todo-db.ts::getTodosByWorktreeId::worktree_todos': 'live-id',
  'src/lib/db/worktree-todo-db.ts::getTodoById::worktree_todos': 'by-id',
  'src/lib/db/worktree-todo-db.ts::deleteTodo::worktree_todos': 'live-filter',
  'src/lib/metrics/vibe-metrics.ts::computeTaskCounts::tasks': 'counts',
  'src/lib/metrics/vibe-metrics.ts::computeVerificationMetrics::verification_runs': 'counts',
  'src/lib/metrics/vibe-metrics.ts::computeGateFailBreakdown::verification_gate_results': 'counts',
  'src/lib/metrics/vibe-metrics.ts::computeGateFailBreakdown::verification_runs': 'counts',
  'src/lib/relay/relay-bound-reply.ts::findWorkerCompletions::chat_messages': 'live-id',
  'src/lib/relay/relay-bound-reply.ts::latestRowOfTurn::chat_messages': 'live-id',
  'src/lib/relay/relay-delivery.ts::cancelOpenRelaysRefusedByToolPolicy::session_relays': 'live-filter',
  'src/lib/relay/relay-overlap.ts::judgeEarlier::chat_messages': 'by-id',
  'src/lib/relay/relay-overlap.ts::judgeEarlier::chat_messages#2': 'live-id',
  'src/lib/relay/relay-service.ts::RECENT_REPLY_ROUNDS_SQL::session_relays': 'live-filter',
  'src/lib/schedule-manager.ts::recordScheduleToolPolicyDenial::execution_logs': 'by-schedule',
};

/** What a caller of a by-id reader does with an archived row. */
type CallTreatment =
  /** An API route answering 410 through the judge: -api. */
  | 'api-410'
  /** Compares the row's worktree with a live worktree ID (the worktree routes' 404, as before). */
  | 'owner-check'
  /** Reads an archived row as none (`isArchivedWorktreeId` / `liveOnly`): -mem, -frozen. */
  | 'live-only'
  /** Acts only on an in-flight status, which the delete closed: -frozen (timers). */
  | 'status-check'
  /** Re-reads the row its own statement just wrote. */
  | 'own-row'
  /** Writes through the id: the v73 trigger leaves the archived row as it was (I12): -frozen. */
  | 'frozen-writer'
  /** The id comes from a live relay / a live-ID query (both filtered above). */
  | 'via-live'
  /** Reads the record of its own run (the runner, the start-up reconciler of running runs). */
  | 'own-run';

const CALL_LOOKS: Partial<Record<CallTreatment, (row: Found) => boolean>> = {
  'api-410': (row) => /worktreeDeletedBody\(\)/.test(row.scope),
  'owner-check': (row) => /\.worktreeId\s*!==\s*(?:id|worktreeId)\b/.test(row.scope),
  'live-only': (row) => /isArchivedWorktreeId\(|liveOnly\(/.test(row.scope) || /liveOnly\(/.test(row.text),
  'status-check': (row) => /status\s*!==\s*'(?:pending|sending)'/.test(row.scope),
};

/** Every call of a by-id reader in src/, with its treatment (I10, §4b). */
const CALLS: Record<string, CallTreatment> = {
  'src/app/api/tasks/[taskId]/route.ts::GET::getTask()': 'api-410',
  'src/app/api/tasks/[taskId]/route.ts::GET::getVerificationRun()': 'api-410',
  'src/app/api/verification/runs/[runId]/route.ts::GET::getVerificationRun()': 'api-410',
  'src/app/api/worktrees/[id]/send/task-target.ts::readTaskTarget::getTask()': 'owner-check',
  'src/app/api/worktrees/[id]/verify/runs/[runId]/route.ts::GET::getVerificationRun()': 'owner-check',
  'src/app/api/worktrees/[id]/verify/runs/[runId]/cancel/route.ts::POST::getVerificationRun()': 'owner-check',
  'src/app/api/worktrees/[id]/respond/route.ts::POST::getMessageById()': 'owner-check',
  'src/app/api/worktrees/[id]/timers/route.ts::DELETE::getTimerById()': 'owner-check',
  // The memo routes check the worktree, not the memo's owner (reported, out of scope);
  // an archived memo is not updated (trigger) nor deleted (deleteMemo's live predicate).
  'src/app/api/worktrees/[id]/memos/[memoId]/route.ts::PUT::getMemoById()': 'frozen-writer',
  'src/app/api/worktrees/[id]/memos/[memoId]/route.ts::PUT::getMemoById()#2': 'frozen-writer',
  'src/app/api/worktrees/[id]/memos/[memoId]/route.ts::DELETE::getMemoById()': 'frozen-writer',
  'src/lib/tasks/task-transition-service.ts::applyTaskEvent::getTask()': 'frozen-writer',
  'src/lib/verification/gate-runner.ts::resolveTask::getTask()': 'live-only',
  'src/lib/verification/gate-runner.ts::notifyRunFailure::getVerificationRun()': 'own-run',
  'src/lib/verification/verification-reconciler.ts::reconcileOrphanVerificationRuns::getVerificationRun()': 'own-run',
  'src/lib/db/tasks-db.ts::createTask::getTask()': 'own-row',
  'src/lib/db/tasks-db.ts::updateTaskStatus::getTask()': 'frozen-writer',
  'src/lib/db/chat-db.ts::recordAnsweredPrompt::getMessageById()': 'via-live',
  'src/lib/mem/evaluate.ts::evaluateOne::getTask()': 'live-only',
  'src/lib/mem/evaluate.ts::evaluateOne::getVerificationRun()': 'live-only',
  'src/lib/ask/ask-correlation.ts::applyCarriedAskEvidence::getAskCorrelation()': 'frozen-writer',
  'src/lib/ask/ask-correlation.ts::bind::getAskCorrelation()': 'frozen-writer',
  'src/lib/ask/ask-correlation.ts::bind::getAskCorrelation()#2': 'frozen-writer',
  'src/lib/ask/ask-correlation.ts::markAskAbsorbed::getAskCorrelation()': 'frozen-writer',
  'src/lib/ask/ask-correlation.ts::readAskAttribution::getAskCorrelation()': 'frozen-writer',
  'src/lib/ask/ask-correlation.ts::readAskAttribution::getAskCorrelation()#2': 'frozen-writer',
  'src/lib/ask/ask-correlation.ts::readAskAttribution::getAskCorrelation()#3': 'frozen-writer',
  'src/lib/ask/ask-correlation.ts::readAskAttribution::getMessageById()': 'frozen-writer',
  'src/lib/ask/ask-send.ts::settleAskSend::getAskCorrelation()': 'frozen-writer',
  'src/lib/hooks/sources/codex/ask-attribution.ts::reservedCodexAskIds::getAskCorrelation()': 'frozen-writer',
  'src/lib/hooks/sources/claude/ask-attribution.ts::reservedClaudeAskIds::getAskCorrelation()': 'frozen-writer',
  'src/lib/db/ask-correlation-db.ts::reserveAsk::getAskCorrelation()': 'live-only',
  'src/lib/relay/relay-overlap.ts::judgeEarlier::getMessageById()': 'via-live',
  'src/lib/relay/relay-bound-reply.ts::findWorkerCompletions::getMessageById()': 'via-live',
  'src/lib/relay/relay-bound-reply.ts::latestRowOfTurn::getMessageById()': 'via-live',
  'src/lib/relay/relay-service.ts::findRequestParent::getActiveMessageWithRowId()': 'via-live',
  'src/lib/timer-manager.ts::executeTimer::getTimerById()': 'status-check',
  'src/lib/timer-manager.ts::executeTimer::getTimerById()#2': 'status-check',
  'src/lib/session/send-target-names.ts::timerSendTicketInit::getTimerById()': 'status-check',
  'src/lib/session/send-user-message.ts::sendUserMessage::getMessageById()': 'via-live',
};

function compare<T extends string>(found: Found[], listed: Record<string, T>): { unlisted: string[]; gone: string[] } {
  const keys = new Set(found.map((row) => row.key));
  return {
    unlisted: [...keys].filter((key) => !(key in listed)).sort(),
    gone: Object.keys(listed).filter((key) => !keys.has(key)).sort(),
  };
}

function mismatched<T extends string>(
  found: Found[],
  listed: Record<string, T>,
  looks: Partial<Record<T, (row: Found) => boolean>>
): string[] {
  return found
    .filter((row) => {
      const treatment = listed[row.key];
      const check = treatment ? looks[treatment] : undefined;
      return check ? !check(row) : false;
    })
    .map((row) => `${row.key} (${listed[row.key]})`);
}

describe('#4490 I10: every read of a history table has one treatment of archived rows', () => {
  it('the SQL inventory matches the source, both ways', () => {
    expect(compare(scanned.sql, SQL)).toEqual({ unlisted: [], gone: [] });
  });

  it('each SQL row carries its treatment in the source', () => {
    expect(mismatched(scanned.sql, SQL, SQL_LOOKS)).toEqual([]);
  });

  it('the by-id callers inventory matches the source, both ways', () => {
    expect(compare(scanned.calls, CALLS)).toEqual({ unlisted: [], gone: [] });
  });

  it('each by-id caller whose treatment is visible carries it in the source', () => {
    expect(mismatched(scanned.calls, CALLS, CALL_LOOKS)).toEqual([]);
  });

  it('every live-id reader exported from lib/db is asked by I5 below, or named here as reached through one', () => {
    const reachedThrough: Record<string, string> = {
      // route handlers and helpers: their reads take a live ID from the URL / caller
      GET: 'worktree route', readPreviousEnd: 'brief of a live instance', findUnkeyedUserMessages: 'send of a live worktree',
      markPendingPromptsAsAnswered: 'prompt of a live worktree', recordAnsweredPrompt: 'prompt of a live worktree',
      RELAY_PARENT_RANGE_SQL: 'findRequestParent of a live relay', getLastUserMessageForInstance: 'send of a live worktree',
      getLatestOpenPromptMessage: 'live relay delivery', getLastMessagesByCliBatch: 'getWorktrees',
      getWorktrees: 'worktrees table join', getWorktreeById: 'worktrees table join', clearTimerHistory: 'timer route of a live worktree',
      pruneAskCorrelations: 'live worktree ask', findWorkerCompletions: 'live relay', latestRowOfTurn: 'live relay',
      judgeEarlier: 'live relay',
    };
    const liveIdFns = new Set(
      Object.entries(SQL)
        .filter(([, treatment]) => treatment === 'live-id')
        .map(([key]) => key.split('::')[1])
    );
    const missing = [...liveIdFns].filter((fn) => !(fn in I5_READERS) && !(fn in reachedThrough));
    expect(missing).toEqual([]);
  });
});

describe('#4490 I10 negative controls: the scanner and the checks report what they should', () => {
  it('an unlisted read of a history table is reported', () => {
    const fake = scanSource('src/lib/db/fake.ts', 'export function leak(db) { return db.prepare(`SELECT * FROM tasks`).all(); }');
    expect(compare([...scanned.sql, ...fake.sql], SQL).unlisted).toEqual(['src/lib/db/fake.ts::leak::tasks']);
  });

  it('an unlisted by-id caller is reported', () => {
    const fake = scanSource('src/lib/fake.ts', 'export function peek(db, id) { return getTask(db, id); }');
    expect(compare([...scanned.calls, ...fake.calls], CALLS).unlisted).toEqual(['src/lib/fake.ts::peek::getTask()']);
  });

  it('a row listed as live-filter whose SQL has no live predicate is reported', () => {
    const fake = scanSource(
      'src/lib/db/relay-db.ts',
      'export function listOpenRelaysTo(db) { return db.prepare(`SELECT * FROM session_relays WHERE state = ?`).all(); }'
    );
    expect(mismatched(fake.sql, SQL, SQL_LOOKS)).toEqual(['src/lib/db/relay-db.ts::listOpenRelaysTo::session_relays (live-filter)']);
  });

  it('a row listed as live-id whose SQL does not filter by a worktree is reported', () => {
    const fake = scanSource('src/lib/db/tasks-db.ts', 'export function listTasks(db) { return db.prepare(`SELECT * FROM tasks`).all(); }');
    expect(mismatched(fake.sql, SQL, SQL_LOOKS)).toEqual(['src/lib/db/tasks-db.ts::listTasks::tasks (live-id)']);
  });

  it('an api-410 caller without the judge is reported', () => {
    const fake = scanSource(
      'src/app/api/verification/runs/[runId]/route.ts',
      'export async function GET(db, id) { return getVerificationRun(db, id); }'
    );
    expect(mismatched(fake.calls, CALLS, CALL_LOOKS)).toEqual([
      'src/app/api/verification/runs/[runId]/route.ts::GET::getVerificationRun() (api-410)',
    ]);
  });
});

// ---------------------------------------------------------------------------
// I5: the same path re-created, the live readers answer none of the old history
// ---------------------------------------------------------------------------

const WT = 'wt-again';
const T0 = 1_800_000_000_000;
const DAY = 24 * 60 * 60 * 1000;

/** Each reader that takes a live worktree ID, asked for WT: how many old rows it returns. */
const I5_READERS: Record<string, (db: Database.Database) => number> = {
  listTasks: (db) => listTasks(db, WT, 100).length,
  getActiveTask: (db) => (getActiveTask(db, WT) ? 1 : 0),
  getVerifiableTask: (db) => (getVerifiableTask(db, WT) ? 1 : 0),
  listTasksForExtraSession: (db) => listTasksForExtraSession(db, WT).length,
  getActiveTaskForInstance: (db) => (getActiveTaskForInstance(db, WT, 'claude', 'claude') ? 1 : 0),
  listVerificationRuns: (db) => listVerificationRuns(db, WT, 100).length,
  getRunningVerificationRun: (db) => (getRunningVerificationRun(db, WT) ? 1 : 0),
  listVerificationRunsForPeriod: (db) => listVerificationRunsForPeriod(db, { worktreeId: WT }).length,
  getTimersByWorktree: (db) => getTimersByWorktree(db, WT).length,
  getPendingTimerCountByWorktree: (db) => getPendingTimerCountByWorktree(db, WT),
  getMessages: (db) => getMessages(db, WT, { includeArchived: true }).length,
  getLastMessage: (db) => (getLastMessage(db, WT) ? 1 : 0),
  getLastUserMessage: (db) => (getLastUserMessage(db, WT) ? 1 : 0),
  getLastAssistantMessageAt: (db) => (getLastAssistantMessageAt(db, WT) ? 1 : 0),
  findMessageByRequestId: (db) => (findMessageByRequestId(db, WT, 'req-old') ? 1 : 0),
  findUserMessageByOperationKey: (db) => (findUserMessageByOperationKey(db, WT, 'op-old-4962-key-0001') ? 1 : 0),
  getMemosByWorktreeId: (db) => getMemosByWorktreeId(db, WT).length,
  getTodosByWorktreeId: (db) => getTodosByWorktreeId(db, WT).length,
  getLatestRoleLaunchRecords: (db) => {
    const latest = getLatestRoleLaunchRecords(db, WT, 'claude');
    return (latest.requested ? 1 : 0) + (latest.launched ? 1 : 0);
  },
  listOpenRelaysForWorktree: (db) => listOpenRelaysForWorktree(db, WT).length,
  listOpenRelaysTo: (db) => listOpenRelaysTo(db, { worktreeId: WT, instanceId: 'codex' }).length,
  listOpenRelaysFrom: (db) => listOpenRelaysFrom(db, { worktreeId: WT, instanceId: 'claude' }).length,
  listRelaysWithDeliveryHold: (db) => listRelaysWithDeliveryHold(db, { worktreeId: WT }).length,
  countRelays: (db) => Object.values(countRelays(db, { worktreeId: WT })).reduce((a, b) => a + Number(b), 0),
  countHeldRelays: (db) => countHeldRelays(db, { worktreeId: WT }),
};

function insertWorktree(db: Database.Database): void {
  db.prepare(
    `INSERT INTO worktrees (id, name, path, repository_path, repository_name, branch) VALUES (?, ?, '/cm-4490/again', '/cm-4490', 'repo', 'again')`
  ).run(WT, WT);
}

/** One old row per history table for WT, each as visible to its readers as it can be. */
function seedOld(db: Database.Database): void {
  db.prepare(`INSERT INTO verification_runs (worktree_id, trigger, status, started_at) VALUES (?, 'manual', 'running', ?)`).run(WT, Date.now());
  db.prepare(
    `INSERT INTO tasks (id, worktree_id, cli_tool_id, instance_id, title, goal, contract_json, status, created_at, updated_at)
     VALUES ('00000000-0000-4000-8000-0000000000c1', ?, 'claude', 'claude', 't', 'g', '{"version":1,"title":"t","goal":"g"}', 'running', ?, ?)`
  ).run(WT, T0, T0);
  db.prepare(
    `INSERT INTO timer_messages (id, worktree_id, cli_tool_id, message, delay_ms, scheduled_send_time, status, created_at)
     VALUES ('00000000-0000-4000-8000-0000000000c2', ?, 'claude', 'm', 1, ?, 'pending', ?)`
  ).run(WT, T0 + DAY, T0);
  for (const [id, role] of [['m-user', 'user'], ['m-assistant', 'assistant']] as const) {
    db.prepare(
      `INSERT INTO chat_messages (id, worktree_id, role, content, timestamp, request_id, cli_tool_id, instance_id, operation_keys)
       VALUES (?, ?, ?, 'c', ?, 'req-old', 'claude', 'claude', 'op-old-4962-key-0001')`
    ).run(id, WT, role, T0);
  }
  db.prepare(`INSERT INTO worktree_memos (id, worktree_id, position, created_at, updated_at) VALUES ('memo-old', ?, 0, ?, ?)`).run(WT, T0, T0);
  db.prepare(`INSERT INTO worktree_todos (id, worktree_id, content, created_at, updated_at) VALUES ('todo-old', ?, 'x', ?, ?)`).run(WT, T0, T0);
  for (const phase of ['requested', 'launched']) {
    db.prepare(
      `INSERT INTO agent_role_launch_records (id, worktree_id, instance_id, cli_tool_id, phase, session_generation, source, recorded_at)
       VALUES (?, ?, 'claude', 'claude', ?, 'g1', 'test', ?)`
    ).run(`launch-${phase}`, WT, phase, T0);
  }
  db.prepare(
    `INSERT INTO session_relays (id, from_worktree_id, from_instance_id, to_worktree_id, to_instance_id, state,
       pending_kind, pending_body, payload_id, delivery_state, delivery_attempt_id, delivery_reason, delivery_at,
       created_at, updated_at, expires_at)
     VALUES ('00000000-0000-4000-8000-0000000000c3', ?, 'claude', ?, 'codex', 'pending', 'reply', 'b', 'p1',
       'uncertain', 'att-1', 'send-error', ?, ?, ?, ?)`
  ).run(WT, WT, T0, T0, T0, Date.now() + DAY);
}

describe('#4490 I5: after a re-create at the same path, the live readers answer none of the old history', () => {
  it.each(Object.keys(I5_READERS))('%s', (name) => {
    const db = new Database(':memory:');
    try {
      runMigrations(db);
      insertWorktree(db);
      seedOld(db);
      // Negative control: before the delete the reader sees the old rows.
      expect([name, I5_READERS[name](db) > 0]).toEqual([name, true]);
      deleteWorktreesByIds(db, [WT]);
      insertWorktree(db);
      expect([name, I5_READERS[name](db)]).toEqual([name, 0]);
    } finally {
      db.close();
    }
  });
});
