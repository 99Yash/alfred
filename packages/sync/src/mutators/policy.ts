import {
  APPROVAL_MODE_SLUGS,
  INTEGRATION_SLUGS,
  mcpServerToolRefSchema,
  POLICY_MODES,
  storedToolNameSchema,
  toolTakesOverride,
  withServerToolOverride,
  withToolOverride,
} from "@alfred/contracts";
import type { WriteTransaction } from "replicache";
import { z } from "zod";
import { SYNC_MODEL } from "../sync-model";
import type { SyncedActionPolicy } from "../schemas";

/**
 * The writes accept the same settings that an approval card names (`approvalSettings`, ADR-0130
 * amendment (c)): a mode only for an integration whose page has the mode control.
 */
export const policySetIntegrationModeArgsSchema = z.object({
  slug: z.enum(APPROVAL_MODE_SLUGS),
  mode: z.enum(POLICY_MODES),
});

export type PolicySetIntegrationModeArgs = z.infer<typeof policySetIntegrationModeArgsSchema>;

export async function policySetIntegrationModeClient(
  tx: WriteTransaction,
  args: PolicySetIntegrationModeArgs,
): Promise<void> {
  const [current] = await SYNC_MODEL.actionpolicy.scan(tx);

  if (!current) return;

  const next: SyncedActionPolicy = {
    ...current,
    integrationRules: {
      ...current.integrationRules,
      [args.slug]: { ...current.integrationRules[args.slug], mode: args.mode },
    },
    rowVersion: current.rowVersion + 1,
  };

  await SYNC_MODEL.actionpolicy.put(tx, next);
}

export const policySetToolModeArgsSchema = z.object({
  // `system.*` never gates, and `mcp.call` stands for every MCP tool, so neither takes an override.
  // A push is input at a boundary, not a stored row. A tab from before the rename can push a queued
  // mutation with an old name, and the server acknowledges each push it reads. So the parse maps the
  // old name, and the mutator writes the path (run-surface.md decision 16).
  toolName: storedToolNameSchema.refine(toolTakesOverride, "Tool has no approval policy"),
  /** `null` clears the override. */
  mode: z.enum(POLICY_MODES).nullable(),
});

export type PolicySetToolModeArgs = z.infer<typeof policySetToolModeArgsSchema>;

/** Set or clear one tool's override ("Always allow this tool"). */
export async function policySetToolModeClient(
  tx: WriteTransaction,
  args: PolicySetToolModeArgs,
): Promise<void> {
  const [current] = await SYNC_MODEL.actionpolicy.scan(tx);

  if (!current) return;

  const next: SyncedActionPolicy = {
    ...current,
    integrationRules: withToolOverride(
      current.integrationRules,
      args.toolName,
      args.mode,
      current.defaultMode,
    ),
    rowVersion: current.rowVersion + 1,
  };

  await SYNC_MODEL.actionpolicy.put(tx, next);
}

/**
 * The rule on one server tool ("Always allow this action" on an MCP server, ADR-0130 amendment
 * (c)). `integration` is the rule that governs the server: its provider, else `mcp`. The server
 * writes the rule only for an owned connection of that integration, and sets it only at the
 * tool's current descriptor.
 */
export const policySetServerToolModeArgsSchema = z.object({
  integration: z.enum(INTEGRATION_SLUGS),
  serverTool: mcpServerToolRefSchema,
  /** `null` clears the rule. */
  mode: z.enum(POLICY_MODES).nullable(),
});

export type PolicySetServerToolModeArgs = z.infer<typeof policySetServerToolModeArgsSchema>;

/** Set or clear the rule on one server tool. */
export async function policySetServerToolModeClient(
  tx: WriteTransaction,
  args: PolicySetServerToolModeArgs,
): Promise<void> {
  const [current] = await SYNC_MODEL.actionpolicy.scan(tx);

  if (!current) return;

  const next: SyncedActionPolicy = {
    ...current,
    integrationRules: withServerToolOverride(
      current.integrationRules,
      args.integration,
      args.serverTool,
      args.mode,
      current.defaultMode,
    ),
    rowVersion: current.rowVersion + 1,
  };

  await SYNC_MODEL.actionpolicy.put(tx, next);
}

export const policySetDefaultModeArgsSchema = z.object({
  mode: z.enum(POLICY_MODES),
});

export type PolicySetDefaultModeArgs = z.infer<typeof policySetDefaultModeArgsSchema>;

/** Set the global approval default (the chat "Auto" toggle). Per-integration rules still win. */
export async function policySetDefaultModeClient(
  tx: WriteTransaction,
  args: PolicySetDefaultModeArgs,
): Promise<void> {
  const [current] = await SYNC_MODEL.actionpolicy.scan(tx);

  if (!current) return;

  const next: SyncedActionPolicy = {
    ...current,
    defaultMode: args.mode,
    rowVersion: current.rowVersion + 1,
  };

  await SYNC_MODEL.actionpolicy.put(tx, next);
}
