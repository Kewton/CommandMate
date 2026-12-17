/**
 * A repository's mem settings (Issue #4221, design §11.1): the branch rules (first
 * match wins), each branch's own mode, and the three switches. The only place a mode
 * is changed; the CLI reads it. Opened from the repository list, as the roles are,
 * so the PC and the phone share it.
 *
 * Issue #4227 (S-E, the screen only): each mode and switch says what it does (`popup`
 * is "attended or unattended"; in G-PR1 it is saved only, no dialog yet), the rows wrap at
 * a phone's width, the items screen is linked, and the items screen opens this with
 * its branch filled in for a new override (`initialOverrideBranch`). The API is the same.
 */

'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui';
import { memSettingsApi, type MemSettingsResult } from '@/lib/mem/screen-client';
import {
  MEM_FEATURE_KEYS,
  MEM_MODES,
  type MemBranchRule,
  type MemFeatures,
  type MemMode,
  type MemRepositorySettings,
} from '@/types/mem';

/**
 * Issue #4847: a 409 is told one of three ways — only something other than the rules and
 * features (an override) moved (`conflictOverrides`, the draft is kept), the rules or
 * features moved and the draft was clean (`conflictRules`, the newer ones are shown), or
 * the answer carried no settings (`conflictUnknown`). A dirty draft against moved rules or
 * features is not a status: it is the band, where the person chooses.
 */
type SaveState = null | 'saving' | 'saved' | 'conflictOverrides' | 'conflictRules' | 'conflictUnknown' | 'invalid' | 'failed';

/** The rules and features as edited (the draft) or as a draft started from. */
interface Draft {
  rules: MemBranchRule[];
  features: MemFeatures;
}

const draftOf = (settings: MemRepositorySettings): Draft => ({ rules: settings.rules, features: settings.features });

/** Same rules (in order: match, pattern, mode) and the same three switches. */
function sameDraft(a: Draft, b: Draft): boolean {
  return (
    a.rules.length === b.rules.length &&
    a.rules.every((rule, i) => rule.match === b.rules[i].match && rule.pattern === b.rules[i].pattern && rule.mode === b.rules[i].mode) &&
    MEM_FEATURE_KEYS.every((key) => a.features[key] === b.features[key])
  );
}

const INPUT_CLASS =
  'rounded border border-border bg-surface px-2 py-1 text-xs text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-ring';

export interface RepositoryMemSettingsProps {
  repositoryId: string;
  /** Issue #4227: the branch the items screen shows, filled in as a new override. */
  initialOverrideBranch?: string;
  /** Issue #4227: told after a save that took, so the items screen reads its mode again. */
  onSaved?: () => void;
}

