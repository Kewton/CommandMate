/**
 * MobilePromptSheet Component
 *
 * Mobile bottom sheet for prompt responses
 */

'use client';

import { useState, useCallback, useId, useEffect, memo } from 'react';
import { useTranslations } from 'next-intl';
import type { LivePromptData, YesNoPromptData, MultipleChoicePromptData } from '@/types/models';
import type { StructuredPromptWaitingData } from '@/lib/session/structured-prompt';
import { isAnswerablePromptData } from '@/types/models';
import { ErrorBoundary } from '@/components/error/ErrorBoundary';
import { Checkbox, RadioGroup, RadioGroupItem, Spinner } from '@/components/ui';
import { usePromptAnimation } from '@/hooks/usePromptAnimation';
import { useFocusTrap } from '@/hooks/useFocusTrap';
import { useSwipeGesture } from '@/hooks/useSwipeGesture';
import { usePromptAnswerState } from '@/hooks/usePromptAnswerState';
import {
  isQuestionFreeTextNumeric,
  QUESTION_FREE_TEXT_MAX_LENGTH,
  readQuestionFreeText,
} from '@/components/worktree/prompt-decision-id';
import { PromptStuckHint } from '@/components/worktree/PromptStuckHint';
import { TerminalUnreadableNotice } from '@/components/worktree/TerminalUnreadableNotice';
import type { ScreenUnreadable } from '@/hooks/useScreenUnreadable';

import {
  promptHeadingText,
} from '@/components/worktree/prompt-answer';
import type { StructuredDecisionOption } from '@/lib/session/structured-prompt';
import {
  derivePromptView,
  readQuestionChoices,
  type PromptView,
  type QuestionChoices,
} from '@/lib/session/prompt-view';

/** Animation duration for sheet transitions */
const ANIMATION_DURATION_MS = 300;

/** Swipe threshold to dismiss in pixels */
const SWIPE_DISMISS_THRESHOLD = 100;

/** Button style constants */
const BUTTON_STYLES = {
  /** Common button base styles */
  base: 'px-6 py-3 rounded-lg font-medium transition-all touch-manipulation disabled:opacity-50 disabled:cursor-not-allowed focus:outline-none focus:ring-2 focus:ring-offset-2',
  /** Primary button styles */
  primary: 'bg-accent-600 text-white hover:bg-accent-700 focus:ring-ring',
  /** Secondary button styles */
  secondary: 'bg-muted border-2 border-input hover:bg-muted/80 text-foreground focus:ring-ring',
  /** Default selected button styles */
  defaultSelected: 'bg-muted-foreground text-background hover:bg-muted-foreground/90',
} as const;

/**
 * Props for MobilePromptSheet component
 */
export interface MobilePromptSheetProps {
  /**
   * Prompt data (question, options, etc.).
   *
   * Issue #1738: {@link LivePromptData}, matching the reducer slice it is fed
   * from. The degraded structured form (#1725) renders as the question alone —
   * the sheet has no clickable options to offer for a dialog nobody parsed.
   *
   * Issue #2945: unless the dialog is ADDRESSABLE — the payload names a
   * `decisionId`. Then an approval gets its verdict buttons (with its diff
   * above them) and a question gets its choices, exactly as `PromptPanel`
   * draws them on the PC, and `onRespond` receives the option number. The
   * caller sends that to `/respond` by id (see `WorktreeDetailRefactored`).
   */
  promptData: LivePromptData | null;
  /** Whether the sheet is visible */
  visible: boolean;
  /** Whether user is currently answering */
  answering: boolean;
  /** Callback when user submits a response */
  onRespond: (answer: string) => Promise<void>;
  /** Optional callback to dismiss the sheet */
  onDismiss?: () => void;
  /** CLI tool display name (e.g., 'Claude', 'Gemini') for header */
  cliToolName?: string;
  /**
   * Issue #2869: the same window has survived two Sends in a row. Drawn only
   * together with {@link MobilePromptSheetProps.onSwitchToDirectInput}.
   */
  showStuckHint?: boolean;
  /** Issue #2869: the hint's link — switches to the terminal and opens direct input. */
  onSwitchToDirectInput?: () => void;
  /**
   * Issue #2870: whether `/prompt-response` would answer this window — the
   * status API's `promptAnswerable`. `false` keeps the options on screen but
   * disables every control, and says to use direct input instead (with the
   * #2869 link, no Send count needed). Undefined or `true`: unchanged.
   */
  answerable?: boolean;
  /**
   * Issue #3397: Auto-Yes sent its Enter to this window (`autoYes.lastEnterFallback`
   * with `outcome: 'sent'` and `currentPrompt: true`). With `answerable: false`
   * the hint says so instead of offering direct input.
   */
  autoYesEnterSent?: boolean;
  /**
   * Issue #5036: set while tmux does not answer, so the question here is the
   * last one read and not the current one. It only informs: the answering and
   * the dismissing are unchanged.
   *
   * The line is drawn right above what answers, so that it is in the window
   * however long the question is (the sheet has no height limit, and its top
   * leaves the window first). With nothing to answer with, it ends the content.
   */
  screenUnreadable?: ScreenUnreadable | null;
}

