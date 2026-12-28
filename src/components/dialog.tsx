// Dialog kit: the Modal shell, radio cards for small exclusive choices, and the shared "Runs on"
// choice copy (BACKENDS) used by the project dialog, the run dialog and Project settings.
import { useEffect, useRef, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { Cloud, Laptop, X } from "lucide-react";
import type { Backend } from "../lib/api";
import { GOOGLE_ENABLED } from "../lib/features";
import { BACKEND_LABEL } from "../lib/labels";
import { IconButton, cn, FOCUS_RING } from "./ui";
import { Dialog, DialogContent, DialogTitle } from "./ui/dialog";

const MODAL_WIDTH = { md: "sm:max-w-lg", wide: "sm:max-w-[720px]" } as const;

/**
 * Modal shell on the Radix dialog (shadcn): backdrop fade, Escape and an outside press close it, focus is
 * kept inside and restored on close. 16px semibold title, no subtitle. The footer holds right-aligned
 * actions: Cancel (ghost) first, then the one primary. Opening focuses `[data-autofocus]` or the first field.
 * `size`: md 512px (default, forms and confirms) or wide 720px (editors). `width` is an old escape hatch.
 */
export function Modal({
  title, onClose, children, footer, size = "md", width,
}: {
  title: ReactNode; onClose: () => void; children: ReactNode; footer?: ReactNode;
  size?: keyof typeof MODAL_WIDTH;
  /** @deprecated Use `size`. A max-w-* class. */
  width?: string;
}) {
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent
        showCloseButton={false}
        aria-describedby={undefined}
        onOpenAutoFocus={(e) => {
          const el = (e.currentTarget as HTMLElement | null)?.querySelector<HTMLElement>(
            "[data-autofocus], input:not([disabled]), select:not([disabled]), textarea:not([disabled])",
          );
          if (el) { e.preventDefault(); el.focus(); }
        }}
        className={cn(
          "top-[12vh] flex max-h-[calc(88vh-24px)] translate-y-0 flex-col gap-0 overflow-hidden rounded-xl border-0 bg-raised p-0 shadow-pop",
          width ? width.replace(/^max-w-/, "sm:max-w-") : MODAL_WIDTH[size],
        )}
      >
        <div className="flex shrink-0 items-center justify-between gap-3 pb-1 pl-5 pr-3 pt-4">
          <DialogTitle className="min-w-0 truncate text-[16px] font-semibold leading-7 text-fg">{title}</DialogTitle>
          <IconButton label="Close" tip={false} onClick={onClose}><X className="size-4" /></IconButton>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 pb-5 pt-3">{children}</div>
        {footer && <div className="flex shrink-0 items-center justify-end gap-2 px-5 pb-5">{footer}</div>}
      </DialogContent>
    </Dialog>
  );
}

/**
 * Radio group for ChoiceCards with a roving tab stop: Tab reaches the checked card only,
 * arrow keys move focus and the selection together.
 */
export function ChoiceGroup({
  labelledBy, columns, children,
}: { labelledBy: string; columns: 2 | 3; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  // With nothing checked (a choice this build hides), keep the first card reachable.
  useEffect(() => {
    const radios = Array.from(ref.current?.querySelectorAll<HTMLElement>('[role="radio"]') ?? []);
    radios.forEach((r) => { r.tabIndex = r.getAttribute("aria-checked") === "true" ? 0 : -1; });
    if (radios.length && !radios.some((r) => r.tabIndex === 0)) radios[0].tabIndex = 0;
  });
  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const step = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
    if (!step) return;
    const radios = Array.from(ref.current?.querySelectorAll<HTMLElement>('[role="radio"]') ?? []);
    const i = radios.indexOf(document.activeElement as HTMLElement);
    if (i < 0) return;
    e.preventDefault();
    const next = radios[(i + step + radios.length) % radios.length];
    next.focus();
    next.click();
  };
  return (
    <div
      ref={ref}
      role="radiogroup"
      aria-labelledby={labelledBy}
      onKeyDown={onKeyDown}
      className={cn("grid gap-2", columns === 3 ? "grid-cols-3" : "grid-cols-2")}
    >
      {children}
    </div>
  );
}

/** Radio card for a small set of mutually exclusive choices (Runs on, GPU or CPU). Use inside ChoiceGroup. */
export function ChoiceCard({
  checked, onClick, icon: Icon, label, blurb,
}: { checked: boolean; onClick: () => void; icon: typeof Laptop; label: string; blurb: string }) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={checked}
      tabIndex={checked ? 0 : -1}
      onClick={onClick}
      className={cn(
        `flex min-w-0 items-start gap-2.5 rounded-lg px-3 py-2.5 text-left transition-[background-color,box-shadow] duration-150 ${FOCUS_RING} active:scale-[0.99]`,
        checked
          ? "bg-surface shadow-[0_0_0_1.5px_var(--lf-accent)]"
          : "bg-surface shadow-[0_0_0_1px_var(--lf-border-strong)] hover:bg-surface-2",
      )}
    >
      <Icon className={cn("mt-0.5 size-3.5 shrink-0", checked ? "text-accent" : "text-fg-subtle")} aria-hidden />
      <span className="min-w-0">
        <span className="block text-[13px] font-medium leading-5 text-fg">{label}</span>
        <span className="line-clamp-2 block text-xs leading-4 text-fg-muted" title={blurb}>{blurb}</span>
      </span>
    </button>
  );
}

export interface BackendChoice {
  id: Backend;
  /** "This PC", "Kaggle", "Colab". */
  label: string;
  /** Short line for a ChoiceCard. */
  blurb: string;
  /** One sentence for the selected option in Settings (the hint under "Runs on"). */
  hint: string;
  icon: typeof Laptop;
}

/** Where runs go, named and described the same way everywhere. Colab only when Google is enabled in this build. */
const ALL_BACKENDS: BackendChoice[] = [
  {
    id: "local", label: BACKEND_LABEL.local, blurb: "Your Python and GPU", icon: Laptop,
    hint: "Your Python, and your GPU if you have one. The agent may run commands here.",
  },
  {
    id: "kaggle", label: BACKEND_LABEL.kaggle, blurb: "Notebook in your account", icon: Cloud,
    hint: "Private notebooks in your Kaggle account. The agent gets no local shell; every run, check and install happens in a notebook.",
  },
  {
    id: "colab", label: BACKEND_LABEL.colab, blurb: "Through Google Drive", icon: Cloud,
    hint: "Notebooks run through your Google Drive.",
  },
];
export const BACKENDS: BackendChoice[] = ALL_BACKENDS.filter((b) => GOOGLE_ENABLED || b.id !== "colab");
/** Label of the BACKENDS choice, shared by the project and run dialogs and Project settings. */
export const BACKENDS_LABEL = "Runs on";
