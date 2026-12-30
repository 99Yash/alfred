import type { JsonObject } from "./user-model";

export type AgentTranscriptRole = "system" | "user" | "assistant" | "tool";

/** The persisted message shape. `@alfred/ai` `parseStoredTranscript` gives it a typed `content`. */
export interface AgentTranscriptMessage {
  role: AgentTranscriptRole;
  content: unknown;
  providerOptions?: JsonObject | undefined;
}

/**
 * Marks a runtime note to the model. It is a user-role message because the transcript must end
 * in a user turn and there is no tool call to answer. The user never sees it. The URL check drops
 * each one, because its text comes from the runtime or from a model, not from the user.
 */
export const SYSTEM_NOTE_PREFIX = "[system] ";