/**
 * MobilePromptSheet - Bottom sheet for prompt responses
 *
 * Displays prompts in a mobile-friendly bottom sheet format.
 * Supports swipe to dismiss and overlay click to dismiss.
 */
export const MobilePromptSheet = memo(function MobilePromptSheet({
  promptData,
  visible,
  answering,
  onRespond,
  onDismiss,
  cliToolName,
  showStuckHint,
  onSwitchToDirectInput,
  answerable,
  autoYesEnterSent,
  screenUnreadable,
}: MobilePromptSheetProps) {
  const { shouldRender, animationClass } = usePromptAnimation({
    visible: visible && promptData !== null,
    duration: ANIMATION_DURATION_MS,
  });
  const labelId = useId();

  const isActive = visible && promptData !== null;

  // [Issue #1127] Trap keyboard focus within the sheet while it is the active
  // modal surface (Tab cycling + focus restore); shares the single useFocusTrap
  // implementation with ui/Modal. The ref doubles as the sheet element ref.
  const sheetRef = useFocusTrap<HTMLDivElement>({
    active: isActive,
  });

  // Swipe-to-dismiss (Issue #1128): unified on the shared useSwipeGesture hook
  // (was an ad-hoc touch handler). Vertical axis + direction lock keeps a
  // horizontal drag from dismissing; onSwipeMove drives the finger-follow
  // translate, and a downward swipe past the threshold dismisses.
  const [translateY, setTranslateY] = useState(0);

  // Reset translate when visibility changes
  useEffect(() => {
    if (!visible) {
      setTranslateY(0);
    }
  }, [visible]);

  const handleSwipeMove = useCallback(({ deltaY }: { deltaX: number; deltaY: number }) => {
    // Only follow downward drags (positive delta).
    setTranslateY(deltaY > 0 ? deltaY : 0);
  }, []);

  const handleSwipeDismiss = useCallback(() => {
    onDismiss?.();
  }, [onDismiss]);

  const handleSwipeEnd = useCallback(() => {
    setTranslateY(0);
  }, []);

  const { ref: swipeRef } = useSwipeGesture({
    axis: 'vertical',
    threshold: SWIPE_DISMISS_THRESHOLD,
    enabled: isActive,
    onSwipeMove: handleSwipeMove,
    onSwipeDown: handleSwipeDismiss,
    onSwipeEnd: handleSwipeEnd,
  });

  // Merge the focus-trap container ref (#1127) with the swipe ref (#1128) onto
  // the single sheet element without disturbing either hook's contract.
  const setSheetRef = useCallback(
    (el: HTMLDivElement | null) => {
      (sheetRef as React.MutableRefObject<HTMLDivElement | null>).current = el;
      (swipeRef as React.MutableRefObject<HTMLElement | null>).current = el;
    },
    [sheetRef, swipeRef]
  );

  /**
   * Handle overlay click
   */
  const handleOverlayClick = useCallback(() => {
    if (onDismiss) {
      onDismiss();
    }
  }, [onDismiss]);

  /**
   * Handle sheet click (prevent propagation)
   */
  const handleSheetClick = useCallback((e: React.MouseEvent) => {
    e.stopPropagation();
  }, []);

  // Don't render if not visible or no prompt data
  if (!shouldRender || !promptData) {
    return null;
  }

  // Issue #5036: a dialog with no verdicts and no choices to send by id draws no
  // button that answers.
  const nothingAnswers =
    !isAnswerablePromptData(promptData) && derivePromptView(promptData)?.apiTarget === null;

  // Compute animation styles
  // Sheet should be visible when NOT animating out (i.e., during fade-in OR when fully visible)
  const isAnimatingOut = animationClass === 'animate-fade-out';
  const sheetTransform = translateY > 0 ? `translateY(${translateY}px)` : undefined;
  const overlayOpacity = isAnimatingOut ? 'opacity-0' : 'opacity-100';
  const overlayPointerEvents = isAnimatingOut ? 'pointer-events-none' : '';
  const sheetAnimation = isAnimatingOut ? 'translate-y-full' : 'translate-y-0';

  return (
    <ErrorBoundary componentName="MobilePromptSheet">
      {/* Overlay */}
      <div
        data-testid="prompt-overlay"
        onClick={handleOverlayClick}
        className={`fixed inset-0 bg-black/50 z-50 transition-opacity duration-300 ${overlayOpacity} ${overlayPointerEvents}`}
        aria-hidden="true"
      />

      {/* Sheet */}
      <div
        ref={setSheetRef}
        data-testid="mobile-prompt-sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby={labelId}
        onClick={handleSheetClick}
        style={{ transform: sheetTransform }}
        className={`fixed bottom-0 inset-x-0 bg-surface rounded-t-2xl z-50 pb-safe transform transition-transform duration-300 ${sheetAnimation}`}
      >
        {/* Drag handle */}
        <div className="flex justify-center pt-3 pb-2">
          <div
            data-testid="drag-handle"
            className="w-10 h-1 bg-input rounded-full"
            aria-hidden="true"
          />
        </div>

        {/* Content */}
        <div className="px-4 pb-6">
          <PromptContent
            promptData={promptData}
            answering={answering}
            onRespond={onRespond}
            labelId={labelId}
            cliToolName={cliToolName}
            answerable={answerable}
            screenUnreadable={screenUnreadable}
          />
          <PromptStuckHint
            showStuckHint={showStuckHint}
            onSwitchToDirectInput={onSwitchToDirectInput}
            answerable={answerable}
            autoYesEnterSent={autoYesEnterSent}
            linkClassName="underline font-medium min-h-[44px] touch-manipulation"
          />
          {nothingAnswers && screenUnreadable && (
            <div className="mt-3">{screenLine(screenUnreadable)}</div>
          )}
        </div>
      </div>
    </ErrorBoundary>
  );
});

