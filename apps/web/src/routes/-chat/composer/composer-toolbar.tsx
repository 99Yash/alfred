import { ArrowUp, AtSign, Check, Mic, Paperclip, Square, X } from "lucide-react";
import type { ButtonHTMLAttributes, MouseEvent, ReactNode, Ref } from "react";
import { AppSpinner } from "~/components/ui/v2";
import { cn } from "~/lib/utils";
import { ApprovalModePicker } from "../approval-mode-picker";
import { ModelTierPicker } from "../model-tier-picker";
import type { ChatModelTier } from "@alfred/contracts";
import type { useMicRecording } from "../mic-recording";
import { Tip } from "../tip";
import { KeyHint } from "./key-hint";
import type { ChatApprovalMode } from "@alfred/sync";

export function ComposerToolbar({
  mic,
  canSend,
  isStreaming,
  canSteer,
  steerArmed,
  editing,
  editCanSendNow,
  onSteer,
  disabled,
  sending,
  mentionActive,
  onMentionClick,
  onAttachClick,
  transcribing,
  voiceError,
  onVoiceStart,
  onVoiceConfirm,
  onStopGeneration,
  approvalMode,
  approvalModeThreadId,
  approvalModePending,
  onApprovalModeChange,
  tier,
  onTierChange,
}: {
  mic: ReturnType<typeof useMicRecording>;
  canSend: boolean;
  isStreaming: boolean;
  /** A reply can stop for a steer (#490): the send button queues, and ⌘↵ sends now. */
  canSteer: boolean;
  /** ⌘ is held in the composer, so the send button steers. */
  steerArmed: boolean;
  /** A queued message is in the editor, so the button saves it back to the queue. */
  editing?: boolean | undefined;
  /** ⌘↵ during an edit also sends it now. Not while an approval or a question waits. */
  editCanSendNow?: boolean | undefined;
  onSteer: () => void;
  disabled: boolean;
  sending: boolean;
  mentionActive: boolean;
  onMentionClick: () => void;
  onAttachClick: () => void;
  transcribing: boolean;
  voiceError: string | null;
  onVoiceStart: () => void;
  onVoiceConfirm: () => void;
  onStopGeneration?: (() => void) | undefined;
  approvalMode?: ChatApprovalMode | undefined;
  /** The thread whose picker a Full Autonomy control can open. `undefined` in a new chat. */
  approvalModeThreadId?: string | undefined;
  approvalModePending?: boolean | undefined;
  onApprovalModeChange?: ((mode: ChatApprovalMode) => void) | undefined;
  tier: ChatModelTier;
  onTierChange: (tier: ChatModelTier) => void;
}) {
  const statusMessage = voiceError ?? mic.error;
  // The send button grows into "Steer" while ⌘ is held, so the user sees what ⌘↵ does.
  const steering = canSteer && steerArmed && canSend;

  // A ⌘-click on send steers too, the same as ⌘↵.
  const onSendClick = (e: MouseEvent<HTMLButtonElement>) => {
    if (!canSteer || !(e.metaKey || e.ctrlKey)) return;
    e.preventDefault();
    onSteer();
  };

  return (
    <div className="flex items-center justify-between gap-2 px-1.5 pt-1.5">
      <div className="flex items-center gap-1">
        <Tip label="Attach image">
          <ComposerIcon
            label="Attach image"
            disabled={disabled || mic.recording}
            onClick={onAttachClick}
          >
            <Paperclip size={14} />
          </ComposerIcon>
        </Tip>
        <Tip label="Mention a source" keys={["@"]}>
          <ComposerIcon
            label="Mention a source"
            disabled={disabled || mic.recording}
            onClick={onMentionClick}
            active={!disabled && mentionActive}
          >
            <AtSign size={14} />
          </ComposerIcon>
        </Tip>
        <ModelTierPicker
          value={tier}
          onChange={onTierChange}
          disabled={disabled || mic.recording}
        />
        {onApprovalModeChange && approvalMode ? (
          <ApprovalModePicker
            mode={approvalMode}
            threadId={approvalModeThreadId}
            disabled={Boolean(approvalModePending)}
            onChange={onApprovalModeChange}
          />
        ) : null}
        {transcribing ? (
          <span className="animate-chat-shimmer pl-1 text-[11px] text-app-fg-3">Transcribing…</span>
        ) : statusMessage ? (
          <span className="pl-1 text-[11px] text-app-red-4">{statusMessage}</span>
        ) : null}
      </div>

      <div className="flex items-center gap-1">
        {mic.recording ? (
          <>
            {/* X discards the take; ✓ sends it to transcription. */}
            <Tip label="Discard recording">
              <ComposerIcon label="Discard recording" onClick={mic.cancel}>
                <X size={14} />
              </ComposerIcon>
            </Tip>
            <Tip label="Use recording">
              <button
                type="button"
                onClick={onVoiceConfirm}
                aria-label="Use recording"
                className={cn(
                  "inline-flex size-9 shrink-0 items-center justify-center rounded-full",
                  "app-press transition-[opacity,filter,scale]",
                  "hover:not-active:scale-[1.04]",
                  "text-(--app-accent-fg)",
                  "bg-(image:--app-cta-bg)",
                  "shadow-(--app-button-primary-shadow)",
                  "hover:brightness-[1.06]",
                  "hover:shadow-(--app-button-primary-shadow-hover)",
                  "app-focus",
                )}
              >
                <Check size={16} strokeWidth={2.5} />
              </button>
            </Tip>
          </>
        ) : (
          <>
            {canSteer ? (
              // Visible hints, not a tooltip: the keys matter at the moment the user types.
              <div
                aria-hidden
                className={cn(
                  "mr-1 hidden items-center gap-2.5 text-[11px] text-app-fg-2 @xl/composer:flex",
                  "app-fade-in [@media(pointer:coarse)]:hidden",
                )}
              >
                <KeyHint
                  keys="↵"
                  className={cn("transition-opacity duration-150", steerArmed && "opacity-40")}
                >
                  {editing ? "Save" : "Queue"}
                </KeyHint>
                <KeyHint
                  keys="⌘↵"
                  className={cn(
                    "transition-colors duration-150",
                    steerArmed && "text-app-purple-4",
                  )}
                  kbdClassName={cn(
                    "transition-colors duration-150",
                    steerArmed && "border-app-purple-3 bg-app-purple-1 text-app-purple-4",
                  )}
                >
                  Steer
                </KeyHint>
              </div>
            ) : null}
            <Tip label="Dictate">
              <ComposerIcon
                label="Dictate"
                onClick={onVoiceStart}
                disabled={disabled || transcribing}
              >
                {transcribing ? <AppSpinner size={14} /> : <Mic size={14} />}
              </ComposerIcon>
            </Tip>
            {isStreaming && onStopGeneration ? (
              <Tip label="Stop generating">
                <button
                  type="button"
                  onClick={onStopGeneration}
                  aria-label="Stop generating"
                  className={cn(
                    "inline-flex size-9 shrink-0 items-center justify-center rounded-full",
                    "app-press transition-[opacity,filter,scale]",
                    "bg-app-red-4 text-app-bg-1",
                    "shadow-[inset_0_1px_0_rgba(255,255,255,0.18),0_1px_2px_rgba(0,0,0,0.18),0_8px_24px_rgba(255,47,0,0.32)]",
                    "hover:brightness-[1.05]",
                    "app-focus",
                  )}
                >
                  <Square size={12} strokeWidth={2.5} fill="currentColor" />
                </button>
              </Tip>
            ) : null}
            <Tip
              label={steering ? "Steer" : editing ? "Save" : canSteer ? "Queue" : "Send"}
              keys={[steering ? "⌘↵" : "↵"]}
              description={
                steering
                  ? "Stops the reply and sends this now."
                  : editing
                    ? editCanSendNow
                      ? "Puts it back in the queue. ⌘↵ sends it now."
                      : "Puts it back in the queue."
                    : canSteer
                      ? "Hold ⌘ to steer instead."
                      : undefined
              }
            >
              <button
                type="submit"
                disabled={!canSend}
                onClick={onSendClick}
                aria-label={
                  sending
                    ? "Sending"
                    : disabled
                      ? "Waiting for approval"
                      : steering
                        ? "Steer"
                        : editing
                          ? "Save"
                          : canSteer
                            ? "Queue"
                            : "Send"
                }
                className={cn(
                  "inline-flex h-9 min-w-9 shrink-0 items-center justify-center rounded-full",
                  "app-focus app-press transition-[opacity,filter,scale,padding,background-color]",
                  "duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] enabled:hover:not-active:scale-[1.04]",
                  steering ? "gap-1 pr-3.5 pl-3" : "px-0",
                  canSend
                    ? cn(
                        "text-(--app-accent-fg)",
                        "bg-(image:--app-cta-bg)",
                        "shadow-(--app-button-primary-shadow)",
                        "hover:brightness-[1.06]",
                        "hover:shadow-(--app-button-primary-shadow-hover)",
                      )
                    : "cursor-not-allowed bg-app-bg-2 text-app-fg-2",
                )}
              >
                {editing && !steering ? (
                  <Check size={16} strokeWidth={2.25} />
                ) : (
                  <ArrowUp size={16} strokeWidth={2.25} />
                )}
                {steering ? (
                  <span className="app-fade-in text-[13px] font-medium">Steer</span>
                ) : null}
              </button>
            </Tip>
          </>
        )}
      </div>
    </div>
  );
}

function ComposerIcon({
  label,
  children,
  disabled,
  onClick,
  active,
  ref,
  ...rest
}: {
  label: string;
  children: ReactNode;
  disabled?: boolean | undefined;
  onClick?: (() => void) | undefined;
  active?: boolean | undefined;
  ref?: Ref<HTMLButtonElement> | undefined;
} & Omit<ButtonHTMLAttributes<HTMLButtonElement>, "onClick">) {
  return (
    <button
      ref={ref}
      type="button"
      aria-label={label}
      aria-pressed={onClick ? Boolean(active) : undefined}
      disabled={disabled}
      onClick={onClick}
      {...rest}
      className={cn(
        "inline-flex size-8 items-center justify-center rounded-full",
        "app-press transition-colors",
        active
          ? "bg-app-purple-1 text-app-purple-4"
          : "text-app-fg-3 hover:bg-app-bg-a2 hover:text-app-fg-4",
        "disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-transparent disabled:hover:text-app-fg-3",
        "app-focus",
      )}
    >
      {children}
    </button>
  );
}
