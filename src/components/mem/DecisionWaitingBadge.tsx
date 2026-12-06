/**
 * The badge of the decisions waiting (Issue #4354 PR2, design `docs/design/mem-approval-4354.md`
 * §4.1; the person's decision of 12-06, Q1): on the sidebar's Repositories row (the open sidebar
 * and the phone's drawer, the precedent of Review's count) and as a cell of the rail. Not in the
 * header.
 *
 * - What it shows: 「承認待ち N・反映待ち R・許可 M」, 「（期限切れ K）」 when K > 0, and
 *   「終わった許可 E・取り下げ W」 when either is above 0 — the `on` rows' totals of the summary
 *   (PM, Q3), the counts of the one shared function (I-W1; nothing is counted again here). The
 *   pill carries their sum; the words are its tooltip and label, and a visible line in the drawer.
 * - 「?」: a branch whose roots disagree on its mode, or a repository whose membership did not
 *   settle — unknown, never shown as 0 (I-W6), with the reason.
 * - Where it leads: `decisionWaitingHref` (PM, Q4).
 * - I-W8: nothing at all in the DOM while 0, loading, failed or the body is not the summary's.
 *
 * @module components/mem/DecisionWaitingBadge
 */

'use client';

import React from 'react';
import { useTranslations } from 'next-intl';
import { TransitionLink } from '@/components/view-transitions/TransitionLink';
import { useDecisionWaiting } from '@/hooks/useDecisionWaiting';
import { decisionWaitingHref, type DecisionWaitingBody } from '@/lib/promote/decision-counts';

export interface DecisionWaitingView {
  href: string;
  /** The pill's text: the sum shown, `?` added when something is unknown. */
  text: string;
  /** The words: the counts, then why something is unknown. */
  label: string;
}

type Translate = (key: string, values?: Record<string, string | number>) => string;

/** The view of a summary, or null when there is nothing to show (I-W8). Pure: the tests call it. */
export function decisionWaitingView(body: DecisionWaitingBody | null, t: Translate): DecisionWaitingView | null {
  if (!body) return null;
  const { pending, recorded, grants, expiredGrants, endedGrants, withdrawnDecisions } = body.totals;
  // §4.1 (PM, Q3 of the design): `noDestination` is not on the badge; the decision screen shows it.
  const sum = pending + recorded + grants + expiredGrants + endedGrants + withdrawnDecisions;
  const unknown = body.unknown.ambiguousBranches > 0 || body.unknown.unsettledRepositories > 0;
  if (sum === 0 && !unknown) return null;
  const parts: string[] = [];
  if (sum > 0 || !unknown) {
    parts.push(
      `${t('mem.decisions.waiting.counts', { pending, recorded, grants })}${
        expiredGrants > 0 ? t('mem.decisions.waiting.expired', { expired: expiredGrants }) : ''
      }`
    );
    if (endedGrants > 0 || withdrawnDecisions > 0) parts.push(t('mem.decisions.waiting.recent', { ended: endedGrants, withdrawn: withdrawnDecisions }));
  }
  if (body.unknown.ambiguousBranches > 0) parts.push(t('mem.decisions.waiting.ambiguous', { count: body.unknown.ambiguousBranches }));
  if (body.unknown.unsettledRepositories > 0) parts.push(t('mem.decisions.waiting.unsettled', { count: body.unknown.unsettledRepositories }));
  const shown = sum > 99 ? '99+' : sum > 0 ? String(sum) : '';
  return {
    href: decisionWaitingHref(body) ?? '/repositories',
    text: `${shown}${unknown ? '?' : ''}`,
    label: `${t('mem.decisions.waiting.title')}: ${parts.join(' / ')}`,
  };
}

/** The view the sidebar and the rail show, or null. */
export function useDecisionWaitingView(): DecisionWaitingView | null {
  const t = useTranslations('common');
  const body = useDecisionWaiting();
  return decisionWaitingView(body, t as unknown as Translate);
}

/** The sidebar's pill: a link of its own beside the Repositories row (PC and the drawer). */
export function DecisionWaitingPill({ onNavigate }: { onNavigate?: () => void }): React.ReactElement | null {
  const view = useDecisionWaitingView();
  if (!view) return null;
  return (
    <TransitionLink
      href={view.href}
      onClick={onNavigate}
      data-testid="sidebar-decision-waiting"
      aria-label={view.label}
      title={view.label}
      className="flex-shrink-0 rounded-full bg-warning-subtle px-1.5 text-xs font-semibold leading-5 tabular-nums text-warning-foreground"
    >
      {view.text}
    </TransitionLink>
  );
}

/**
 * The drawer's line of words under the Repositories row (a phone has no hover for the tooltip, so
 * the words, the unknown's reason too, are shown as they are). A list item of its own, or nothing.
 */
export function DecisionWaitingWords({ onNavigate }: { onNavigate?: () => void }): React.ReactElement | null {
  const view = useDecisionWaitingView();
  if (!view) return null;
  return (
    <li className="flex min-w-0">
      <TransitionLink
        href={view.href}
        onClick={onNavigate}
        data-testid="sidebar-decision-waiting-words"
        className="min-w-0 break-words rounded px-2 py-0.5 text-xs text-warning-foreground hover:bg-sidebar-hover"
      >
        {view.label}
      </TransitionLink>
    </li>
  );
}

/** The rail's bubble on its decision cell (the rail draws the cell only while there is a view). */
export function DecisionWaitingBubble({ view }: { view: DecisionWaitingView }): React.ReactElement {
  return (
    <span
      data-testid="decision-waiting-bubble"
      className="absolute -top-1.5 -right-2.5 min-w-[1.05rem] rounded-full bg-warning-foreground px-1 text-center text-[0.625rem] font-bold leading-[1.05rem] text-warning-subtle tabular-nums"
    >
      {view.text}
    </span>
  );
}