/** Issue #5036: the pane's own line, which this sheet covers. */
function screenLine(screenUnreadable: ScreenUnreadable | null | undefined) {
  return screenUnreadable ? <TerminalUnreadableNotice lastReadAt={screenUnreadable.lastReadAt} /> : null;
}

/**
 * Props for PromptContent component
 */
interface PromptContentProps {
  promptData: LivePromptData;
  answering: boolean;
  onRespond: (answer: string) => Promise<void>;
  labelId: string;
  cliToolName?: string;
  /** Issue #2870. See {@link MobilePromptSheetProps.answerable}. */
  answerable?: boolean;
  /** Issue #5036. See {@link MobilePromptSheetProps.screenUnreadable}. */
  screenUnreadable?: ScreenUnreadable | null;
}

/**
 * Internal content component for MobilePromptSheet
 */
function PromptContent({
  promptData,
  answering,
  onRespond,
  labelId,
  cliToolName,
  answerable,
  screenUnreadable,
}: PromptContentProps) {
  const t = useTranslations('prompt');
  // The phone sends the bare answer and swallows a failed respond.
  const {
    selectedOption,
    setSelectedOption,
    checkedNumbers,
    textInputValue,
    setTextInputValue,
    multiSelectOptions,
    takesTypedText,
    isBusy,
    isDisabled,
    handleToggleOption,
    handleYesNoClick,
    handleMultipleChoiceSubmit,
    handleMultiSelectSubmit,
    handleDecisionRespond: handleStructuredRespond,
  } = usePromptAnswerState({
    promptData,
    answering,
    answerable,
    send: onRespond,
  });
  // Unlike PromptPanel, no `canRespondDecision` is passed: the panel's submit
  // requires a decision id, while this sheet draws no controls without one
  // (`StructuredDecisionContent`, #2945; pinned by MobilePromptSheetDecision-2945.test.tsx).
  // Issue #3184: what this payload is and how it is answered, from the one
  // shared function. The sheet sends with the payload's own decision id
  // (`handleStructuredRespond`), so the view is derived from the payload as is.
  // derivePromptView answers null only for a null payload; the sheet has one.
  const view = derivePromptView(promptData)!;
  // #3184: type narrowing only — to the closed `PromptData` union (#1725) for
  // the instruction text. The same split as `view.kind === 'screen-choices'`
  // (pinned by prompt-view-3184.test); what is SHOWN is decided by `view`.
  const screenPrompt = isAnswerablePromptData(promptData) ? promptData : null;
  const structuredPrompt = screenPrompt === null ? (promptData as StructuredPromptWaitingData) : null;

  return (
    <div className="space-y-4">
      {/* Header */}
      <h3 id={labelId} className="text-lg font-semibold text-foreground">
        {cliToolName ? t('confirmationFrom', { toolName: cliToolName }) : t('confirmationFromClaude')}
      </h3>

      {/* Instruction Text (context preceding the prompt). Issue #1725: the
          degraded structured form has none — it is built from a Notification
          payload, not from a pane, so there is no scrollback to show. */}
      {screenPrompt?.instructionText && (
        <div className="max-h-40 overflow-y-auto whitespace-pre-wrap text-sm text-muted-foreground bg-muted rounded p-2 border border-border">
          {screenPrompt.instructionText}
        </div>
      )}

      {/* Issue #3291: which question of the AskUserQuestion call this is (same as PromptPanel). */}
      {promptData.type === 'multiple_choice' && promptData.askUserQuestion && (
        <p className="text-xs text-muted-foreground" data-testid="ask-user-question-progress">
          {promptData.askUserQuestion.questionCount > 1
            ? t('askUserQuestionProgress', {
                index: promptData.askUserQuestion.questionIndex + 1,
                total: promptData.askUserQuestion.questionCount,
              })
            : t('askUserQuestionSource')}
        </p>
      )}

      {/* Question */}
      <p className="text-foreground leading-relaxed">
        {promptHeadingText(t, view.heading)}
      </p>

      {/* Answering indicator */}
      {isBusy && (
        <div data-testid="answering-indicator" className="flex items-center gap-2 text-sm text-muted-foreground" role="status" aria-live="polite">
          <Spinner size="sm" variant="accent" />
          <span>{t('sending')}</span>
        </div>
      )}

      {/* Yes/No Prompt */}
      {promptData.type === 'yes_no' && (
        <YesNoActions
          promptData={promptData}
          disabled={isDisabled}
          onYes={() => handleYesNoClick('yes')}
          onNo={() => handleYesNoClick('no')}
          screenUnreadable={screenUnreadable}
        />
      )}

      {/* Issue #2945: an addressable approval / question the structured layer
          reported — the same controls `PromptPanel` draws on the PC. */}
      {structuredPrompt !== null && (
        <StructuredDecisionContent
          promptData={structuredPrompt}
          view={view}
          disabled={isDisabled}
          onRespond={handleStructuredRespond}
          screenUnreadable={screenUnreadable}
        />
      )}

      {/* Multiple Choice Prompt. Issue #2755: a checkbox question gets the
          checkbox list; everything else keeps the radio group unchanged. */}
      {promptData.type === 'multiple_choice' && multiSelectOptions !== null && (
        <MultiSelectActions
          promptData={promptData}
          disabled={isDisabled}
          checkedNumbers={checkedNumbers}
          onToggleOption={handleToggleOption}
          textInputValue={textInputValue}
          onTextInputChange={setTextInputValue}
          showTextInput={takesTypedText}
          onSubmit={handleMultiSelectSubmit}
          screenUnreadable={screenUnreadable}
        />
      )}
      {promptData.type === 'multiple_choice' && multiSelectOptions === null && (
        <MultipleChoiceActions
          promptData={promptData}
          disabled={isDisabled}
          selectedOption={selectedOption}
          onSelectOption={setSelectedOption}
          textInputValue={textInputValue}
          onTextInputChange={setTextInputValue}
          showTextInput={takesTypedText}
          onSubmit={handleMultipleChoiceSubmit}
          screenUnreadable={screenUnreadable}
        />
      )}
    </div>
  );
}

