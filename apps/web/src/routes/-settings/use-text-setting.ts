import { getStringPath, isNonEmptyString } from "@alfred/contracts";
import type { PreferenceValue } from "@alfred/sync";
import { useEffect, useRef, useState } from "react";
import { useReplicache } from "~/lib/replicache/context";
import { usePreferenceMap } from "~/lib/replicache/use-preferences";
import { toast } from "~/lib/toast";

export interface TextSetting {
  value: string;
  loading: boolean;
  saving: boolean;
  /** Reads the setting again. Null unless the first pull failed, so the stored text is not known. */
  retry: (() => void) | null;
  onChange: (text: string) => void;
  onBlur: () => void;
}

/** The text of a stored setting. An older place can be `{ lat, lng, label }`. */
function textOf(value: PreferenceValue | undefined): string {
  return isNonEmptyString(value) ? value : (getStringPath(value, "label") ?? "");
}

/**
 * A text setting that saves itself on blur, on unmount, and after `debounceMs` of no input. Without
 * `debounceMs`, a text in progress never saves. An empty text saves only on blur or unmount, so a
 * transient one does not wipe the setting.
 */
export function useTextSetting({
  key,
  name,
  debounceMs,
}: {
  key: string;
  /** For the toast: "Background saved". */
  name: string;
  debounceMs?: number;
}): TextSetting {
  const rep = useReplicache();
  const { values, loading, error, hasData, retry, setPref } = usePreferenceMap();
  const saved = textOf(values[key]);
  // `null` mirrors the synced value; once the user types, a pull cannot clobber the text.
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const unsaved = useRef<string | null>(null);
  const mounted = useRef(true);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const save = async (): Promise<void> => {
    clearTimeout(timer.current);
    const next = unsaved.current;

    if (next === null) return;
    unsaved.current = null;

    if (mounted.current) setSaving(true);

    try {
      // `setPref` does nothing while the sync client loads, and that is not a save.
      if (!rep) throw new Error("Sync client not ready.");
      await setPref(key, next);
      toast.success(`${name} saved`);
    } catch {
      unsaved.current ??= next;
      toast.error(`Couldn't save ${name.toLowerCase()}`);
    } finally {
      if (mounted.current) setSaving(false);
    }
  };

  // The timer and the unmount read the latest `save`.
  const latestSave = useRef(save);

  useEffect(() => {
    latestSave.current = save;
  });

  // The mutator writes locally first, so a save at unmount lands.
  useEffect(() => {
    mounted.current = true;

    return () => {
      mounted.current = false;
      void latestSave.current();
    };
  }, []);

  return {
    value: draft ?? saved,
    loading,
    saving,
    retry: error !== null && !hasData ? retry : null,
    onChange: (text) => {
      setDraft(text);
      const next = text.trim();
      unsaved.current = next === saved.trim() ? null : next;
      clearTimeout(timer.current);

      if (debounceMs !== undefined && next !== "") {
        timer.current = setTimeout(() => void latestSave.current(), debounceMs);
      }
    },
    onBlur: () => void save(),
  };
}
