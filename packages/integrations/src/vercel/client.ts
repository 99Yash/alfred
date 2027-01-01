import type { Redacted } from "@alfred/contracts";
import { z } from "zod";

import { getActiveBearerCredential } from "../shared/credentials";
import type { ProviderBindOptions } from "../shared/provider";
import { defineProviderClient, type ProviderRequestContext } from "../shared/provider-client";
import { restPassthroughCapability } from "../shared/rest-passthrough";
import type { RetryPolicy } from "../shared/retry";
import { vercelAccessToken } from "./access-token";
import { readVercelTeamId } from "./credential";

/**
 * Vercel REST client (https://vercel.com/docs/rest-api).
 * A team install needs `?teamId=` on every call. Without it Vercel returns an empty
 * list, not an error (see `./credential`).
 */

const VERCEL_API = "https://api.vercel.com";

export interface VercelProject {
  id: string;
  name: string;
  framework: string | null;
  latestDeploymentState: string | null;
  /**
   * `owner/repo`, or `null` when the project is not linked or Vercel sent half the pair.
   * `null` is not "no repo": the verified pull treats it as a wildcard.
   */
  linkedRepo: string | null;
}

/**
 * The commit a deployment built. `githubCommit*` names the built commit and `github*`
 * the linked repo; they differ for a fork or a manual redeploy.
 * `ref` is separate because a deployment can name a repo without a branch.
 */
export interface VercelDeploymentGit {
  org: string;
  repo: string;
  ref: string | null;
}

const projectSchema = z.object({
  id: z.string(),
  name: z.string(),
  framework: z.string().nullish(),
  latestDeployments: z.array(z.object({ readyState: z.string().nullish() })).optional(),
  link: z.object({ org: z.string().nullish(), repo: z.string().nullish() }).nullish().catch(null),
});

/** Vercel documents `/v10/projects` as `{ projects, pagination }` or as a bare array. */
const listProjectsResponseSchema = z.union([
  z.object({ projects: z.array(projectSchema) }).transform((body) => body.projects),
  z.array(projectSchema),
]);

export interface VercelDeployment {
  uid: string;
  name: string;
  url: string | null;
  state: string | null;
  target: string | null;
  /**
   * The environment the deployment itself claims: `target` as sent, or `preview` for
   * Vercel's documented `null`. `null` here means no claim: the body omits `target`,
   * or names a custom environment, whose `target` does not name it.
   */
  environment: string | null;
  createdAt: number | null;
  git: VercelDeploymentGit | null;
}

const listDeploymentsResponseSchema = z.object({
  deployments: z.array(
    z.object({
      uid: z.string(),
      name: z.string(),
      url: z.string().nullish(),
      state: z.string().nullish(),
      readyState: z.string().nullish(),
      target: z.string().nullish(),
      // Read for presence only, so a drifted shape still withholds the `preview` reading.
      customEnvironment: z.unknown().optional(),
      created: z.number().nullish(),
      createdAt: z.number().nullish(),
      meta: z
        .object({
          githubCommitRef: z.string().nullish(),
          githubCommitOrg: z.string().nullish(),
          githubCommitRepo: z.string().nullish(),
          githubOrg: z.string().nullish(),
          githubRepo: z.string().nullish(),
        })
        .nullish()
        .catch(null),
    }),
  ),
});

const redeployResponseSchema = z.object({
  id: z.string().optional(),
  uid: z.string().optional(),
  url: z.string().nullish(),
  readyState: z.string().nullish(),
});

export interface VercelRedeployResult {
  uid: string;
  url: string | null;
  state: string | null;
}

/** Absent `target` is no claim. `null` is Vercel's preview, unless a custom environment owns it. */
function claimedEnvironment(deployment: {
  target?: string | null | undefined;
  customEnvironment?: unknown;
}): string | null {
  if (deployment.customEnvironment !== undefined && deployment.customEnvironment !== null) {
    return null;
  }

  if (deployment.target === undefined) return null;

  return deployment.target ?? "preview";
}

export interface VercelAuthResolver {
  (): Promise<{ token: Redacted<string>; teamId: string | null }>;
}

export interface VercelClientOptions {
  resolveAuth: VercelAuthResolver;
  /** `redeploy` is a POST, so it never retries, whatever this says. */
  retry: RetryPolicy | "none";
}

