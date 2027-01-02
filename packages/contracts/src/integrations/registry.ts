/**
 * The integration registry (ADR-0093). Its keys are the slug space: spell a slug
 * here and nowhere else. Other slug tables derive from it (`./projections`, `./slugs`).
 * Do not import `../tools` here: `../tools` reads this record.
 */

import { enumGuard } from "../guards";
import { GOOGLE_SCOPE, type GoogleFeature, type GoogleScope } from "../google-scopes";
import { typedKeys } from "../records";
import type { ScopeRule } from "./connected";

// Hand-written on purpose: each `kind` arm's field set is the contract.

/**
 * The read class of a confirmed read (ADR-0130 decision 1). A secret is a value that gives
 * access: an env var, an API key, a token, a password, a private key, a webhook secret, or a
 * secret-scanning alert. Mail bodies, files, issue bodies, and titles are not secrets.
 * - `secret`: for some valid input, the read can return a secret. It asks under `gated`.
 * - `ordinary`: no valid input returns a secret. Under `gated` it runs with no card.
 */
export const TOOL_READ_CLASSES = ["secret", "ordinary"] as const;

export type ToolReadClass = (typeof TOOL_READ_CLASSES)[number];

interface EntryBase {
  readonly displayName: string;
  /**
   * The full name of each tool of the integration. The name is its path on the run surface
   * (`docs/theory/run-surface.md` decision 16): `alfred.<noun>.<verb>` for Alfred's own tools,
   * `integrations.<slug>.<path>` for a service outside Alfred, and a few old names that a later
   * step removes (decision 17).
   */
  readonly tools: readonly string[];
}

/** Alfred's own tools (`system`) and the MCP projection (`mcp`, ADR-0018). */
export interface InternalIntegrationEntry extends EntryBase {
  readonly kind: "internal";
}

/** A local ingest channel with no provider credential (iMessage). */
export interface ChannelIntegrationEntry extends SourceEntryBase {
  readonly kind: "channel";
}

/**
 * How a source reaches the activity record (ADR-0118 decision 3).
 * - `ingest`: events arrive by push or by poll, and Alfred stores them.
 * - `live`: a Context Search source reads the provider at query time.
 * - `tools_only`: the tools work in chat. The record has no events from this source.
 */
export type SourceRoute = "ingest" | "live" | "tools_only";

/** `tools_only` stands alone. A source can ingest and read live (Calendar: past and future events). */
export type SourceRoutes =
  | readonly ["ingest"]
  | readonly ["live"]
  | readonly ["ingest", "live"]
  | readonly ["tools_only"];

/** True when `routes` holds `route`. */
export function hasSourceRoute(routes: SourceRoutes, route: SourceRoute): boolean {
  return routes.some((held) => held === route);
}

/** An entry for a source of events. Internal entries are not sources, so they have no routes. */
interface SourceEntryBase extends EntryBase {
  /** Set to what is built today, not to the plan. */
  readonly sourceRoutes: SourceRoutes;
}

/** A provider that has a page and a brand but no wired credential store yet. */
export interface PlannedIntegrationEntry extends SourceEntryBase {
  readonly kind: "provider";
  readonly status: "planned";
  /** Web asset key for the icon and accent. */
  readonly brand: string;
  readonly tools: readonly [];
  /** The domain of a key with no URL, when a source of this entry writes one (ADR-0122 3c). */
  readonly domain?: string;
}

/**
 * How a live provider stores its credential and proves "connected".
 * The credential provider is derived, not stored: see `credentialProviderOf`.
 * - `google_oauth`: needs the scopes of `readScopes`, because users can uncheck scopes.
 * - `github_app`: needs an `installation_id` (ADR-0052). Old OAuth rows do not count.
 * - `bearer`: an active row is the proof.
 */
