import { Errors } from "@alfred/contracts";
import { Elysia } from "elysia";
import { authMacro } from "../middleware/auth";
import { subscribeUserPokes } from "@alfred/assistant/realtime";
import { sseResponse } from "../realtime/sse";
import { ReplicacheModel } from "./model";
import { handlePull } from "./pull";
import { handlePush } from "./push";

export const replicache = new Elysia({ prefix: "/api/replicache", normalize: "typebox" })
  .use(authMacro)
  .guard({ auth: true }, (app) =>
    app
      .post(
        "/pull",
        async ({ body, user }) => {
          const result = await handlePull(user.id, body);

          if ("forbidden" in result) {
            throw Errors.ForbiddenError("Client group is bound to another user");
          }

          return result;
        },
        { body: ReplicacheModel.pull },
      )
      .post(
        "/push",
        async ({ body, user }) => {
          if (body.mutations.length > ReplicacheModel.MAX_MUTATIONS) {
            throw Errors.PayloadTooLargeError(
              `Push exceeds ${ReplicacheModel.MAX_MUTATIONS} mutations`,
            );
          }

          const result = await handlePush(user.id, body);

          if ("forbidden" in result) {
            throw Errors.ForbiddenError("Client group is bound to another user");
          }

          return result;
        },
        { body: ReplicacheModel.push },
      )
      .get("/events", ({ user, request }) => {
        const userId = user.id;

        return sseResponse({ request, userId }, (conn) => {
          conn.defer(
            subscribeUserPokes(userId, () => {
              conn.frame({ event: "poke", data: "{}" });
            }),
          );
        });
      }),
  );
