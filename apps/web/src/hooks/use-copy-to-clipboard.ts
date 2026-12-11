import { useEffect, useRef, useState } from "react";
import { toast } from "~/lib/toast";

/** How long `copied` stays true after a write. */
const COPIED_MS = 1500;

/**
 * With `html`, a paste into a rich editor keeps the formatting. Without `ClipboardItem`, only
 * the text goes.
 */
async function writeClipboard(text: string, html: string | undefined): Promise<void> {
  if (html && typeof ClipboardItem !== "undefined") {
    await navigator.clipboard.write([
      new ClipboardItem({
        "text/html": new Blob([html], { type: "text/html" }),
        "text/plain": new Blob([text], { type: "text/plain" }),
      }),
    ]);

    return;
  }

  await navigator.clipboard.writeText(text);
}

function toastCopyFailure(): void {
  toast.error("Could not copy to the clipboard.");
}

/**
 * A clipboard write with a time-boxed `copied` flag for the button's check mark. A failed write
 * (an insecure context, a denied permission) shows an error toast unless `onError` replaces it.
 */
export function useCopyToClipboard({
  onCopy,
  onError = toastCopyFailure,
}: {
  onCopy?: (() => void) | undefined;
  onError?: (() => void) | undefined;
} = {}) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    },
    [],
  );

  const copy = (text: string, html?: string) => {
    // `writeClipboard` is async, so a missing `navigator.clipboard` rejects here and does not throw.
    void writeClipboard(text, html).then(() => {
      setCopied(true);
      onCopy?.();

      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => setCopied(false), COPIED_MS);
    }, onError);
  };

  return { copied, copy };
}
