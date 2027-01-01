/**
 * WorktreeDetail Sub-Components
 *
 * Extracted from WorktreeDetailRefactored.tsx (Issue #479) to separate
 * presentational sub-components from the main component logic.
 *
 * Contains: Helper functions, useDescriptionEditor hook, and 7 memo components
 * (WorktreeInfoFields, DesktopHeader, InfoModal, LoadingIndicator, ErrorDisplay,
 * MobileInfoContent, MobileContent).
 */

'use client';

import React, { useEffect, useCallback, useState, memo, useRef } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { type WorktreeStatus } from '@/components/mobile/MobileHeader';
import { DESKTOP_STATUS_LABEL_KEYS } from '@/config/status-colors';
import { StatusDot } from '@/components/ui/StatusDot';
import {
  orderOtherInstances,
  resolveCurrentInstanceId,
  type HeaderInstanceItem,
} from '@/lib/agent-status-display';
import {
  HeaderSessionPill,
  HeaderSessionSwitcher,
  type HeaderSessionEntry,
} from '@/components/worktree/HeaderSessionSwitcher';
import { LogViewer } from '@/components/worktree/LogViewer';
import { VersionSection } from '@/components/worktree/VersionSection';
import { FeedbackSection } from '@/components/worktree/FeedbackSection';
import { Modal } from '@/components/ui/Modal';
import { Button, Spinner } from '@/components/ui';
import { worktreeApi } from '@/lib/api-client';
import { truncateString } from '@/lib/utils';
import { formatConfirmedTime, useDrawsHeldTime } from '@/lib/utils/held-status-time';
import { ClipboardCopy, Check } from 'lucide-react';
import { copyToClipboard } from '@/lib/clipboard-utils';
import { NotificationDot } from '@/components/common/NotificationDot';
import { useToast } from '@/components/common/Toast';
import { deriveCliStatus, isUnclassifiedCliStatus } from '@/types/sidebar';
import {
  UNCLASSIFIED_STATUS_DOT_CLASS,
  UNCLASSIFIED_STATUS_LABEL_KEY,
  resolveUnclassifiedDot,
} from '@/components/sidebar/BranchStatusIndicator';
import type { AgentEventSourceView, Worktree, ChatMessage, GitStatus } from '@/types/models';
import {
  sumAgentSessionTokens,
  type AgentSessionContextView,
  type AgentSessionSnapshot,
  type AgentSessionView,
} from '@/types/agent-session';
import {
  getInstanceLabel,
  MAX_AGENT_INSTANCES,
  type AgentInstance,
  type CLIToolType,
} from '@/lib/cli-tools/types';
import { useCopyFeedback } from '@/hooks/useCopyFeedback';
import { AGENT_INSTANCE_DND_MIME } from '@/components/worktree/TerminalSplitPane';
import {
  WorktreeBreadcrumbBranch,
  WorktreeBreadcrumbRepository,
} from '@/components/worktree/WorktreeBreadcrumb';
import { AppUpdateButton } from '@/components/common/AppUpdateButton';
import { useAppUpdate } from '@/contexts/AppUpdateContext';
import { usePcDisplaySizeContext } from '@/contexts/PcDisplaySizeContext';
import { useDesktopHeaderFit } from '@/hooks/useDesktopHeaderFit';
import { HeaderToolBar } from '@/components/worktree/HeaderToolBar';
import { HEADER_TOOLS, type ActivityId } from '@/config/activity-bar-config';
import { saveWorktreeStatus, WORKTREE_STATUS_OPTIONS } from '@/lib/worktree-status';

// ============================================================================
// Constants
// ============================================================================

/** Build-time app version from package.json via next.config.js */
const APP_VERSION_DISPLAY = process.env.NEXT_PUBLIC_APP_VERSION
  ? `v${process.env.NEXT_PUBLIC_APP_VERSION}`
  : '-';

// Issue #3594: the status options moved to `@/lib/worktree-status`, shared
// with the branch row's "…" → Status submenu. Only the Info field keeps a select.

// ============================================================================
// Helper Functions
// ============================================================================

/** Convert worktree data to WorktreeStatus - consistent with sidebar */
export function deriveWorktreeStatus(
  worktree: Worktree | null,
  hasError: boolean,
  cliTool: CLIToolType = 'claude'
): WorktreeStatus {
  if (hasError) return 'error';
  if (!worktree) return 'idle';

  // Use the same logic as sidebar (from API response)
  const cliStatus = worktree.sessionStatusByCli?.[cliTool];
  if (cliStatus) {
    if (cliStatus.isWaitingForResponse) {
      return 'waiting';
    }
    if (cliStatus.isProcessing) {
      return 'running';
    }
    // Session running but not processing = ready (waiting for user to type new message)
    if (cliStatus.isRunning) {
      return 'ready';
    }
  }

  // Fall back to legacy status fields (only for claude)
  if (cliTool === 'claude') {
    if (worktree.isWaitingForResponse) {
      return 'waiting';
    }
    if (worktree.isProcessing) {
      return 'running';
    }
    // Session running but not processing = ready
    if (worktree.isSessionRunning) {
      return 'ready';
    }
  }

  return 'idle';
}

/**
 * Whether the worktree-level dot {@link deriveWorktreeStatus} produced should be
 * drawn as "cannot tell" (Issue #2775 for the PC header, shared with the phone
 * header by Issue #2810).
 *
 * `cliTool` must be the tool `deriveWorktreeStatus` was given: the dot reads
 * that tool's per-CLI entry, so the flag is read from the same entry rather
 * than from a second source that could disagree with the dot it annotates.
 * `resolveUnclassifiedDot` re-checks `ready`, so an `error`, a `waiting` or a
 * `running` dot is never redrawn by this.
 */
export function isWorktreeStatusUnclassified(
  status: WorktreeStatus,
  sessionStatusByCli: Worktree['sessionStatusByCli'],
  cliTool: CLIToolType | undefined
): boolean {
  return resolveUnclassifiedDot(
    status,
    isUnclassifiedCliStatus(cliTool ? sessionStatusByCli?.[cliTool] : undefined)
  );
}

/**
 * The one string every surface shows for "what is this agent running on"
 * (Issue #1783 model, #1784 effort).
 *
 * `model · effort`, or the model alone when the effort is unknown — still the
 * ordinary case rather than an edge one, though for a narrower reason since
 * Issue #2048: it is read off the CLI's own chrome for codex and claude, derived
 * from the model id for antigravity, and **published by the agent** for opencode
 * alone, which calls it a `variant`. Nothing knows it for gemini or copilot.
 * Returns null when there is no model either, so every call site's existing
 * `{label && …}` guard keeps meaning "show nothing".
 *
 * Issue #2048 needed no change here, and that is the point of the parameter
 * order: opencode's variant arrives through the same `reasoningEffort` field
 * every other tool's level does (`agent-event-state` latches it and
 * `mergeModelInfo` ranks it), so `agent · model · variant` is what this already
 * composed. What did change is that the third segment is now reachable for a
 * tool whose pane never prints it.
 *
 * Centralised rather than interpolated at each of the four display sites so the
 * pane header, the roster rows, the mobile sheet and the header pill's tooltip
 * cannot drift apart.
 *
 * Issue #2042 prepends the agent *persona* — opencode's `build` / `plan`, from
 * `structuredEvents.session.agent` — when one is known, giving
 * `build · claude-sonnet-4.6`. Only opencode publishes one, so every other
 * tool's label is byte-identical to pre-#2042; the parameter is last and
 * optional so every existing call site is too.
 *
 * @param model - The model id, **or an already-composed model label**: the split
 *   pane re-enters here with the string its parent formatted, to add a persona
 *   to it without a second join living somewhere else. Null returns null.
 * @param effort - The reasoning effort, when the CLI's chrome showed one
 * @param agent - The persona driving the session (Issue #2042), or null
 */
export function formatAgentModelLabel(
  model: string | null | undefined,
  effort?: string | null,
  agent?: string | null
): string | null {
  if (!model) return null;
  const withEffort = effort ? `${model} · ${effort}` : model;
  return agent ? `${agent} · ${withEffort}` : withEffort;
}

