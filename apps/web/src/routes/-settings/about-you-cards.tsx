import {
  BACKGROUND_SETTING_KEY,
  BACKGROUND_TEXT_MAX,
  isNonBlankString,
  PLACE_SETTING_KEY,
  PLACE_TEXT_MAX,
  storedPlaceLabel,
} from "@alfred/contracts";
import type { PreferenceValue } from "@alfred/sync";
import { FileText, MapPin } from "lucide-react";
import { AppButton, AppInput, AppTextarea } from "~/components/ui/v2";
import { SettingCard } from "./setting-card";
import { useTextSetting } from "./use-text-setting";

const BACKGROUND_SAVE_DEBOUNCE_MS = 900;

const readBackground = (value: PreferenceValue | undefined): string | null =>
  isNonBlankString(value) ? value : null;

/** The stored text is not known, so an edit could replace it. */
const LOAD_FAILED = "This didn’t load.";

function RetryButton({ onClick }: { onClick: () => void }) {
  return (
    <AppButton type="button" size="sm" variant="ghost" onClick={onClick}>
      Retry
    </AppButton>
  );
}

/** The home place. It saves on blur only, because half a city name can match a different city. */
export function PlaceCard() {
  const place = useTextSetting({
    key: PLACE_SETTING_KEY,
    name: "City",
    read: storedPlaceLabel,
  });

  return (
    <SettingCard
      title="City"
      description="Where you live. Alfred uses it for the weather in your briefing."
      icon={MapPin}
      tone="sky"
      footer={
        place.retry
          ? LOAD_FAILED
          : place.saving
            ? "Saving…"
            : "Add the country if the name is common."
      }
      action={place.retry ? <RetryButton onClick={place.retry} /> : null}
    >
      <AppInput
        value={place.value}
        onChange={(event) => place.onChange(event.target.value)}
        onBlur={place.onBlur}
        onKeyDown={(event) => {
          if (event.key === "Enter") event.currentTarget.blur();
        }}
        placeholder="Pune, India"
        maxLength={PLACE_TEXT_MAX}
        disabled={place.loading || place.retry !== null}
        aria-label="City"
        className="!h-10"
      />
    </SettingCard>
  );
}

export function BackgroundCard() {
  const background = useTextSetting({
    key: BACKGROUND_SETTING_KEY,
    name: "Background",
    read: readBackground,
    debounceMs: BACKGROUND_SAVE_DEBOUNCE_MS,
  });

  return (
    <SettingCard
      title="Background"
      description="Tell Alfred about yourself. Alfred uses it to ground every response."
      icon={FileText}
      tone="pink"
      footer={
        background.retry ? LOAD_FAILED : background.saving ? "Saving…" : "Edits save as you type."
      }
      action={background.retry ? <RetryButton onClick={background.retry} /> : null}
    >
      <AppTextarea
        rows={5}
        value={background.value}
        onChange={(event) => background.onChange(event.target.value)}
        onBlur={background.onBlur}
        placeholder="A few sentences about who you are, how you work, and what context you'd like Alfred to keep in mind."
        maxLength={BACKGROUND_TEXT_MAX}
        disabled={background.loading || background.retry !== null}
        aria-label="Background"
      />
    </SettingCard>
  );
}
