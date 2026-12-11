import type { AskUserAnswer, AskUserInput, AskUserQuestion, JsonObject } from "@alfred/contracts";
import { ASK_USER_LIMITS } from "@alfred/contracts";
import { Check, ChevronLeft, ChevronRight } from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { MarkdownRenderer } from "~/components/markdown-renderer";
import { Kbd } from "~/components/ui/kbd";
import { AppTextarea } from "~/components/ui/v2";
import { cn } from "~/lib/utils";
import { answersOf, isAnswerEmpty, withAnswers } from "./ask-user";

/** After a single-select choice by click or ⌥digit, the next question shows this much later. */
const AUTO_ADVANCE_MS = 200;

/** ⌥1 to ⌥9 pick an option, so options past the ninth have no key. */
const OPTION_KEY_COUNT = 9;

/**
 * Where ⌥digit picks an option. `document`: from any focus, for the one chat dock, where focus
 * is often in the composer. `panel`: only from focus inside this panel, for a page with many.
 */
export type OptionKeyScope = "document" | "panel";

/**
 * Answer sheet for a parked `alfred.run.ask` approval (ADR-0099). The answers are
 * the tool input, so "approve with edits" carries them back. Two or more questions page.
 */
export function AskUserQuestionPanel({
  input,
  rawValue,
  onChange,
  disabled,
  idPrefix,
  optionKeys,
}: {
  input: AskUserInput;
  /** Answers are written here, not onto `input`: parsed defaults would look like edits. */
  rawValue: JsonObject;
  onChange: (value: unknown) => void;
  disabled?: boolean | undefined;
  idPrefix: string;
  optionKeys: OptionKeyScope;
}) {
  const questions = input.questions;
  const answers = answersOf(input);
  const [index, setIndex] = useState(0);
  // Clamp so a shorter list can never index past its end.
  const current = Math.min(index, questions.length - 1);
  const question = questions[current];
  const answer = answers[current];
  const rootRef = useRef<HTMLDivElement>(null);
  const advanceTimerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (advanceTimerRef.current !== null) window.clearTimeout(advanceTimerRef.current);
    },
    [],
  );

  const setAnswer = (next: AskUserAnswer) => {
    const updated = answers.map((existing, i) => (i === current ? next : existing));
    onChange(withAnswers(rawValue, updated));
  };

  const toggle = (label: string, checked: boolean) => {
    if (!answer || !question) return;

    if (!question.multiSelect) {
      setAnswer({ ...answer, selectedOptions: [label] });

      return;
    }

    setAnswer({
      ...answer,
      selectedOptions: checked
        ? [...answer.selectedOptions, label]
        : answer.selectedOptions.filter((selected) => selected !== label),
    });
  };

  // Only a click or ⌥digit advances. An arrow key also checks a radio, and it must not page away.
  const advanceSoon = () => {
    const from = current;

    if (disabled || question?.multiSelect || from >= questions.length - 1) return;

    if (advanceTimerRef.current !== null) window.clearTimeout(advanceTimerRef.current);
    advanceTimerRef.current = window.setTimeout(() => {
      advanceTimerRef.current = null;
      // A page change by the owner in the wait wins.
      setIndex((shown) => (Math.min(shown, questions.length - 1) === from ? from + 1 : shown));
    }, AUTO_ADVANCE_MS);
  };

  const onOptionKey = useEffectEvent((event: KeyboardEvent) => {
    if (disabled || event.defaultPrevented || !question || !answer) return;
    const optionIndex = optionKeyIndex(event);
    const option = optionIndex === null ? undefined : question.options[optionIndex];

    if (!option) return;
    const target = event.target;

    if (optionKeys === "panel") {
      if (!(target instanceof Node && rootRef.current?.contains(target))) return;
    } else if (target instanceof HTMLElement && target.closest('[role="dialog"]')) {
      // A modal owns the keyboard while it is open.
      return;
    }

    event.preventDefault();

    if (event.repeat) return;
    toggle(option.label, !answer.selectedOptions.includes(option.label));
    advanceSoon();
  });

  useEffect(() => {
    const listener = (event: KeyboardEvent) => onOptionKey(event);

    document.addEventListener("keydown", listener);

    return () => document.removeEventListener("keydown", listener);
  }, []);

  // The schema requires at least one question, and `answersOf` gives one answer per question.
  if (!question || !answer) return null;
  const questionId = `${idPrefix}-question-${current}`;
  const blanks = answers.filter(isAnswerEmpty).length;

  return (
    <div ref={rootRef} className="flex flex-col gap-3">
      {input.context ? (
        // Model-authored context often quotes an email body, so no remote images.
        <MarkdownRenderer size="compact" tone="surface" images="alt-text" className="text-app-fg-3">
          {input.context}
        </MarkdownRenderer>
      ) : null}

      <div className="rounded-surface bg-app-bg-2/60 p-3 shadow-[0_0_0_1px_var(--app-bg-a2)]">
        <div className="flex items-start gap-2">
          <div className="min-w-0 flex-1">
            <span className="inline-flex max-w-full items-center truncate rounded-control-sm bg-app-bg-1 px-1.5 py-0.5 text-[11px] font-medium text-app-fg-3">
              {question.header}
            </span>
            <p
              id={questionId}
              className="mt-1.5 text-[14px] leading-6 font-medium text-pretty text-app-fg-4"
            >
              {question.question}
            </p>
          </div>
          {questions.length > 1 ? (
            <QuestionPager
              current={current}
              answers={answers}
              disabled={disabled}
              onGo={(next) => setIndex(next)}
            />
          ) : null}
        </div>

        <OptionList
          question={question}
          answer={answer}
          onToggle={toggle}
          onClickChoice={advanceSoon}
          disabled={disabled}
          name={`${idPrefix}-q${current}`}
          labelledBy={questionId}
        />

        <label
          htmlFor={`${idPrefix}-custom-${current}`}
          className="mt-3 block text-[12px] font-medium text-app-fg-3"
        >
          Or write your own answer
        </label>
        <AppTextarea
          id={`${idPrefix}-custom-${current}`}
          value={answer.customAnswer ?? ""}
          onChange={(e) =>
            setAnswer({ ...answer, customAnswer: e.target.value === "" ? null : e.target.value })
          }
          rows={2}
          // Same cap as the schema; a longer paste would fail the parse mid-edit.
          maxLength={ASK_USER_LIMITS.customAnswer.max}
          disabled={disabled}
          placeholder="Type an answer here."
          className="mt-1.5 min-h-14"
        />
      </div>

      {/* No warning before any input: the Skip label says what an empty send does. */}
      {blanks > 0 && blanks < questions.length ? (
        <BlankNotice blanks={blanks} total={questions.length} />
      ) : null}
    </div>
  );
}

