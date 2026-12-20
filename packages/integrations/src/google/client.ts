import type { ProviderBindOptions } from "../shared/provider";
import type { RetryPolicy } from "../shared/retry";
import {
  createEvent,
  deleteEvent,
  getEvent,
  listEvents,
  respondToEvent,
  updateEvent,
  type CreateEventArgs,
  type DeleteEventArgs,
  type EventRefArgs,
  type ListEventsArgs,
  type RespondToEventArgs,
  type UpdateEventArgs,
} from "./calendar";
import {
  getOwnedFreshAccessToken,
  listCredentials,
  type CredentialRow,
  type GoogleRepairAccount,
} from "./credentials";
import { getDocument, type GetDocumentArgs } from "./docs";
import {
  downloadFile,
  exportFile,
  getFile,
  listFiles,
  type DownloadFileArgs,
  type ExportFileArgs,
  type GetFileArgs,
  type ListFilesArgs,
} from "./drive";
import type {
  CreateDraftResult,
  CreateLabelArgs,
  GetMessageArgs,
  GetThreadArgs,
  GmailLabel,
  GmailMessage,
  GmailThread,
  ListMessagesResult,
  ListMessagesArgs,
  ModifyMessageLabelsArgs,
  ModifyThreadLabelsArgs,
  DraftMessageArgs,
} from "./gmail";
import { gmailMailboxFor } from "./mailbox";
import {
  addSheet,
  appendValues,
  batchUpdateSpreadsheet,
  createSpreadsheet,
  getValues,
  updateValues,
  type AppendValuesArgs,
  type BatchUpdateSpreadsheetArgs,
  type CreateSpreadsheetArgs,
  type GetValuesArgs,
  type UpdateValuesArgs,
} from "./sheets";
import {
  addSlide,
  batchUpdatePresentation,
  createPresentation,
  getPresentation,
  type BatchUpdatePresentationArgs,
  type CreatePresentationArgs,
  type GetPresentationArgs,
} from "./slides";
import {
  getContact,
  listContacts,
  searchContacts,
  type GetContactArgs,
  type ListContactsArgs,
  type SearchContactsArgs,
} from "./contacts";
import {
  assertNever,
  googleAuthorityRule,
  unmetScopeRule,
  type ContactSource,
  type GoogleAuthority,
  type GoogleScope,
  type ScopeRule,
} from "@alfred/contracts";

/** The grant that a read of each Contacts source needs. */
const CONTACT_SOURCE_AUTHORITY = {
  saved: "contacts_saved",
  other: "contacts_other",
} as const satisfies Record<ContactSource, GoogleAuthority>;

type WithCredentialId<T extends { accessToken: string }> = Omit<T, "accessToken"> & {
  credentialId: string;
};

export interface GoogleTokenResolver {
  (credentialId: string, authority: GoogleAuthority): Promise<string>;
}

export type GoogleCredential = Pick<CredentialRow, "id" | "accountId" | "accountLabel">;

/**
 * Why no Google row could serve a call, with the row to repair (ADR-0138 amendment 2026-12-07).
 * `connection_required` has no row to name.
 */
export type GoogleSelectionFailure =
  | { reason: "connection_required" }
  | { reason: "reauth_required"; account: GoogleRepairAccount }
  | {
      reason: "scope_required";
      account: GoogleRepairAccount;
      /** One unmet rule for each authority that the row fails (`unmetScopeRule`). */
      unmet: readonly ScopeRule<GoogleScope>[];
    };

export class GoogleCredentialSelectionError extends Error {
  readonly _tag = "GoogleCredentialSelectionError" as const;
  readonly reason: GoogleSelectionFailure["reason"];
  constructor(
    readonly authority: GoogleAuthority,
    readonly failure: GoogleSelectionFailure,
  ) {
    super(`[google.credentials] ${authority}: ${failure.reason}`);
    this.name = "GoogleCredentialSelectionError";
    this.reason = failure.reason;
  }
}

async function credentialsForAuthority(
  userId: string,
  authority: GoogleAuthority,
  accountRef?: string,
): Promise<GoogleCredential[]> {
  const selection = await selectCredentialsForAuthority(userId, [authority], accountRef);

  if (selection.credentials.length === 0) {
    const [failure] = selection.failures;

    if (failure !== undefined) throw failure;

    throw new Error("[google.credentials] no active row");
  }

  return selection.credentials;
}

/** The accounts that can read an authority, and one failure for each account that cannot (ADR-0138). */
export interface GoogleCredentialSelection {
  /** The active rows that hold every authority and pass its scope rules. */
  credentials: GoogleCredential[];
  /**
   * One failure for each candidate account that cannot read, in row order. A healthy account
   * never hides another account's offer (ADR-0138 amendment, consequence).
   */
  failures: GoogleCredentialSelectionError[];
}

