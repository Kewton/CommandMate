/**
 * AutoYesToggle - Toggle component for auto-yes mode
 *
 * Displays a toggle switch with countdown timer when enabled.
 *
 * Issue #3821: the "Auto responded" notification is gone with the browser's
 * own Auto-Yes answer it announced; the server's poller answers, and the
 * answer panel says when it does not.
 *
 * Issue #225: Added duration propagation and HH:MM:SS countdown format
 * Issue #314: Added AutoYesToggleParams interface with stopPattern support
 * Issue #3863: the answer mode — chosen in the confirm dialog, shown beside the ON switch
 * Issue #3823: a tool Auto-Yes does not support carries a "not supported" label,
 *   ON or OFF, in place of every label that says what is answered
 * Issue #4436: a tool-policy refusal of the enabling (the handler rejects with
 *   ToolPolicyRefusalError) shows its reason and links; the switch stays OFF.
 * Issue #4456: that notice answers one enabling of one target. It belongs to the
 *   target (worktree, instance, agent) and to the generation of the shown state
 *   the request started in: a change of either (an instance switch, ON/OFF by the
 *   CLI, the API or another tab) drops it, and an answer that arrives after such
 *   a change is not shown. A new refusal for the same target is shown as before.
 * Issue #4481 (K8-I3): the refusal and the in-flight mark are kept per target, so
 *   the target shown always owns what is shown: an answer goes to the target that
 *   asked (whatever is shown when it arrives), coming back to a target shows its
 *   refusal again, and a request held for one target does not hold another's switch.
 *   The parent may hand the Auto-Yes states of all the instances of the worktree
 *   (`instanceAutoYes`), so a change of an instance not shown (CLI, API, another
 *   tab) also drops that instance's refusal. Coming back to a target, its refusal
 *   is shown again only when the parent read that target's state after the
 *   refusal (its entry's `readToken` moved); otherwise — and always without
 *   `instanceAutoYes` — it is dropped (human answer (iii): when it is not known
 *   whether the refusal still stands, drop it).
 */

'use client';

import React, { memo, useEffect, useRef, useState, useCallback } from 'react';
import { useTranslations } from 'next-intl';
import { Switch } from '@/components/ui/Switch';
import { ToolPolicyRefusalNotice } from '@/components/ui/ToolPolicyRefusalNotice';
import { ToolPolicyRefusalError, type ToolPolicyRefusalView } from '@/lib/tool-policy/refusal-view';
import { AutoYesConfirmDialog } from './AutoYesConfirmDialog';
import { formatTimeRemaining, AUTO_YES_COUNTDOWN_INTERVAL_MS } from '@/config/auto-yes-config';
import type { AutoYesDuration } from '@/config/auto-yes-config';
import { isAutoYesUnsupported } from '@/config/auto-yes-support';
import { getCliToolDisplayNameSafe } from '@/lib/cli-tools/types';
// Issue #756: AutoYesToggleParams moved to a non-TSX module (`@/types/auto-yes`)
// so server-side type consumers compiled under tsconfig.server.json can import
// it without TS6142. Re-exported here for backward compatibility.
import type { AutoYesNotAnsweringReason, AutoYesToggleParams } from '@/types/auto-yes';
import type { AutoYesAnswerMode } from '@/types/auto-yes-answer-mode';
export type { AutoYesToggleParams };

