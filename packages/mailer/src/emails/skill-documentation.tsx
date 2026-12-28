import { Markdown } from "@react-email/components";
import { render } from "@react-email/render";
import * as React from "react";
import { bodyStyles, EmailShell } from "./_shell";

/** Sent when a skill-doc run proposes a body. Previews the start of it; the caller trims it. */

export interface SkillDocumentationEmailProps {
  /** Falls back to "there". */
  greetingName?: string;
  /** Sources line, for example "Analyzed 12 document chunks across Gmail …". */
  provenance?: string;
  /** Trimmed markdown. */
  preview?: string;
  /** Omit for no CTA. */
  skillUrl?: string;
  logoUrl?: string;
  createdAt?: string;
  timezone?: string;
}

const DEFAULT_PREVIEW = `## When to reach for this

Use this skill when a teammate asks for a status rollup across the active
warden PRs. Pull the open PRs, group by milestone, and summarize what each
unblocks.`;

export const SkillDocumentationEmail = ({
  greetingName = "there",
  provenance = "Analyzed 12 document chunks across Gmail and 3 memory notes to enrich this skill.",
  preview = DEFAULT_PREVIEW,
  skillUrl = "http://localhost:3000/skills/status-rollup",
  logoUrl,
  createdAt = new Date().toISOString(),
  timezone,
}: SkillDocumentationEmailProps): React.ReactElement => {
  return (
    <EmailShell
      previewText={provenance}
      logoUrl={logoUrl}
      createdAt={createdAt}
      timezone={timezone}
      ctaUrl={skillUrl}
      ctaLabel="Review the change"
    >
      <p style={bodyStyles.paragraph}>Hi {greetingName},</p>
      <p style={bodyStyles.paragraph}>{provenance}</p>
      <p style={bodyStyles.paragraph}>The skill does not change until you accept.</p>
      <p style={{ ...bodyStyles.paragraph, margin: "0 0 8px 0" }}>
        <strong style={bodyStyles.strong}>Proposed text:</strong>
      </p>
      {/* The preview is markdown, so render it. */}
      <div
        style={{
          background: "#f8fafc",
          padding: "4px 20px",
          borderRadius: "8px",
          border: "1px solid #e5e7eb",
        }}
      >
        <Markdown
          markdownCustomStyles={{
            h1: { ...bodyStyles.heading, fontSize: "16px", margin: "16px 0 8px 0" },
            h2: { ...bodyStyles.heading, fontSize: "15px", margin: "16px 0 8px 0" },
            h3: { ...bodyStyles.heading, fontSize: "14px", margin: "16px 0 8px 0" },
            p: { ...bodyStyles.paragraph, fontSize: "14px", margin: "0 0 12px 0" },
            bold: bodyStyles.strong,
            ul: {
              ...bodyStyles.paragraph,
              fontSize: "14px",
              margin: "0 0 12px 0",
              paddingLeft: "20px",
            },
            ol: {
              ...bodyStyles.paragraph,
              fontSize: "14px",
              margin: "0 0 12px 0",
              paddingLeft: "20px",
            },
            li: { color: "#374151", margin: "0 0 6px 0" },
            link: bodyStyles.link,
            codeInline: {
              background: "#eef2f7",
              borderRadius: "4px",
              padding: "1px 5px",
              fontSize: "13px",
            },
          }}
        >
          {preview}
        </Markdown>
      </div>
    </EmailShell>
  );
};

SkillDocumentationEmail.PreviewProps = {
  greetingName: "Yash",
  logoUrl: "http://localhost:3000/images/logo/alfred-logo-email.png",
} satisfies SkillDocumentationEmailProps;

export default SkillDocumentationEmail;

/** Render to HTML. */
export const renderSkillDocumentationEmail = (
  props: SkillDocumentationEmailProps,
): Promise<string> => render(<SkillDocumentationEmail {...props} />);