/**
 * Selection without the first-failure throw. A pinned account keeps its own throw: its failure
 * has no other account beside it, so {@link credentialsHoldingAll} still decides it.
 */
async function selectCredentialsForAuthority(
  userId: string,
  authorities: readonly [GoogleAuthority, ...GoogleAuthority[]],
  accountRef?: string,
): Promise<GoogleCredentialSelection> {
  if (accountRef !== undefined) {
    return {
      credentials: await credentialsHoldingAll(userId, authorities, accountRef),
      failures: [],
    };
  }

  const candidates = await listCredentials(userId, "google");
  const credentials: GoogleCredential[] = [];
  const failures: GoogleCredentialSelectionError[] = [];

  for (const candidate of candidates) {
    // A row that needs re-consent is a reconnect of that row, not a connect.
    if (candidate.status !== "active") {
      failures.push(
        new GoogleCredentialSelectionError(authorities[0], {
          reason: "reauth_required",
          account: repairAccountOf(candidate),
        }),
      );

      continue;
    }

    const unmet = authorities.flatMap((authority) => {
      const rules = unmetScopeRule(candidate.scopes, googleAuthorityRule(authority));

      return rules === null ? [] : [{ authority, unmet: rules }];
    });

    if (unmet.length > 0) {
      // Name this account and what it lacks, so the repair grants exactly that.
      failures.push(
        new GoogleCredentialSelectionError(unmet[0]?.authority ?? authorities[0], {
          reason: "scope_required",
          account: repairAccountOf(candidate),
          unmet: unmet.map((each) => each.unmet),
        }),
      );

      continue;
    }

    credentials.push({
      id: candidate.id,
      accountId: candidate.accountId,
      accountLabel: candidate.accountLabel,
    });
  }

  // No row at all is not a fact of one account: it is a connect of the provider.
  if (credentials.length === 0 && candidates.length === 0) {
    failures.push(
      new GoogleCredentialSelectionError(authorities[0], { reason: "connection_required" }),
    );
  }

  return { credentials, failures };
}

/** The active rows that hold every authority. One row must hold them all, not the set of rows. */
async function credentialsHoldingAll(
  userId: string,
  authorities: readonly [GoogleAuthority, ...GoogleAuthority[]],
  accountRef?: string,
): Promise<GoogleCredential[]> {
  // A pinned account that is gone is "not connected", not "missing a scope".
  const candidates = (await listCredentials(userId, "google")).filter(
    (credential) => accountRef === undefined || credential.accountId === accountRef,
  );

  const active = candidates.filter((credential) => credential.status === "active");

  if (active.length === 0) {
    // A row that needs re-consent is a reconnect of that row, not a connect.
    const [first] = candidates;

    throw new GoogleCredentialSelectionError(
      authorities[0],
      first === undefined
        ? { reason: "connection_required" }
        : { reason: "reauth_required", account: repairAccountOf(first) },
    );
  }

  const unmetOf = (scopes: Iterable<string>) => {
    const granted = [...scopes];

    return authorities.flatMap((authority) => {
      const unmet = unmetScopeRule(granted, googleAuthorityRule(authority));

      return unmet === null ? [] : [{ authority, unmet }];
    });
  };

  const scoped = active.filter((credential) => unmetOf(credential.scopes).length === 0);

  if (scoped.length === 0) {
    // Name the first account and what it lacks, so the repair grants exactly that.
    const [first] = active;

    if (first === undefined) throw new Error("[google.credentials] no active row");
    const unmet = unmetOf(first.scopes);

    throw new GoogleCredentialSelectionError(unmet[0]?.authority ?? authorities[0], {
      reason: "scope_required",
      account: repairAccountOf(first),
      unmet: unmet.map((each) => each.unmet),
    });
  }

  return scoped.map(({ id, accountId, accountLabel }) => ({ id, accountId, accountLabel }));
}

function repairAccountOf(row: GoogleRepairAccount): GoogleRepairAccount {
  return { accountId: row.accountId, accountLabel: row.accountLabel };
}