/**
 * The one sentence that describes what is reading an agent pane (Issue #2054).
 *
 * Returns null when there is nothing to say, and **that is the whole of
 * acceptance criterion 2**: the server publishes `eventSource` only for a source
 * that can be degraded (opencode, and nothing else today — see
 * `describeAgentEventSource`), so every claude / codex call site keeps its
 * existing `{label && …}` guard and renders a byte-identical chip. The rule is
 * enforced HERE as well as on the server, because a surface that decided for
 * itself which tools to draw for would be a second copy of the rule to keep in
 * sync: nothing is drawn unless the pair the server can only fill in for a
 * subscription source is actually filled in.
 *
 * Centralised for the reason {@link formatAgentModelLabel} is: the header pill's
 * tooltip and the roster's warning row must not describe one disconnection two
 * ways.
 *
 * @param source - `sessionStatusByInstance[id].eventSource`, or undefined
 * @param t - The `worktree` namespace translator
 * @returns The line, or null when this pane has nothing degraded to report
 */
export function formatAgentSourceLabel(
  source: AgentEventSourceView | null | undefined,
  t: ReturnType<typeof useTranslations<'worktree'>>
): string | null {
  if (!source) return null;
  // Neither half present means the server had nothing a pane could differ on.
  if (!source.liveness && !source.degradedReason) return null;

  const kind =
    source.kind === 'sse'
      ? t('agentSource.kindSse')
      : source.kind === 'scraper'
        ? t('agentSource.kindScraper')
        : t('agentSource.kindHooks');

  // Fixed keys, never `t(\`agentSource.reason.\${x}\`)`: the reason is a token a
  // transport wrote and a future one can spell a way this build has no message
  // for, and a dynamic lookup would render a raw key path at the operator. The
  // unknown branch shows the token itself, which is the honest fallback.
  const reason =
    source.degradedReason === undefined
      ? null
      : source.degradedReason === 'port_identity_changed'
        ? t('agentSource.reasonPortIdentityChanged')
        : source.degradedReason === 'heartbeat_stale'
          ? t('agentSource.reasonHeartbeatStale')
          : source.degradedReason === 'not_subscribed'
            ? t('agentSource.reasonNotSubscribed')
            : t('agentSource.reasonOther', { reason: source.degradedReason });

  const liveness =
    source.liveness === 'stale'
      ? t('agentSource.livenessStale')
      : source.liveness === 'live'
        ? t('agentSource.livenessLive')
        : null;

  const state = [liveness, reason].filter((part): part is string => part !== null).join(' · ');
  return state ? t('agentSource.line', { kind, state }) : t('agentSource.lineBare', { kind });
}

/**
 * Whether {@link formatAgentSourceLabel}'s line is a problem or a reassurance
 * (Issue #2054).
 *
 * Only `sse` + `live` is the healthy state. Everything else — a stream that went
 * quiet, a port another process took, a pane with no subscription at all — means
 * the frame is the only thing left reading this agent, which is the state the
 * roster row is styled to warn about.
 */
export function isAgentSourceDegraded(
  source: AgentEventSourceView | null | undefined
): boolean {
  if (!source) return false;
  return !(source.kind === 'sse' && source.liveness === 'live');
}

/**
 * How many tokens are rendered, in the agent's own compact form (#2042).
 *
 * `8.5K`, not `8,508`, because that is what the surface being matched shows:
 * opencode's footer reads `8.5K (1%)` and this chip sits in the same role on a
 * row with the same width problem. The exact count is in the tooltip, where
 * there is room for it — see {@link formatAgentSessionTooltip}.
 *
 * @param tokens - A token count, or null
 * @param locale - BCP-47 tag; `undefined` takes the runtime's own
 */
export function formatAgentTokenCount(
  tokens: number | null | undefined,
  locale?: string
): string | null {
  if (typeof tokens !== 'number' || !Number.isFinite(tokens)) return null;
  return new Intl.NumberFormat(locale, {
    notation: 'compact',
    maximumFractionDigits: 1,
  }).format(tokens);
}

/**
 * What a session has cost, formatted the way the agent formats it (#2042).
 *
 * USD with two decimals, which is not this app choosing a currency: it is
 * opencode's own `Intl.NumberFormat("en-US", { style: "currency", currency:
 * "USD" })`, transcribed so the chip and the agent's own footer print the same
 * string for the same session. `cost` is the agent's raw number and only
 * opencode publishes one today; a tool that later reports a cost in some other
 * unit would need this to learn about the unit, not to guess harder.
 *
 * @param cost - The agent's own number, or null
 * @param locale - BCP-47 tag for grouping/decimal marks; the currency is fixed
 * @param fractionDigits - Raised to 4 for the tooltip, where `$0.0346` is the
 *   value `opencode stats` prints and `$0.03` is not
 */
export function formatAgentSessionCost(
  cost: number | null | undefined,
  locale?: string,
  fractionDigits = 2
): string | null {
  if (typeof cost !== 'number' || !Number.isFinite(cost)) return null;
  return new Intl.NumberFormat(locale, {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: fractionDigits,
    maximumFractionDigits: fractionDigits,
  }).format(cost);
}

/**
 * The visible `cost · tokens (percent)` chip, or null (Issue #2042).
 *
 * Null — render nothing — whenever the agent has published neither a cost nor a
 * context measurement, which is every session of every tool but opencode and
 * every opencode pane that has not finished a turn. That is the same rule
 * {@link formatAgentModelLabel} follows and the reason both return null instead
 * of an "unknown" string: an unknown badge on every claude and codex pane would
 * be noise on the busiest row of the screen.
 *
 * **The token count is the context one, not the session one.** They are
 * different quantities — see `types/agent-session`'s
 * {@link AgentSessionContextView} — and this chip is the one that has to line up
 * with opencode's own footer, so it shows what the footer shows. The session's
 * cumulative spend is in the tooltip, labelled as such.
 *
 * @param session - `structuredEvents.session`, or null
 * @param context - `structuredEvents.sessionContext`, or null
 * @param t - The `worktree` namespace translator
 * @param locale - BCP-47 tag for the number formats
 */
export function formatAgentSessionUsage(
  session: AgentSessionView | null | undefined,
  context: AgentSessionContextView | null | undefined,
  t: (key: string, values?: Record<string, string | number>) => string,
  locale?: string
): string | null {
  const cost = formatAgentSessionCost(session?.cost, locale);
  const tokens = formatAgentTokenCount(context?.tokens, locale);
  const segments: string[] = [];
  if (cost) segments.push(cost);
  if (tokens) {
    segments.push(
      typeof context?.percent === 'number'
        ? t('agentSession.context', { tokens, percent: context.percent })
        : tokens
    );
  }
  return segments.length > 0 ? segments.join(' · ') : null;
}

/**
 * The long form, for the `title` / accessible name (Issue #2042).
 *
 * Everything the chip had no room for, one fact per line: the session's own
 * title, which persona is driving, the cost at four decimal places (the
 * precision `opencode stats` prints, where the chip's two would read `$0.00` for
 * a whole afternoon of cheap turns), what the session has spent in total, and
 * how full the window is.
 *
 * The two token lines are deliberately both here and deliberately worded
 * differently. "Spent this session" is cumulative and is what `opencode stats`
 * reports; "Context in use" is the last finished turn's footprint and is what
 * the agent's footer shows. Reading one as the other is the mistake this Issue
 * was one summation away from shipping.
 *
 * @returns A newline-joined description, or null when nothing is known
 */