/**
 * Props for YesNoActions component
 */
interface YesNoActionsProps {
  promptData: YesNoPromptData;
  disabled: boolean;
  onYes: () => void;
  onNo: () => void;
  screenUnreadable?: ScreenUnreadable | null;
}

/**
 * Yes/No action buttons
 */
const YesNoActions = memo(function YesNoActions({
  promptData,
  disabled,
  onYes,
  onNo,
  screenUnreadable,
}: YesNoActionsProps) {
  const t = useTranslations('prompt');
  const isYesDefault = promptData.defaultOption === 'yes';
  const isNoDefault = promptData.defaultOption === 'no';

  return (
    <>
      {screenLine(screenUnreadable)}
      <div className="flex gap-3" role="group" aria-label={t('yesNoGroupLabel')}>
        <button
          type="button"
          onClick={onYes}
          disabled={disabled}
          className={`flex-1 ${BUTTON_STYLES.base} ${BUTTON_STYLES.primary} ${isYesDefault ? 'ring-2 ring-accent-300' : ''}`}
        >
          {t('yes')}
        </button>
        <button
          type="button"
          onClick={onNo}
          disabled={disabled}
          className={`flex-1 ${BUTTON_STYLES.base} ${isNoDefault ? BUTTON_STYLES.defaultSelected : BUTTON_STYLES.secondary}`}
        >
          {t('no')}
        </button>
      </div>
    </>
  );
});

