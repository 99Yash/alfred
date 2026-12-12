import * as React from "react";
import { bodyStyles, EmailShell } from "./_shell";

/**
 * Sent when a connection breaks (ADR-0100). The in-app banner waits for the user to open Alfred;
 * this does not. A model writes the headline and the body from the connection's facts (ADR-0100
 * amendment 2026-10-28, revised); this template owns the styling, the detail line, and the button
 * when a repair exists. A connection with no repair gets no button (ADR-0100 amendment 2026-12-12).
 */

export interface DeliveryAlertEmailProps {
  /** The model's headline. The sender also uses it as the subject. */
  headline?: string;
  /** The model's body, as plain paragraphs split on a blank line. Empty renders none. */
  body?: string;
  /**
   * A fact that the code shows as it is, below the body: an MCP connection's last error. The model
   * may explain it, but cannot drop it.
   */
  detail?: string | undefined;
  /** The main button: the repair. `null` when no repair exists, so the email has no button. */
  action?: { label: string; url: string } | null;
  logoUrl?: string;
  createdAt?: string;
  timezone?: string | undefined;
}

export const DeliveryAlertEmail = ({
  headline = "GitHub stopped sending me activity",
  body = "The GitHub App installation for your account is no longer active, so new pull requests and reviews stopped reaching me on the 22nd.\n\nOne reconnect fixes it.",
  detail,
  action = { label: "Reconnect GitHub", url: "http://localhost:3000/integrations/github" },
  logoUrl,
  createdAt = new Date().toISOString(),
  timezone,
}: DeliveryAlertEmailProps): React.ReactElement => {
  const paragraphs = body
    .split(/\n\s*\n/)
    .map((paragraph) => paragraph.trim())
    .filter((paragraph) => paragraph.length > 0);

  return (
    <EmailShell
      previewText={headline}
      logoUrl={logoUrl}
      createdAt={createdAt}
      timezone={timezone}
      ctaUrl={action?.url}
      ctaLabel={action?.label}
    >
      <h1 style={bodyStyles.heading}>{headline}</h1>
      {paragraphs.map((paragraph) => (
        <p key={paragraph} style={bodyStyles.paragraph}>
          {paragraph}
        </p>
      ))}
      {detail ? (
        <p style={{ ...bodyStyles.muted, margin: "16px 0 0 0", fontSize: "12px" }}>
          Last error: {detail}
        </p>
      ) : null}
    </EmailShell>
  );
};

DeliveryAlertEmail.PreviewProps = {
  logoUrl: "http://localhost:3000/images/logo/alfred-logo-email.png",
} satisfies DeliveryAlertEmailProps;

export default DeliveryAlertEmail;