/** Count of blank questions after some input. Pages hide each other; this informs without blocking. */
function BlankNotice({ blanks, total }: { blanks: number; total: number }) {
  return (
    <p role="status" className="text-[12px] leading-5 text-app-amber-4">
      {`${blanks} of ${total} questions ${blanks === 1 ? "is" : "are"} still blank. Alfred gets only what you filled in.`}
    </p>
  );
}

/** Arrows, one dot per question (answered state, jump target), and a position readout. */
function QuestionPager({
  current,
  answers,
  disabled,
  onGo,
}: {
  current: number;
  answers: readonly AskUserAnswer[];
  disabled: boolean | undefined;
  onGo: (next: number) => void;
}) {
  const total = answers.length;

  return (
    <div className="flex shrink-0 items-center gap-1">
      <PagerButton
        label="Previous question"
        inert={disabled || current === 0}
        onClick={() => onGo(current - 1)}
      >
        <ChevronLeft size={14} />
      </PagerButton>
      <span className="flex items-center gap-1">
        {answers.map((answer, i) => (
          <PagerDot
            // oxlint-disable-next-line react/no-array-index-key -- one dot for each alfred.run.ask question; the list is frozen and has no id, so the position is the identity.
            key={i}
            index={i}
            total={total}
            answered={!isAnswerEmpty(answer)}
            active={i === current}
            disabled={disabled}
            onClick={() => onGo(i)}
          />
        ))}
      </span>
      <PagerButton
        label="Next question"
        inert={disabled || current === total - 1}
        onClick={() => onGo(current + 1)}
      >
        <ChevronRight size={14} />
      </PagerButton>
      {/* A page change has no text change a screen reader notices, so announce it. */}
      <span aria-live="polite" className="sr-only">
        Question {current + 1} of {total}
      </span>
    </div>
  );
}

function PagerDot({
  index,
  total,
  answered,
  active,
  disabled,
  onClick,
}: {
  index: number;
  total: number;
  answered: boolean;
  active: boolean;
  disabled: boolean | undefined;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-label={`Question ${index + 1} of ${total}${answered ? ", answered" : ", blank"}`}
      aria-current={active ? "true" : undefined}
      aria-disabled={disabled || undefined}
      onClick={() => {
        if (disabled) return;
        onClick();
      }}
      className={cn(
        "app-focus size-2 rounded-full transition-colors",
        answered ? "bg-[var(--app-accent-from)]" : "bg-app-fg-a1",
        active && "ring-1 ring-app-fg-2 ring-offset-1 ring-offset-app-bg-2",
        disabled ? "cursor-not-allowed opacity-40" : "cursor-pointer",
      )}
    />
  );
}