/** Props for AutoYesToggle component */
export interface AutoYesToggleProps {
  /** Whether auto-yes is currently enabled */
  enabled: boolean;
  /** Expiration timestamp (ms since epoch) */
  expiresAt: number | null;
  /** Callback when toggle is clicked (Issue #314: object parameter pattern) */
  onToggle: (params: AutoYesToggleParams) => Promise<void>;
  /**
   * Last auto-response answer. Issue #3821: no longer shown — the browser no
   * longer answers, so there is no answer of its own to announce, and this UI
   * does not make one up. Kept so the callers that pass it compile unchanged.
   */
  lastAutoResponse?: string | null;
  /** Id of the active CLI tool (e.g. 'claude', 'codex') */
  cliToolName?: string;
  /** If true, render without outer container styles (for inline embedding) */
  inline?: boolean;
  /**
   * Issue #1080: whether to show the active CLI tool name next to the label
   * (e.g. "(Claude)"). Defaults to true (per-split PC disambiguation, #525).
   * The mobile composer meta row sets this false since the active agent tab is
   * already shown alongside.
   */
  showToolName?: boolean;
  /**
   * Optional callback fired once when the countdown reaches 00:00 (Issue #959).
   * Lets a parent proactively disable auto-yes the instant the timer expires
   * instead of waiting for the next server poll. Optional so existing callers
   * need not change.
   */
  onExpire?: () => void;
  /**
   * Issue #3723: armed, but the contract running on this instance says
   * `autoYes.mode: 'off'`, so nothing will be answered. The switch still shows
   * ON (it is armed, and turning it off still works); a label beside it says
   * the contract is holding it. Optional, false by default, so the callers that
   * do not know (the Sessions tile) render what they did.
   */
  blockedByContract?: boolean;
  /**
   * Issue #3823: why nothing is answered while ON whatever the contract says, as
   * the server judged it. `stopped-by-operator` shows a label beside the switch in
   * place of the answer mode and the contract's; `tool-not-supported` is said from
   * the tool's name, OFF too. Undefined shows nothing (ON and answering, or a
   * server older than the field).
   */
  notAnswering?: AutoYesNotAnsweringReason;
  /**
   * Issue #3730: OFF because the last server restart released the grant (the
   * server reports `stopReason: 'server-restart'` until the grant's own
   * deadline, or until it is turned on or off again). A label beside the OFF
   * switch says so; nothing is re-enabled. Optional, false by default.
   */
  releasedByRestart?: boolean;
  /**
   * Issue #3863: the answer mode of the enabled grant (`recommended` /
   * `careful`), shown as a label beside the ON switch. Undefined renders
   * nothing — a server older than the field is "unknown", never assumed
   * `recommended`.
   */
  answerMode?: AutoYesAnswerMode;
  /**
   * Issue #4456: the worktree and the instance this toggle arms, so a refusal is
   * tied to the target it was given for (a tile or a phone tab switches the
   * instance in place). Optional: omitted reads as "unknown" and only the agent
   * name and the ON/OFF state key the refusal.
   */
  worktreeId?: string;
  instanceId?: string;
  /**
   * Issue #4481: the Auto-Yes state of every instance of `worktreeId`, keyed by
   * instance id (the shown one included; its own state is still `enabled` /
   * `expiresAt`). Lets a change of an instance not shown drop the refusal it
   * owns. Optional: omitted, only the shown instance's changes are seen.
   */
  instanceAutoYes?: Readonly<Record<string, AutoYesInstanceState>>;
}

/**
 * Issue #4481: one instance's Auto-Yes state, as `instanceAutoYes` carries it.
 * The callers build it inline (a type-only import): many tests replace this
 * module with a stub that has no other export.
 */
export interface AutoYesInstanceState {
  cliToolId: string;
  /**
   * Issue #4481 (iii): an object the parent replaces each time it reads this
   * instance's state (the same object = not read since). Optional: omitted, no
   * read is ever known and a refusal is dropped on coming back.
   */
  readToken?: object;
  enabled: boolean;
  expiresAt: number | null;
}


/**
 * Issue #4481: what the toggle keeps for one target (worktree, instance, agent).
 * `knownEnabled` is the ON/OFF last known for it (shown, or handed in
 * `instanceAutoYes`); `generation` moves on each change of it (#4456);
 * `refusal` answers its last enabling (#4436).
 */
interface TargetRow {
  knownEnabled: boolean;
  generation: number;
  toggling: boolean;
  refusal: ToolPolicyRefusalView | null;
  /** Issue #4481 (iii): the last `readToken` known for the target, and the one known when its refusal arrived. */
  lastToken: object | undefined;
  refusalToken: object | undefined;
}

/** What one render knows of a target: its ON/OFF, and its entry's read token when it has an entry. */
interface KnownState {
  key: string;
  enabled: boolean;
  hasEntry: boolean;
  token: object | undefined;
}

const EMPTY_TARGETS: ReadonlyMap<string, TargetRow> = new Map();

const targetKeyOf = (worktreeId: string | undefined, instanceId: string | undefined, cliTool: string | undefined): string =>
  JSON.stringify([worktreeId ?? '', instanceId ?? '', cliTool ?? '']);

/**
 * `prev` with each known state: a new row; or — when the ON/OFF differs from
 * the one known — the next generation without its refusal; or the new read
 * token. `prev` itself when nothing changes.
 */
