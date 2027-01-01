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

/** The text that the user typed last, and how far its save is. */
interface Draft {
  text: string;
  status: "unsaved" | "saving" | "saved";
}

const sameText = (a: string, b: string) => a.trim() === b.trim();

/**
 * A text setting that saves itself on blur, on unmount, and after `debounceMs` of no input. Without
 * `debounceMs`, a text in progress never saves. An empty text saves only on blur or unmount, so a
 * transient one does not wipe the setting.
 *
 * The field shows the synced text. Only a draft that is not saved hides a change from a different
 * tab, and the save of that draft then replaces the change.
 */
export function useTextSetting({
  key,
  name,
  read,
  debounceMs,
}: {
  key: string;
  /** For the toast: "Background saved". */
  name: string;
  /** The text of the stored value. Null when it holds none. */
  read: (value: PreferenceValue | undefined) => string | null;
  debounceMs?: number;
}): TextSetting {
  const rep = useReplicache();
  const { values, loading, error, hasData, retry, setPref } = usePreferenceMap();
  const synced = read(values[key]) ?? "";
  const [draft, setDraft] = useState<Draft | null>(null);
  const [writes, setWrites] = useState(0);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  // During a write, `synced` can still be the text before it.
  const isSynced = (text: string) => writes === 0 && sameText(text, synced);

  // A saved draft is the synced text with the spaces that the user typed, so the field does not
  // change under the cursor. It gives way when the synced text becomes a different one.
  const shown =
    draft !== null && (draft.status !== "saved" || sameText(draft.text, synced))
      ? draft.text
      : synced;

  const save = async (): Promise<void> => {
    clearTimeout(timer.current);

    if (draft?.status !== "unsaved") return;
    const sent: Draft = { text: draft.text, status: "saving" };

    // A draft that the user typed after `sent` stays as it is.
    const settle = (status: Draft["status"]) =>
      setDraft((now) => (now === sent ? { text: sent.text, status } : now));

    setDraft(sent);
    setWrites((count) => count + 1);

    try {
      // `setPref` does nothing while the sync client loads, and that is not a save.
      if (!rep) throw new Error("Sync client not ready.");
      // It resolves after the subscriptions have the new value, so `synced` is never behind here.
      await setPref(key, sent.text.trim());
      settle("saved");
      toast.success(`${name} saved`);
    } catch {
      settle("unsaved");
      toast.error(`Couldn't save ${name.toLowerCase()}`);
    } finally {
      setWrites((count) => count - 1);
    }
  };

  // The timer and the unmount read the latest `save`.
  const latestSave = useRef(save);

  useEffect(() => {
    latestSave.current = save;
  });

  // The mutator writes locally first, so a save at unmount lands.
  useEffect(() => () => void latestSave.current(), []);

  return {
    value: shown,
    loading,
    saving: writes > 0,
    retry: error !== null && !hasData ? retry : null,
    onChange: (text) => {
      const status = isSynced(text) ? "saved" : "unsaved";
      setDraft({ text, status });
      clearTimeout(timer.current);

      if (debounceMs !== undefined && status === "unsaved" && text.trim() !== "") {
        timer.current = setTimeout(() => void latestSave.current(), debounceMs);
      }
    },
    onBlur: () => void save(),
  };
}
