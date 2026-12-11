/**
 * Round avatar with an optional initial. With a `tone`, it is a person's tile: pass
 * `personTint(email ?? name)` so one person keeps one color. Without one, it is the gray gradient disc.
 */

import type { HTMLAttributes, Ref } from "react";
import { APP_TINTS, type AppTint } from "~/lib/tints";
import { cn } from "~/lib/utils";

type AvatarSize = "sm" | "md" | "lg";

interface AvatarProps extends HTMLAttributes<HTMLSpanElement> {
  initial?: string | undefined;
  size?: AvatarSize | undefined;
  tone?: AppTint | undefined;
  ref?: Ref<HTMLSpanElement> | undefined;
}

const SIZE = {
  sm: "size-4 text-[8px]",
  md: "size-7 text-[12px]",
  lg: "size-9 text-sm",
} satisfies Record<AvatarSize, string>;

const GRADIENT = cn(
  "text-white",
  "bg-[radial-gradient(circle_at_30%_30%,#a5a5a5,#1e1e1e_70%)]",
  "shadow-[inset_0_0_0_0.5px_rgba(255,255,255,0.12),inset_0_-1px_0_rgba(0,0,0,0.4)]",
);

export function Avatar({ className, initial, size = "md", tone, ref, ...rest }: AvatarProps) {
  return (
    <span
      ref={ref}
      className={cn(
        "inline-grid place-items-center rounded-full font-medium select-none",
        tone ? APP_TINTS[tone] : GRADIENT,
        SIZE[size],
        className,
      )}
      {...rest}
    >
      {initial ? initial.charAt(0).toUpperCase() : null}
    </span>
  );
}
