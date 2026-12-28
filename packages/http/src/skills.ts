import { assertNever, Errors } from "@alfred/contracts";
import { Elysia, t } from "elysia";
import { authMacro } from "./middleware/auth";
import { requireOnboarded } from "./middleware/onboarding";
import { createSkill, decideSkillRevision, relearnSkill } from "@alfred/assistant/skills";

/** Create or relearn a skill, and decide a proposed body. The client never writes skills directly; it gets rows by pull. */
export const skillsRoutes = new Elysia({ prefix: "/api/skills", normalize: "typebox" })
  .use(authMacro)
  .use(requireOnboarded)
  .guard({ auth: true, requireOnboarded: true }, (app) =>
    app
      .post(
        "/",
        ({ user, body }) => createSkill({ userId: user.id, name: body.name, prompt: body.prompt }),
        {
          body: t.Object({
            name: t.Optional(t.String({ maxLength: 200 })),
            prompt: t.Optional(t.String({ maxLength: 8_000 })),
          }),
        },
      )
      .post(
        "/:id/relearn",
        async ({ params, body, user }) => {
          const outcome = await relearnSkill({
            userId: user.id,
            skillId: params.id,
            prompt: body.prompt,
          });

          switch (outcome.kind) {
            case "not_found":
              throw Errors.NotFoundError("Skill not found");
            case "in_flight":
              throw Errors.ConflictError("A learn run is already in flight for this skill", {
                concurrencyKey: outcome.concurrencyKey,
              });
            case "started":
              return { runId: outcome.runId };
            default:
              return assertNever(outcome, "skill relearn outcome");
          }
        },
        {
          params: t.Object({ id: t.String() }),
          body: t.Object({
            prompt: t.String({ minLength: 1, maxLength: 8_000 }),
          }),
        },
      )
      .post(
        "/:id/revisions/:revisionId/decision",
        async ({ params, body, user }) => {
          const outcome = await decideSkillRevision({
            userId: user.id,
            skillId: params.id,
            revisionId: params.revisionId,
            decision: body.decision,
          });

          switch (outcome.kind) {
            case "not_found":
              throw Errors.NotFoundError("Skill revision not found");
            case "stale":
              throw Errors.ConflictError("The skill changed after this update was written");
            case "not_pending":
              throw Errors.ConflictError("This update is already closed");
            case "decided":
              return { review: outcome.review };
            default:
              return assertNever(outcome, "skill revision decision outcome");
          }
        },
        {
          params: t.Object({ id: t.String(), revisionId: t.String() }),
          body: t.Object({ decision: t.Union([t.Literal("accept"), t.Literal("reject")]) }),
        },
      ),
  );