/** Methods take a credential id because a user can connect several Google accounts. */
export function createGoogleClient(
  tokenFor: GoogleTokenResolver,
  retry: RetryPolicy | "none" = "none",
) {
  async function withToken<TArgs extends object, TResult>(
    authority: GoogleAuthority,
    credentialId: string,
    args: TArgs,
    call: (
      bound: TArgs & { accessToken: string },
      retry?: RetryPolicy | "none",
    ) => Promise<TResult>,
  ): Promise<TResult> {
    const accessToken = await tokenFor(credentialId, authority);

    return call({ ...args, accessToken }, retry);
  }

  // The same mailbox `gmailMailbox` returns, behind this client's owner-checked resolver.
  const mailbox = (credentialId: string, authority: GoogleAuthority) =>
    gmailMailboxFor(() => tokenFor(credentialId, authority), retry);

  return {
    gmail: {
      listMessages: ({
        credentialId,
        ...args
      }: WithCredentialId<ListMessagesArgs>): Promise<ListMessagesResult> =>
        mailbox(credentialId, "gmail").listMessages(args),
      getMessage: ({
        credentialId,
        ...args
      }: WithCredentialId<GetMessageArgs>): Promise<GmailMessage> =>
        mailbox(credentialId, "gmail").getMessage(args),
      getThread: ({
        credentialId,
        ...args
      }: WithCredentialId<GetThreadArgs>): Promise<GmailThread> =>
        mailbox(credentialId, "gmail").getThread(args),
      listLabels: (credentialId: string): Promise<GmailLabel[]> =>
        mailbox(credentialId, "gmail").listLabels(),
      createLabel: ({
        credentialId,
        ...args
      }: WithCredentialId<CreateLabelArgs>): Promise<GmailLabel> =>
        mailbox(credentialId, "gmail_modify").createLabel(args),
      modifyThreadLabels: ({
        credentialId,
        ...args
      }: WithCredentialId<ModifyThreadLabelsArgs>): Promise<GmailThread> =>
        mailbox(credentialId, "gmail_modify").modifyThreadLabels(args),
      modifyMessageLabels: ({
        credentialId,
        ...args
      }: WithCredentialId<ModifyMessageLabelsArgs>): Promise<GmailMessage> =>
        mailbox(credentialId, "gmail_modify").modifyMessageLabels(args),
      createDraft: ({
        credentialId,
        ...args
      }: WithCredentialId<DraftMessageArgs>): Promise<CreateDraftResult> =>
        mailbox(credentialId, "gmail_modify").createDraft(args),
    },
    calendar: {
      listEvents: ({ credentialId, ...args }: WithCredentialId<ListEventsArgs>) =>
        withToken("calendar", credentialId, args, listEvents),
      createEvent: ({ credentialId, ...args }: WithCredentialId<CreateEventArgs>) =>
        withToken("calendar_write", credentialId, args, createEvent),
      getEvent: ({ credentialId, ...args }: WithCredentialId<EventRefArgs>) =>
        withToken("calendar", credentialId, args, getEvent),
      updateEvent: ({ credentialId, ...args }: WithCredentialId<UpdateEventArgs>) =>
        withToken("calendar_write", credentialId, args, updateEvent),
      deleteEvent: ({ credentialId, ...args }: WithCredentialId<DeleteEventArgs>) =>
        withToken("calendar_write", credentialId, args, deleteEvent),
      respondToEvent: ({ credentialId, ...args }: WithCredentialId<RespondToEventArgs>) =>
        withToken("calendar_write", credentialId, args, respondToEvent),
    },
    docs: {
      getDocument: ({ credentialId, ...args }: WithCredentialId<GetDocumentArgs>) =>
        withToken("docs", credentialId, args, getDocument),
    },
    drive: {
      listFiles: ({ credentialId, ...args }: WithCredentialId<ListFilesArgs>) =>
        withToken("drive", credentialId, args, listFiles),
      getFile: ({ credentialId, ...args }: WithCredentialId<GetFileArgs>) =>
        withToken("drive", credentialId, args, getFile),
      exportFile: ({ credentialId, ...args }: WithCredentialId<ExportFileArgs>) =>
        withToken("drive", credentialId, args, exportFile),
      downloadFile: ({ credentialId, ...args }: WithCredentialId<DownloadFileArgs>) =>
        withToken("drive", credentialId, args, downloadFile),
    },
    sheets: {
      createSpreadsheet: ({ credentialId, ...args }: WithCredentialId<CreateSpreadsheetArgs>) =>
        withToken("sheets", credentialId, args, createSpreadsheet),
      getValues: ({ credentialId, ...args }: WithCredentialId<GetValuesArgs>) =>
        withToken("sheets", credentialId, args, getValues),
      updateValues: ({ credentialId, ...args }: WithCredentialId<UpdateValuesArgs>) =>
        withToken("sheets", credentialId, args, updateValues),
      appendValues: ({ credentialId, ...args }: WithCredentialId<AppendValuesArgs>) =>
        withToken("sheets", credentialId, args, appendValues),
      batchUpdateSpreadsheet: ({
        credentialId,
        ...args
      }: WithCredentialId<BatchUpdateSpreadsheetArgs>) =>
        withToken("sheets", credentialId, args, batchUpdateSpreadsheet),
      addSheet: (args: { credentialId: string; spreadsheetId: string; title: string }) => {
        const { credentialId, ...rest } = args;

        return tokenFor(credentialId, "sheets").then((accessToken) =>
          addSheet({ accessToken, ...rest }),
        );
      },
    },
    slides: {
      createPresentation: ({ credentialId, ...args }: WithCredentialId<CreatePresentationArgs>) =>
        withToken("slides", credentialId, args, createPresentation),
      getPresentation: ({ credentialId, ...args }: WithCredentialId<GetPresentationArgs>) =>
        withToken("slides", credentialId, args, getPresentation),
      batchUpdatePresentation: ({
        credentialId,
        ...args
      }: WithCredentialId<BatchUpdatePresentationArgs>) =>
        withToken("slides", credentialId, args, batchUpdatePresentation),
      addSlide: (args: {
        credentialId: string;
        presentationId: string;
        layout?: string | undefined;
      }) => {
        const { credentialId, ...rest } = args;

        return tokenFor(credentialId, "slides").then((accessToken) =>
          addSlide({ accessToken, ...rest }),
        );
      },
    },
    // Each source reads under its own grant, so a declined source fails alone with its repair.
    contacts: {
      searchContacts: ({ credentialId, ...args }: WithCredentialId<SearchContactsArgs>) =>
        withToken(CONTACT_SOURCE_AUTHORITY[args.source], credentialId, args, searchContacts),
      listContacts: ({ credentialId, ...args }: WithCredentialId<ListContactsArgs>) =>
        withToken(CONTACT_SOURCE_AUTHORITY[args.source], credentialId, args, listContacts),
      // A detail read is a saved contact (`people/c…`).
      getContact: ({ credentialId, ...args }: WithCredentialId<GetContactArgs>) =>
        withToken(CONTACT_SOURCE_AUTHORITY.saved, credentialId, args, getContact),
    },
  };
}

