import { LoaderCircle, type LucideProps } from "lucide-react";
import { observeVisibleAnimation } from "~/lib/visible-animation";
import { cn } from "~/lib/utils";

/** The icon sizes (px) that Alfred draws a spinner at. */
export type AppSpinnerSize = 10 | 12 | 13 | 14 | 15 | 16 | 18 | 20 | 22;

interface AppSpinnerProps extends Omit<LucideProps, "size" | "ref"> {
  /** Leave it out inside a control that sizes its icons (`AppButton`, `IconButton`). */
  size?: AppSpinnerSize | undefined;
}

/**
 * The shared loading glyph. It spins only while it is on screen and the tab is visible, and it
 * holds still under reduced motion. It is decorative unless the caller passes an `aria-label`.
 */
export function AppSpinner({ size, className, ...rest }: AppSpinnerProps) {
  return (
    <LoaderCircle
      ref={observeVisibleAnimation}
      // No `size` leaves the size to a parent `LucideProvider`, else lucide's 24px default.
      {...(size === undefined ? {} : { size })}
      className={cn("app-spin", className)}
      {...rest}
    />
  );
}
