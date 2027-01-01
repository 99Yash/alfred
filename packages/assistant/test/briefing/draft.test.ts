import assert from "node:assert/strict";
import { before, describe, test } from "node:test";

import { parseIanaTimezone } from "@alfred/contracts";

import { draftBriefing, type DraftBriefingArgs } from "../../src/briefings/agent/draft";
import { BRIEFING_BODY_MAX_WORDS } from "../../src/briefings/agent/prompt";
import { buildBriefingTools } from "../../src/briefings/agent/tools";
import { asTestDouble } from "../support/test-double";

/**
 * The two passes of a briefing (ADR-0077 amendment 2027-01-01): which draft goes out. The tool bag
 * is the real one, and only the model call is a fake.
 */

const SERVER_ENV_FIXTURES = {
  DATABASE_URL: "postgresql://test:test@localhost:5432/test",
  REDIS_URL: "redis://localhost:6379",
  BETTER_AUTH_SECRET: "test better auth secret with length",
  OAUTH_CREDENTIAL_KEK: "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY",
  BETTER_AUTH_URL: "http://localhost:3001",
  ALFRED_ALLOWED_EMAIL: "test@example.com",
  RESEND_API_KEY: "test-resend",
  RESEND_FROM_EMAIL: "Alfred <noreply@example.com>",
  CLOUDFLARE_AI_GATEWAY_TOKEN: "test-cf-token",
  CLOUDFLARE_ACCOUNT_ID: "test-cf-account",
  CLOUDFLARE_GATEWAY_ID: "test-cf-gateway",
  GOOGLE_OAUTH_CLIENT_ID: "test-google-client",
  GOOGLE_OAUTH_CLIENT_SECRET: "test-google-secret",
  GOOGLE_OAUTH_REDIRECT_URI: "http://localhost:3001/api/auth/callback/google",
  GITHUB_APP_ID: "1",
  GITHUB_APP_SLUG: "test-app",
  GITHUB_APP_CLIENT_ID: "test-github-client",
  GITHUB_APP_CLIENT_SECRET: "test-github-secret",
  GITHUB_APP_PRIVATE_KEY: "test-private-key",
  GITHUB_WEBHOOK_SECRET: "test-webhook-secret",
  GITHUB_APP_REDIRECT_URI: "http://localhost:3001/api/integrations/github/callback",
} satisfies Record<string, string>;

type Generate = DraftBriefingArgs["generate"];

type Pass = Parameters<Generate>[0];

type GenerateResult = Awaited<ReturnType<Generate>>;

/** What the model of one pass does: the body of each `dump_briefing` call, or an outage. */
type PassScript = readonly string[] | "outage";

/** Run both passes, and keep what `dump_briefing` answered to the model. */
async function draft(script: Record<Pass, PassScript>) {
  const bag = buildBriefingTools({
    userId: "test-user",
    sinceIngestedAt: null,
    untilIngestedAt: new Date("2027-01-02T01:30:00Z"),
    timezone: parseIanaTimezone("UTC"),
    loops: [],
    askStandings: [],
    requestEvidence: [],
    readDocuments: async () => [],
  });

  const answers: unknown[] = [];

  const generate: Generate = async (pass) => {
    const bodies = script[pass];

    if (bodies === "outage") throw new Error(`${pass} outage`);
    const execute = bag.tools.dump_briefing?.execute;
    assert.ok(execute);

    for (const body of bodies) {
      answers.push(
        await execute(
          {
            subject: pass,
            bodyText: body,
            bodyMarkdown: body,
            citedDocumentIds: [],
            rationale: null,
            connectionNotices: [],
            asks: [],
            askNotes: [],
            letGo: [],
          },
          { toolCallId: "call", messages: [], context: undefined },
        ),
      );
    }

    return asTestDouble<GenerateResult>({
      steps: bodies.map(() => ({
        toolResults: [{ toolName: "dump_briefing" }],
        response: { modelId: `${pass}-model` },
      })),
      usage: {},
      responseMessages: [],
      finishReason: "stop",
    });
  };

  const result = await draftBriefing({ system: "", seed: [], bag, readTools: {}, generate });

  return { result, answers };
}

describe("draftBriefing", () => {
  before(() => {
    for (const [name, value] of Object.entries(SERVER_ENV_FIXTURES)) process.env[name] ??= value;
  });

  test("the draft of the writer replaces the gather draft", async () => {
    const { result } = await draft({ gather: ["Gathered."], write: ["Written."] });

    assert.equal(result.briefing.bodyMarkdown, "Written.");
    assert.equal(result.modelId, "write-model");
  });

  test("the gather draft goes out when the writer fails or writes nothing", async () => {
    for (const write of ["outage", []] as const) {
      const { result } = await draft({ gather: ["Gathered."], write });

      assert.equal(result.briefing.bodyMarkdown, "Gathered.");
      assert.equal(result.modelId, "gather-model");
    }
  });

  test("a body over the word limit is refused with its count, and it still goes out at the end", async () => {
    const words = BRIEFING_BODY_MAX_WORDS + 1;
    const long = Array.from({ length: words }, () => "word").join(" ");
    const { result, answers } = await draft({ gather: [], write: [long] });

    assert.match(JSON.stringify(answers), new RegExp(`"ok":false.*has ${words} words`));
    assert.equal(result.briefing.bodyMarkdown, long);
  });

  test("no draft from either pass is an error", async () => {
    await assert.rejects(draft({ gather: [], write: [] }), /no dump_briefing call/);
    await assert.rejects(draft({ gather: [], write: "outage" }), /write outage/);
  });
});