export type CredentialSpec =
  | {
      readonly shape: "google_oauth";
      /** Sent as `?features=` on connect. */
      readonly features: readonly GoogleFeature[];
      /** The connected proof, and the scopes a read of this integration needs. */
      readonly readScopes: ScopeRule<GoogleScope>;
      /** Named grants other than a read. `{}` when a read grant covers every call. */
      readonly grants: Readonly<Record<string, readonly GoogleScope[]>>;
    }
  | { readonly shape: "github_app" }
  | { readonly shape: "bearer"; readonly connect: "oauth" };

/** ADR-0074 read-only passthrough. */
export type PassthroughTransportKind = "rest" | "graphql";

/** `null`: no passthrough tier. */
export type PassthroughSpec = { readonly transport: PassthroughTransportKind } | null;

export interface LiveIntegrationEntry extends SourceEntryBase {
  readonly kind: "provider";
  readonly status: "live";
  readonly brand: string;
  readonly credential: CredentialSpec;
  readonly passthrough: PassthroughSpec;
  /** The model reads this in the connected summary (ADR-0053). */
  readonly summaryBlurb: string;
  /** For favicons and evidence groups. */
  readonly domain: string;
}

export type IntegrationEntry =
  | InternalIntegrationEntry
  | ChannelIntegrationEntry
  | PlannedIntegrationEntry
  | LiveIntegrationEntry;

