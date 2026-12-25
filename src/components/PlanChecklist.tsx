// The agent's checklist (update_plan), drawn the same way in the transcript and the Overview panel:
// clean circles, the current step in full ink, done steps muted and struck through. No pulse, no bar.
import type { ReactNode } from "react";
import { Check } from "lucide-react";
import { cn } from "./ui";

export type PlanItem = { content: string; status: "pending" | "in_progress" | "completed" };

const STATUS_TEXT: Record<PlanItem["status"], string> = { completed: "Done", in_progress: "In progress", pending: "To do" };

/**
 * `container="card"`: a surface card for the transcript. `container="bare"` (default): no surface,
 * for a panel section that already has its own label.
 */
export default function PlanChecklist({
  items, container = "bare", title = "Plan", className,
}: { items: PlanItem[]; container?: "bare" | "card"; title?: ReactNode; className?: string }) {
  const done = items.filter((i) => i.status === "completed").length;
  return (
    <div className={cn(container === "card" && "rounded-xl bg-surface px-4 py-3 shadow-sheet", className)}>
      <div className="mb-1.5 flex items-baseline gap-2">
        <span className="flex-1 text-[13px] font-medium text-fg">{title}</span>
        <span className="tabular text-[11px] text-fg-subtle">{done} of {items.length}<span className="sr-only"> done</span></span>
      </div>
      <ol className="space-y-1.5">
        {items.map((it, i) => (
          <li key={i} className="flex items-start gap-2.5 text-[13px] leading-snug">
            <span
              role="img"
              aria-label={STATUS_TEXT[it.status]}
              className={cn(
                "mt-[3px] flex size-3.5 shrink-0 items-center justify-center rounded-full transition-colors duration-200",
                it.status === "completed" ? "bg-fg-muted text-bg"
                  : it.status === "in_progress" ? "shadow-[inset_0_0_0_1.5px_var(--lf-accent)]"
                    : "shadow-[inset_0_0_0_1.5px_var(--lf-border-strong)]",
              )}
            >
              {it.status === "completed" && <Check className="size-2.5" strokeWidth={3} />}
              {it.status === "in_progress" && <span className="size-1.5 rounded-full bg-accent" />}
            </span>
            <span
              className={cn(
                "min-w-0 flex-1",
                it.status === "completed" ? "text-fg-subtle line-through decoration-fg-subtle/50"
                  : it.status === "in_progress" ? "text-fg" : "text-fg-muted",
              )}
            >
              {it.content}
            </span>
          </li>
        ))}
      </ol>
    </div>
  );
}
