/**
 * AgentInstancesPane Component (Issue #869)
 *
 * PC instance-management UI that replaces the CLI-tool checkbox list. Each row
 * is an {@link AgentInstance}: a base CLI tool plus a user-editable alias. Users
 * can add instances (including multiple of the same tool — e.g. "Claude" and
 * "Claude (review)"), rename them, reorder them (drag or move buttons), and
 * delete them. The roster is bounded to {@link MIN_AGENT_INSTANCES}..
 * {@link MAX_AGENT_INSTANCES} and persisted via PATCH /api/worktrees/[id]
 * (`agentInstances`), decoupled from `selectedAgents`.
 *
 * The instance list drives the terminal header tabs, split selectors, and the
 * header badge through their shared alias (see {@link getInstanceLabel}).
 */

'use client';

import React, { useState, useCallback, useEffect, useMemo, memo } from 'react';
import { useHandoffPageOwner } from '@/hooks/useHandoffPageOwner';
import { fetchForHandoffPage } from '@/lib/handoff/page-owner';
import { useLocale, useTranslations } from 'next-intl';
import {
  GripVertical,
  ChevronUp,
  ChevronDown,
  ChevronRight,
  Trash2,
  Plus,
  MoreVertical,
  AlertTriangle,
  Radio,
  Check,
  Terminal,
  Send,
  Forward,
} from 'lucide-react';
import { useSessionRelays } from '@/lib/relay/use-session-relays';
import { relayToneNeedsAttention, resolveRelayBadges, type RelayBadge } from '@/lib/relay/relay-badges';
import { RelayUnplacedHeldList } from '@/components/worktree/RelayUnplacedHeldList';
import {
  CLI_TOOL_IDS,
  getCliToolDisplayName,
  MAX_AGENT_INSTANCES,
  MAX_AGENT_ALIAS_LENGTH,
  type AgentInstance,
  type CLIToolType,
} from '@/lib/cli-tools/types';
import { MIN_AGENT_INSTANCES } from '@/lib/agent-instances-validator';
import {
  MAX_SELECTED_AGENTS,
  MIN_SELECTED_AGENTS,
} from '@/lib/selected-agents-validator';
// Issue #2067: the two "make this the default" actions. Their state machine
// (eligible count, saved/applied badges, three failure modes) lives outside this
// file; see the hook's header for why.
import { useAgentDefaults } from '@/hooks/useAgentDefaults';
import { VibeLocalSettings } from '@/components/worktree/VibeLocalSettings';
// Issue #2120: the CLI commands that address one roster row. In its own file
// because it is the only part of this pane that reads the server for the SPELLING
// of a command (binary name, port prefix) and for the RESOLVED target, and both
// of those reads must stay out of the row's render path.
import { InstanceCliCommandsModal } from '@/components/worktree/InstanceCliCommandsModal';
// Issue #2069: the same card the More screen renders. Shared rather than
// re-implemented so the pane cannot grow its own idea of what an update does to
// a live session.
import { AgentUpdatesCard } from '@/components/settings';
import { InstanceRolesSection } from '@/components/roles/InstanceRolesSection';
// Issue #4438: the Antigravity usage notice, once per browser, when antigravity is chosen to add.
import { AntigravityUsageNotice } from '@/components/worktree/antigravity-usage-notice';
import { useAntigravityUsageNotice } from '@/hooks/useAntigravityUsageNotice';
import { Spinner } from '@/components/ui/Spinner';
import { useConfirm } from '@/components/ui/ConfirmDialog';
import { TruncationTooltip } from '@/components/common/TruncationTooltip';
import { useToast } from '@/components/common/Toast';
// Issue #2376: the delegation brief, and the one way a component on this screen
// can reach the composer. Imported from the palette because that module is
// already in every page's shell — see `insertIntoVisibleComposer` for why the
// screen's own `onInsertToComposer` is out of reach from here.
import {
  DELEGATE_TEXT,
  fetchDelegationBrief,
  insertIntoVisibleComposer,
  readVisibleChatInstanceId,
} from '@/components/common/CommandPalette';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/DropdownMenu';
import {
  formatAgentSourceLabel,
  isAgentSourceDegraded,
} from '@/components/worktree/WorktreeDetailSubComponents';
import { AGENT_SOURCE_POLL_INTERVAL_MS } from '@/config/agent-source-config';
// Issue #4707-2 / #4703 (K13): which tools have a subscription source is one
// table column; aliased so the local boolean below keeps its name.
import { hasSubscriptionSource as toolHasSubscriptionSource } from '@/config/terminal-surface-spec';
import { defaultAlias, nextInstanceId } from '@/components/worktree/AgentAddMenu';
import { useAgentInstancesRoster, type RosterBuilder } from '@/hooks/useAgentInstancesRoster';
import type { AgentEventSourceView, Worktree } from '@/types/models';

// ============================================================================
// Types
// ============================================================================