function withKnownStates(
  prev: ReadonlyMap<string, TargetRow>,
  known: readonly KnownState[],
): ReadonlyMap<string, TargetRow> {
  let next: Map<string, TargetRow> | null = null;
  for (const k of known) {
    const r = (next ?? prev).get(k.key);
    const lastToken = k.hasEntry ? k.token : r?.lastToken;
    if (r !== undefined && r.knownEnabled === k.enabled && r.lastToken === lastToken) continue;
    next ??= new Map(prev);
    next.set(
      k.key,
      r === undefined
        ? { knownEnabled: k.enabled, generation: 0, toggling: false, refusal: null, lastToken, refusalToken: undefined }
        : r.knownEnabled !== k.enabled
          ? { ...r, knownEnabled: k.enabled, generation: r.generation + 1, refusal: null, lastToken }
          : { ...r, lastToken },
    );
  }
  return next ?? prev;
}

/**
 * Issue #4481 (iii): `prev` with the refusal of `key` dropped unless the parent
 * read that target since the refusal (no token known counts as not read).
 */
function withoutUnconfirmedRefusal(prev: ReadonlyMap<string, TargetRow>, key: string): ReadonlyMap<string, TargetRow> {
  const r = prev.get(key);
  if (r === undefined || r.refusal === null || r.lastToken !== r.refusalToken) return prev;
  const next = new Map(prev);
  next.set(key, { ...r, refusal: null });
  return next;
}

/** `prev` with the row of `key` patched; a row never shown is left alone. */
function patchRow(
  prev: ReadonlyMap<string, TargetRow>,
  key: string,
  patch: Partial<Pick<TargetRow, 'toggling' | 'refusal' | 'refusalToken'>>,
): ReadonlyMap<string, TargetRow> {
  const r = prev.get(key);
  if (r === undefined) return prev;
  const next = new Map(prev);
  next.set(key, { ...r, ...patch });
  return next;
}