/**
 * Props for MultipleChoiceActions component
 */
interface MultipleChoiceActionsProps {
  promptData: MultipleChoicePromptData;
  disabled: boolean;
  selectedOption: number | null;
  onSelectOption: (num: number) => void;
  textInputValue: string;
  onTextInputChange: (value: string) => void;
  showTextInput: boolean;
  onSubmit: () => void;
  screenUnreadable?: ScreenUnreadable | null;
}

/**
 * Multiple choice action options
 */
const MultipleChoiceActions = memo(function MultipleChoiceActions({
  promptData,
  disabled,
  selectedOption,
  onSelectOption,
  textInputValue,
  onTextInputChange,
  showTextInput,
  onSubmit,
  screenUnreadable,
}: MultipleChoiceActionsProps) {
  const groupName = useId();
  const t = useTranslations('prompt');

  return (
    <div className="space-y-3">
      <fieldset>
        <legend className="sr-only">{t('selectAnOption')}</legend>
        <RadioGroup
          name={groupName}
          value={selectedOption != null ? String(selectedOption) : ''}
          onValueChange={(v) => onSelectOption(Number(v))}
          disabled={disabled}
          className="flex flex-col gap-2"
        >
          {promptData.options.map((option) => {
            const isSelected = selectedOption === option.number;
            return (
              <label
                key={option.number}
                className={`flex items-start gap-3 p-3 rounded-lg cursor-pointer transition-all ${
                  isSelected
                    ? 'bg-accent-50 dark:bg-accent-900/30 border-2 border-accent-500'
                    : 'bg-surface border-2 border-border hover:border-input'
                } ${disabled ? 'opacity-50 cursor-not-allowed' : ''}`}
              >
                <RadioGroupItem
                  value={String(option.number)}
                  className="mt-1"
                />
                <div className="flex-1">
                  <span className="font-medium text-foreground">{option.number}. {option.label}</span>
                  {option.isDefault && (
                    <span className="ml-2 text-xs text-accent-600 bg-accent-100 px-2 py-0.5 rounded">
                      {t('default')}
                    </span>
                  )}
                  {/* Issue #3291: the picker's second line (same condition as PromptPanel). */}
                  {option.description && (
                    <p className="mt-0.5 text-sm text-muted-foreground break-words">{option.description}</p>
                  )}
                </div>
              </label>
            );
          })}
        </RadioGroup>
      </fieldset>

      {/* Text input for options that require it */}
      {showTextInput && (
        <div className="mt-3">
          <label htmlFor={`text-input-${groupName}`} className="sr-only">{t('customValueInput')}</label>
          <input
            id={`text-input-${groupName}`}
            type="text"
            value={textInputValue}
            onChange={(e) => onTextInputChange(e.target.value)}
            disabled={disabled}
            placeholder={t('enterValuePlaceholder')}
            // Issue #1128: mobile keyboard hints for the custom-value field.
            inputMode="text"
            enterKeyHint="done"
            className="w-full px-4 py-3 border-2 border-input rounded-lg bg-surface text-foreground focus:outline-none focus:border-ring disabled:opacity-50"
          />
        </div>
      )}

      {screenLine(screenUnreadable)}

      {/* Submit button */}
      <button
        type="button"
        onClick={onSubmit}
        disabled={disabled || selectedOption === null}
        className={`w-full ${BUTTON_STYLES.base} ${BUTTON_STYLES.primary}`}
      >
        {t('submit')}
      </button>
    </div>
  );
});