/** Takes the resolver directly so tests can inject a token. Call sites use {@link vercelClientForUser}. */
export function createVercelClient(options: VercelClientOptions) {
  /** The curated reads and the passthrough share this, so both carry the same authority. */
  const authContext = async (): Promise<ProviderRequestContext> => {
    const { token, teamId } = await options.resolveAuth();

    return {
      headers: { Authorization: `Bearer ${token.unwrap()}`, Accept: "application/json" },
      ...(teamId ? { fixedQuery: { teamId } } : {}),
    };
  };

  const client = defineProviderClient({
    provider: "vercel",
    baseUrl: VERCEL_API,
    resolve: authContext,
    retry: options.retry,
    // The `{error: {code, message}}` body is the only explanation of a team-scope 403.
    bodyPolicy: "summarize",
  });

  const passthrough = restPassthroughCapability({
    slug: "vercel",
    retry: options.retry,
    resolveProfile: async () => ({ baseUrl: VERCEL_API, ...(await authContext()) }),
  });

  return {
    /** Read-only passthrough profile (ADR-0074). The read gate lives in `@alfred/assistant`. */
    passthrough,

    /** `repoUrl` is Vercel's documented filter, such as `https://github.com/owner/repo`. */
    async projects(args?: {
      limit?: number;
      repoUrl?: string | undefined;
      signal?: AbortSignal | undefined;
    }): Promise<VercelProject[]> {
      const json = await client.json(listProjectsResponseSchema, "/v10/projects", {
        label: "/v10/projects",
        query: { limit: args?.limit ?? 20, repoUrl: args?.repoUrl },
        signal: args?.signal,
      });

      return json.map((p) => ({
        id: p.id,
        name: p.name,
        framework: p.framework ?? null,
        latestDeploymentState: p.latestDeployments?.[0]?.readyState ?? null,
        linkedRepo: p.link?.org && p.link.repo ? `${p.link.org}/${p.link.repo}` : null,
      }));
    },

    async deployments(args?: {
      projectId?: string | undefined;
      limit?: number | undefined;
      signal?: AbortSignal | undefined;
    }): Promise<VercelDeployment[]> {
      const json = await client.json(listDeploymentsResponseSchema, "/v7/deployments", {
        label: "/v7/deployments",
        query: { limit: args?.limit ?? 20, projectId: args?.projectId },
        signal: args?.signal,
      });

      return json.deployments.map((d) => {
        const org = d.meta?.githubCommitOrg ?? d.meta?.githubOrg;
        const repo = d.meta?.githubCommitRepo ?? d.meta?.githubRepo;

        return {
          uid: d.uid,
          name: d.name,
          url: d.url ?? null,
          state: d.state ?? d.readyState ?? null,
          target: d.target ?? null,
          environment: claimedEnvironment(d),
          createdAt: d.createdAt ?? d.created ?? null,
          // Half a repo is no repo: it would build an `owner/` target.
          git: org && repo ? { org, repo, ref: d.meta?.githubCommitRef ?? null } : null,
        };
      });
    },

    /**
     * Do not mark this `idempotent`: it is a POST with `forceNew=1`, so a retry after a
     * timeout can ship a second deploy.
     */
    async redeploy(args: {
      deploymentId: string;
      name: string;
      target?: "production" | "preview" | undefined;
    }): Promise<VercelRedeployResult> {
      const json = await client.json(redeployResponseSchema, "/v13/deployments", {
        label: "/v13/deployments",
        method: "POST",
        query: { forceNew: 1 },
        body: {
          deploymentId: args.deploymentId,
          name: args.name,
          ...(args.target ? { target: args.target } : {}),
        },
      });

      // A 2xx with no id is a failure, not a success with no handle.
      const uid = json.uid ?? json.id;

      if (!uid) throw new Error("[vercel] redeploy returned no deployment id");

      return { uid, url: json.url ?? null, state: json.readyState ?? null };
    },
  };
}

export type VercelClient = ReturnType<typeof createVercelClient>;

/** Reads the credential per request, so a reconnect or a new token applies on the next call. */
export function vercelClientForUser(options: ProviderBindOptions): VercelClient {
  const { userId, retry } = options;

  const resolveAuth = async () => {
    const cred = await getActiveBearerCredential(userId, "vercel", options.accountRef);

    return { token: await vercelAccessToken(cred), teamId: readVercelTeamId(cred.metadata) };
  };

  return createVercelClient({ resolveAuth, retry });
}
