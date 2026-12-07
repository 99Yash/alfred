import { sameOriginPathSchema } from "@alfred/contracts/oauth-return";

export interface LoginSearch {
  redirect?: string | undefined;
}

/** Same-origin paths only. `/login` is refused too, so a login URL never nests in its own `redirect`. */
const redirectSchema = sameOriginPathSchema.refine(
  (value) => !/^\/login\/?$/.test(new URL(value, "https://alfred.invalid").pathname),
);

export function sanitizeRedirect(value: unknown): string | undefined {
  const parsed = redirectSchema.safeParse(value);

  return parsed.success ? parsed.data : undefined;
}
