/** Google Contacts tools (People API). Read-only: the grant is `contacts.readonly` + `contacts.other.readonly`. */

import {
  CONTACT_SOURCES,
  contactsGetInput,
  contactsListInput,
  contactsSearchInput,
  type ContactSource,
  type ReadEvidenceRefDraft,
} from "@alfred/contracts";
import { itemEvidence, type DeliveredItem } from "../../item-evidence";
import { AppError, publicAppError, type PublicAppError } from "@alfred/contracts/app-errors";
import type { Integrations } from "@alfred/integrations";
import type { ContactSummary } from "@alfred/integrations/google";
import { logger } from "@alfred/logging";
import { liveTool, type RegisteredTool } from "@alfred/assistant/tool-runtime";
import { connectNudgesFromFix } from "../result-routing";
import { classifyToolFailure, isKnownToolFailure } from "../tool-failure";

type ContactsClient = Integrations["google"]["contacts"];

/** The Contacts read results, named so the Code Mode index reads their types (ADR-0124). */
export interface ContactsSearchResult {
  contacts: ContactSummary[];
  /** Set only when one source failed and the other answered. */
  failures?: Array<{ source: ContactSource } & PublicAppError>;
}

export type ContactsListResult = Awaited<ReturnType<ContactsClient["listContacts"]>>;

export type ContactsGetResult = Awaited<ReturnType<ContactsClient["getContact"]>>;

export const contactsTools: readonly RegisteredTool[] = [
  liveTool({
    integration: "contacts",
    name: "integrations.contacts.search",
    riskTier: "no_risk",
    replay: "safe",
    lifetime: "thread",
    codeModeRead: "ordinary",
    // Its result is text from outside Alfred, so a URL in it is an integrations.web.fetch source (ADR-0130).
    outsideText: true,
    description:
      "Find a person in the user's Google Contacts by name, email, or phone (saved contacts also match on organization). Searches saved contacts and 'Other contacts' (people the user emailed but never saved); each result names its `source`. Use it to resolve a name to an email address before you write to someone.",
    discovery: {
      aliases: ["find contact", "look up contact", "address book", "email address for"],
      tags: ["contacts", "people", "address book"],
      entities: ["contact", "person", "email address", "phone number"],
      verbs: ["search", "find", "look up"],
      relatedTools: ["integrations.contacts.get"],
    },
    inputSchema: contactsSearchInput,
    execute: async (input, ctx): Promise<ContactsSearchResult> => {
      const credentialId = (await ctx.integrations.google.contacts.credential()).id;
      const sources = input.source === "all" ? CONTACT_SOURCES : [input.source];

      const contacts: ContactSummary[] = [];
      const failures: Array<{ source: ContactSource } & PublicAppError> = [];
      const unnamed = publicAppError("account_read_failed", { integration: "contacts" });

      // One source can fail alone (a scope unchecked at consent); keep the other's results.
      const thrown = await Promise.all(
        sources.map(async (source) => {
          try {
            contacts.push(
              ...(await ctx.integrations.google.contacts.searchContacts({
                credentialId,
                query: input.query,
                source,
                pageSize: input.maxResults,
              })),
            );

            return undefined;
          } catch (err) {
            const failure = classifyToolFailure(err, "contacts", unnamed);

            logger.error(
              { err, event: "contacts_source_read_failed", source, userId: ctx.userId },
              failure.message,
            );
            failures.push({ source, ...failure });

            return { err, code: failure.code };
          }
        }),
      );

      if (failures.length === sources.length) {
        // Keep the cause when a source has its own code: a repair first, then another named cause
        // such as a rate limit. The dispatcher maps the same throw to the same code. Source order
        // picks one, so the same failures give the same result.
        const named =
          thrown.find((failure) => isKnownToolFailure(failure?.err)) ??
          thrown.find((failure) => failure !== undefined && failure.code !== unnamed.code);

        if (named !== undefined) throw named.err;

        throw new AppError("integration_unavailable", { integration: "contacts" });
      }

      return { contacts, ...(failures.length > 0 ? { failures } : {}) };
    },
    readEvidence: ({ contacts, failures }) =>
      itemEvidence(
        contacts.map((c) => contactItem(c, "hit")),
        failures
          ? { gaps: failures.map(({ source, message }) => `${source}: ${message}`) }
          : undefined,
      ),
    effects: ({ failures }) => {
      const connectNudges = failures?.flatMap(({ fix }) => connectNudgesFromFix(fix));

      return connectNudges?.length ? { connectNudges } : {};
    },
  }),
  liveTool({
    integration: "contacts",
    name: "integrations.contacts.list",
    riskTier: "no_risk",
    replay: "safe",
    lifetime: "thread",
    codeModeRead: "ordinary",
    // Its result is text from outside Alfred, so a URL in it is an integrations.web.fetch source (ADR-0130).
    outsideText: true,
    description:
      "Page through the user's saved Google Contacts (newest edits first) or their 'Other contacts'. Prefer integrations.contacts.search to find one person.",
    inputSchema: contactsListInput,
    execute: async (input, ctx): Promise<ContactsListResult> => {
      const credentialId = (await ctx.integrations.google.contacts.credential()).id;

      return ctx.integrations.google.contacts.listContacts({
        credentialId,
        source: input.source,
        pageSize: input.pageSize,
        pageToken: input.pageToken,
      });
    },
    readEvidence: (output) =>
      itemEvidence(
        output.contacts.map((c) => contactItem(c, "hit")),
        output.nextPageToken
          ? {
              morePages: true,
              returned: output.contacts.length,
              ...(output.total === undefined ? {} : { total: output.total }),
            }
          : undefined,
      ),
  }),
  liveTool({
    integration: "contacts",
    name: "integrations.contacts.get",
    riskTier: "low",
    replay: "safe",
    lifetime: "thread",
    codeModeRead: "ordinary",
    // Its result is text from outside Alfred, so a URL in it is an integrations.web.fetch source (ADR-0130).
    outsideText: true,
    description:
      "Read one saved contact in full: nicknames, all emails and phones, organization, addresses, birthday, notes, links, relations, and dates. Takes a `people/…` resourceName from integrations.contacts.search or integrations.contacts.list.",
    inputSchema: contactsGetInput,
    execute: async (input, ctx): Promise<ContactsGetResult> => {
      const credentialId = (await ctx.integrations.google.contacts.credential()).id;

      return ctx.integrations.google.contacts.getContact({
        credentialId,
        resourceName: input.resourceName,
      });
    },
    readEvidence: (output) => itemEvidence([contactItem(output, "body")]),
  }),
];

/** A Google contact in the evidence record (ADR-0124). A search or a list gives a summary. */
function contactItem(
  contact: { resourceName: string },
  depth: ReadEvidenceRefDraft["depth"],
): DeliveredItem {
  return {
    ref: {
      kind: "object",
      object: { provider: "google", kind: "contact", externalId: contact.resourceName },
      depth,
    },
    item: contact,
  };
}