/** Props for MultiSelectActions component (Issue #2755). */
interface MultiSelectActionsProps {
  promptData: MultipleChoicePromptData;
  disabled: boolean;
  /** Option numbers currently ticked, in tap order. */
  checkedNumbers: readonly number[];
  onToggleOption: (optionNumber: number, checked: boolean) => void;
  textInputValue: string;
  onTextInputChange: (value: string) => void;
  showTextInput: boolean;
  onSubmit: () => void;
  screenUnreadable?: ScreenUnreadable | null;
}

/**
 * The checkbox answer list on the phone (Issue #2755).
 *
 * The same control `PromptPanel` draws, in this sheet's styling. Written twice
 * rather than shared: the two surfaces have never shared a row renderer (the
 * radio lists above are two copies too), and the Issue's 逸脱時の扱い asks for
 * the duplicate to be REPORTED rather than refactored, because pulling a shared
 * component out of two 'use client' files is a change neither Issue owns.
 *
 * No `Default` badge, for the reason the panel gives: on this screen the `❯` is
 * a cursor, not a pre-selected answer.
 */
const MultiSelectActions = memo(function MultiSelectActions({
  promptData,
  disabled,
  checkedNumbers,
  onToggleOption,
  textInputValue,
  onTextInputChange,
  showTextInput,
  onSubmit,
  screenUnreadable,
}: MultiSelectActionsProps) {
  const groupName = useId();
  const t = useTranslations('prompt');

  const nothingTicked = checkedNumbers.length === 0;
  const textMissing = showTextInput && textInputValue.trim() === '';

  return (
    <div className="space-y-3" data-testid="multi-select-prompt-actions">
      <p className="text-xs text-muted-foreground" data-testid="multi-select-hint">
        {t('multiSelectHint')}
      </p>
      <fieldset>
        <legend className="sr-only">{t('selectAllThatApply')}</legend>
        <div role="group" aria-label={t('selectAllThatApply')} className="flex flex-col gap-2">
          {promptData.options.map((option) => {
            const checked = checkedNumbers.includes(option.number);
            return (
              <label
                key={option.number}
                className={`flex items-start gap-3 p-3 rounded-lg cursor-pointer transition-all ${
                  checked
                    ? 'bg-accent-50 dark:bg-accent-900/30 border-2 border-accent-500'
                    : 'bg-surface border-2 border-border hover:border-input'
                } ${disabled ? 'opacity-50 cursor-not-allowed' : ''}`}
              >
                <Checkbox
                  checked={checked}
                  onCheckedChange={(next) => onToggleOption(option.number, next === true)}
                  disabled={disabled}
                  className="mt-1"
                  data-testid={`multi-select-option-${option.number}`}
                  aria-label={`${option.number}. ${option.label}`}
                />
                <div className="flex-1">
                  <span className="font-medium text-foreground">{option.number}. {option.label}</span>
                  {/* Issue #3291: the picker's second line (same condition as PromptPanel). */}
                  {option.description && (
                    <p className="mt-0.5 text-sm text-muted-foreground break-words">{option.description}</p>
                  )}
                </div>
              </label>
            );
          })}
        </div>
      </fieldset>

      {showTextInput && (
        <div className="mt-3">
          <label htmlFor={`multi-text-input-${groupName}`} className="sr-only">{t('customValueInput')}</label>
          <input
            id={`multi-text-input-${groupName}`}
            type="text"
            value={textInputValue}
            onChange={(e) => onTextInputChange(e.target.value)}
            disabled={disabled}
            placeholder={t('enterValuePlaceholder')}
            inputMode="text"
            enterKeyHint="done"
            className="w-full px-4 py-3 border-2 border-input rounded-lg bg-surface text-foreground focus:outline-none focus:border-ring disabled:opacity-50"
          />
        </div>
      )}

      {screenLine(screenUnreadable)}

      <button
        type="button"
        data-testid="multi-select-submit"
        onClick={onSubmit}
        disabled={disabled || nothingTicked || textMissing}
        className={`w-full ${BUTTON_STYLES.base} ${BUTTON_STYLES.primary}`}
      >
        {t('submit')}
      </button>
    </div>
  );
});

