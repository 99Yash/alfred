import {
  TODO_TRANSITIONS,
  todoAttributionSchema,
  transition,
  transitionSources,
  type TodoAttribution,
  type TodoCause,
} from "@alfred/contracts";
import { todos } from "@alfred/db/schemas";
import type {
  TodoClearArgs,
  TodoCompleteArgs,
  TodoCompleteSuggestionArgs,
  TodoCreateArgs,
  TodoDismissArgs,
  TodoEditArgs,
  TodoPromoteArgs,
  TodoReopenArgs,
} from "@alfred/sync";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { DbTransaction } from "@alfred/db";

// ADR-0050. Each transition checks the source status, so a redelivery is a no-op.
// `TODO_TRANSITIONS` states the moves; each write reads its source and target from it.

const COMPLETE = transition(TODO_TRANSITIONS, "open", "done");

const COMPLETE_SUGGESTION = transition(TODO_TRANSITIONS, "suggested", "done");

const REOPEN = transition(TODO_TRANSITIONS, "done", "open");

const PROMOTE = transition(TODO_TRANSITIONS, "suggested", "open");

const DISMISS_FROM = transitionSources(TODO_TRANSITIONS, "dismissed");

const CLEAR = transition(TODO_TRANSITIONS, "done", "cleared");

/** A rail write: the user's own click, so the session is the authority (ADR-0115). */
function byUser(cause: TodoCause): TodoAttribution {
  return todoAttributionSchema.parse({
    actor: "user",
    authority: "user_direct",
    authorityRef: null,
    cause,
  });
}

export async function todoCreate(
  tx: DbTransaction,
  args: TodoCreateArgs,
  userId: string,
): Promise<void> {
  await tx
    .insert(todos)
    .values({
      id: args.id,
      userId,
      name: args.name,
      description: args.description ?? null,
      status: "open",
      createdBy: "user",
      attribution: byUser("created"),
      createdAt: new Date(args.createdAt),
    })
    .onConflictDoNothing();
}

export async function todoComplete(
  tx: DbTransaction,
  args: TodoCompleteArgs,
  userId: string,
): Promise<void> {
  await tx
    .update(todos)
    .set({
      status: COMPLETE.to,
      completedAt: new Date(),
      attribution: byUser("completed"),
      rowVersion: sql`${todos.rowVersion} + 1`,
    })
    .where(and(eq(todos.id, args.id), eq(todos.userId, userId), eq(todos.status, COMPLETE.from)));
}

/** `suggested → done`. Keeps the suggestion's provenance. */
export async function todoCompleteSuggestion(
  tx: DbTransaction,
  args: TodoCompleteSuggestionArgs,
  userId: string,
): Promise<void> {
  await tx
    .update(todos)
    .set({
      status: COMPLETE_SUGGESTION.to,
      completedAt: new Date(),
      attribution: byUser("completed"),
      rowVersion: sql`${todos.rowVersion} + 1`,
    })
    .where(
      and(
        eq(todos.id, args.id),
        eq(todos.userId, userId),
        eq(todos.status, COMPLETE_SUGGESTION.from),
      ),
    );
}

export async function todoReopen(
  tx: DbTransaction,
  args: TodoReopenArgs,
  userId: string,
): Promise<void> {
  await tx
    .update(todos)
    .set({
      status: REOPEN.to,
      completedAt: null,
      attribution: byUser("reopened"),
      rowVersion: sql`${todos.rowVersion} + 1`,
    })
    .where(and(eq(todos.id, args.id), eq(todos.userId, userId), eq(todos.status, REOPEN.from)));
}

export async function todoPromote(
  tx: DbTransaction,
  args: TodoPromoteArgs,
  userId: string,
): Promise<void> {
  await tx
    .update(todos)
    .set({
      status: PROMOTE.to,
      attribution: byUser("promoted"),
      rowVersion: sql`${todos.rowVersion} + 1`,
    })
    .where(and(eq(todos.id, args.id), eq(todos.userId, userId), eq(todos.status, PROMOTE.from)));
}

export async function todoDismiss(
  tx: DbTransaction,
  args: TodoDismissArgs,
  userId: string,
): Promise<void> {
  await tx
    .update(todos)
    .set({
      status: "dismissed",
      attribution: byUser("dismissed"),
      rowVersion: sql`${todos.rowVersion} + 1`,
    })
    .where(
      and(eq(todos.id, args.id), eq(todos.userId, userId), inArray(todos.status, DISMISS_FROM)),
    );
}

/** `done → cleared`. Only from `done`, so it cannot drop a live todo. */
export async function todoClear(
  tx: DbTransaction,
  args: TodoClearArgs,
  userId: string,
): Promise<void> {
  await tx
    .update(todos)
    .set({
      status: CLEAR.to,
      attribution: byUser("cleared"),
      rowVersion: sql`${todos.rowVersion} + 1`,
    })
    .where(and(eq(todos.id, args.id), eq(todos.userId, userId), eq(todos.status, CLEAR.from)));
}

export async function todoEdit(
  tx: DbTransaction,
  args: TodoEditArgs,
  userId: string,
): Promise<void> {
  await tx
    .update(todos)
    .set({
      ...(args.name !== undefined ? { name: args.name } : {}),
      ...(args.description !== undefined ? { description: args.description } : {}),
      // The trigger logs only a change of name; a description edit clears the record unlogged.
      attribution: byUser("edited"),
      rowVersion: sql`${todos.rowVersion} + 1`,
    })
    .where(and(eq(todos.id, args.id), eq(todos.userId, userId)));
}
