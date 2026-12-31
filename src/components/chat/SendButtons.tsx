// The composer's round Send (ink circle), the quieter "send to the working agent" circle and the square
// Stop. Shared by the chat composer and the home composer so both feel the same. While an action runs the
// button keeps its look and shows a spinner inside; it is aria-disabled (still focusable), and the caller's
// handler ignores repeat presses.
import { ArrowUp, Loader2, Square } from "lucide-react";
import type { ButtonHTMLAttributes } from "react";
import { cn, FOCUS_RING } from "../ui";

const BASE = cn(
  "inline-flex size-7 shrink-0 items-center justify-center transition-[background-color,color,opacity,transform] duration-150 ease-out",
  "motion-reduce:transition-none",
  FOCUS_RING,
  "focus-visible:ring-offset-2 focus-visible:ring-offset-raised",
);
const PRESS = "active:scale-95 motion-reduce:active:scale-100";

type Props = Omit<ButtonHTMLAttributes<HTMLButtonElement>, "children"> & {
  /** The action is under way: spinner inside, presses ignored. */
  busy?: boolean;
};

/** Ink circle with an arrow. `disabled` (nothing to send) turns it into a quiet grey circle. */
export function SendButton({ busy, disabled, className, onClick, "aria-label": label = "Send", ...rest }: Props) {
  return (
    <button
      type="button"
      {...rest}
      aria-label={label}
      disabled={disabled}
      aria-disabled={busy || undefined}
      aria-busy={busy || undefined}
      onClick={(e) => { if (!busy) onClick?.(e); else e.preventDefault(); }}
      className={cn(
        BASE, "rounded-full",
        disabled ? "cursor-default bg-surface-3 text-fg-subtle" : cn("bg-fg text-bg hover:bg-fg/85", !busy && PRESS),
        className,
      )}
    >
      {busy ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : <ArrowUp className="size-3.5" aria-hidden />}
    </button>
  );
}

/** Quiet grey circle with an arrow: leaves a message for the agent that is working. */
export function QueueButton({ busy, className, onClick, ...rest }: Props) {
  return (
    <button
      type="button"
      {...rest}
      aria-disabled={busy || undefined}
      aria-busy={busy || undefined}
      onClick={(e) => { if (!busy) onClick?.(e); }}
      className={cn(BASE, "rounded-full bg-surface-3 text-fg hover:bg-surface-2", !busy && PRESS, className)}
    >
      {busy ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : <ArrowUp className="size-3.5" aria-hidden />}
    </button>
  );
}

/** Square Stop. `quiet` while something else (an approval) is the main action. */
export function StopButton({ busy, quiet, className, onClick, ...rest }: Props & { quiet?: boolean }) {
  return (
    <button
      type="button"
      aria-label="Stop"
      {...rest}
      aria-disabled={busy || undefined}
      aria-busy={busy || undefined}
      onClick={(e) => { if (!busy) onClick?.(e); }}
      className={cn(
        BASE, "rounded-md",
        quiet ? "bg-surface-3 text-fg-muted hover:bg-surface-2 hover:text-fg" : "bg-fg text-bg hover:bg-fg/85",
        !busy && PRESS,
        busy && "opacity-70",
        className,
      )}
    >
      {busy ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : <Square className="size-3 fill-current" aria-hidden />}
    </button>
  );
}