export default MobilePromptSheet;

/**
 * The controls for a dialog only the structured layer could see, when it is
 * addressable (Issue #2945).
 *
 * The phone half of `PromptPanel`'s `UnclassifiedPromptNotice`: the agent's own
 * message (for an OpenCode V2 approval, the action and its diff), then either
 * the approval's verdict buttons or the question's choices. The two are
 * mutually exclusive by construction — `readPromptQuestionChoices` answers null
 * whenever verdicts are published — and neither is drawn without a
 * `decisionId`, which is what makes a number here a verdict sent by id rather
 * than a keystroke. With neither, the sheet shows the message and, when the
 * agent's `askUserQuestion` is present, its question and label list (Issue #3291).
 */
function StructuredDecisionContent({
  promptData,
  view,
  disabled,
  onRespond,
  screenUnreadable,
}: {
  promptData: StructuredPromptWaitingData;
  /** Issue #3184: the sheet's {@link PromptView} of this payload. */
  view: PromptView;
  disabled: boolean;
  onRespond: (answer: string) => Promise<void>;
  screenUnreadable?: ScreenUnreadable | null;
}) {
  const message = promptData.message;
  // Issue #3184: which of the two the payload offers is the view's call — the
  // same id-and-verdicts test this used to restate.
  const verdicts =
    view.apiTarget === 'approval'
      ? (promptData.decisionOptions as readonly StructuredDecisionOption[])
      : null;
  const question = view.apiTarget === 'question' ? readQuestionChoices(promptData) : null;
  // Issue #3291: what the agent asked when nothing could read the screen — the
  // same question + label list as PromptPanel's `unclassified-ask-user-question`.
  const asked = promptData.askUserQuestion;

  return (
    <div className="space-y-3" data-testid="mobile-structured-decision">
      {/* With a decision id the picker below draws the question itself. */}
      {asked && !question && (
        <div className="space-y-1" data-testid="unclassified-ask-user-question">
          <p className="text-sm text-foreground break-words">{asked.question}</p>
          <ul className="list-disc list-inside text-sm text-muted-foreground">
            {asked.labels.map((label) => (
              <li key={label}>{label}</li>
            ))}
          </ul>
        </div>
      )}
      {message && (
        <pre
          className="max-h-48 overflow-auto whitespace-pre-wrap break-all rounded border border-border bg-muted p-2 font-mono text-xs text-foreground"
          data-testid="mobile-structured-decision-message"
        >
          {message}
        </pre>
      )}
      {verdicts && screenLine(screenUnreadable)}
      {verdicts ? (
        <div className="flex flex-col gap-2" role="group" data-testid="mobile-structured-decision-actions">
          {verdicts.map((option) => (
            <button
              key={option.number}
              type="button"
              disabled={disabled}
              onClick={() => void onRespond(String(option.number))}
              data-testid={`mobile-structured-decision-option-${option.number}`}
              className={`w-full ${BUTTON_STYLES.base} ${
                option.reply === 'reject' ? BUTTON_STYLES.secondary : BUTTON_STYLES.primary
              }`}
            >
              {option.number}. {option.label}
            </button>
          ))}
        </div>
      ) : question ? (
        <StructuredQuestionChoices
          choices={question}
          disabled={disabled}
          onRespond={onRespond}
          screenUnreadable={screenUnreadable}
        />
      ) : null}
    </div>
  );
}