export function RepositoryMemSettings({ repositoryId, initialOverrideBranch, onSaved }: RepositoryMemSettingsProps): React.ReactElement {
  const t = useTranslations('common');
  const [settings, setSettings] = useState<MemRepositorySettings | null>(null);
  const [rules, setRules] = useState<MemBranchRule[]>([]);
  const [features, setFeatures] = useState<MemFeatures>({ injectOnStart: false, promptOnEvents: false, popup: false });
  const [loadFailed, setLoadFailed] = useState(false);
  const [saveState, setSaveState] = useState<SaveState>(null);
  /** Issue #4847: the rules or features moved elsewhere while the draft was dirty (the band). */
  const [conflict, setConflict] = useState(false);
  const [newBranch, setNewBranch] = useState(initialOverrideBranch ?? '');
  const [newBranchMode, setNewBranchMode] = useState<MemMode>('on');
  const requestRef = useRef(0);
  /** The latest settings received (S): every write names its version. */
  const settingsRef = useRef<MemRepositorySettings | null>(null);
  /** The rules and features the draft started from (B). */
  const baseRef = useRef<Draft | null>(null);
  /** The draft as it is now (D), read when an answer arrives. */
  const draftRef = useRef<Draft>({ rules, features });
  /** One write at a time (a second press while one is sent sends nothing). */
  const sendingRef = useRef(false);

  useEffect(() => {
    draftRef.current = { rules, features };
  }, [rules, features]);

  const takeSettings = useCallback((next: MemRepositorySettings) => {
    settingsRef.current = next;
    setSettings(next);
  }, []);

  /** The only place an answer lines the draft up (with B, or with the answer). */
  const alignDraft = useCallback((next: Draft) => {
    setRules(next.rules);
    setFeatures(next.features);
  }, []);

  const load = useCallback(async () => {
    requestRef.current += 1;
    const request = requestRef.current;
    const result = await memSettingsApi.read(repositoryId);
    if (request !== requestRef.current) return;
    if (result.ok) {
      takeSettings(result.settings);
      baseRef.current = draftOf(result.settings);
      alignDraft(draftOf(result.settings));
    }
    setLoadFailed(!result.ok);
  }, [alignDraft, repositoryId, takeSettings]);

  useEffect(() => {
    void load();
    return () => {
      requestRef.current += 1;
    };
  }, [load]);

  /**
   * An answer (Issue #4847): clean or dirty is judged now, with the draft as it is when the
   * answer arrives and the B of that moment. A draft that is clean (or, for a save, is what
   * was sent) follows the answer; a dirty one is kept. A 409 whose rules or features moved
   * against a dirty draft raises the band and keeps both the draft and B.
   */
  const settle = useCallback(
    (result: MemSettingsResult, sent: Draft | null) => {
      const draft = draftRef.current;
      const base = baseRef.current ?? draft;
      const clean = sameDraft(draft, base);
      if (result.ok) {
        const next = draftOf(result.settings);
        takeSettings(result.settings);
        baseRef.current = next;
        if (clean || (sent !== null && sameDraft(draft, sent))) alignDraft(next);
        setSaveState('saved');
        onSaved?.();
        return;
      }
      if (result.status === 409) {
        if (!result.settings) {
          setSaveState('conflictUnknown');
          return;
        }
        const next = draftOf(result.settings);
        takeSettings(result.settings);
        if (sameDraft(next, base)) {
          setSaveState('conflictOverrides');
          return;
        }
        if (clean) {
          baseRef.current = next;
          alignDraft(next);
          setSaveState('conflictRules');
          return;
        }
        setConflict(true);
        setSaveState(null);
        return;
      }
      setSaveState(result.status === 400 ? 'invalid' : 'failed');
    },
    [alignDraft, onSaved, takeSettings]
  );

  /**
   * Sends one write against S's version, only when B's rules and features are S's (so a
   * draft is never sent over rules or features someone else changed), and one at a time.
   */
  const write = useCallback(
    async (send: (version: number) => Promise<MemSettingsResult>, sent: Draft | null): Promise<MemSettingsResult | null> => {
      const current = settingsRef.current;
      const base = baseRef.current;
      if (!current || !base || sendingRef.current || !sameDraft(base, draftOf(current))) return null;
      sendingRef.current = true;
      setSaveState('saving');
      try {
        const result = await send(current.version);
        settle(result, sent);
        return result;
      } finally {
        sendingRef.current = false;
      }
    },
    [settle]
  );

  const saveRules = useCallback(async () => {
    await write((version) => memSettingsApi.save(repositoryId, { version, features, rules }), { rules, features });
  }, [features, repositoryId, rules, write]);

  const addOverride = useCallback(async () => {
    if (newBranch.trim().length === 0) return;
    const result = await write(
      (version) =>
        memSettingsApi.saveOverride(repositoryId, version, {
          branch: newBranch.trim(),
          mode: newBranchMode,
          injectOnStart: null,
          promptOnEvents: null,
          popup: null,
        }),
      null
    );
    if (result?.ok) setNewBranch('');
  }, [newBranch, newBranchMode, repositoryId, write]);

  const removeOverride = useCallback(
    async (branch: string) => {
      await write((version) => memSettingsApi.removeOverride(repositoryId, version, branch), null);
    },
    [repositoryId, write]
  );

  /** The band's "keep the draft": B becomes S's, then the draft is saved against S's version. */
  const keepDraft = () => {
    const current = settingsRef.current;
    if (!current) return;
    baseRef.current = draftOf(current);
    setConflict(false);
    void saveRules();
  };

  const updateRule = (index: number, patch: Partial<MemBranchRule>) =>
    setRules((current) =>
      current.map((rule, i) => {
        if (i !== index) return rule;
        const next = { ...rule, ...patch };
        return next.match === 'detached' ? { ...next, pattern: null } : { ...next, pattern: next.pattern ?? '' };
      })
    );
  const moveRule = (index: number, delta: number) =>
    setRules((current) => {
      const target = index + delta;
      if (target < 0 || target >= current.length) return current;
      const next = [...current];
      [next[index], next[target]] = [next[target], next[index]];
      return next;
    });

  if (loadFailed && !settings) {
    return (
      <p role="alert" data-testid={`repository-mem-error-${repositoryId}`} className="text-xs text-danger-foreground">
        {t('mem.loadError')}
      </p>
    );
  }
  if (!settings) return <p className="text-xs text-muted-foreground">{t('mem.loading')}</p>;

  const modeLabel = (mode: MemMode) => t(`mem.mode.${mode}`);
  /** No write while one is sent, nor while the band waits for the person. */
  const locked = saveState === 'saving' || conflict;

  return (
    <div className="space-y-3" data-testid={`repository-mem-${repositoryId}`}>
      <p className="text-xs text-muted-foreground">{t('mem.description')}</p>
      <p className="text-xs text-muted-foreground">{t('mem.limits')}</p>
      {/* Issue #4225: the one screen where a person approves a decision's record. */}
      <Link
        href={`/repositories/${encodeURIComponent(repositoryId)}/mem/decisions`}
        className="inline-block text-xs text-foreground underline"
        data-testid={`repository-mem-decisions-${repositoryId}`}
      >
        {t('mem.decisions.open')}
      </Link>
      {/* Issue #4227: the items of a branch (read, add, edit, close). */}
      <Link
        href={`/repositories/${encodeURIComponent(repositoryId)}/mem`}
        className="ml-3 inline-block text-xs text-foreground underline"
        data-testid={`repository-mem-items-${repositoryId}`}
      >
        {t('mem.items.open')}
      </Link>
      {/* Issue #4227 (S-E): what each mode does. */}
      <ul className="space-y-0.5 text-xs text-muted-foreground" data-testid={`repository-mem-mode-help-${repositoryId}`}>
        {MEM_MODES.map((mode) => (
          <li key={mode}>
            <span className="font-medium text-foreground">{modeLabel(mode)}</span>: {t(`mem.modeHelp.${mode}`)}
          </li>
        ))}
      </ul>

      <section className="space-y-2">
        <h4 className="text-xs font-medium text-foreground">{t('mem.rules.title')}</h4>
        {rules.length === 0 && <p className="text-xs text-muted-foreground">{t('mem.rules.none')}</p>}
        <ol className="space-y-1">
          {rules.map((rule, index) => (
            <li key={index} className="flex flex-wrap items-center gap-1" data-testid={`repository-mem-rule-${repositoryId}-${index}`}>
              <select
                aria-label={t('mem.rules.match')}
                className={INPUT_CLASS}
                value={rule.match}
                onChange={(e) => updateRule(index, { match: e.target.value as MemBranchRule['match'] })}
              >
                <option value="glob">{t('mem.rules.glob')}</option>
                <option value="detached">{t('mem.rules.detached')}</option>
              </select>
              {rule.match === 'glob' && (
                <input
                  type="text"
                  aria-label={t('mem.rules.pattern')}
                  data-testid={`repository-mem-rule-pattern-${repositoryId}-${index}`}
                  className={`${INPUT_CLASS} min-w-0 flex-1`}
                  value={rule.pattern ?? ''}
                  onChange={(e) => updateRule(index, { pattern: e.target.value })}
                />
              )}
              <select
                aria-label={t('mem.rules.modeLabel')}
                data-testid={`repository-mem-rule-mode-${repositoryId}-${index}`}
                className={INPUT_CLASS}
                value={rule.mode}
                onChange={(e) => updateRule(index, { mode: e.target.value as MemMode })}
              >
                {MEM_MODES.map((mode) => (
                  <option key={mode} value={mode}>
                    {modeLabel(mode)}
                  </option>
                ))}
              </select>
              <Button variant="ghost" size="sm" aria-label={t('mem.rules.up')} onClick={() => moveRule(index, -1)}>
                ↑
              </Button>
              <Button variant="ghost" size="sm" aria-label={t('mem.rules.down')} onClick={() => moveRule(index, 1)}>
                ↓
              </Button>
              <Button
                variant="ghost"
                size="sm"
                aria-label={t('mem.rules.remove')}
                onClick={() => setRules((current) => current.filter((_, i) => i !== index))}
              >
                ×
              </Button>
            </li>
          ))}
        </ol>
        <Button
          variant="ghost"
          size="sm"
          data-testid={`repository-mem-rule-add-${repositoryId}`}
          onClick={() => setRules((current) => [...current, { match: 'glob', pattern: '', mode: 'off' }])}
        >
          {t('mem.rules.add')}
        </Button>
      </section>

      <section className="space-y-1">
        <h4 className="text-xs font-medium text-foreground">{t('mem.features.title')}</h4>
        {MEM_FEATURE_KEYS.map((key) => (
          <label key={key} className="flex items-start gap-2 text-xs text-foreground">
            <input
              type="checkbox"
              className="mt-0.5"
              data-testid={`repository-mem-feature-${repositoryId}-${key}`}
              checked={features[key]}
              onChange={(e) => setFeatures((current) => ({ ...current, [key]: e.target.checked }))}
            />
            <span className="min-w-0">
              {t(`mem.features.${key}`)}
              <span className="block text-muted-foreground">{t(`mem.featureHelp.${key}`)}</span>
            </span>
          </label>
        ))}
      </section>

      <Button
        size="sm"
        data-testid={`repository-mem-save-${repositoryId}`}
        disabled={locked}
        onClick={() => void saveRules()}
      >
        {t('mem.save')}
      </Button>

      <section className="space-y-2">
        <h4 className="text-xs font-medium text-foreground">{t('mem.overrides.title')}</h4>
        {settings.overrides.length === 0 && <p className="text-xs text-muted-foreground">{t('mem.overrides.none')}</p>}
        <ul className="space-y-1">
          {settings.overrides.map((override) => (
            <li key={override.branch} className="flex flex-wrap items-center gap-2 text-xs text-foreground">
              <span className="break-all font-mono">{override.branch}</span>
              <span className="text-muted-foreground">{override.mode ? modeLabel(override.mode) : t('mem.overrides.inherit')}</span>
              <Button
                variant="ghost"
                size="sm"
                aria-label={t('mem.overrides.remove', { branch: override.branch })}
                disabled={locked}
                onClick={() => void removeOverride(override.branch)}
              >
                ×
              </Button>
            </li>
          ))}
        </ul>
        <div className="flex flex-wrap items-center gap-1">
          <input
            type="text"
            aria-label={t('mem.overrides.branch')}
            placeholder={t('mem.overrides.branch')}
            data-testid={`repository-mem-override-branch-${repositoryId}`}
            className={`${INPUT_CLASS} min-w-0 flex-1`}
            value={newBranch}
            onChange={(e) => setNewBranch(e.target.value)}
          />
          <select
            aria-label={t('mem.rules.modeLabel')}
            data-testid={`repository-mem-override-mode-${repositoryId}`}
            className={INPUT_CLASS}
            value={newBranchMode}
            onChange={(e) => setNewBranchMode(e.target.value as MemMode)}
          >
            {MEM_MODES.map((mode) => (
              <option key={mode} value={mode}>
                {modeLabel(mode)}
              </option>
            ))}
          </select>
          <Button
            variant="ghost"
            size="sm"
            data-testid={`repository-mem-override-add-${repositoryId}`}
            disabled={locked}
            onClick={() => void addOverride()}
          >
            {t('mem.overrides.add')}
          </Button>
        </div>
      </section>

      {conflict && (
        <div
          role="alert"
          data-testid={`repository-mem-conflict-${repositoryId}`}
          className="space-y-2 rounded border border-border p-2"
        >
          <p className="text-xs text-danger-foreground">{t('mem.conflict.message')}</p>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="ghost"
              size="sm"
              data-testid={`repository-mem-conflict-load-${repositoryId}`}
              onClick={() => {
                const current = settingsRef.current;
                if (!current) return;
                baseRef.current = draftOf(current);
                alignDraft(draftOf(current));
                setConflict(false);
                setSaveState(null);
              }}
            >
              {t('mem.conflict.load')}
            </Button>
            <Button size="sm" data-testid={`repository-mem-conflict-keep-${repositoryId}`} onClick={keepDraft}>
              {t('mem.conflict.keep')}
            </Button>
          </div>
        </div>
      )}

      {saveState && saveState !== 'saving' && (
        <p
          role={saveState === 'saved' ? 'status' : 'alert'}
          data-testid={`repository-mem-status-${repositoryId}`}
          className={`text-xs ${saveState === 'saved' ? 'text-muted-foreground' : 'text-danger-foreground'}`}
        >
          {t(`mem.status.${saveState}`)}
        </p>
      )}
    </div>
  );
}