/** Checks ownership of the credential id on every request. */
export function googleClientForUser(options: ProviderBindOptions) {
  const client = createGoogleClient(async (credentialId, authority) => {
    const owned = await getOwnedFreshAccessToken({
      userId: options.userId,
      credentialId,
      rule: googleAuthorityRule(authority),
    });

    // The row can change between selection and this read, so each state keeps its own repair.
    switch (owned.kind) {
      case "token":
        return owned.accessToken;
      case "absent":
        throw new GoogleCredentialSelectionError(authority, { reason: "connection_required" });
      case "needs_reauth":
        throw new GoogleCredentialSelectionError(authority, {
          reason: "reauth_required",
          account: owned.account,
        });
      case "missing_scope":
        throw new GoogleCredentialSelectionError(authority, {
          reason: "scope_required",
          account: owned.account,
          unmet: [owned.unmet],
        });
      default:
        return assertNever(owned, "owned Google access token");
    }
  }, options.retry);

  const first = async (...authorities: [GoogleAuthority, ...GoogleAuthority[]]) => {
    const [credential] = await credentialsHoldingAll(
      options.userId,
      authorities,
      options.accountRef,
    );

    // credentialsHoldingAll throws a selection error before it returns an empty list.
    if (!credential) throw new Error("[google.credentials] selection returned no row");

    return credential;
  };

  return {
    ...client,
    gmail: {
      ...client.gmail,
      readCredential: () => first("gmail"),
      /**
       * An account that can write a Gmail draft: the draft calls need the modify grant
       * (the owner decision of 2026-11-15: Alfred makes drafts only, it never sends mail).
       */
      modifyCredential: () => first("gmail_modify"),
      /** Every account that can change labels. A message picks one by `accountId`. */
      modifyCredentials: () =>
        credentialsForAuthority(options.userId, "gmail_modify", options.accountRef),
    },
    calendar: {
      ...client.calendar,
      readCredentials: () =>
        credentialsForAuthority(options.userId, "calendar", options.accountRef),
      /**
       * Every selectable account, with one failure per account that cannot read (ADR-0138).
       * A gather states each failure, so a healthy account hides no offer.
       */
      readCredentialSelection: () =>
        selectCredentialsForAuthority(options.userId, ["calendar"], options.accountRef),
      writeCredential: () => first("calendar_write"),
      /** Every account that can write events. An event reference picks one by `accountId`. */
      writeCredentials: () =>
        credentialsForAuthority(options.userId, "calendar_write", options.accountRef),
    },
    docs: { ...client.docs, credential: () => first("docs") },
    drive: { ...client.drive, credential: () => first("drive") },
    sheets: { ...client.sheets, credential: () => first("sheets") },
    slides: { ...client.slides, credential: () => first("slides") },
    contacts: { ...client.contacts, credential: () => first("contacts") },
  };
}

export type GoogleClient = ReturnType<typeof googleClientForUser>;