/** A question's choices as a radio list and a submit, like `PromptPanel`'s (Issue #2945). */
function StructuredQuestionChoices({
  choices,
  disabled,
  onRespond,
  screenUnreadable,
}: {
  choices: QuestionChoices;
  disabled: boolean;
  onRespond: (answer: string) => Promise<void>;
  screenUnreadable?: ScreenUnreadable | null;
}) {
  const t = useTranslations('prompt');
  const groupName = useId();
  const [selected, setSelected] = useState<number | null>(null);
  // Issue #2951: the typed answer, for a question that takes one — the same
  // rules as `PromptPanel`'s (`readQuestionFreeText`).
  const [freeText, setFreeText] = useState('');
  const typedAnswer = choices.custom ? readQuestionFreeText(freeText) : null;
  const typedIsNumeric = choices.custom === true && isQuestionFreeTextNumeric(freeText);

  return (
    <div className="space-y-3" data-testid="mobile-structured-question">
      <p className="text-sm text-foreground">{choices.question}</p>
      <fieldset>
        <legend className="sr-only">{t('selectAnOption')}</legend>
        <RadioGroup
          name={groupName}
          value={selected != null ? String(selected) : ''}
          onValueChange={(v) => {
            setSelected(Number(v));
            setFreeText('');
          }}
          disabled={disabled}
          className="flex flex-col gap-2"
        >
          {choices.labels.map((label, index) => (
            <label
              key={`${index + 1}-${label}`}
              className={`flex items-start gap-3 p-3 rounded-lg border-2 min-h-[44px] ${
                selected === index + 1 ? 'border-accent-500 bg-accent-50 dark:bg-accent-900/30' : 'border-border bg-surface'
              } ${disabled ? 'opacity-50' : ''}`}
            >
              <RadioGroupItem value={String(index + 1)} className="mt-1" />
              <span className="font-medium">{index + 1}. {label}</span>
            </label>
          ))}
        </RadioGroup>
      </fieldset>
      {choices.custom && (
        <div>
          <label htmlFor={`free-text-${groupName}`} className="block text-sm text-muted-foreground mb-1">
            {t('freeTextLabel')}
          </label>
          <input
            id={`free-text-${groupName}`}
            data-testid="mobile-structured-question-free-text"
            type="text"
            value={freeText}
            maxLength={QUESTION_FREE_TEXT_MAX_LENGTH}
            onChange={(e) => {
              setFreeText(e.target.value);
              if (e.target.value !== '') setSelected(null);
            }}
            disabled={disabled}
            placeholder={t('enterValuePlaceholder')}
            enterKeyHint="send"
            className="w-full min-h-[44px] px-4 py-2 border-2 border-input dark:bg-muted dark:text-foreground rounded-lg focus:outline-none focus:border-accent-500 disabled:opacity-50"
          />
          {typedIsNumeric && (
            <p className="mt-1 text-sm text-muted-foreground" data-testid="mobile-structured-question-free-text-numeric">
              {t('freeTextNumericHint')}
            </p>
          )}
        </div>
      )}
      {screenLine(screenUnreadable)}
      <button
        type="button"
        data-testid="mobile-structured-question-submit"
        disabled={disabled || (selected === null && typedAnswer === null)}
        onClick={() => {
          if (typedAnswer !== null) void onRespond(typedAnswer);
          else if (selected !== null) void onRespond(String(selected));
        }}
        className={`w-full ${BUTTON_STYLES.base} ${BUTTON_STYLES.primary}`}
      >
        {t('submit')}
      </button>
    </div>
  );
}