/** Props for the AgentInstancesPane component */
export interface AgentInstancesPaneProps {
  /** Worktree ID for API calls */
  worktreeId: string;
  /** Current agent instances (ordered) */
  instances: AgentInstance[];
  /** Callback when instances change (after a successful PATCH) */
  onInstancesChange: (instances: AgentInstance[]) => void;
  /** Current vibe-local model selection (null = default) */
  vibeLocalModel: string | null;
  /** Callback when vibe-local model changes */
  onVibeLocalModelChange: (model: string | null) => void;
  /** Current vibe-local context window (null = default) */
  vibeLocalContextWindow?: number | null;
  /** Callback when vibe-local context window changes */
  onVibeLocalContextWindowChange?: (value: number | null) => void;
  /**
   * Issue #1783: instanceId -> the model that instance last reported running,
   * from `sessionStatusByInstance`. Read-only; this pane edits the roster, and
   * the model is an observation about a live session rather than a setting.
   *
   * Optional, and an instance with no entry renders no model line — which is the
   * steady state for gemini / copilot and for any tool whose hooks are not
   * configured. Not to be confused with {@link vibeLocalModel}, which is a
   * *chosen* setting for one tool and is edited below.
   */
  modelByInstance?: Readonly<Partial<Record<string, string | null>>>;
  /**
   * Issue #2054: instanceId -> what is reading that instance besides the frame.
   *
   * Supplying it turns the pane's own read off entirely, which is why it exists:
   * a parent that already polls `sessionStatusByInstance` (the detail shells do,
   * for the header chip) can hand the same object down instead of paying for a
   * second request, and a test can drive the row without a network at all. When
   * it is absent the pane reads for itself — **only if its roster contains a
   * tool whose source is a subscription** (opencode / opencode-v2; see
   * {@link useAgentSourceByInstance} and `hasSubscriptionSource`).
   */
  sourceByInstance?: Readonly<Partial<Record<string, AgentEventSourceView>>>;
  /**
   * Issue #2395: the instance the composer on screen will send to, when the
   * caller knows it.
   *
   * This is the "do not delegate to yourself" answer, and it is a PROP because
   * the DOM cannot supply it everywhere. {@link readVisibleChatInstanceId}
   * reads the chat surface, and on a phone that surface belongs to the Terminal
   * tab while this pane belongs to the Tools tab — the two are never mounted
   * together, so the DOM read there is permanently "unknown" and the row that
   * IS the composer's target offers to delegate to itself (#2382).
   *
   * Supplied, it WINS over the DOM read: the caller holds the composer's own
   * target state, which is a stronger fact than a surface that may not be
   * rendered. The row it names loses the delegation item entirely rather than
   * keeping an item that can only toast a refusal.
   *
   * Absent — the PC path, where the pane sits beside the chat surface — the
   * DOM read stays the only authority and this pane behaves exactly as before.
   */
  composerTargetInstanceId?: string;
  /**
   * Issue #2316: root class, the same className-driven convention the other
   * activity panes follow (TodoPane, VerificationPane, EnvManagerPane, ...).
   *
   * Absent by default, and that default is the MOBILE contract: MobileAgentInstancesPane
   * renders this pane at CONTENT height inside its own scrolling tab and stacks
   * more UI (the "show as tabs" picker) underneath it, so a height or an
   * overflow of our own here would mean a nested scroller and a collapsed pane
   * (#874).
   *
   * A caller that CONSTRAINS our height passes it here — the PC activity column
   * passes `h-full` — and that also makes this pane the scroll owner. It has to
   * be both: ActivityPane is `h-full flex flex-col min-h-0` and the activity
   * column above it is `overflow-hidden`, so a height without an
   * `overflow-y-auto` INSIDE the pane merely clips — which is exactly how the
   * two bottom disclosures ("use this layout as the default", "agent CLI
   * versions") became unreachable once opened. Hence `overflow-y-auto` is added
   * precisely when a class is supplied; on the auto-height mobile box it would
   * be inert anyway, and leaving it off keeps that box a plain block.
   */
  className?: string;
}

// ============================================================================
// Helpers
// ============================================================================

// `nextInstanceId` / `defaultAlias` live in AgentAddMenu (Issue #3514) so the
// header's "+" and this pane's "Add instance" allocate ids and aliases the same
// way.

/**
 * Which machinery is speaking for each roster row (Issue #2054).
 *
 * ## Why the pane reads this itself
 *
 * The warning row needs one field of `sessionStatusByInstance`, and the two
 * shells that render this pane reach it through different parents — PC direct,
 * mobile through `NotesAndLogsPane` — neither of which threads the status map
 * down today. Reading it here keeps the wiring to one place instead of four, and
 * costs nothing on the rosters that cannot use it: **the effect returns before
 * touching the network unless a subscription-source tool is on the roster**,
 * because only a `pull` source can be degraded (every push source answers
 * "unknown" by construction — see `describeAgentEventSource`). Issue #4707-2 /
 * #4703 (K13): that tool set is the `hasSubscriptionSource` column of
 * `terminal-surface-spec` (opencode, opencode-v2), not a named comparison. A
 * worktree of claude and codex panes issues zero requests, which is also what
 * keeps this Issue's "claude / codex は不変" criterion true of the request log
 * and not only of the pixels.
 *
 * `sourceByInstance` given by the caller wins outright and skips the read.
 *
 * @param worktreeId - The worktree whose status map to read
 * @param instances - The roster, used only to decide whether to read at all
 * @param provided - The caller's map, when it has one
 */