/**
 * `aria-disabled` with a no-op, not `disabled`: disabling a focused button
 * blurs it, and the next Tab restarts at the top of the document.
 */
function PagerButton({
  label,
  inert,
  onClick,
  children,
}: {
  label: string;
  inert: boolean | undefined;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      aria-disabled={inert || undefined}
      onClick={() => {
        if (inert) return;
        onClick();
      }}
      className={cn(
        "inline-flex size-6 items-center justify-center rounded-control-sm text-app-fg-3",
        "app-focus app-press transition-colors",
        inert
          ? "cursor-not-allowed opacity-40"
          : "cursor-pointer hover:bg-app-bg-a2 hover:text-app-fg-4",
      )}
    >
      {children}
    </button>
  );
}

/** `Alt+1` to `Alt+9` as an option index. `code`, not `key`: on a Mac, Option makes the key a symbol. */
function optionKeyIndex(event: KeyboardEvent): number | null {
  if (!event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return null;
  const digit = /^Digit([1-9])$/.exec(event.code)?.[1];

  return digit === undefined ? null : Number(digit) - 1;
}

/**
 * Native radios (single) or checkboxes (multi), so the keyboard works.
 * `labelledBy` names the group with the question text.
 */
function OptionList({
  question,
  answer,
  onToggle,
  onClickChoice,
  disabled,
  name,
  labelledBy,
}: {
  question: AskUserQuestion;
  answer: AskUserAnswer;
  /** Every check change: a click, Space, or an arrow key in the radio group. */
  onToggle: (label: string, checked: boolean) => void;
  /** A pointer click on an option, which may page to the next question. */
  onClickChoice: () => void;
  disabled: boolean | undefined;
  name: string;
  labelledBy: string;
}) {
  const multi = question.multiSelect;

  // Labels are unique per schema, so they are sound keys. Build the set once per render.
  const selected = new Set(answer.selectedOptions);

  return (
    <div
      className="mt-2.5 flex flex-col gap-1"
      role={multi ? "group" : "radiogroup"}
      aria-labelledby={labelledBy}
    >
      {question.options.map((option, optionIndex) => {
        const checked = selected.has(option.label);

        return (
          <label
            key={option.label}
            onClick={(event) => {
              // A pointer click has a click count. A key that checks a radio sends a click with 0.
              if (event.detail > 0) onClickChoice();
            }}
            className={cn(
              "relative flex items-start gap-2.5 rounded-surface px-2.5 py-2",
              "transition-colors",
              checked ? "bg-app-purple-1" : "hover:bg-app-bg-a2",
              disabled ? "cursor-not-allowed opacity-50" : "cursor-pointer",
            )}
          >
            <input
              type={multi ? "checkbox" : "radio"}
              name={name}
              value={option.label}
              checked={checked}
              disabled={disabled}
              onChange={(e) => onToggle(option.label, e.target.checked)}
              className="peer sr-only"
            />
            <span
              aria-hidden
              className="pointer-events-none absolute inset-0 rounded-surface peer-focus-visible:outline peer-focus-visible:outline-1 peer-focus-visible:-outline-offset-1 peer-focus-visible:outline-[var(--app-accent-ring)]"
            />
            <span
              aria-hidden
              className={cn(
                "mt-0.5 grid size-4 shrink-0 place-items-center transition-colors",
                multi ? "rounded-control-xs" : "rounded-full",
                checked
                  ? "bg-[var(--app-accent-from)] text-[var(--app-accent-fg)]"
                  : "bg-app-bg-1 shadow-[0_0_0_1px_var(--app-fg-a1)]",
              )}
            >
              {checked ? (
                multi ? (
                  <Check size={10} strokeWidth={3.5} />
                ) : (
                  <span className="size-1.5 rounded-full bg-current" />
                )
              ) : null}
            </span>
            <span className="min-w-0 flex-1">
              <span className="block text-[13px] leading-5 font-medium text-app-fg-4">
                {option.label}
              </span>
              {option.description ? (
                <span className="mt-0.5 block text-[12px] leading-5 text-app-fg-3">
                  {option.description}
                </span>
              ) : null}
            </span>
            {optionIndex < OPTION_KEY_COUNT && !disabled ? (
              <Kbd aria-hidden className="mt-px hidden shrink-0 sm:inline-flex">
                ⌥{optionIndex + 1}
              </Kbd>
            ) : null}
          </label>
        );
      })}
    </div>
  );
}