export const AutoYesToggle = memo(function AutoYesToggle({
  enabled,
  expiresAt,
  onToggle,
  cliToolName,
  inline = false,
  showToolName = true,
  onExpire,
  blockedByContract = false,
  notAnswering,
  releasedByRestart = false,
  answerMode,
  worktreeId,
  instanceId,
  instanceAutoYes,
}: AutoYesToggleProps) {
  const t = useTranslations('autoYes');
  const [timeRemaining, setTimeRemaining] = useState<string>('');
  const [showConfirmDialog, setShowConfirmDialog] = useState(false);
  // Issue #959: latch that flips the UI to OFF the instant the countdown hits
  // 00:00, so the toggle no longer shows ON while the server-side state catches
  // up on the next poll.
  const [hasExpired, setHasExpired] = useState(false);

  // Countdown timer
  useEffect(() => {
    if (!enabled || !expiresAt) {
      setTimeRemaining('');
      setHasExpired(false);
      return;
    }

    // Fresh enable window: clear any stale expiry latch from a previous run.
    setHasExpired(false);

    let expiredNotified = false;

    // Refresh the displayed time. Returns true once the countdown has reached
    // zero (Issue #959): at that point the UI proactively reflects expiry and
    // notifies the parent once, instead of waiting for the next polling cycle.
    const tick = (): boolean => {
      setTimeRemaining(formatTimeRemaining(expiresAt));
      if (expiresAt - Date.now() <= 0 && !expiredNotified) {
        expiredNotified = true;
        setHasExpired(true);
        onExpire?.();
        return true;
      }
      return false;
    };

    // Already past expiry at mount: no interval needed.
    if (tick()) {
      return;
    }

    const interval = setInterval(() => {
      if (tick()) clearInterval(interval);
    }, AUTO_YES_COUNTDOWN_INTERVAL_MS);
    return () => clearInterval(interval);
  }, [enabled, expiresAt, onExpire]);

  // Issue #959: the UI presents as OFF the moment the countdown expires, even
  // before the parent's polled `enabled` prop catches up. Derive a single source
  // of truth so the visual state, click behaviour and countdown all agree.
  // Issue #4481: the latch is the component's, not the target's, and is reset by
  // the countdown effect only after a render. Coming back to a target whose
  // countdown already ran out would show it ON for that one render, and the
  // target's row would take it for an ON/OFF change and drop its refusal — so
  // an expiry already past reads as OFF from the first render too.
  const now = Date.now();
  const pastExpiry = enabled && expiresAt !== null && expiresAt - now <= 0;
  const displayEnabled = enabled && !hasExpired && !pastExpiry;

  // Issue #4481 (K8-I3): one row per target (worktree, instance, agent). The
  // parents switch the instance in place, so the rows outlive a switch.
  const targetKey = targetKeyOf(worktreeId, instanceId, cliToolName);
  const [targets, setTargets] = useState<ReadonlyMap<string, TargetRow>>(EMPTY_TARGETS);
  // Issue #4456: a row's generation moves on each change of its known ON/OFF
  // (`displayEnabled`, not `enabled`: a poll catching up with a local expiry,
  // #959, changes nothing on screen and must not drop a refusal given since),
  // also one first seen on coming back to the target; that drops the row's
  // refusal. Issue #4481: the instances not shown are known from
  // `instanceAutoYes` (an expiry already past reads as OFF there too).
  // Adjusted during render (not in an effect) so no frame shows a refusal of a
  // state since left.
  // The shown target's ON/OFF is `displayEnabled`, never its own entry (r2: the
  // entry may lag, e.g. a tile's row behind its hook's override); the entry
  // still brings its read token.
  const own = instanceAutoYes
    ? Object.entries(instanceAutoYes).find(([id, s]) => targetKeyOf(worktreeId, id, s.cliToolId) === targetKey)?.[1]
    : undefined;
  const known: KnownState[] = [{ key: targetKey, enabled: displayEnabled, hasEntry: own !== undefined, token: own?.readToken }];
  if (instanceAutoYes) {
    for (const [id, s] of Object.entries(instanceAutoYes)) {
      const key = targetKeyOf(worktreeId, id, s.cliToolId);
      if (key === targetKey) continue;
      known.push({
        key,
        enabled: s.enabled && !(s.expiresAt !== null && s.expiresAt - now <= 0),
        hasEntry: true,
        token: s.readToken,
      });
    }
  }
  // Issue #4481 (iii): on coming back to a target (a target other than the one
  // shown in the last render), its refusal stays only if the parent read it since.
  const [lastShownKey, setLastShownKey] = useState<string | null>(null);
  const cameBack = lastShownKey !== null && lastShownKey !== targetKey;
  if (lastShownKey !== targetKey) setLastShownKey(targetKey);
  const reconcile = (prev: ReadonlyMap<string, TargetRow>): ReadonlyMap<string, TargetRow> => {
    const r = withKnownStates(prev, known);
    return cameBack ? withoutUnconfirmedRefusal(r, targetKey) : r;
  };
  const reconciled = reconcile(targets);
  if (reconciled !== targets) setTargets(reconcile);
  const shownRow = reconciled.get(targetKey);
  const toggling = shownRow?.toggling ?? false;
  const refusal = shownRow?.refusal ?? null;
  // Read when a request starts (outside any render): the generation now shown.
  const generationRef = useRef(0);
  generationRef.current = shownRow?.generation ?? 0;

  const handleToggle = useCallback(() => {
    const key = targetKey;
    if (displayEnabled) {
      // OFF: execute directly
      setTargets((prev) => patchRow(prev, key, { toggling: true }));
      onToggle({ enabled: false }).finally(() => setTargets((prev) => patchRow(prev, key, { toggling: false })));
    } else {
      // ON: show confirmation dialog
      setTargets((prev) => patchRow(prev, key, { refusal: null }));
      setShowConfirmDialog(true);
    }
  }, [displayEnabled, onToggle, targetKey]);

  const handleConfirm = useCallback((duration: AutoYesDuration, stopPattern?: string, chosenMode?: AutoYesAnswerMode) => {
    setShowConfirmDialog(false);
    // Issue #4481: the request belongs to the target shown now; its answer goes
    // to that row, whatever is shown when it arrives.
    const key = targetKey;
    // Issue #4456: the generation this request started in; a refusal answering it
    // is kept only while that target's shown state has not changed since.
    const startedIn = generationRef.current;
    setTargets((prev) => patchRow(prev, key, { toggling: true, refusal: null }));
    // Issue #3863: the dialog names a mode only when it is not the default, and
    // so does this call (an omitted `answerMode` is the default).
    onToggle({ enabled: true, duration, stopPattern, ...(chosenMode ? { answerMode: chosenMode } : {}) })
      .catch((err: unknown) => {
        // Only a tool-policy refusal is shown; any other rejection is logged, not shown.
        if (err instanceof ToolPolicyRefusalError) {
          const view = err.view;
          setTargets((prev) => {
            const r = prev.get(key);
            // (iii): the refusal remembers the read it was given after.
            return r?.generation === startedIn ? patchRow(prev, key, { refusal: view, refusalToken: r.lastToken }) : prev;
          });
        } else console.error('[AutoYesToggle] Error toggling auto-yes:', err);
      })
      .finally(() => setTargets((prev) => patchRow(prev, key, { toggling: false })));
  }, [onToggle, targetKey]);

  const handleCancel = useCallback(() => {
    setShowConfirmDialog(false);
  }, []);

  // Issue #4436: wrapping is only for the refusal notice; without one the row's classes
  // are the same as before (the composer's meta row must stay one line, #2598).
  const showRefusal = !displayEnabled && refusal !== null;
  const wrap = showRefusal ? ' flex-wrap' : '';
  // Issue #3823: the tool's id when Auto-Yes does not support it.
  const unsupported = isAutoYesUnsupported(cliToolName) ? cliToolName : undefined;
  // Issue #3823: ON, and the server's settings stop the tool. The label is the widest of
  // the row's, so the row does not wrap its words (one line, #2598): where it does not
  // fit, the countdown after it scrolls out sideways, not the label.
  const stopped = displayEnabled && !unsupported && notAnswering === 'stopped-by-operator';
  const line = `flex${wrap}${stopped ? ' whitespace-nowrap' : ''} items-center`;
  return (
    <div className={inline ? `${line} gap-2` : `${line} gap-3 px-4 py-2 bg-surface-2 border-b border-border`}>
      {/* Toggle switch (Issue #1080: shared Radix ui/Switch) */}
      <Switch
        checked={displayEnabled}
        onCheckedChange={handleToggle}
        disabled={toggling}
        aria-label={t('toggleLabel')}
      />
      <span className="text-sm font-medium text-foreground">{t('label')}</span>

      {/* Active CLI tool indicator (Issue #525: show regardless of enabled state) */}
      {showToolName && cliToolName && (
        <span className="text-xs text-accent-600 dark:text-accent-400 font-medium" aria-label={t('targetLabel')}>
          ({getCliToolDisplayNameSafe(cliToolName, '')})
        </span>
      )}

      {/* Issue #3823: ON, but the server's settings stop the tool; said instead of the mode and the contract */}
      {stopped && (
        <span
          className="text-xs font-medium text-warning-foreground"
          title={t('stoppedByOperatorTitle')}
          data-testid="auto-yes-stopped-by-operator"
        >
          {t('stoppedByOperator')}
        </span>
      )}

      {/* Countdown timer */}
      {displayEnabled && timeRemaining && (
        <span className="text-sm text-muted-foreground" aria-label={t('timeRemaining')}>
          {timeRemaining}
        </span>
      )}

      {/* Issue #3823: nothing is answered on this tool, ON or OFF; said instead of the two labels below */}
      {unsupported && (
        <span
          className="text-xs font-medium text-warning-foreground"
          title={t(`unsupportedNotice.${unsupported}`)}
          data-testid="auto-yes-unsupported"
        >
          {t('unsupported')}
        </span>
      )}

      {/* Issue #3863: how a question is answered while ON; unknown shows nothing */}
      {displayEnabled && answerMode && !unsupported && !stopped && (
        <span
          className="text-xs font-medium text-muted-foreground"
          title={t(`answerModeBadgeTitle.${answerMode}`)}
          data-testid="auto-yes-answer-mode"
          data-answer-mode={answerMode}
        >
          {t(`answerModeBadge.${answerMode}`)}
        </span>
      )}

      {/* Issue #3723: armed, but the contract keeps Auto-Yes from answering */}
      {displayEnabled && blockedByContract && !unsupported && !stopped && (
        <span
          className="text-xs font-medium text-warning-foreground"
          title={t('blockedByContractTitle')}
          data-testid="auto-yes-blocked-by-contract"
        >
          {t('blockedByContract')}
        </span>
      )}

      {/* Issue #3730: OFF because the server restarted, not because it was never on */}
      {!displayEnabled && releasedByRestart && (
        <span
          className="text-xs font-medium text-warning-foreground"
          title={t('releasedByRestartTitle')}
          data-testid="auto-yes-released-by-restart"
        >
          {t('releasedByRestart')}
        </span>
      )}

      {showRefusal && refusal && (
        <ToolPolicyRefusalNotice
          refusal={refusal}
          className="basis-full text-xs text-warning-foreground"
          data-testid="auto-yes-tool-policy-refusal"
        />
      )}

      <AutoYesConfirmDialog
        isOpen={showConfirmDialog}
        onConfirm={handleConfirm}
        onCancel={handleCancel}
        cliToolName={getCliToolDisplayNameSafe(cliToolName, '')}
        unsupported={unsupported}
      />
    </div>
  );
});