export function formatAgentSessionTooltip(
  session: AgentSessionView | null | undefined,
  context: AgentSessionContextView | null | undefined,
  t: (key: string, values?: Record<string, string | number>) => string,
  locale?: string
): string | null {
  const lines: string[] = [];
  if (session?.title) lines.push(t('agentSession.titleLabel', { title: session.title }));
  if (session?.agent) lines.push(t('agentSession.agentLabel', { agent: session.agent }));
  const cost = formatAgentSessionCost(session?.cost, locale, 4);
  if (cost) lines.push(t('agentSession.costLabel', { cost }));
  const spent = sumAgentSessionTokens(session?.tokens);
  if (spent !== null) {
    lines.push(
      t('agentSession.spentLabel', {
        tokens: new Intl.NumberFormat(locale).format(spent),
      })
    );
  }
  if (typeof context?.tokens === 'number') {
    const used = new Intl.NumberFormat(locale).format(context.tokens);
    lines.push(
      typeof context.limit === 'number' && typeof context.percent === 'number'
        ? t('agentSession.contextLabel', {
            tokens: used,
            limit: new Intl.NumberFormat(locale).format(context.limit),
            percent: context.percent,
          })
        : t('agentSession.contextUnknownLabel', { tokens: used })
    );
  }
  return lines.length > 0 ? lines.join('\n') : null;
}

/**
 * Project `sessionStatusByInstance` down to instanceId -> display label
 * (Issue #1783, extended with effort in #1784).
 *
 * The roster panes take a plain lookup rather than the status payload, so this
 * is where the shape is dropped. Instances that reported no model are left out
 * entirely instead of mapped to null, so a caller's `?? null` and a caller's
 * `if (model)` agree — and so the object stays empty, not full of nulls, on the
 * common case of a worktree whose tools have no hooks configured.
 *
 * @param byInstance - `worktree.sessionStatusByInstance`, or undefined
 * @returns A frozen-in-spirit lookup; empty when nothing has reported a model
 */
export function buildModelByInstance(
  byInstance: Worktree['sessionStatusByInstance']
): Readonly<Record<string, string>> {
  if (!byInstance) return {};
  const models: Record<string, string> = {};
  for (const [instanceId, status] of Object.entries(byInstance)) {
    const label = formatAgentModelLabel(status?.model, status?.reasoningEffort);
    if (label) models[instanceId] = label;
  }
  return models;
}

/** Parse message timestamps from API response */
export function parseMessageTimestamps(messages: ChatMessage[]): ChatMessage[] {
  return messages.map((msg) => ({
    ...msg,
    timestamp: new Date(msg.timestamp),
  }));
}

// ============================================================================
// Custom Hooks (extracted for DRY)
// ============================================================================

/**
 * useDescriptionEditor - Shared hook for worktree description editing state.
 *
 * Extracted from InfoModal and MobileInfoContent to eliminate duplicated
 * description editing logic (state management, save/cancel handlers, API call).
 *
 * @param worktree - Current worktree data (may be null during loading)
 * @param onWorktreeUpdate - Callback to update parent worktree state after save
 * @param syncTrigger - When this value changes (and reset conditions are met),
 *   the description text is re-synced from the worktree. InfoModal passes
 *   a boolean derived from isOpen; MobileInfoContent passes worktree?.id.
 * @param shouldReset - Predicate controlling when description text should be
 *   re-synced (e.g., modal just opened, worktree ID changed).
 */
