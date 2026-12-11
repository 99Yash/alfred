import type { Components } from "react-markdown";
import { Favicon } from "~/components/favicon";
import { domainOf } from "~/lib/favicon";
import { CitationLink } from "./citation-link";

function isCitation(title: string | undefined): boolean {
  return title === "cite" || title?.startsWith("cite:") === true;
}

/** An http(s) link to another origin. A relative path, an anchor, and `mailto:` are not. */
function isExternal(href: string): boolean {
  if (typeof window === "undefined") return false;

  try {
    const url = new URL(href, window.location.href);

    return (
      (url.protocol === "http:" || url.protocol === "https:") &&
      url.origin !== window.location.origin
    );
  } catch {
    return false;
  }
}

/**
 * `"cite"`-titled links become pills. Other links open in a new tab with no referrer, and an
 * external one shows its site's favicon before the label.
 */
export const MarkdownAnchor: NonNullable<Components["a"]> = ({
  node: _node,
  href,
  title,
  children,
  ...props
}) => {
  if (href && isCitation(title)) {
    return <CitationLink href={href}>{children}</CitationLink>;
  }

  return (
    <a href={href} title={title} target="_blank" rel="noreferrer noopener" {...props}>
      {href && isExternal(href) ? (
        <Favicon
          domain={domainOf(href)}
          size={14}
          className="mr-1 inline-grid rounded-control-xs align-[-2px]"
        />
      ) : null}
      {children}
    </a>
  );
};
