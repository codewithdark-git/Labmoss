// Dialog kit: the Modal shell, radio cards for small exclusive choices, and the shared "Runs on"
// choice copy (BACKENDS) used by the project dialog, the run dialog and Project settings.
import { createPortal } from "react-dom";
import { useEffect, useId, useRef, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { Cloud, Laptop, X } from "lucide-react";
import type { Backend } from "../lib/api";
import { GOOGLE_ENABLED } from "../lib/features";
import { BACKEND_LABEL } from "../lib/labels";
import { IconButton, cn, FOCUS_RING } from "./ui";

const MODAL_WIDTH = { md: "max-w-lg", wide: "max-w-[720px]" } as const;

/**
 * Accessible modal shell: backdrop (bg-black/40, fade), Escape to close, focus moved inside, Tab kept
 * inside, focus restored on close. 16px semibold title, no subtitle. The footer holds right-aligned
 * actions: Cancel (ghost) first, then the one primary.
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
  const panel = useRef<HTMLDivElement>(null);
  const titleId = useId();
  // Keep the latest onClose so the Escape listener (registered once) never calls a stale closure.
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    const focusables = () =>
      Array.from(panel.current?.querySelectorAll<HTMLElement>(
        'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ) ?? []).filter((el) =>
        (el.offsetParent !== null || el === document.activeElement) && el.tabIndex >= 0 && !el.closest("[inert]"));
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.stopPropagation(); closeRef.current(); return; }
      if (e.key !== "Tab" || !panel.current) return;
      const list = focusables();
      if (!list.length) return;
      const first = list[0], last = list[list.length - 1];
      const inside = panel.current.contains(document.activeElement);
      if (e.shiftKey && (document.activeElement === first || !inside)) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && (document.activeElement === last || !inside)) { e.preventDefault(); first.focus(); }
    };
    window.addEventListener("keydown", onKey);
    // React's autoFocus focuses during commit and writes no attribute, so only pick a field when nothing inside has focus yet.
    if (!panel.current?.contains(document.activeElement)) {
      panel.current?.querySelector<HTMLElement>("[data-autofocus], input:not([disabled]), select:not([disabled]), textarea:not([disabled])")?.focus();
    }
    return () => {
      window.removeEventListener("keydown", onKey);
      if (before && document.contains(before)) before.focus();
    };
  }, []);
  // Drawn on the page itself: inside a page it would lie under the side panel, whatever its z-index.
  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/40 px-6 pb-6 pt-[12vh] animate-lf-fade"
      onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className={cn("flex max-h-[calc(88vh-24px)] w-full animate-lf-pop origin-top flex-col overflow-hidden rounded-xl bg-raised shadow-pop", width ?? MODAL_WIDTH[size])}
      >
        <div className="flex shrink-0 items-center justify-between gap-3 pb-1 pl-5 pr-3 pt-4">
          <h2 id={titleId} className="min-w-0 truncate text-[16px] font-semibold leading-7 text-fg">{title}</h2>
          <IconButton label="Close" tip={false} onClick={onClose}><X className="size-4" /></IconButton>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 pb-5 pt-3">{children}</div>
        {footer && <div className="flex shrink-0 items-center justify-end gap-2 px-5 pb-5">{footer}</div>}
      </div>
    </div>,
    document.body,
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