export function useDescriptionEditor(
  worktree: Worktree | null,
  onWorktreeUpdate: (updated: Worktree) => void,
  syncTrigger: unknown,
  shouldReset: () => boolean,
) {
  const [isEditing, setIsEditing] = useState(false);
  const [text, setText] = useState('');
  const [isSaving, setIsSaving] = useState(false);

  useEffect(() => {
    if (shouldReset() && worktree) {
      setText(worktree.description || '');
      setIsEditing(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [syncTrigger, worktree]);

  const handleSave = useCallback(async () => {
    if (!worktree) return;
    setIsSaving(true);
    try {
      const updated = await worktreeApi.updateDescription(worktree.id, text);
      onWorktreeUpdate(updated);
      setIsEditing(false);
    } catch (err) {
      console.error('Failed to save description:', err);
    } finally {
      setIsSaving(false);
    }
  }, [worktree, text, onWorktreeUpdate]);

  const handleCancel = useCallback(() => {
    setText(worktree?.description || '');
    setIsEditing(false);
  }, [worktree]);

  const startEditing = useCallback(() => {
    setIsEditing(true);
  }, []);

  return { isEditing, text, setText, isSaving, handleSave, handleCancel, startEditing };
}

// ============================================================================
// Shared Presentational Components (extracted for DRY)
// ============================================================================

/** Props for WorktreeInfoFields component */
interface WorktreeInfoFieldsProps {
  worktreeId: string;
  worktree: Worktree;
  /** CSS class for each info card container (varies between desktop/mobile) */
  cardClassName: string;
  /** Description editor state from useDescriptionEditor hook */
  descriptionEditor: ReturnType<typeof useDescriptionEditor>;
  /** Whether to show the logs section */
  showLogs: boolean;
  /** Toggle logs visibility */
  onToggleLogs: () => void;
  /** Callback to update parent worktree state */
  onWorktreeUpdate?: (updated: Worktree) => void;
}

/**
 * WorktreeInfoFields - Shared info fields rendered in both InfoModal and MobileInfoContent.
 *
 * Extracted to eliminate duplicated field rendering (Worktree name, Repository, Path,
 * Status, Description, Link, LastUpdated, Version, Feedback, Logs). The only difference
 * between desktop and mobile was the card container className, now passed as a prop.
 */
export const WorktreeInfoFields = memo(function WorktreeInfoFields({
  worktreeId,
  worktree,
  cardClassName,
  descriptionEditor,
  showLogs,
  onToggleLogs,
  onWorktreeUpdate,
}: WorktreeInfoFieldsProps) {
  const { isEditing, text, setText, isSaving, handleSave, handleCancel, startEditing } = descriptionEditor;
  const tWorktree = useTranslations('worktree');
  const tCommon = useTranslations('common');
  const { showToast } = useToast();

  // Two INDEPENDENT confirmations (Issue #2180, previously `pathTimerRef` /
  // `repoPathTimerRef` here): one timer each, so copying the repository path
  // does not cut the worktree path confirmation short.
  const { copied: pathCopied, markCopied: markPathCopied } = useCopyFeedback();
  const { copied: repoPathCopied, markCopied: markRepoPathCopied } = useCopyFeedback();

  const handleCopyPath = useCallback(async () => {
    try {
      await copyToClipboard(worktree.path);
      markPathCopied();
    } catch {
      // Silent failure
    }
  }, [worktree.path, markPathCopied]);

  const handleCopyRepoPath = useCallback(async () => {
    try {
      await copyToClipboard(worktree.repositoryPath);
      markRepoPathCopied();
    } catch {
      // Silent failure
    }
  }, [worktree.repositoryPath, markRepoPathCopied]);

  return (
    <>
      {/* Worktree Name */}
      <div className={cardClassName}>
        <h2 className="text-sm font-medium text-muted-foreground mb-1">{tWorktree('detail.worktree')}</h2>
        <p className="text-lg font-semibold text-foreground">{worktree.name}</p>
      </div>

      {/* Repository Info */}
      <div className={cardClassName}>
        <div className="flex items-center gap-1.5 mb-1">
          <h2 className="text-sm font-medium text-muted-foreground">{tWorktree('detail.repository')}</h2>
          <Button
            variant="ghost"
            type="button"
            onClick={handleCopyRepoPath}
            className="flex-shrink-0 p-1 rounded hover:bg-muted transition-colors text-muted-foreground hover:text-foreground"
            aria-label={tWorktree('detail.copyRepositoryPath')}
            title={repoPathCopied ? tWorktree('detail.copied') : tWorktree('detail.copyRepositoryPath')}
          >
            {repoPathCopied ? (
              <Check className="w-3.5 h-3.5 text-success" />
            ) : (
              <ClipboardCopy className="w-3.5 h-3.5" />
            )}
          </Button>
        </div>
        <p className="text-base text-foreground">{worktree.repositoryDisplayName ?? worktree.repositoryName}</p>
        <p className="text-xs text-muted-foreground mt-1 break-all">{worktree.repositoryPath}</p>
      </div>

      {/* Path */}
      <div className={cardClassName}>
        <div className="flex items-center gap-1.5 mb-1">
          <h2 className="text-sm font-medium text-muted-foreground">{tWorktree('detail.path')}</h2>
          <Button
            variant="ghost"
            type="button"
            onClick={handleCopyPath}
            className="flex-shrink-0 p-1 rounded hover:bg-muted transition-colors text-muted-foreground hover:text-foreground"
            aria-label={tWorktree('detail.copyWorktreePath')}
            title={pathCopied ? tWorktree('detail.copied') : tWorktree('detail.copyPath')}
          >
            {pathCopied ? (
              <Check className="w-3.5 h-3.5 text-success" />
            ) : (
              <ClipboardCopy className="w-3.5 h-3.5" />
            )}
          </Button>
        </div>
        <p className="text-sm text-foreground break-all font-mono">{worktree.path}</p>
      </div>

      {/* Status - dropdown for mobile */}
      <div className={cardClassName}>
        <h2 className="text-sm font-medium text-muted-foreground mb-1">{tWorktree('detail.status')}</h2>
        <select
          value={worktree.status ?? ''}
          onChange={async (e) => {
            const select = e.target;
            const previousValue = worktree.status ?? '';
            const val = select.value;
            const newStatus = val === '' ? null : val as 'ready' | 'in_progress' | 'in_review' | 'done';
            try {
              // Issue #3594: the shared per-worktree queue orders this with the
              // row "…" saves and keeps in-flight fetches from undoing it.
              const updated = await saveWorktreeStatus(worktree.id, newStatus);
              onWorktreeUpdate?.(updated);
            } catch {
              // Issue #3613: same as the row "…" Status — say so, put the old value back.
              select.value = previousValue;
              showToast(tCommon('branchItem.statusChangeFailed'), 'error');
            }
          }}
          className="text-sm px-3 py-1.5 rounded-lg border border-input bg-surface text-foreground focus:ring-2 focus:ring-ring focus:border-transparent w-full"
          data-testid="mobile-status-dropdown"
          aria-label={tWorktree('detail.worktreeStatusLabel')}
        >
          {WORKTREE_STATUS_OPTIONS.map((opt) => (
            <option key={opt.labelKey} value={opt.value ?? ''}>
              {tWorktree(opt.labelKey)}
            </option>
          ))}
        </select>
      </div>

      {/* Description - Editable */}
      <div className={cardClassName}>
        <div className="flex items-center justify-between mb-2">
          <h2 className="text-sm font-medium text-muted-foreground">{tWorktree('detail.description')}</h2>
          {!isEditing && (
            /* Issue #1061: borderless text-link — Button base padding/hover-lift would distort the inline link — 残置 */
            <button
              type="button"
              onClick={startEditing}
              className="text-sm text-accent-600 hover:text-accent-800 dark:text-accent-400 dark:hover:text-accent-300"
            >
              {tWorktree('actions.edit')}
            </button>
          )}
        </div>
        {isEditing ? (
          <div className="space-y-3">
            <textarea
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder={tWorktree('detail.addNotesPlaceholder')}
              className="w-full min-h-[150px] p-3 border border-input dark:bg-surface dark:text-foreground rounded-lg resize-y focus:outline-none focus:ring-2 focus:ring-ring focus:border-transparent"
              autoFocus
            />
            <div className="flex gap-2">
              <Button
                variant="ghost"
                type="button"
                onClick={handleSave}
                disabled={isSaving}
                className="px-4 py-2 bg-accent-600 text-white rounded-lg hover:bg-accent-700 disabled:opacity-50 text-sm font-medium"
              >
                {isSaving ? tWorktree('actions.saving') : tWorktree('actions.save')}
              </Button>
              <Button
                variant="ghost"
                type="button"
                onClick={handleCancel}
                disabled={isSaving}
                className="px-4 py-2 bg-muted text-foreground rounded-lg hover:bg-border disabled:opacity-50 text-sm font-medium"
              >
                {tCommon('cancel')}
              </Button>
            </div>
          </div>
        ) : (
          <div className="min-h-[50px]">
            {worktree.description ? (
              <p className="text-sm text-foreground whitespace-pre-wrap">{worktree.description}</p>
            ) : (
              <p className="text-sm text-muted-foreground italic">{tWorktree('detail.noDescription')}</p>
            )}
          </div>
        )}
      </div>

      {/* Link */}
      {worktree.link && (
        <div className={cardClassName}>
          <h2 className="text-sm font-medium text-muted-foreground mb-1">{tWorktree('detail.link')}</h2>
          <a
            href={worktree.link}
            target="_blank"
            rel="noopener noreferrer"
            className="text-sm text-accent-600 hover:underline break-all"
          >
            {worktree.link}
          </a>
        </div>
      )}

      {/* Last Updated */}
      {worktree.updatedAt && (
        <div className={cardClassName}>
          <h2 className="text-sm font-medium text-muted-foreground mb-1">{tWorktree('detail.lastUpdated')}</h2>
          <p className="text-sm text-foreground">
            {new Date(worktree.updatedAt).toLocaleString()}
          </p>
        </div>
      )}

      {/* Version - Issue #257: VersionSection component (SF-001 DRY) */}
      <VersionSection version={APP_VERSION_DISPLAY} className={cardClassName} />

      {/* Feedback - Issue #264: FeedbackSection component */}
      <FeedbackSection className={cardClassName} />

      {/* Logs */}
      <div className={cardClassName}>
        <div className="flex items-center justify-between mb-2">
          <h2 className="text-sm font-medium text-muted-foreground">{tWorktree('detail.logs')}</h2>
          {/* Issue #1061: borderless text-link — Button base padding/hover-lift would distort the inline link — 残置 */}
          <button
            type="button"
            onClick={onToggleLogs}
            className="text-sm text-accent-600 hover:text-accent-800"
          >
            {showLogs ? tWorktree('detail.hide') : tWorktree('detail.show')}
          </button>
        </div>
        {showLogs && <LogViewer worktreeId={worktreeId} />}
      </div>
    </>
  );
});

// ============================================================================
// Sub-components
// ============================================================================

/** Props for DesktopHeader component */
interface DesktopHeaderProps {
  /**
   * Issue #3513: the worktree on screen, so the breadcrumb's ▾ can open its
   * repository's branch list with this one marked. Omitted renders the name
   * without the ▾.
   */
  worktreeId?: string;
  worktreeName: string;
  repositoryName: string;
  description?: string;
  status: WorktreeStatus;
  gitStatus?: GitStatus;
  onInfoClick: () => void;
  /**
   * Optional sidebar toggle callback.
   * Issue #747: the sidebar (Branches) toggle moved out of DesktopHeader (it
   * is the sidebar's own button since #3512), so DesktopHeader no longer
   * renders a hamburger.
   * Kept as an optional prop for backward compatibility.
   */
  onMenuClick?: () => void;
  /** Whether an app update is available (shows notification dot on Info button) - Issue #278 */
  hasUpdate?: boolean;
  /** Per-CLI session status map (PC only, optional). Issue #749 */
  sessionStatusByCli?: Worktree['sessionStatusByCli'];
  /**
   * Per-instance session status map keyed by instanceId (PC only, optional).
   * Issue #875: the per-agent status row and "End" button resolve each
   * instance's status from here so alias instances (instanceId !== cliToolId)
   * show their own status. Falls back to {@link sessionStatusByCli} per backing
   * CLI tool when an instance entry is absent (transition / backward compat).
   */
  sessionStatusByInstance?: Worktree['sessionStatusByInstance'];
  /**
   * Issue #869: agent instance roster (PC only, optional). The per-agent status
   * row is now an instance-tab switcher: one tab per instance, labelled by alias
   * (`getInstanceLabel`). Status is resolved per instance (Issue #875).
   */
  instances?: AgentInstance[];
  /** Issue #869: currently active agent instance id (PC only, optional). */
  activeInstanceId?: string;
  /** Issue #869: callback when an instance tab is clicked (PC only, optional). */
  onActiveInstanceChange?: (instanceId: string) => void;
  /**
   * Issue #786 / #869: published when an instance tab starts being dragged, so
   * the parent can share the dragged instanceId with the terminal splits for the
   * dragOver allowed/forbidden ring (D-2). Optional — when omitted, drag still
   * sets the dataTransfer payload but no id is published (ring stays inert).
   */
  onAgentDragStart?: (instanceId: string) => void;
  /** Issue #786: published when an instance tab drag ends (cleanup). */
  onAgentDragEnd?: () => void;
  /**
   * Callback to kill the active CLI session (PC only, optional). Issue #784.
   * Restores the kill button removed by #728 (split-ification) and missed by
   * #755 (Desktop/Mobile split). When provided and the active CLI session is
   * running, a kill button is rendered between the per-agent status row and the
   * worktree status dropdown.
   */
  onKillSession?: () => void;
  /*
   * Issue #3590: `verificationChip` (#1816) is gone from here. The chip sits on
   * the second row now, next to the split layout icons — the worktree screen
   * hands it to `TerminalSplitContainer`'s `actionBarItems`.
   */
  /**
   * What each instance's agent says about the session it is in (Issue #2042).
   *
   * Keyed by instanceId, and sparse on purpose: the only path this data takes
   * to the browser is a terminal pane's own `current-output` poll, so an
   * instance in the roster with no open split has no entry, and every tool but
   * opencode has none either. Absent renders exactly what pre-#2042 rendered.
   *
   * **Tooltip only, like the model before it.** The session pill is capped
   * (Issue #3593; `max-w-44` since #4218), so a second visible string would
   * only truncate the name. The visible chip lives on the split pane's own header, which has the
   * width.
   */
  agentSessionByInstance?: Readonly<Record<string, AgentSessionSnapshot>>;
  /**
   * Issue #3514: the "+" that adds an agent (Issue #3593: the list's
   * "Add session…" presses it — it must be the session group's last
   * element; Issue #4218: that group is the sessions trigger and the "+", in
   * the controls group). A slot rather than the control itself so this module keeps no
   * dependency on the roster write (the parent owns the roster and the split
   * placement). Omitted renders nothing — the pre-#3514 row.
   */
  agentAddControl?: React.ReactNode;
  /**
   * Issue #3593: the instance each split shows, by split index (from
   * `TerminalSplitContainer`'s `onSelectedSplitChange`). The sessions list
   * names the split a session is in ("Split 2"). Omitted names none.
   */
  splitInstanceIds?: readonly string[];
  /**
   * Issue #3591: the worktree's tools (`HeaderToolBar`), replacing the
   * vertical activity bar — Issue #4218: right after the identity group,
   * before the right-aligned controls. Drawn only when
   * {@link onActivityToggle} is given; on a narrow header the trailing tools
   * fold behind "…" before the identity group clips (`useDesktopHeaderFit`).
   */
  activeActivity?: ActivityId | null;
  /** Issue #3591: a tool was pressed (re-pressing the open one closes it). */
  onActivityToggle?: (activity: ActivityId) => void;
}

/** Status indicator configuration is imported from @/config/status-colors (SF1) */

/*
 * Issue #2481 / #3590: the header's width fit (`useDesktopHeaderFit`) lives in
 * `@/hooks/useDesktopHeaderFit`, beside the second row's fit
 * (`useSplitActionBarFit`), so both rows give way the same way.
 */

/**
 * The header's outer width (px) from which the current session's pill can hold a
 * whole time, at the medium display size (Issue #5027).
 */
const HEADER_HELD_TIME_MIN_PX = 860;

/** Desktop header with worktree name, repository, status, and info button */
export const DesktopHeader = memo(function DesktopHeader({
  worktreeId,
  worktreeName,
  repositoryName,
  description: worktreeDescription,
  status,
  gitStatus,
  onInfoClick,
  hasUpdate,
  sessionStatusByCli,
  sessionStatusByInstance,
  instances,
  activeInstanceId,
  onActiveInstanceChange,
  onAgentDragStart,
  onAgentDragEnd,
  onKillSession,
  agentSessionByInstance,
  agentAddControl,
  splitInstanceIds,
  activeActivity = null,
  onActivityToggle,
}: DesktopHeaderProps) {
  const tWorktree = useTranslations('worktree');
  const locale = useLocale();
  // Issue #1277: agent-instance status labels resolve through the generic
  // `common.status.*` keys (defined by #1273), so the wording has a single
  // source of truth. The config keeps owning the color/type mapping.
  const tCommon = useTranslations('common');
  // Issue #1304: the worktree-level dot shows a long-form description
  // ("Idle - No active session"). `error` has no entry — its label is the
  // generic `common.status.error`, which StatusDot resolves itself when `label`
  // is omitted, so we pass undefined rather than duplicating that wording.
  const statusLabelKey = DESKTOP_STATUS_LABEL_KEYS[status];
  const statusLabel = statusLabelKey ? tWorktree(statusLabelKey) : undefined;
  // Issue #111: DRY - Use shared truncateString utility
  const DESKTOP_BRANCH_MAX_LENGTH = 30;

  // Issue #786 / #869: which instance tab is currently being dragged (for the
  // opacity-50/cursor-grabbing visual). Local to the header; the instanceId
  // published to the splits goes through onAgentDragStart/onAgentDragEnd.
  const [draggingInstanceId, setDraggingInstanceId] = useState<string | null>(null);

  // Issue #875: the active instance's CLI tool + its own running state. The
  // "End" button targets the active *instance* (kill-session is instance-scoped),
  // so its visibility is driven by the per-instance status; we fall back to the
  // per-CLI map when the per-instance entry is absent (transition / backward compat).
  const activeInstance = instances?.find((inst) => inst.id === activeInstanceId);
  const activeInstanceRunning = activeInstanceId
    ? (sessionStatusByInstance?.[activeInstanceId]?.isRunning
        ?? (activeInstance ? sessionStatusByCli?.[activeInstance.cliTool]?.isRunning : undefined)
        ?? false)
    : false;

  // Issue #2775: the worktree-level dot draws "cannot tell" for a `ready` that
  // no rule actually read. `status` is `deriveWorktreeStatus`'s, which reads the
  // per-CLI entry of the active tab — the active instance's tool. Issue #2810:
  // the phone header asks the same question through the same helper.
  const statusUnclassified = isWorktreeStatusUnclassified(
    status,
    sessionStatusByCli,
    activeInstance?.cliTool
  );

  // Issue #5036: the same dot says when its status was last confirmed while tmux
  // does not answer — in its label only, as the session pill beside it writes the
  // time. An error of the screen itself is not a held status.
  const statusHeldSince =
    status !== 'error' && activeInstance ? sessionStatusByCli?.[activeInstance.cliTool]?.heldSince : undefined;
  const statusDotWord = statusUnclassified ? tCommon(UNCLASSIFIED_STATUS_LABEL_KEY) : statusLabel;
  const statusDotLabel =
    statusHeldSince === undefined
      ? statusDotWord
      : `${statusDotWord ?? tCommon(`status.${status}`)} (${tCommon('heldStatus.short', {
          time: formatConfirmedTime(statusHeldSince),
        })}) · ${tCommon('heldStatus.long')}`;

  const handleAgentDragStart = useCallback(
    (e: React.DragEvent<HTMLButtonElement>, instanceId: string) => {
      // Issue #786 / #869: payload via dedicated MIME so external file/text
      // drags don't collide. getData is readable only on drop in real browsers
      // (D-2). The MIME is the single shared constant the drop target reads with
      // (D-1) so the setData/getData keys can never drift apart. Payload is the
      // agent instanceId (previously a bare CLI tool id).
      e.dataTransfer.setData(AGENT_INSTANCE_DND_MIME, instanceId);
      e.dataTransfer.effectAllowed = 'move';
      setDraggingInstanceId(instanceId);
      onAgentDragStart?.(instanceId);
    },
    [onAgentDragStart],
  );

  const handleAgentDragEnd = useCallback(() => {
    // Always clear the drag-active visual (finally-equivalent), regardless of
    // whether the drag succeeded or onAgentDragStart wired anything (S3-002).
    setDraggingInstanceId(null);
    onAgentDragEnd?.();
  }, [onAgentDragEnd]);

  // Issue #3590: the header is one row. The memo is not drawn in it any more;
  // its full text rides on the worktree name's tooltip (and Info, unchanged).
  // The checked-out branch is drawn only when it says something the name does
  // not — a worktree whose branch was switched away from the one it was
  // created for. `(unknown)` is still never drawn. `*` and `?` keep their
  // pre-#3590 condition and sit beside the name, so they show whether or not
  // the branch itself is drawn.
  const gitFacts = gitStatus && gitStatus.currentBranch !== '(unknown)' ? gitStatus : null;
  const showGitBranch = gitFacts !== null && gitFacts.currentBranch !== worktreeName;

  // Issue #875: resolve each instance's status from the per-instance map so
  // alias instances (instanceId !== cliToolId) show their own status; fall back
  // to the per-CLI map for backward compat. Resolved up here rather than inside
  // the row (Issue #2481) because the width fit below needs the same facts.
  const headerItems: HeaderInstanceItem<AgentInstance>[] = (instances ?? []).map((inst) => ({
    item: inst,
    status: deriveCliStatus(
      sessionStatusByInstance?.[inst.id] ?? sessionStatusByCli?.[inst.cliTool]
    ),
    isActive: inst.id === activeInstanceId,
  }));
  // Issue #2775: the instances whose `ready` is a fallback for a frame nothing
  // could read, from the same per-instance → per-CLI entry as the status above.
  // Kept beside `headerItems` rather than inside it: `HeaderInstanceItem` is the
  // layout's type, and "cannot tell" does not change a pill's slot — it stays
  // the `ready` the layout already sizes for, drawn and worded differently.
  const unclassifiedInstanceIds = new Set(
    (instances ?? [])
      .filter((inst) =>
        isUnclassifiedCliStatus(sessionStatusByInstance?.[inst.id] ?? sessionStatusByCli?.[inst.cliTool])
      )
      .map((inst) => inst.id)
  );
  // The status word and dot classes for one instance. `resolveUnclassifiedDot`
  // re-checks `ready`, so no working pill can be redrawn by this.
  const instanceStatusWord = (instanceId: string, status: string): string =>
    resolveUnclassifiedDot(status, unclassifiedInstanceIds.has(instanceId))
      ? tCommon(UNCLASSIFIED_STATUS_LABEL_KEY)
      : tCommon(`status.${status}`);
  const instanceDotClass = (instanceId: string, status: string): string | undefined =>
    resolveUnclassifiedDot(status, unclassifiedInstanceIds.has(instanceId))
      ? UNCLASSIFIED_STATUS_DOT_CLASS
      : undefined;

  // Issue #1787 acceptance 4: the detail header is the surface that has
  // to say "an agent here is done and wants work" alongside the sidebar
  // row. It was missed when #1787 landed because this file sat outside
  // that Issue's scope.
  //
  // ONE badge for the whole row, not one per pill, which is the same
  // granularity `BranchListItem` shows (`branch.awaitingInstruction` is
  // already the fold across every instance — see
  // `deriveWorktreeWaitingDetail`). Issue #3593 / #4218: drawn right after
  // the current session's pill, on the same condition.
  //
  // Resolved per instance with the same per-instance → per-CLI fallback
  // the status dots use, so an alias instance is not read off a roster
  // entry that has no status of its own.
  const awaitingInstruction = (instances ?? []).some(
    (inst) =>
      (sessionStatusByInstance?.[inst.id] ?? sessionStatusByCli?.[inst.cliTool])
        ?.awaitingInstruction === true
  );

  const showKillButton = Boolean(onKillSession) && activeInstanceRunning;

  // Issue #2654: <AppUpdateButton> sits in the controls group, so whether it is
  // there — and which label it carries — changes how wide that group is. It is
  // a child with its own context subscription, so it appears (when the check
  // resolves) and changes width (while the update runs) without re-rendering
  // this header; the fit would keep a stale budget and the identity group would
  // collide instead of folding. Folding it into the key below is what makes the
  // header re-measure on both edges. The button's own visibility rule lives in
  // the button; these are the facts it reads.
  const appUpdate = useAppUpdate();
  const appUpdateKey = `${appUpdate.updateInfo?.latestVersion ?? ''}:${appUpdate.hasUpdate}:${appUpdate.state}`;


  // Issue #1783 / #1784 / #2042 / #2054: what a session's tooltip says — the
  // visible `{label}: {status}`, then the model (and effort, and the persona an
  // opencode agent named), then cost / context, then what is reading the pane.
  // Tooltip only, on purpose: the visible text never grows with them. `null`s
  // leave the string byte-identical to the label alone.
  const instanceTooltip = (inst: AgentInstance, fullLabel: string, statusWord: string): string => {
    const label = getInstanceLabel(inst);
    const instanceStatus = sessionStatusByInstance?.[inst.id];
    const instanceSession = agentSessionByInstance?.[inst.id];
    const instanceModel = formatAgentModelLabel(
      instanceStatus?.model,
      instanceStatus?.reasoningEffort,
      instanceSession?.session?.agent
    );
    const baseLabel = instanceModel
      ? tWorktree('detail.statusPillWithModel', { label, status: statusWord, model: instanceModel })
      : fullLabel;
    const instanceUsage = formatAgentSessionUsage(
      instanceSession?.session,
      instanceSession?.context,
      tWorktree,
      locale
    );
    const usageLabel = instanceUsage
      ? tWorktree('detail.statusPillWithUsage', { base: baseLabel, usage: instanceUsage })
      : baseLabel;
    const sourceLabel = formatAgentSourceLabel(instanceStatus?.eventSource, tWorktree);
    return sourceLabel
      ? tWorktree('detail.statusPillWithSource', { base: usageLabel, source: sourceLabel })
      : usageLabel;
  };

  // Issue #3593: the session field — the current session (the one the
  // selected split shows; the worktree screen keeps `activeInstanceId` equal
  // to it) and the others, waiting ones first.
  const toEntry = (it: HeaderInstanceItem<AgentInstance>): HeaderSessionEntry => {
    const inst = it.item;
    const statusWord = instanceStatusWord(inst.id, it.status);
    const fullLabel = tWorktree('detail.statusPill', { label: getInstanceLabel(inst), status: statusWord });
    const splitIndex = splitInstanceIds ? splitInstanceIds.indexOf(inst.id) : -1;
    const tooltip = instanceTooltip(inst, fullLabel, statusWord);
    // Issue #5027: tmux does not answer, so this status is the last confirmed one.
    const heldSince = (sessionStatusByInstance?.[inst.id] ?? sessionStatusByCli?.[inst.cliTool])
      ?.heldSince;
    const heldTime =
      heldSince === undefined
        ? undefined
        : tCommon('heldStatus.short', { time: formatConfirmedTime(heldSince) });
    return {
      id: inst.id,
      status: it.status,
      fullLabel,
      name: getInstanceLabel(inst),
      statusWord,
      tooltip: heldTime ? `${tooltip} · ${heldTime} · ${tCommon('heldStatus.long')}` : tooltip,
      heldTime,
      dotClass: instanceDotClass(inst.id, it.status),
      splitIndex: splitIndex === -1 ? null : splitIndex,
      isActive: it.isActive,
    };
  };
  const currentInstanceId = resolveCurrentInstanceId(instances ?? [], activeInstanceId);
  const currentItem = headerItems.find((it) => it.item.id === currentInstanceId);
  const currentEntry = currentItem ? toEntry(currentItem) : null;
  const otherEntries = orderOtherInstances(headerItems, (inst) => inst.id === currentInstanceId).map(toEntry);

  // Issue #2481: everything that changes how wide the row is. A change here
  // may have made room, so the fit starts over. Issue #3590: the verification
  // chip, the one part that could not be keyed, moved to the second row.
  // Issue #3593: the sessions trigger has a fixed width, so the sessions —
  // their number, names and states — are not part of it; only whether there
  // is one. Issue #4218: the current session's pill sits in the identity group
  // now and is as wide as its label (up to a cap), so that label is. Issue
  // #5027: the confirmation time widens the pill too, but every such time is
  // equally wide, so only whether it is drawn counts.
  const headerRef = useRef<HTMLDivElement>(null);
  // Issue #5027: the large display size widens what is around the time, which was
  // then cut. A small one asks for no less: the time's own text stays 10px.
  const { factor: displaySizeFactor } = usePcDisplaySizeContext();
  const showHeldTime = useDrawsHeldTime(
    headerRef,
    currentEntry?.heldTime !== undefined,
    HEADER_HELD_TIME_MIN_PX * Math.max(1, displaySizeFactor)
  );
  const headerFitKey = [
    locale,
    worktreeName,
    repositoryName,
    showGitBranch ? (gitFacts?.currentBranch ?? '') : '',
    gitFacts?.isDirty ? 'dirty' : '',
    gitFacts?.statusUnknown ? 'status-unknown' : '',
    showKillButton ? 'end' : '',
    awaitingInstruction ? 'awaiting' : '',
    appUpdateKey,
    headerItems.length > 0 ? 'sessions' : '',
    currentEntry?.fullLabel ?? '',
    showHeldTime ? 'held' : '',
  ].join('\n');
  const identityRef = useRef<HTMLDivElement>(null);
  // Issue #3591: the tools fold one at a time before the identity group clips.
  const headerToolCount = onActivityToggle ? HEADER_TOOLS.length : 0;
  const headerFit = useDesktopHeaderFit(headerRef, identityRef, headerFitKey, headerToolCount);

  // Issue #3593: the list's "Add session…" opens the "+" (#3514), which is the
  // session group's last element: the slot's own button. Issue #4218: that
  // group is the trigger and the "+", in the controls group.
  const sessionControlsRef = useRef<HTMLDivElement>(null);
  const findAddButton = (): HTMLButtonElement | null => {
    const host = sessionControlsRef.current?.lastElementChild ?? null;
    if (!host) return null;
    return host instanceof HTMLButtonElement ? host : host.querySelector('button');
  };
  const handleAddSession = () => {
    findAddButton()?.click();
  };

  const hasSessions = Boolean(instances && instances.length > 0);

  return (
    <div
      ref={headerRef}
      data-testid="desktop-header"
      // Issue #3590: one row, 44px including the bottom border (`h-11` with
      // border-box sizing). The controls on the right are at most 36px tall.
      // Issue #4218: identity → tools → (room) → controls; `ml-auto` on the
      // controls keeps them at the right end whatever the left takes.
      className="flex h-11 flex-shrink-0 items-center gap-3 px-4 bg-surface border-b border-border"
    >
      {/* Left: status and title (Issue #747: the hamburger moved out of this header —
          the sidebar's own toggle since #3512;
          Issue #2647: the Home button and its divider were removed).
          Issue #2481: `min-w-0` makes this group — not the controls on the
          right — the one that gives way on a narrow header: its text
          truncates. The dot and the `*` / `?` marks keep their width. Clipped
          only as the fit's last resort.
          Issue #4218: one line read left to right — dot, repository ›
          branch ▾ (`*` `?`, the checked-out branch when it differs) ›
          the session on screen and its "awaiting instruction" badge.
          The shrink order: the repository and the checked-out branch first
          (`shrink-4`, context the tooltip and Info also carry), then the
          branch heading (`shrink-2`, down to 6rem), the session pill last
          (`shrink`, down to its floor). */}
      <div
        ref={identityRef}
        data-testid="desktop-header-identity"
        className={`flex items-center gap-2 min-w-0${headerFit.squeezed ? ' overflow-x-clip' : ''}`}
      >
        {/* Worktree-level status (Issue #1078: unified StatusDot visual language) */}
        <StatusDot
          data-testid="desktop-status-indicator"
          status={status}
          size="lg"
          label={statusDotLabel}
          className={statusUnclassified ? UNCLASSIFIED_STATUS_DOT_CLASS : undefined}
          data-unclassified={statusUnclassified ? 'true' : undefined}
        />
        {/* Issue #3590: opens the Repositories screen. Two repositories can
            each have a `develop`, so it is always drawn. Issue #4218: first,
            so the line reads repository › branch › session. */}
        <WorktreeBreadcrumbRepository repositoryName={repositoryName} />
        <span aria-hidden="true" data-header-separator="" className="flex-shrink-0 text-muted-foreground">
          ›
        </span>
        {/* Issue #3513: a breadcrumb — the branch is the heading, with a ▾
            that opens the tab strip's branch list. Issue #3590: the memo
            rides on the name's tooltip. Issue #4218: gives way after the
            repository (`shrink-2` against its 4), down to a floor that keeps
            the start of the name readable. */}
        <h1
          data-testid="desktop-worktree-name"
          className="min-w-[6rem] max-w-[240px] shrink-2 truncate text-lg font-semibold leading-tight text-foreground"
        >
          <WorktreeBreadcrumbBranch
            worktreeId={worktreeId}
            worktreeName={worktreeName}
            repositoryName={repositoryName}
            description={worktreeDescription}
          />
        </h1>
        {gitFacts?.isDirty && (
          <span
            className="flex-shrink-0 text-warning"
            title={tWorktree('git.uncommittedChanges')}
            data-testid="desktop-git-dirty"
          >
            *
          </span>
        )}
        {gitFacts?.statusUnknown && (
          <span
            className="flex-shrink-0 text-muted-foreground"
            title={tWorktree('git.statusUnknown')}
            data-testid="desktop-git-status-unknown"
          >
            ?
          </span>
        )}
        {showGitBranch && gitFacts && (
          <span
            className="min-w-0 shrink-4 truncate max-w-[150px] font-mono text-xs text-muted-foreground"
            title={gitFacts.currentBranch}
            data-testid="desktop-branch-name"
          >
            {truncateString(gitFacts.currentBranch, DESKTOP_BRANCH_MAX_LENGTH)}
          </span>
        )}
        {/* Issue #749/#869/#1078: the session on screen (PC only), distinct
            from the worktree-level StatusDot: it is per agent instance.
            Issue #3593: the session the selected split shows. Issue #4218:
            at the end of the identity line, with the "awaiting instruction"
            badge beside it; the list of every session is in the controls
            group. Rendered only when instances is provided (backward compat). */}
        {hasSessions && (
          <>
            {currentEntry && (
              <span aria-hidden="true" data-header-separator="" className="flex-shrink-0 text-muted-foreground">
                ›
              </span>
            )}
            <div
              className={`flex min-w-0 items-center gap-2${headerFit.squeezed ? ' overflow-x-clip' : ''}`}
              data-testid="desktop-agent-status-row"
            >
              {currentEntry && (
                <HeaderSessionPill
                  current={currentEntry}
                  showHeldTime={showHeldTime}
                  onSelect={onActiveInstanceChange}
                  onDragStart={handleAgentDragStart}
                  onDragEnd={handleAgentDragEnd}
                  draggingInstanceId={draggingInstanceId}
                />
              )}
              {/*
                Issue #1787: `awaitingInstruction` (the agent said its turn is
                over) is a SECONDARY state deliberately styled `success` green,
                so it can never be read as the amber "needs your answer" case
                the StatusDots own. Same tokens, same wording and the same two
                dictionary keys as the sidebar badge — two surfaces showing one
                state must not look like two different states. Issue #4218:
                right after the current session's pill.
              */}
              {awaitingInstruction && (
                <span
                  data-testid="desktop-awaiting-instruction-badge"
                  className="flex-shrink-0 rounded-full bg-success-subtle px-1.5 py-0.5 text-[10px] font-medium leading-4 text-success-foreground"
                  title={tWorktree('awaitingInstruction.label')}
                >
                  {tWorktree('awaitingInstruction.badge')}
                </span>
              )}
            </div>
          </>
        )}
      </div>

      {/* Issue #3591: the worktree's tools — what the vertical activity bar
          held. Issue #4218: right after the identity group (the header's gap
          between them), outside both groups: it never shrinks, and on a
          narrow header the fit folds the trailing tools behind "…" before the
          identity group clips. */}
      {onActivityToggle && (
        <HeaderToolBar
          active={activeActivity}
          onToggle={onActivityToggle}
          foldedCount={headerFit.foldedTools}
        />
      )}

      {/* Right: the sessions list + "+", End, Update and Info.
          Issue #2481: never shrinks, so the controls always keep their width.
          Issue #4218: `ml-auto` puts it at the right end; Info is its last
          child. `max-w-full` only matters on a header too narrow even for
          this group alone. */}
      <div className="ml-auto flex items-center gap-2 flex-shrink-0 max-w-full" data-testid="desktop-header-controls">
        {/* Issue #3593 / #4218: "≡ N sessions ▾" — every session in a list —
            then the "+" that adds one. */}
        {hasSessions && (
          <div
            ref={sessionControlsRef}
            className="flex flex-shrink-0 items-center gap-2"
            data-testid="desktop-session-controls"
          >
            <HeaderSessionSwitcher
              current={currentEntry}
              others={otherEntries}
              onSelect={onActiveInstanceChange}
              onDragStart={handleAgentDragStart}
              onDragEnd={handleAgentDragEnd}
              draggingInstanceId={draggingInstanceId}
              onAddSession={agentAddControl ? handleAddSession : undefined}
              // The "+" (AgentAddMenu) is off on the same condition.
              canAddSession={(instances?.length ?? 0) < MAX_AGENT_INSTANCES}
            />

            {/* Issue #3514: add an agent — the session group's last element. */}
            {agentAddControl}
          </div>
        )}
        {/* Issue #784: Session kill button (PC only). Restored after the
            #728 (split-ification) + #755 (Desktop/Mobile split) regression that
            left the kill confirmation modal unreachable on PC. Mirrors the
            Mobile kill button (WorktreeDetailRefactored.tsx:409-421). Rendered
            only when a kill handler is wired AND the active CLI session is
            running; click opens the existing confirmation modal. */}
        {showKillButton && (
          <Button
            variant="ghost"
            type="button"
            onClick={onKillSession}
            className="flex items-center gap-1 px-2 py-1.5 text-xs font-medium rounded-lg text-danger-foreground hover:bg-danger-subtle transition-colors flex-shrink-0"
            aria-label={tWorktree('terminal.endSession')}
            data-testid="desktop-kill-session"
          >
            <span aria-hidden="true">&#x2715;</span>
            {tCommon('end')}
          </Button>
        )}
        {/* Issue #3594: the worktree status select left the header; it is set
            from the branch row's "…" → Status (and the Info field). */}
        {/* Issue #2654: app update entry point. Lives in the controls group,
            which never shrinks (#2481), so it is never clipped; a narrow
            header clips the identity group instead. */}
        <AppUpdateButton />
        {/* Issue #3513: the PC display-size selector (#917) is no longer here.
            It moved to the settings menu at the foot of the sidebar and the
            icon rail (#3510 / #3512), the same as it left the global Header. */}
        <Button
          variant="ghost"
          type="button"
          onClick={onInfoClick}
          className="relative flex flex-shrink-0 items-center gap-1.5 px-3 py-1.5 text-muted-foreground hover:text-foreground hover:bg-muted rounded-lg transition-colors"
          aria-label={tWorktree('detail.viewInfo')}
          data-testid="desktop-info-button"
        >
          <svg
            className="w-5 h-5"
            fill="none"
            stroke="currentColor"
            viewBox="0 0 24 24"
            aria-hidden="true"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
              d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"
            />
          </svg>
          <span className="text-sm font-medium">{tWorktree('detail.info')}</span>
          {hasUpdate && (
            <NotificationDot
              data-testid="info-update-indicator"
              className="absolute top-0 right-0"
              aria-label={tWorktree('tabs.updateAvailable')}
            />
          )}
        </Button>
      </div>
    </div>
  );
});

/** Props for InfoModal component */
interface InfoModalProps {
  worktreeId: string;
  worktree: Worktree | null;
  isOpen: boolean;
  onClose: () => void;
  onWorktreeUpdate: (updated: Worktree) => void;
}

/**
 * Modal displaying worktree information with description editing.
 * Uses useDescriptionEditor hook and WorktreeInfoFields for DRY compliance.
 */
export const InfoModal = memo(function InfoModal({
  worktreeId,
  worktree,
  isOpen,
  onClose,
  onWorktreeUpdate,
}: InfoModalProps) {
  const [showLogs, setShowLogs] = useState(false);
  const tWorktree = useTranslations('worktree');

  // Track previous isOpen state to detect modal opening
  const prevIsOpenRef = useRef(isOpen);

  const descriptionEditor = useDescriptionEditor(
    worktree,
    onWorktreeUpdate,
    isOpen,
    () => {
      const wasOpened = isOpen && !prevIsOpenRef.current;
      prevIsOpenRef.current = isOpen;
      return wasOpened;
    },
  );

  if (!worktree) return null;

  return (
    <Modal isOpen={isOpen} onClose={onClose} title={tWorktree('detail.infoModalTitle')} size="md">
      {/* Issue #1277: stable hook for the E2E spec — the modal heading text is
          now localized, so tests must not select it by its English wording. */}
      <div className="space-y-4 max-h-[70vh] overflow-y-auto" data-testid="worktree-info-modal">
        <WorktreeInfoFields
          worktreeId={worktreeId}
          worktree={worktree}
          cardClassName="bg-muted rounded-lg p-4"
          descriptionEditor={descriptionEditor}
          showLogs={showLogs}
          onToggleLogs={() => setShowLogs(!showLogs)}
          onWorktreeUpdate={onWorktreeUpdate}
        />
      </div>
    </Modal>
  );
});

/** Loading indicator with spinner and text */
export const LoadingIndicator = memo(function LoadingIndicator() {
  const tWorktree = useTranslations('worktree');
  return (
    <div
      className="flex items-center justify-center h-full min-h-[200px]"
      role="status"
      aria-live="polite"
    >
      <div className="flex flex-col items-center gap-3">
        <Spinner size="xl" variant="accent" />
        <p className="text-muted-foreground">{tWorktree('detail.loading')}</p>
      </div>
    </div>
  );
});

/** Props for ErrorDisplay component */
interface ErrorDisplayProps {
  message: string;
  onRetry?: () => void;
}

/** Error display with optional retry button */
export const ErrorDisplay = memo(function ErrorDisplay({
  message,
  onRetry,
}: ErrorDisplayProps) {
  const tWorktree = useTranslations('worktree');
  const tCommon = useTranslations('common');
  return (
    <div
      className="flex items-center justify-center h-full min-h-[200px]"
      role="alert"
      aria-live="assertive"
    >
      <div className="text-center p-6 bg-danger-subtle rounded-lg border border-danger-border max-w-md">
        <svg
          className="mx-auto h-12 w-12 text-danger-foreground/70 mb-4"
          fill="none"
          stroke="currentColor"
          viewBox="0 0 24 24"
          aria-hidden="true"
        >
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth={2}
            d="M12 8v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"
          />
        </svg>
        <p className="text-danger-foreground font-medium">{tWorktree('detail.errorLoading')}</p>
        <p className="text-danger-foreground/80 text-sm mt-2">{message}</p>
        {onRetry && (
          <Button
            variant="ghost"
            type="button"
            onClick={onRetry}
            className="mt-4 px-4 py-2 bg-danger-foreground text-danger-subtle rounded-lg hover:opacity-90 transition-opacity focus:outline-none focus:ring-2 focus:ring-danger focus:ring-offset-2 ring-offset-background"
          >
            {tCommon('retry')}
          </Button>
        )}
      </div>
    </div>
  );
});