export const INTEGRATIONS = {
  system: {
    kind: "internal",
    displayName: "Alfred",
    tools: [
      "system.search_tools",
      "system.load_tool",
      "alfred.run.now",
      "alfred.workflows.draft",
      "alfred.workflows.recheck",
      "alfred.workflows.activate",
      "alfred.run.agents.spawn",
      "system.read_user_context",
      "alfred.run.scratch.read",
      "alfred.run.result",
      "alfred.run.scratch.write",
      "alfred.run.scratch.promote",
      "alfred.instructions.save",
      "alfred.instructions.list",
      "alfred.instructions.retire",
      "alfred.instructions.edit",
      "alfred.todos.list",
      "alfred.todos.dismiss",
      "alfred.todos.suggest",
      "integrations.web.search",
      "integrations.web.fetch",
      "integrations.weather.forecast",
      "integrations.weather.warnings",
      "alfred.notes.find",
      "alfred.notes.get",
      "alfred.notes.list",
      "alfred.things.match",
      "alfred.things.kinds",
      "alfred.things.list",
      "alfred.things.get",
      "alfred.outputs.list",
      "alfred.activity.list",
      "alfred.record.find",
      "alfred.record.get",
      "alfred.artifacts.create",
      "alfred.artifacts.append",
      "alfred.artifacts.update",
      "alfred.run.ask",
      "system.code_run",
    ],
  },
  // All MCP connections behind fixed actions (ADR-0018). The remote tool goes in
  // the args. Not `system`, so the policy gate and ADR-0069 high-tier floor apply.
  mcp: {
    kind: "internal",
    displayName: "MCP",
    tools: ["mcp.call", "mcp.list_tools", "mcp.inspect_tool"],
  },
  gmail: {
    kind: "provider",
    status: "live",
    displayName: "Gmail",
    brand: "gmail",
    sourceRoutes: ["ingest"],
    credential: {
      shape: "google_oauth",
      features: ["briefing", "triage", "reply_draft"],
      readScopes: { anyOf: [GOOGLE_SCOPE.gmail.readonly, GOOGLE_SCOPE.gmail.modify] },
      grants: { modify: [GOOGLE_SCOPE.gmail.modify] },
    },
    // The model reads Google through the Google Workspace MCP built-ins (ADR-0126). The credential
    // stays for ingestion, and reply drafting writes its Gmail draft through the client (the
    // owner decision of 2026-11-15: Alfred makes drafts only), so the entry has no passthrough
    // and no REST model tool.
    passthrough: null,
    tools: [],
    summaryBlurb: "the user's email",
    domain: "mail.google.com",
  },
  calendar: {
    kind: "provider",
    status: "live",
    displayName: "Calendar",
    brand: "google_calendar",
    // No ingest and no Context Search source yet. ADR-0118 plans ingest (past) and live (future).
    sourceRoutes: ["tools_only"],
    credential: {
      shape: "google_oauth",
      features: ["calendar"],
      readScopes: { anyOf: [GOOGLE_SCOPE.calendar.readonly, GOOGLE_SCOPE.calendar.events] },
      grants: { write: [GOOGLE_SCOPE.calendar.events] },
    },
    // Only the briefing can repeat its fixed gather read (run-surface.md decision 19).
    // General Calendar queries still go through Google Workspace MCP (ADR-0126).
    passthrough: null,
    tools: ["integrations.calendar.refresh"],
    summaryBlurb: "the user's calendar",
    domain: "calendar.google.com",
  },
  drive: {
    kind: "provider",
    status: "live",
    displayName: "Drive",
    brand: "google_drive",
    // The Drive Context Search source reads files at query time (ADR-0104).
    sourceRoutes: ["live"],
    credential: {
      shape: "google_oauth",
      features: ["drive"],
      readScopes: { anyOf: [GOOGLE_SCOPE.drive.full] },
      grants: {},
    },
    // The model reads Google through the Google Workspace MCP built-ins (ADR-0126). The credential
    // stays for ingestion and the kept REST tools, so the entry has no passthrough.
    passthrough: null,
    tools: [],
    summaryBlurb: "the user's Drive files",
    domain: "drive.google.com",
  },
  docs: {
    kind: "provider",
    status: "live",
    displayName: "Docs",
    brand: "google_docs",
    sourceRoutes: ["tools_only"],
    credential: {
      shape: "google_oauth",
      features: ["docs"],
      readScopes: { anyOf: [GOOGLE_SCOPE.docs.full] },
      grants: {},
    },
    // The model reads Google through the Google Workspace MCP built-ins (ADR-0126). The credential
    // stays for ingestion and the kept REST tools, so the entry has no passthrough.
    passthrough: null,
    tools: [],
    summaryBlurb: "the user's Google Docs",
    domain: "docs.google.com",
  },
  sheets: {
    kind: "provider",
    status: "live",
    displayName: "Sheets",
    brand: "google_sheets",
    sourceRoutes: ["tools_only"],
    credential: {
      shape: "google_oauth",
      features: ["sheets"],
      readScopes: { anyOf: [GOOGLE_SCOPE.sheets.full] },
      grants: {},
    },
    // The model reads Google through the Google Workspace MCP built-ins (ADR-0126). The credential
    // stays for ingestion and the kept REST tools, so the entry has no passthrough.
    passthrough: null,
    tools: ["integrations.sheets.appendValues"],
    summaryBlurb: "the user's spreadsheets",
    domain: "sheets.google.com",
  },
  slides: {
    kind: "provider",
    status: "live",
    displayName: "Slides",
    brand: "google_slides",
    sourceRoutes: ["tools_only"],
    credential: {
      shape: "google_oauth",
      features: ["slides"],
      readScopes: { anyOf: [GOOGLE_SCOPE.slides.full] },
      grants: {},
    },
    // The model reads Google through the Google Workspace MCP built-ins (ADR-0126). The credential
    // stays for ingestion and the kept REST tools, so the entry has no passthrough.
    passthrough: null,
    tools: [],
    summaryBlurb: "the user's presentations",
    domain: "slides.google.com",
  },
  contacts: {
    kind: "provider",
    status: "live",
    displayName: "Contacts",
    brand: "google_contacts",
    sourceRoutes: ["tools_only"],
    credential: {
      shape: "google_oauth",
      features: ["contacts"],
      // Each source has its own scope, and the user can decline one at consent. Either source
      // connects Contacts; a read of one source needs its grant (ADR-0138 amendment 2026-12-07,
      // decision 3). Saved: `people.connections`. Other: `otherContacts`.
      readScopes: { anyOf: [GOOGLE_SCOPE.contacts.readonly, GOOGLE_SCOPE.contacts.other] },
      grants: { saved: [GOOGLE_SCOPE.contacts.readonly], other: [GOOGLE_SCOPE.contacts.other] },
    },
    passthrough: null,
    tools: [
      "integrations.contacts.search",
      "integrations.contacts.list",
      "integrations.contacts.get",
    ],
    summaryBlurb: "the user's saved contacts and the people they email",
    domain: "contacts.google.com",
  },
  slack: {
    kind: "provider",
    status: "planned",
    displayName: "Slack",
    brand: "slack",
    sourceRoutes: ["tools_only"],
    tools: [],
  },
  linear: {
    kind: "provider",
    status: "planned",
    displayName: "Linear",
    brand: "linear",
    sourceRoutes: ["tools_only"],
    tools: [],
  },
  github: {
    kind: "provider",
    status: "live",
    displayName: "GitHub",
    brand: "github",
    sourceRoutes: ["ingest"],
    credential: { shape: "github_app" },
    // The model reads GitHub through the GitHub MCP built-in only (ADR-0125). The App is the
    // MCP login client and the webhook source, so it has no curated tool and no passthrough.
    passthrough: null,
    tools: [],
    summaryBlurb: "the user's GitHub App",
    domain: "github.com",
  },
  vercel: {
    kind: "provider",
    status: "live",
    displayName: "Vercel",
    brand: "vercel",
    // Deployments arrive as a GitHub `repository_dispatch` push (#1167) and a pull (#1193).
    sourceRoutes: ["ingest"],
    credential: { shape: "bearer", connect: "oauth" },
    passthrough: { transport: "rest" },
    tools: [
      "integrations.vercel.listProjects",
      "integrations.vercel.listDeployments",
      "integrations.vercel.redeploy",
      "integrations.vercel.request",
    ],
    summaryBlurb: "the user's Vercel projects and deployments",
    domain: "vercel.com",
  },
  // Sentry, Notion, Railway, Polylane and ClickUp (and Linear) are `planned` here but connect through MCP.
  // The entries exist for the slug and the brand art the MCP catalog uses (ADR-0093).
  sentry: {
    kind: "provider",
    status: "planned",
    displayName: "Sentry",
    brand: "sentry",
    sourceRoutes: ["tools_only"],
    tools: [],
  },
  notion: {
    kind: "provider",
    status: "planned",
    displayName: "Notion",
    brand: "notion",
    sourceRoutes: ["tools_only"],
    tools: [],
  },
  railway: {
    kind: "provider",
    status: "planned",
    displayName: "Railway",
    brand: "railway",
    // Deployments arrive as a pull through the Railway MCP server (#1094).
    sourceRoutes: ["ingest"],
    tools: [],
    domain: "railway.com",
  },
  polylane: {
    kind: "provider",
    status: "planned",
    displayName: "Polylane",
    brand: "polylane",
    sourceRoutes: ["tools_only"],
    tools: [],
  },
  clickup: {
    kind: "provider",
    status: "planned",
    displayName: "ClickUp",
    brand: "clickup",
    sourceRoutes: ["tools_only"],
    tools: [],
  },
  imessage: {
    kind: "channel",
    displayName: "iMessage",
    sourceRoutes: ["tools_only"],
    tools: [],
  },
} as const satisfies Record<string, IntegrationEntry>;

export type IntegrationSlug = keyof typeof INTEGRATIONS;

/** In record order. */
export const INTEGRATION_SLUGS: readonly IntegrationSlug[] = typedKeys(INTEGRATIONS);

export const isIntegrationSlug = enumGuard(INTEGRATION_SLUGS);

export type IntegrationEntryOf<S extends IntegrationSlug> = (typeof INTEGRATIONS)[S];

/** Keeps the per-slug literal type: `integrationEntry("github").credential.shape` is `"github_app"`. */
export function integrationEntry<S extends IntegrationSlug>(slug: S): IntegrationEntryOf<S> {
  return INTEGRATIONS[slug];
}
