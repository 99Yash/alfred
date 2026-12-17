import { z } from "zod";

/**
 * A stored reference to an object (ADR-0062). It resolves only when it names one thing.
 * The adapter boundary checks `provider` against the registry, not this schema.
 */

/** Shared with the context-search key reference. */
export const objectProviderSchema = z
  .string()
  .min(1)
  .max(100)
  .describe("Integration slug that owns the object, for example `github`.");

export const objectIdentitySchema = z.object({
  /** Integration slug, such as `github`. */
  provider: objectProviderSchema,
  /** Provider object kind, such as `pull_request`. */
  kind: z
    .string()
    .min(1)
    .max(100)
    .describe("Provider-declared object kind, for example `pull_request`."),
  externalId: z
    .string()
    .min(1)
    .max(512)
    .describe("External ID in the stored reference. Several projects can share it."),
});

export type ObjectIdentity = z.infer<typeof objectIdentitySchema>;
