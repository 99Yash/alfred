interface ObservedElement {
  element: HTMLElement | SVGElement;
  onScreen: boolean;
}

const observed = new Map<Element, ObservedElement>();

let observer: IntersectionObserver | null = null;

function applyState({ element, onScreen }: ObservedElement): void {
  const running = onScreen && document.visibilityState === "visible";
  element.style.setProperty("--app-animation-state", running ? "running" : "paused");
}

function applyAll(): void {
  for (const entry of observed.values()) applyState(entry);
}

/**
 * Ref callback that runs an element's looping CSS animation only while the element is on screen
 * and the tab is visible. The element's CSS reads `--app-animation-state` as its
 * `animation-play-state` (see `.app-spin` in index.css). One shared observer serves every element.
 */
export function observeVisibleAnimation(
  element: HTMLElement | SVGElement | null,
): (() => void) | undefined {
  if (element === null || typeof IntersectionObserver === "undefined") return undefined;

  if (observer === null) {
    observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        const target = observed.get(entry.target);

        if (!target) continue;

        target.onScreen = entry.isIntersecting;
        applyState(target);
      }
    });
    document.addEventListener("visibilitychange", applyAll);
  }

  observed.set(element, { element, onScreen: false });
  observer.observe(element);

  return () => {
    observed.delete(element);
    observer?.unobserve(element);

    if (observed.size > 0) return;

    observer?.disconnect();
    observer = null;
    document.removeEventListener("visibilitychange", applyAll);
  };
}
