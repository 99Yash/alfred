import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { McpAuthorizedOAuth } from "@alfred/assistant/connections/mcp";
import { mcpRecoveryDecisionBodySchema, type McpRecoveryDecision } from "@alfred/contracts";
import { applyServerEnvFixtures } from "./support/server-env";

// Anonymous requests only, so no service is dialed; the URLs only make the env parse.
applyServerEnvFixtures({
  databaseUrl: "postgresql://localhost:5432/alfred_test",
  redisUrl: "redis://localhost:6379",
});

const [
  { Elysia },
  { errorHandler, mcpIntegrationRoutes },
  { McpRawClient },
  { permissiveMcpEndpointAuthorizerForTests },
  { completeMcpOAuthCallback },
] = await Promise.all([
  import("elysia"),
  import("@alfred/http"),
  import("@alfred/assistant/connections/mcp"),
  import("@alfred/assistant/connections/mcp/test-support"),
  import("../src/mcp"),
]);

describe("mcpIntegrationRoutes", () => {
  test("keeps the OAuth callback public and maps an invalid callback through errorHandler", async () => {
    const app = new Elysia({ normalize: "typebox" }).use(errorHandler).use(mcpIntegrationRoutes);

    const response = await app.handle(
      new Request("http://localhost/api/integrations/mcp/callback"),
    );

    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), {
      error: "Missing or invalid OAuth state",
      code: "BAD_REQUEST",
    });
  });

  test("keeps recovery operations behind authentication", async () => {
    const app = new Elysia({ normalize: "typebox" }).use(errorHandler).use(mcpIntegrationRoutes);

    const requests = [
      new Request("http://localhost/api/integrations/mcp/recovery"),
      new Request("http://localhost/api/integrations/mcp/recovery/inv_1/resolve", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ decision: "confirmed_succeeded" }),
      }),
      new Request("http://localhost/api/integrations/mcp/recovery/inv_1/successor", {
        method: "POST",
      }),
    ];

    for (const request of requests) {
      const response = await app.handle(request);
      assert.equal(response.status, 401);
    }
  });

  test("keeps the connection rename and removal behind authentication", async () => {
    const app = new Elysia({ normalize: "typebox" }).use(errorHandler).use(mcpIntegrationRoutes);

    const rename = await app.handle(
      new Request("http://localhost/api/integrations/mcp/connections/conn_1", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ label: "Renamed" }),
      }),
    );

    assert.equal(rename.status, 401);

    const remove = await app.handle(
      new Request("http://localhost/api/integrations/mcp/connections/conn_1", {
        method: "DELETE",
      }),
    );

    assert.equal(remove.status, 401);
  });

  test("keeps the connection catalog reads behind authentication", async () => {
    const app = new Elysia({ normalize: "typebox" }).use(errorHandler).use(mcpIntegrationRoutes);

    const requests = [
      new Request("http://localhost/api/integrations/mcp/connections/conn_1/tools"),
      new Request(
        "http://localhost/api/integrations/mcp/connections/conn_1/tools/inspect?remoteName=create_issue&catalogRevision=rev_1",
      ),
    ];

    for (const request of requests) {
      const response = await app.handle(request);
      assert.equal(response.status, 401);
    }
  });

  test("binds the catalog read to the path connection id", async () => {
    const app = new Elysia({ normalize: "typebox" }).use(errorHandler).use(mcpIntegrationRoutes);

    const toolsRoute = app.routes.find(
      (candidate) =>
        candidate.method === "GET" &&
        candidate.path === "/api/integrations/mcp/connections/:id/tools",
    );

    const inspectRoute = app.routes.find(
      (candidate) =>
        candidate.method === "GET" &&
        candidate.path === "/api/integrations/mcp/connections/:id/tools/inspect",
    );

    assert.ok(toolsRoute);
    assert.ok(inspectRoute);

    const toolsProbe = new Elysia().get("/tools", ({ query }) => query, {
      // oxlint-disable-next-line typescript/no-unsafe-member-access -- Elysia types InternalRoute.hooks as AnyLocalHook, which resolves to `any`; the probe hands the route's own schema back to Elysia untouched.
      query: toolsRoute.hooks.query,
    });

    const toolsAccepted = await toolsProbe.handle(
      new Request("http://localhost/tools?query=issue&detail=summary&cursor=cursor-2&limit=5"),
    );

    assert.equal(toolsAccepted.status, 200);
    assert.deepEqual(await toolsAccepted.json(), {
      query: "issue",
      detail: "summary",
      cursor: "cursor-2",
      limit: 5,
    });

    // Only the path segment names the connection; other query keys are refused before the handler.
    for (const query of ["connectionId=conn_2", "namespace=server_2", "ref=anything"]) {
      const rejected = await toolsProbe.handle(new Request(`http://localhost/tools?${query}`));

      assert.equal(rejected.status, 422, query);
    }

    const inspectProbe = new Elysia().get("/inspect", ({ query }) => query, {
      // oxlint-disable-next-line typescript/no-unsafe-member-access -- Elysia types InternalRoute.hooks as AnyLocalHook, which resolves to `any`; the probe hands the route's own schema back to Elysia untouched.
      query: inspectRoute.hooks.query,
    });

    const inspectAccepted = await inspectProbe.handle(
      new Request("http://localhost/inspect?remoteName=create_issue&catalogRevision=rev_1"),
    );

    assert.equal(inspectAccepted.status, 200);
    assert.deepEqual(await inspectAccepted.json(), {
      remoteName: "create_issue",
      catalogRevision: "rev_1",
    });

    for (const query of [
      "connectionId=conn_2&remoteName=create_issue&catalogRevision=rev_1",
      "kind=mcp&remoteName=create_issue&catalogRevision=rev_1",
      "remoteName=create_issue",
    ]) {
      const rejected = await inspectProbe.handle(new Request(`http://localhost/inspect?${query}`));

      assert.equal(rejected.status, 422, query);
    }
  });

  test("publishes only the optional recovery cursor", async () => {
    const app = new Elysia({ normalize: "typebox" }).use(errorHandler).use(mcpIntegrationRoutes);

    const route = app.routes.find(
      (candidate) =>
        candidate.method === "GET" && candidate.path === "/api/integrations/mcp/recovery",
    );

    assert.ok(route);

    const validationProbe = new Elysia().get("/recovery", ({ query }) => query, {
      // oxlint-disable-next-line typescript/no-unsafe-member-access -- Elysia types InternalRoute.hooks as AnyLocalHook, which resolves to `any`; the probe hands the route's own schema back to Elysia untouched.
      query: route.hooks.query,
    });

    const accepted = await validationProbe.handle(
      new Request("http://localhost/recovery?cursor=cursor-2"),
    );

    assert.equal(accepted.status, 200);
    assert.deepEqual(await accepted.json(), { cursor: "cursor-2" });

    for (const query of ["cursor=", "extra=value"]) {
      const rejected = await validationProbe.handle(
        new Request(`http://localhost/recovery?${query}`),
      );

      assert.equal(rejected.status, 422);
    }
  });

  test("accepts exactly the two closed recovery decisions at the HTTP boundary", async () => {
    const app = new Elysia({ normalize: "typebox" }).use(errorHandler).use(mcpIntegrationRoutes);

    const route = app.routes.find(
      (candidate) =>
        candidate.method === "POST" &&
        candidate.path === "/api/integrations/mcp/recovery/:invocationId/resolve",
    );

    assert.ok(route);

    const decisions: unknown[] = [];

    const validationProbe = new Elysia({ normalize: "typebox" }).post(
      "/resolve",
      ({ body }) => {
        // `route.hooks.body` is untyped here; the contract schema is the reader.
        decisions.push(mcpRecoveryDecisionBodySchema.parse(body).decision);

        return null;
      },
      // oxlint-disable-next-line typescript/no-unsafe-member-access -- Elysia types InternalRoute.hooks as AnyLocalHook, which resolves to `any`; the probe hands the route's own schema back to Elysia untouched.
      { body: route.hooks.body },
    );

    const acceptedDecisions: McpRecoveryDecision[] = [
      "confirmed_succeeded",
      "confirmed_not_applied",
    ];

    for (const decision of acceptedDecisions) {
      const response = await validationProbe.handle(
        new Request("http://localhost/resolve", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ decision }),
        }),
      );

      assert.equal(response.status, 200);
    }

    assert.deepEqual(decisions, acceptedDecisions);

    const extraKey = await validationProbe.handle(
      new Request("http://localhost/resolve", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ decision: "confirmed_succeeded", extra: true }),
      }),
    );

    assert.equal(extraKey.status, 422, "the body is a closed object");
  });

  test("rejects a missing or invalid recovery decision before the mutation runs", async () => {
    const routeApp = new Elysia({ normalize: "typebox" })
      .use(errorHandler)
      .use(mcpIntegrationRoutes);

    const route = routeApp.routes.find(
      (candidate) =>
        candidate.method === "POST" &&
        candidate.path === "/api/integrations/mcp/recovery/:invocationId/resolve",
    );

    assert.ok(route);

    let mutationCalls = 0;

    const validationProbe = new Elysia({ normalize: "typebox" }).post(
      "/resolve",
      () => {
        mutationCalls += 1;

        return null;
      },
      // oxlint-disable-next-line typescript/no-unsafe-member-access -- Elysia types InternalRoute.hooks as AnyLocalHook, which resolves to `any`; the probe hands the route's own schema back to Elysia untouched.
      { body: route.hooks.body },
    );

    const rejectedBodies: unknown[] = [{}, { decision: "retry_automatically" }];

    for (const body of rejectedBodies) {
      const response = await validationProbe.handle(
        new Request("http://localhost/resolve", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      );

      assert.equal(response.status, 422);
    }

    assert.equal(mutationCalls, 0);

    type InvalidDecisionStaysOutsideContract = "retry_automatically" extends McpRecoveryDecision
      ? false
      : true;

    const invalidDecisionStaysOutsideContract: InvalidDecisionStaysOutsideContract = true;
    assert.equal(invalidDecisionStaysOutsideContract, true);
  });

  test("keeps one authorized OAuth capability through a valid callback and reconnect", async () => {
    const events: string[] = [];
    const fallback = permissiveMcpEndpointAuthorizerForTests();
    let providerAuthorization: McpAuthorizedOAuth | null = null;

    const readyClient = new McpRawClient({
      auth: { mode: "none" },
      connectionId: "conn_test",
      endpoint: {
        endpointUrl: "https://mcp.example.test/mcp",
        endpointOrigin: "https://mcp.example.test",
      },
      endpointAuthorizer: fallback,
      protocolFactory: () => {
        throw new Error("the callback must not open a second protocol client");
      },
    });

    const connectionManager = {
      events,
      async openWithNewGrant() {
        this.events.push("ready");

        return readyClient;
      },
    };

    const provider = {
      matchesState: async (state: string) => {
        events.push(`state:${state}`);

        return true;
      },
      discoveryState: async () => {
        events.push("discovery");

        return { authorizationServerUrl: "https://auth.example.test/" };
      },
      finishAuthorization: async (params: URLSearchParams) => {
        events.push("finish");
        assert.equal(params.get("code"), "valid-code");
        assert.ok(providerAuthorization);
      },
    };

    await completeMcpOAuthCallback({
      connection: {
        id: "conn_test",
        userId: "user_test",
        server: {
          endpointUrl: "https://mcp.example.test/mcp",
          endpointOrigin: "https://mcp.example.test",
        },
      },
      state: "valid-state",
      params: new URLSearchParams({ code: "valid-code", state: "valid-state" }),
      dependencies: {
        endpointAuthorizer: {
          authorize: async (connection, network) => {
            events.push("authorize");
            const authorized = await fallback.authorize(connection, network);

            return {
              ...authorized,
              close: async () => {
                events.push("close");
                await authorized.close();
              },
            };
          },
        },
        providerForConnection: (input) => {
          events.push("provider");
          providerAuthorization = input.authorization;

          return provider;
        },
        connectionManager,
      },
    });

    assert.deepEqual(events, [
      "authorize",
      "provider",
      "state:valid-state",
      "discovery",
      "finish",
      "ready",
      "close",
    ]);
  });
});
