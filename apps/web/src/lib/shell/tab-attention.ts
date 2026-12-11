import { useEffect } from "react";

/**
 * The tab shows how many approval cards wait: `(2) Chat · Alfred` in the title, and a count badge
 * on the favicon. Inspired by t3code's `setNotificationBadge` (MIT).
 */
export function useTabAttention(count: number): void {
  useEffect(() => {
    if (count < 1) return;

    return prefixTitle(`(${count}) `);
  }, [count]);

  useEffect(() => {
    if (count < 1) {
      showFavicon(null);

      return;
    }

    let live = true;

    void drawBadgedFavicon(count).then((href) => {
      if (live && href) showFavicon(href);
    });

    return () => {
      live = false;
    };
  }, [count]);

  // Sign-out unmounts the shell: the public pages get the plain icon back.
  useEffect(() => () => showFavicon(null), []);
}

/**
 * Many writers set the title: each route's `head` and the chat routes' own effects. Watch the head,
 * so the prefix rides on each new title. Returns a cleanup that puts the plain title back.
 */
function prefixTitle(prefix: string): () => void {
  let base = document.title;
  let applied = "";

  const apply = () => {
    // Our own write fires the observer again; only a title from another writer is a new base.
    if (document.title === applied) return;
    base = document.title;
    applied = `${prefix}${base}`;
    document.title = applied;
  };

  apply();
  const observer = new MutationObserver(apply);
  observer.observe(document.head, { childList: true, subtree: true, characterData: true });

  return () => {
    observer.disconnect();

    if (document.title === applied) document.title = base;
  };
}

const LOGO_SRC = "/images/logo/alfred-logo.svg";

const FAVICON_PX = 64;

let logo: Promise<HTMLImageElement | null> | null = null;

function loadLogo(): Promise<HTMLImageElement | null> {
  logo ??= new Promise((resolve) => {
    const image = new Image();
    image.addEventListener("load", () => resolve(image), { once: true });
    image.addEventListener("error", () => resolve(null), { once: true });
    image.src = LOGO_SRC;
  });

  return logo;
}

/** The logo with a count badge in its top-right corner, as a PNG data URL. */
async function drawBadgedFavicon(count: number): Promise<string | null> {
  const image = await loadLogo();
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = FAVICON_PX;
  const context = canvas.getContext("2d");

  if (!context) return null;

  if (image) context.drawImage(image, 0, 0, FAVICON_PX, FAVICON_PX);

  const text = count > 9 ? "9+" : String(count);
  const radius = 21;
  const center = FAVICON_PX - radius;

  // The light-theme `--app-amber-3` fill and `--app-fg-4` ink: the badge must read on a light and
  // a dark tab strip, and canvas cannot read the theme tokens of `.app`.
  context.fillStyle = "#ffc65c";
  context.beginPath();
  context.arc(center, radius, radius, 0, Math.PI * 2);
  context.fill();
  context.fillStyle = "#181925";
  context.font = `700 ${text.length > 1 ? 24 : 30}px system-ui, sans-serif`;
  context.textAlign = "center";
  context.textBaseline = "middle";
  context.fillText(text, center, radius + 2);

  return canvas.toDataURL("image/png");
}

/** The `index.html` icons, held while the badge shows. */
let plainIcons: HTMLLinkElement[] | null = null;

let badgeIcon: HTMLLinkElement | null = null;

/**
 * Show a badged favicon, or the plain icons for `null`. A browser picks among every `rel="icon"`
 * link, so the plain icons leave the head while the badge shows.
 */
function showFavicon(href: string | null): void {
  if (href === null) {
    if (!badgeIcon) return;
    badgeIcon.remove();
    badgeIcon = null;
    document.head.append(...(plainIcons ?? []));
    plainIcons = null;

    return;
  }

  if (!badgeIcon) {
    plainIcons = [...document.head.querySelectorAll<HTMLLinkElement>('link[rel="icon"]')];

    for (const icon of plainIcons) icon.remove();
    badgeIcon = document.createElement("link");
    badgeIcon.rel = "icon";
    badgeIcon.type = "image/png";
    document.head.append(badgeIcon);
  }

  badgeIcon.href = href;
}