function useAgentSourceByInstance(
  worktreeId: string,
  instances: AgentInstance[],
  provided?: Readonly<Partial<Record<string, AgentEventSourceView>>>,
): Readonly<Partial<Record<string, AgentEventSourceView>>> {
  const [fetched, setFetched] = useState<Partial<Record<string, AgentEventSourceView>>>({});
  // Issue #4345 1c: the worktree page's registration holder (none outside a worktree page).
  const handoffOwner = useHandoffPageOwner();
  // A primitive, not the array: `instances` is a fresh array on every render of
  // every parent, and depending on it directly would restart the interval each
  // time. What the effect actually depends on is whether there is anything to
  // ask about. Issue #4707-2 / #4703 (K13): whether a tool HAS a subscription
  // source is one table column, not a named comparison here — so opencode-v2,
  // whose source is the same kind of pull stream, is read for too.
  const hasSubscriptionSource = instances.some((inst) => toolHasSubscriptionSource(inst.cliTool));

  useEffect(() => {
    if (provided) return;
    if (!hasSubscriptionSource) {
      setFetched({});
      return;
    }
    let cancelled = false;
    let lastRequestSeq = 0;
    let adoptedSeq = 0;
    const read = async (): Promise<void> => {
      const requestSeq = ++lastRequestSeq;
      try {
        // Issue #4345 1c: the pane's own detail read reports its 401 (never a recovery: only the
        // page's detail read recovers) before the non-2xx return.
        const response = await fetchForHandoffPage(handoffOwner, `/api/worktrees/${worktreeId}`);
        if (!response.ok) return;
        const body: Worktree = await response.json();
        if (cancelled) return;
        // Issue #4160: a read held up while the tab was hidden can answer after the one
        // made on coming back. Older than an answer already taken, it has nothing to add.
        if (requestSeq <= adoptedSeq) return;
        adoptedSeq = requestSeq;
        const next: Partial<Record<string, AgentEventSourceView>> = {};
        for (const [instanceId, status] of Object.entries(body.sessionStatusByInstance ?? {})) {
          // Absent is the ordinary answer and stays absent: the row's
          // `{label && …}` guard is what renders nothing, and a null here would
          // make the map full of keys that mean the same as no key.
          if (status?.eventSource) next[instanceId] = status.eventSource;
        }
        setFetched(next);
      } catch {
        // A read that failed leaves the last answer on screen rather than
        // blanking it: the pane is a roster editor, and a transient 500 must not
        // look like a stream that just recovered.
      }
    };
    // Issue #4160: nobody is looking at a hidden tab, and coming back reads at once.
    const readUnlessHidden = (): void => {
      if (document.visibilityState !== 'hidden') void read();
    };
    const onVisibilityChange = (): void => {
      if (document.visibilityState === 'visible') void read();
    };
    readUnlessHidden();
    const timer = setInterval(readUnlessHidden, AGENT_SOURCE_POLL_INTERVAL_MS);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      cancelled = true;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [worktreeId, hasSubscriptionSource, provided, handoffOwner]);

  return provided ?? fetched;
}

/**
 * Token classes for a relay badge (Issue #2377).
 *
 * `prompt`, (Issue #4082) `held` and (Issue #4105) `blocked` are drawn as a warning, because they are
 * the ones that mean somebody has to act; the other two are statements of fact about work
 * that is proceeding, and are drawn in the same muted grey as the model and
 * event-source lines above them. Semantic tokens only — see
 * `scripts/check-token-discipline.mjs`.
 */
export function relayBadgeClassName(badge: RelayBadge): string {
  // Issue #4082: `held` needs somebody to act too (look, then resolve).
  // Issue #4105: so does `blocked` (answer this pane's dialog).
  return relayToneNeedsAttention(badge.tone)
    ? 'text-warning'
    : 'text-muted-foreground';
}

// ============================================================================
// Component
// ============================================================================

export const AgentInstancesPane = memo(function AgentInstancesPane({
  worktreeId,
  instances,
  onInstancesChange,
  vibeLocalModel,
  onVibeLocalModelChange,
  vibeLocalContextWindow,
  onVibeLocalContextWindowChange,
  modelByInstance,
  sourceByInstance,
  composerTargetInstanceId,
  className = '',
}: AgentInstancesPaneProps) {
  const t = useTranslations('schedule');
  const locale = useLocale();
  const { showToast } = useToast();
  const tCommon = useTranslations('common');
  // Issue #1783: the model strings live in the `worktree` namespace beside the
  // other session-status wording, not in `schedule` with the roster editor's.
  const tWorktree = useTranslations('worktree');
  const confirm = useConfirm();

  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Issue #4117: saved or not known to be saved, with the roster not read back. Not an
  // error, but adding again could make a second instance, so add stays off until the
  // roster shown changes.
  const [unverified, setUnverified] = useState<'saved' | 'unknown' | null>(null);
  const rosterShown = instances.map((inst) => `${inst.id}\0${inst.alias}`).join('\0');
  useEffect(() => setUnverified(null), [rosterShown]);
  // Per-id alias edit drafts (decoupled from prop to allow free typing).
  const [aliasDrafts, setAliasDrafts] = useState<Record<string, string>>({});
  // Base tool for the "add instance" control.
  const [addToolId, setAddToolId] = useState<CLIToolType>(CLI_TOOL_IDS[0]);
  const usageNotice = useAntigravityUsageNotice();
  // Index of the row currently being dragged (HTML5 reorder).
  const [draggingIndex, setDraggingIndex] = useState<number | null>(null);
  // Issue #2069: whether the agent-CLI update section is open. Closed by
  // default so the pane keeps issuing no requests of its own (see the note at
  // the disclosure itself).
  const [showUpdates, setShowUpdates] = useState(false);
  // Issue #2067: whether the "make this the default" panel is open. Closed by
  // default, and it reads NOTHING until it is opened — same rule as the updates
  // disclosure above it, for the same reason (#2054's zero-request criterion).
  const [showDefaults, setShowDefaults] = useState(false);
  // Issue #2120: which row's CLI-commands panel is open (null = none). Held as
  // an instance id rather than a boolean per row so at most one panel — and so
  // at most one pair of reads — can ever be live.
  const [cliCommandsFor, setCliCommandsFor] = useState<string | null>(null);

  /**
   * Insert "here is how you delegate to this session" into the composer
   * (Issue #2376).
   *
   * The row is the TARGET (session B); the composer belongs to whichever
   * session the operator is talking to (session A). Refused when the two are
   * the same — "own" being {@link composerTargetInstanceId} when the caller
   * supplied it (Issue #2395) and otherwise the instance whose transcript is
   * visible, which in terminal mode nothing publishes, so an unknown answer
   * does not block the insert rather than making the item look broken.
   *
   * The brief itself is built from two server reads, never from this row: the
   * binary name and port prefix exist only in the server process, and the
   * `--instance` value has to be the RESOLVED one (see
   * {@link InstanceCliCommandsModal} for what two authorities on that cost).
   */
  const handleDelegate = useCallback(
    async (inst: AgentInstance) => {
      const text = DELEGATE_TEXT[locale === 'ja' ? 'ja' : 'en'];
      // Issue #2395: the caller's answer first, the DOM's second. Only an
      // ABSENT prop falls back — a caller that supplied one has already
      // answered the question this read exists to answer.
      if ((composerTargetInstanceId ?? readVisibleChatInstanceId()) === inst.id) {
        showToast(text.self, 'info');
        return;
      }
      const brief = await fetchDelegationBrief(worktreeId, inst, locale);
      if (brief === null) {
        showToast(text.failed, 'error');
        return;
      }
      const inserted = insertIntoVisibleComposer(brief);
      showToast(inserted ? text.inserted : text.noComposer, inserted ? 'success' : 'error');
    },
    [composerTargetInstanceId, locale, showToast, worktreeId],
  );

  // Issue #2054: read before the first row is built so every row resolves from
  // one snapshot rather than from a map that could change mid-render.
  const sourceStatusByInstance = useAgentSourceByInstance(
    worktreeId,
    instances,
    sourceByInstance,
  );

  // Issue #2377: the open relays at both ends of every session in this
  // worktree, read once for the whole pane for the same reason.
  const relays = useSessionRelays(worktreeId);
  // The other end of a relay is usually a session in ANOTHER worktree, whose
  // roster this pane has not read — so the alias falls back to the instance id
  // and is qualified by the worktree whenever it is not one of ours. A bare
  // `Codex 2` pointing at somebody else's repository is the ambiguity the relay
  // header itself avoids by always printing both.
  const aliasOf = useCallback(
    (endpoint: { worktreeId: string; instanceId: string }) => {
      if (endpoint.worktreeId !== worktreeId) {
        return `${endpoint.instanceId} @ ${endpoint.worktreeId}`;
      }
      return instances.find((inst) => inst.id === endpoint.instanceId)?.alias
        ?? endpoint.instanceId;
    },
    [instances, worktreeId],
  );

  // Issue #4082: a held delivery to an instance the roster no longer has.
  const unplacedHeld = useMemo(
    () => relays.heldUnplaced(instances.map((inst) => inst.id)),
    [relays, instances],
  );
  // Issue #4193: a closed relay's stopped expiry notice to an instance the
  // roster no longer has (removed without --kill: its session lives on).
  const unplacedClosedBlocked = useMemo(
    () => relays.closedBlockedUnplaced(instances.map((inst) => inst.id)),
    [relays, instances],
  );

  const atMax = instances.length >= MAX_AGENT_INSTANCES;
  const atMin = instances.length <= MIN_AGENT_INSTANCES;
  const hasVibeLocal = instances.some((inst) => inst.cliTool === 'vibe-local');

  /**
   * The roster's TOOL order (Issue #2067): one entry per distinct CLI tool, in
   * roster order.
   *
   * Both destinations — `app_settings.default_selected_agents` and
   * `worktrees.selected_agents` — are lists of TOOLS, not of instances, so a
   * roster of "Claude" + "Claude (review)" + "Codex" is the default
   * `['claude', 'codex']`. De-duplicating here rather than server-side keeps the
   * number the buttons are labelled with and the number the server validates the
   * same number.
   */
  const rosterToolOrder = useMemo(() => {
    const seen = new Set<CLIToolType>();
    const order: CLIToolType[] = [];
    for (const inst of instances) {
      if (seen.has(inst.cliTool)) continue;
      seen.add(inst.cliTool);
      order.push(inst.cliTool);
    }
    return order;
  }, [instances]);

  const agentDefaults = useAgentDefaults(worktreeId, rosterToolOrder);

  /**
   * A roster of six instances of one tool is a legal roster and an illegal
   * default: `validateAgentsPair()` wants 2..6 DISTINCT tools. Caught here so
   * the pane explains it instead of letting the user press a button that can
   * only 400.
   */
  const canUseAsDefault =
    rosterToolOrder.length >= MIN_SELECTED_AGENTS &&
    rosterToolOrder.length <= MAX_SELECTED_AGENTS;

  const defaultsBusy = saving || agentDefaults.busy;

  /**
   * The bulk apply is offered only when the panel knows a number greater than
   * zero. `null` — the count has not been read, or the read failed — is not a
   * number to act on: pressing through it used to re-read and then return with
   * no dialog and no new message, which reads exactly like a dead button.
   * The retry control below is what makes that state recoverable.
   */
  const canApplyToUnchanged =
    canUseAsDefault &&
    !agentDefaults.repoDeclaresAgents &&
    agentDefaults.eligible !== null &&
    agentDefaults.eligible > 0;

  const defaultsErrorMessage =
    agentDefaults.error === 'count'
      ? t('agentDefaultsCountError')
      : agentDefaults.error === 'save'
        ? t('agentDefaultsSaveError')
        : agentDefaults.error === 'apply'
          ? t('agentDefaultsApplyError')
          : null;

  /** Open/close the defaults panel, reading the eligible count on the way open. */
  const toggleDefaults = useCallback(() => {
    const next = !showDefaults;
    setShowDefaults(next);
    if (next) void agentDefaults.refreshEligible();
  }, [showDefaults, agentDefaults]);

  const handleApplyToUnchanged = useCallback(async () => {
    if (!canApplyToUnchanged) return;
    // Re-read immediately before asking. The number on the panel can be minutes
    // old — a sync may have discovered branches since it was read — and the
    // number in the dialog is the promise this action makes.
    const count = await agentDefaults.refreshEligible();
    if (count === null || count === 0) return;
    const confirmed = await confirm({
      description: t('agentDefaultsApplyConfirm', {
        count,
        agents: rosterToolOrder.map((id) => getCliToolDisplayName(id)).join(', '),
      }),
    });
    if (!confirmed) return;
    await agentDefaults.applyToUnchanged();
  }, [canApplyToUnchanged, agentDefaults, confirm, t, rosterToolOrder]);

  /**
   * PATCH the full roster through the shared per-worktree queue (Issue #3514).
   * Each operation is a builder run against the LATEST roster when its turn
   * comes, so it cannot overwrite — or re-allocate an id taken by — a write the
   * header's "+" issued while this one was waiting.
   */
  const writeRoster = useAgentInstancesRoster(worktreeId, onInstancesChange);
  const persist = useCallback(
    async (build: RosterBuilder) => {
      setSaving(true);
      setError(null);
      try {
        const result = await writeRoster(build);
        if (result.status === 'saved_unverified') setUnverified(result.unconfirmed ? 'unknown' : 'saved');
        if (result.status === 'failed') {
          setError(
            t(
              result.error === 'roster_unreadable'
                ? 'agentInstanceRosterUnreadable'
                : result.error === 'roster_changed'
                  ? 'agentInstanceRosterChanged'
                  : 'agentInstanceSaveError',
            ),
          );
        }
      } finally {
        setSaving(false);
      }
    },
    [writeRoster, t]
  );

  const handleAdd = useCallback(() => {
    if (instances.length >= MAX_AGENT_INSTANCES) return;
    const tool = addToolId;
    void persist((base) => {
      if (base.length >= MAX_AGENT_INSTANCES) return null;
      const id = nextInstanceId(tool, base);
      return [...base, { id, cliTool: tool, alias: defaultAlias(tool, id), order: base.length }];
    });
  }, [addToolId, instances, persist]);

  const handleDelete = useCallback(
    async (id: string) => {
      if (instances.length <= MIN_AGENT_INSTANCES) return;
      const target = instances.find((inst) => inst.id === id);
      if (
        !(await confirm({
          description: tCommon('confirmDelete', { name: target?.alias ?? '' }),
          variant: 'danger',
        }))
      ) {
        return;
      }
      void persist((base) =>
        base.length <= MIN_AGENT_INSTANCES || !base.some((inst) => inst.id === id)
          ? null
          : base.filter((inst) => inst.id !== id)
      );
    },
    [instances, persist, confirm, tCommon]
  );

  /**
   * Move the instance shown at `from` to the slot of the one shown at `to`.
   * Resolved by id against the latest roster (Issue #3514), so a row added or
   * removed meanwhile does not make an index point at the wrong instance.
   */
  const reorderTo = useCallback(
    (from: number, to: number) => {
      if (from === to || from < 0 || to < 0 || from >= instances.length || to >= instances.length) {
        return;
      }
      const movedId = instances[from].id;
      const targetId = instances[to].id;
      void persist((base) => {
        const fromIdx = base.findIndex((inst) => inst.id === movedId);
        const toIdx = base.findIndex((inst) => inst.id === targetId);
        if (fromIdx === -1 || toIdx === -1 || fromIdx === toIdx) return null;
        const next = [...base];
        const [moved] = next.splice(fromIdx, 1);
        next.splice(toIdx, 0, moved);
        return next;
      });
    },
    [instances, persist]
  );

  const handleMove = useCallback(
    (index: number, direction: -1 | 1) => {
      // Adjacent swap == moving onto the neighbour's slot.
      reorderTo(index, index + direction);
    },
    [reorderTo]
  );

  /** Commit an alias edit (from blur / Enter). Clears the draft either way. */
  const commitAlias = useCallback(
    (id: string, value: string) => {
      setAliasDrafts((drafts) => {
        if (!(id in drafts)) return drafts;
        const next = { ...drafts };
        delete next[id];
        return next;
      });
      const inst = instances.find((item) => item.id === id);
      if (!inst || value === inst.alias) return;
      void persist((base) =>
        base.some((item) => item.id === id)
          ? base.map((item) => (item.id === id ? { ...item, alias: value } : item))
          : null
      );
    },
    [instances, persist]
  );

  // Issue #2316: see the `className` prop's doc. A caller-supplied class means a
  // caller-constrained height, and a constrained height is what makes an inner
  // `overflow-y-auto` the difference between scrolling and clipping.
  const rootClassName = ['flex flex-col p-4', className ? 'overflow-y-auto' : '', className]
    .filter(Boolean)
    .join(' ');

  return (
    <div className={rootClassName} data-testid="agent-instances-pane">
      <h3 className="text-sm font-semibold text-foreground mb-1">
        {t('agentInstances')}
      </h3>
      <p className="text-xs text-muted-foreground mb-4">
        {t('agentInstancesDescription')}
      </p>

      <div className="space-y-2">
        {instances.map((inst, index) => {
          const aliasValue = inst.id in aliasDrafts ? aliasDrafts[inst.id] : inst.alias;
          const isDragging = draggingIndex === index;
          // Issue #1783: observed model for this instance, or null.
          const instanceModel = modelByInstance?.[inst.id] ?? null;
          // Issue #2054: what is reading this instance besides the frame. Null
          // — render nothing — for every tool whose source cannot be degraded,
          // which is every tool but opencode today.
          const instanceSource = sourceStatusByInstance?.[inst.id];
          const sourceLabel = formatAgentSourceLabel(instanceSource, tWorktree);
          const sourceDegraded = isAgentSourceDegraded(instanceSource);
          // Issue #2377: what this session owes and what it is waiting for.
          // Empty for every row with no open relay, which is every row in a
          // worktree nobody has delegated to or from.
          const relayBadges = resolveRelayBadges({
            owed: relays.owedBy(inst.id),
            awaiting: relays.awaitedBy(inst.id),
            // Issue #4082: payloads to this session whose delivery is not known.
            held: relays.heldFor(inst.id),
            // Issue #4193: a closed relay's expiry notice stopped on this row's dialog.
            closedBlocked: relays.closedBlockedFor(inst.id),
            aliasOf,
          });
          // Issue #2395: this row IS the composer's target, so "delegate to it"
          // has nothing to offer. The item is dropped rather than left in place
          // to toast a refusal: the refusal toast exists for the case the DOM
          // read cannot rule out at render time, and a caller that supplied the
          // target has ruled it out. Never true without the prop, which is what
          // keeps the PC kebab exactly as #2376 built it.
          const isComposerTarget = composerTargetInstanceId === inst.id;
          return (
            <div
              key={inst.id}
              data-testid={`agent-instance-row-${inst.id}`}
              draggable
              onDragStart={() => setDraggingIndex(index)}
              onDragOver={(e) => e.preventDefault()}
              onDrop={() => {
                if (draggingIndex !== null) reorderTo(draggingIndex, index);
                setDraggingIndex(null);
              }}
              onDragEnd={() => setDraggingIndex(null)}
              className={`flex items-center gap-2 p-2 rounded-lg border border-border bg-surface transition-colors hover:border-accent-300 dark:hover:border-accent-700 focus-within:border-accent-500 ${
                isDragging ? 'opacity-50' : ''
              }`}
            >
              <span
                className="cursor-grab text-muted-foreground shrink-0"
                aria-hidden="true"
              >
                <GripVertical className="w-4 h-4" />
              </span>

              {/* Issue #1130: name is primary — the alias input takes the full row
                  width and the base-tool name gets a TruncationTooltip so it stays
                  readable in the narrow activity column. Reorder/delete moved to
                  the kebab menu so they no longer compete for horizontal space. */}
              <div className="flex-1 min-w-0">
                <input
                  type="text"
                  data-testid={`agent-instance-alias-${inst.id}`}
                  aria-label={t('agentInstanceAliasLabel')}
                  value={aliasValue}
                  maxLength={MAX_AGENT_ALIAS_LENGTH}
                  disabled={saving}
                  placeholder={t('agentInstanceAliasPlaceholder')}
                  onChange={(e) =>
                    setAliasDrafts((drafts) => ({ ...drafts, [inst.id]: e.target.value }))
                  }
                  onBlur={(e) => commitAlias(inst.id, e.target.value)}
                  onKeyDown={(e) => {
                    // Guard against IME composition (Enter confirms candidate, not submit).
                    if (e.key === 'Enter' && !e.nativeEvent.isComposing) e.currentTarget.blur();
                  }}
                  className="w-full text-sm font-medium border border-input rounded-md px-2 py-1 bg-surface dark:bg-surface-2 text-foreground focus:outline-none focus:ring-2 focus:ring-ring focus:border-accent-500 disabled:opacity-50"
                />
                <TruncationTooltip
                  content={getCliToolDisplayName(inst.cliTool)}
                  className="mt-0.5 block truncate text-xs text-muted-foreground"
                />
                {/* Issue #1783: read-only, and absent entirely when the agent
                    has not reported a model. A third line saying "unknown" on
                    every row of a roster whose tools mostly never report one
                    would be pure noise. */}
                {instanceModel && (
                  <span
                    data-testid={`agent-instance-model-${inst.id}`}
                    title={tWorktree('agentModel.modelLabel', { model: instanceModel })}
                    className="mt-0.5 block truncate text-xs text-muted-foreground"
                  >
                    {instanceModel}
                  </span>
                )}
                {/* Issue #2054: the warning row. Absent whenever the server had
                    nothing to say, on exactly #1783's terms — a line reading
                    "events fine" on every claude row would be noise, and the
                    tools that cannot answer the question at all must not grow a
                    line that implies they were asked. Styled as a warning only
                    while something IS degraded; a healthy opencode stream is
                    reported in the same muted grey the model line uses. */}
                {sourceLabel && (
                  <span
                    data-testid={`agent-instance-source-${inst.id}`}
                    title={tWorktree(
                      sourceDegraded ? 'agentSource.degradedTitle' : 'agentSource.healthyTitle'
                    )}
                    className={`mt-0.5 flex items-center gap-1 truncate text-xs ${
                      sourceDegraded ? 'text-warning' : 'text-muted-foreground'
                    }`}
                  >
                    {sourceDegraded ? (
                      <AlertTriangle className="w-3 h-3 shrink-0" aria-hidden="true" />
                    ) : (
                      <Radio className="w-3 h-3 shrink-0" aria-hidden="true" />
                    )}
                    <span className="truncate">{sourceLabel}</span>
                  </span>
                )}
                {/* Issue #2377: the relay lines. Absent whenever nothing is
                    open, on exactly the same terms as the two blocks above —
                    a roster of sessions nobody has delegated to renders
                    identically to before this Issue. */}
                {relayBadges.map((badge) => (
                  <span
                    key={badge.key}
                    data-testid={`agent-instance-relay-${badge.tone}-${inst.id}`}
                    title={tWorktree(`relay.${badge.titleKey}`)}
                    className={`mt-0.5 flex items-center gap-1 truncate text-xs ${relayBadgeClassName(badge)}`}
                  >
                    <Forward className="w-3 h-3 shrink-0" aria-hidden="true" />
                    <span className="truncate">
                      {tWorktree(`relay.${badge.key}`, badge.params)}
                    </span>
                  </span>
                ))}
              </div>

              {/* Issue #2120: how to drive THIS instance from a terminal. An icon
                  of its own rather than a kebab item because the panel behind it
                  is a reference the operator reads, not an action on the roster,
                  and because the kebab's items all mutate the roster. */}
              <button
                type="button"
                data-testid={`agent-instance-cli-${inst.id}`}
                aria-label={tWorktree('cliCommands.open')}
                title={tWorktree('cliCommands.open')}
                onClick={() => setCliCommandsFor(inst.id)}
                className="shrink-0 p-1 rounded text-muted-foreground hover:text-foreground hover:bg-muted"
              >
                <Terminal className="w-4 h-4" />
              </button>

              {cliCommandsFor === inst.id && (
                <InstanceCliCommandsModal
                  worktreeId={worktreeId}
                  instance={inst}
                  isOpen
                  onClose={() => setCliCommandsFor(null)}
                />
              )}

              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button
                    type="button"
                    data-testid={`agent-instance-menu-${inst.id}`}
                    aria-label={t('agentInstanceActions')}
                    title={t('agentInstanceActions')}
                    disabled={saving}
                    className="shrink-0 p-1 rounded text-muted-foreground hover:text-foreground hover:bg-muted disabled:opacity-30 disabled:cursor-not-allowed"
                  >
                    <MoreVertical className="w-4 h-4" />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  {/* Issue #2376: the one item here that does NOT mutate the
                      roster. It is in the kebab rather than beside the CLI-
                      commands icon because it is an action ("put this text
                      there"), not a reference panel to read.
                      Issue #2395: absent on the row the composer is already
                      talking to. The separator goes with it so the kebab does
                      not open on a leading rule. */}
                  {!isComposerTarget && (
                    <>
                      <DropdownMenuItem
                        data-testid={`agent-instance-delegate-${inst.id}`}
                        onSelect={() => {
                          void handleDelegate(inst);
                        }}
                      >
                        <Send className="w-4 h-4" />
                        {DELEGATE_TEXT[locale === 'ja' ? 'ja' : 'en'].menuItem}
                      </DropdownMenuItem>
                      <DropdownMenuSeparator />
                    </>
                  )}
                  <DropdownMenuItem
                    data-testid={`agent-instance-move-up-${inst.id}`}
                    disabled={index === 0}
                    onSelect={() => handleMove(index, -1)}
                  >
                    <ChevronUp className="w-4 h-4" />
                    {t('agentInstanceMoveUp')}
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    data-testid={`agent-instance-move-down-${inst.id}`}
                    disabled={index === instances.length - 1}
                    onSelect={() => handleMove(index, 1)}
                  >
                    <ChevronDown className="w-4 h-4" />
                    {t('agentInstanceMoveDown')}
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    data-testid={`agent-instance-delete-${inst.id}`}
                    disabled={atMin}
                    onSelect={() => {
                      void handleDelete(inst.id);
                    }}
                    className="text-danger-foreground focus:text-danger-foreground"
                  >
                    <Trash2 className="w-4 h-4" />
                    {t('agentInstanceDelete')}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          );
        })}
      </div>

      {/* Issue #4082: held deliveries whose requester has no row here. */}
      <RelayUnplacedHeldList
        relays={unplacedHeld}
        closedBlocked={unplacedClosedBlocked}
        aliasOf={aliasOf}
        className="mt-2"
      />

      {/* Add instance */}
      <div className="mt-4 flex items-center gap-2">
        <select
          data-testid="agent-instance-add-tool"
          aria-label={t('agentInstanceBaseTool')}
          value={addToolId}
          disabled={saving || atMax}
          onChange={(e) => setAddToolId(e.target.value as CLIToolType)}
          className="flex-1 min-w-0 text-sm border border-input rounded-md px-2 py-2 bg-surface text-foreground focus:outline-none focus:ring-2 focus:ring-ring focus:border-accent-500 disabled:opacity-50"
        >
          {CLI_TOOL_IDS.map((toolId) => (
            <option key={toolId} value={toolId}>
              {getCliToolDisplayName(toolId)}
            </option>
          ))}
        </select>
        <button
          type="button"
          data-testid="agent-instance-add"
          disabled={saving || atMax || unverified !== null}
          onClick={handleAdd}
          className="flex items-center gap-1 text-sm font-medium px-3 py-2 rounded-md border border-accent-200 dark:border-accent-700 bg-accent-50 dark:bg-accent-900/30 text-accent-700 dark:text-accent-300 hover:bg-accent-100 dark:hover:bg-accent-900/50 disabled:opacity-40 disabled:cursor-not-allowed shrink-0"
        >
          <Plus className="w-4 h-4" />
          {t('agentInstanceAdd')}
        </button>
      </div>

      {/* Guidance only: the add button stays as it is (the server refuses what it must, #4436). */}
      {usageNotice.shouldShow(addToolId) && (
        <AntigravityUsageNotice onDismiss={usageNotice.dismiss} className="mt-2" />
      )}

      {atMax && (
        <p className="mt-2 text-xs text-muted-foreground">
          {t('agentInstanceMax', { max: MAX_AGENT_INSTANCES })}
        </p>
      )}
      {atMin && (
        <p className="mt-2 text-xs text-muted-foreground">
          {t('agentInstanceMin', { min: MIN_AGENT_INSTANCES })}
        </p>
      )}

      {saving && (
        <div
          data-testid="agent-instances-loading"
          className="mt-3 flex items-center gap-2 text-xs text-muted-foreground"
        >
          <Spinner size="xs" variant="muted" />
          {t('loading')}
        </div>
      )}

      {error && (
        <p data-testid="agent-instances-error" className="mt-3 text-xs text-danger-foreground">
          {error}
        </p>
      )}

      {unverified !== null && (
        <p role="status" data-testid="agent-instances-saved-unverified" className="mt-3 text-xs text-warning">
          {t(unverified === 'unknown' ? 'agentInstanceOutcomeUnknown' : 'agentInstanceSavedUnverified')}
        </p>
      )}

      {/* Ollama model selector (shown when any instance backs vibe-local) */}
      {hasVibeLocal && (
        <VibeLocalSettings
          worktreeId={worktreeId}
          vibeLocalModel={vibeLocalModel}
          onVibeLocalModelChange={onVibeLocalModelChange}
          vibeLocalContextWindow={vibeLocalContextWindow}
          onVibeLocalContextWindowChange={onVibeLocalContextWindowChange}
        />
      )}

      {/* Issue #4117: each session's role. Also behind a disclosure that reads
          nothing until opened, for the reason given just below. */}
      <InstanceRolesSection
        worktreeId={worktreeId}
        rosterKey={instances.map((inst) => `${inst.id}:${inst.cliTool}`).join(',')}
      />

      {/* Issue #2067: the two actions #2065 and #2066 deliberately left out —
          "make this the default" and "and the branches I already have".

          Behind a disclosure that reads NOTHING until it is opened, exactly like
          the update card below it: #2054's criterion for this pane is that a
          roster of claude and codex panes issues ZERO requests, and a count
          fetched on mount would break it for every worktree in the install. */}
      <div className="mt-6 border-t border-border pt-4">
        <button
          type="button"
          data-testid="agent-defaults-toggle"
          aria-expanded={showDefaults}
          onClick={toggleDefaults}
          className="flex w-full items-center gap-1 text-left text-sm font-semibold text-foreground hover:text-accent-600 dark:hover:text-accent-400"
        >
          {showDefaults ? (
            <ChevronDown className="h-4 w-4 shrink-0" aria-hidden="true" />
          ) : (
            <ChevronRight className="h-4 w-4 shrink-0" aria-hidden="true" />
          )}
          {t('agentDefaults')}
        </button>

        {showDefaults && (
          <div className="mt-2 space-y-3" data-testid="agent-defaults-section">
            <p className="text-xs text-muted-foreground">{t('agentDefaultsDescription')}</p>
            {/* The exact list both buttons would write, spelled out. The roster
                above is instances; this is tools, and they are not the same list
                whenever a tool appears twice. */}
            <p
              data-testid="agent-defaults-roster"
              className="text-xs font-medium text-foreground break-words"
            >
              {rosterToolOrder.map((id) => getCliToolDisplayName(id)).join(' → ')}
            </p>

            {!canUseAsDefault && (
              <p
                data-testid="agent-defaults-invalid"
                className="text-xs text-warning-foreground"
              >
                {t('agentDefaultsInvalidRoster', {
                  min: MIN_SELECTED_AGENTS,
                  max: MAX_SELECTED_AGENTS,
                })}
              </p>
            )}

            <button
              type="button"
              data-testid="agent-defaults-set-default"
              disabled={defaultsBusy || !canUseAsDefault}
              onClick={() => {
                void agentDefaults.saveAsDefault();
              }}
              className="w-full text-sm font-medium px-3 py-2 rounded-md border border-accent-200 dark:border-accent-700 bg-accent-50 dark:bg-accent-900/30 text-accent-700 dark:text-accent-300 hover:bg-accent-100 dark:hover:bg-accent-900/50 disabled:opacity-40 disabled:cursor-not-allowed"
            >
              {t('agentDefaultsSetDefault')}
            </button>

            <div className="space-y-1">
              {/* The repository the apply is bounded to, named by the server
                  rather than assumed by the pane. It is the answer to "which
                  branches?" that a bare count cannot give. */}
              {agentDefaults.repositoryName && (
                <p
                  data-testid="agent-defaults-repository"
                  data-repository={agentDefaults.repositoryName}
                  className="text-xs text-muted-foreground"
                >
                  {t('agentDefaultsRepositoryLabel', {
                    repository: agentDefaults.repositoryName,
                  })}
                </p>
              )}

              {/* Issue #2066's declaration outranks this button, permanently:
                  writing `selected_agents` would retire a committed agents.yaml
                  for those branches with no way back. Saying so beats showing a
                  zero the user cannot account for. */}
              {agentDefaults.repoDeclaresAgents && (
                <p
                  data-testid="agent-defaults-repo-declared"
                  className="text-xs text-warning-foreground"
                >
                  {t('agentDefaultsRepoDeclared')}
                </p>
              )}

              {/* The count is shown BEFORE the confirmation, and it is also
                  re-read at the moment of the click — see handleApplyToUnchanged.
                  `data-count` carries the raw number so a test reads the number
                  and not a translated sentence. */}
              {!agentDefaults.repoDeclaresAgents && (
                <span
                  data-testid="agent-defaults-eligible"
                  data-count={agentDefaults.eligible ?? undefined}
                  className="block text-xs text-muted-foreground"
                >
                  {agentDefaults.eligible === null
                    ? t('agentDefaultsEligibleUnknown')
                    : t('agentDefaultsEligible', { count: agentDefaults.eligible })}
                </span>
              )}
              <button
                type="button"
                data-testid="agent-defaults-apply"
                disabled={defaultsBusy || !canApplyToUnchanged}
                onClick={() => {
                  void handleApplyToUnchanged();
                }}
                className="w-full text-sm font-medium px-3 py-2 rounded-md border border-border bg-surface text-foreground hover:bg-muted disabled:opacity-40 disabled:cursor-not-allowed"
              >
                {t('agentDefaultsApply')}
              </button>
              <p className="text-xs text-muted-foreground">{t('agentDefaultsApplyScope')}</p>
            </div>

            {agentDefaults.savedDefault && (
              <p
                data-testid="agent-defaults-saved"
                className="flex items-center gap-1 text-xs text-success-foreground"
              >
                <Check className="h-3 w-3 shrink-0" aria-hidden="true" />
                {t('agentDefaultsSaved')}
              </p>
            )}

            {agentDefaults.appliedCount !== null && (
              <p
                data-testid="agent-defaults-applied"
                data-count={agentDefaults.appliedCount}
                className="flex items-center gap-1 text-xs text-success-foreground"
              >
                <Check className="h-3 w-3 shrink-0" aria-hidden="true" />
                {t('agentDefaultsApplied', { count: agentDefaults.appliedCount })}
              </p>
            )}

            {defaultsErrorMessage && (
              <div className="space-y-1">
                <p
                  data-testid="agent-defaults-error"
                  className="text-xs text-danger-foreground"
                >
                  {defaultsErrorMessage}
                </p>
                {/* Without this the panel is a dead end after a transient 500:
                    the count stays unknown, the apply stays disabled, and the
                    only way back is to collapse and reopen the disclosure. */}
                {agentDefaults.error === 'count' && (
                  <button
                    type="button"
                    data-testid="agent-defaults-retry"
                    disabled={defaultsBusy}
                    onClick={() => {
                      void agentDefaults.refreshEligible();
                    }}
                    className="text-xs font-medium underline text-accent-700 dark:text-accent-300 disabled:opacity-40 disabled:cursor-not-allowed"
                  >
                    {t('agentDefaultsRetry')}
                  </button>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Issue #2069: agent CLI versions and the update button, APPENDED below
          the roster editor rather than woven into a row. The roster's rows are
          about which sessions exist; this is about the binaries underneath
          them, and it is also where the "a running session keeps the old
          binary" warning and the per-instance restart belong — which is why it
          is handed the roster it is rendered next to.

          Behind a disclosure, and that is not a styling choice: mounting the
          card runs a `--version` fan-out plus a worktree read, and #2054's
          criterion for this pane is that a roster of claude and codex panes
          issues ZERO requests — true of the request log, not only of the
          pixels. A closed disclosure fetches nothing, so opening the roster
          editor still costs nothing and the user pays only when they ask what
          version they are on. */}
      <div className="mt-6 border-t border-border pt-4">
        <button
          type="button"
          data-testid="agent-updates-toggle"
          aria-expanded={showUpdates}
          onClick={() => setShowUpdates((open) => !open)}
          className="flex w-full items-center gap-1 text-left text-sm font-semibold text-foreground hover:text-accent-600 dark:hover:text-accent-400"
        >
          {showUpdates ? (
            <ChevronDown className="h-4 w-4 shrink-0" aria-hidden="true" />
          ) : (
            <ChevronRight className="h-4 w-4 shrink-0" aria-hidden="true" />
          )}
          {tCommon('agentUpdates.title')}
        </button>
        {showUpdates && (
          <div className="mt-2">
            <AgentUpdatesCard
              worktreeId={worktreeId}
              instances={instances.map((inst) => ({
                id: inst.id,
                cliTool: inst.cliTool,
                alias: inst.alias,
              }))}
              variant="plain"
            />
          </div>
        )}
      </div>
    </div>
  );
});

export default AgentInstancesPane;
