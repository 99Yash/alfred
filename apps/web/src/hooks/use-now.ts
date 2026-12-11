import { useSyncExternalStore } from "react";

const MINUTE_MS = 60_000;

// One clock for the whole app: a single timer that fires on each wall-clock minute while any
// component reads it, and stops when none does.
const listeners = new Set<() => void>();

let now = Date.now();

let timer: ReturnType<typeof setTimeout> | undefined;

function schedule(): void {
  timer = setTimeout(tick, MINUTE_MS - (Date.now() % MINUTE_MS));
}

function tick(): void {
  now = Date.now();

  for (const listener of listeners) listener();
  schedule();
}

// A background tab throttles timers, so a tab that comes back reads the time at once.
function onVisibilityChange(): void {
  if (document.visibilityState !== "visible") return;
  clearTimeout(timer);
  tick();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);

  if (listeners.size === 1) {
    now = Date.now();
    schedule();
    document.addEventListener("visibilitychange", onVisibilityChange);
  }

  return () => {
    listeners.delete(listener);

    if (listeners.size > 0) return;
    clearTimeout(timer);
    timer = undefined;
    document.removeEventListener("visibilitychange", onVisibilityChange);
  };
}

const getSnapshot = (): number => now;

/**
 * The current time in ms. It changes on each wall-clock minute, so a label that reads it
 * ("5m ago", the local time) stays correct while it is on screen.
 */
export function useNow(): number {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
