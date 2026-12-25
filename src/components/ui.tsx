// Shared UI kit. Pages must use these instead of ad-hoc styling so the app looks consistent.
// Every primitive merges `className` last through `cn`, so a caller's class wins over the base one
// (no "!" needed). See internal/DESIGN.md §5 for when to use each one.
import clsx, { type ClassValue } from "clsx";
import { Eye, EyeOff, Loader2, TriangleAlert } from "lucide-react";
import { forwardRef, useEffect, useId, useRef, useState } from "react";
import type {
  ButtonHTMLAttributes, InputHTMLAttributes, KeyboardEvent as ReactKeyboardEvent, ReactNode, SelectHTMLAttributes, TextareaHTMLAttributes,
} from "react";

// ---------- class merging ----------

/**
 * Conflict groups for `cn`. A later class removes an earlier class of the same group (and the groups
 * listed in CONFLICTS) under the same variants. Small on purpose: it covers the utilities callers
 * actually override (size, spacing, radius, colours, type), not all of Tailwind.
 */
const GROUPS: [string, RegExp][] = [
  ["size", /^size-/], ["w", /^w-/], ["h", /^h-/], ["min-w", /^min-w-/], ["max-w", /^max-w-/], ["min-h", /^min-h-/], ["max-h", /^max-h-/],
  ["p", /^p-/], ["px", /^px-/], ["py", /^py-/], ["pt", /^pt-/], ["pr", /^pr-/], ["pb", /^pb-/], ["pl", /^pl-/],
  ["m", /^m-/], ["mx", /^mx-/], ["my", /^my-/], ["mt", /^mt-/], ["mr", /^mr-/], ["mb", /^mb-/], ["ml", /^ml-/],
  ["gap", /^gap-(?!x-|y-)/], ["gap-x", /^gap-x-/], ["gap-y", /^gap-y-/],
  ["rounded", /^rounded(-(none|xs|sm|md|lg|xl|2xl|3xl|full|\[[^\]]+\]))?$/],
  ["text-align", /^text-(left|center|right|justify|start|end)$/],
  ["text-wrap", /^text-(wrap|nowrap|balance|pretty|ellipsis|clip)$/],
  ["text-size", /^text-(xs|sm|base|lg|xl|\dxl|\[[\d.]+(px|rem|em)\])(\/.+)?$/],
  ["text-color", /^text-/],
  ["bg", /^bg-(?!clip-|origin-|repeat|no-repeat|fixed|local|scroll|cover|contain|center|top|bottom|left|right)/],
  ["font-weight", /^font-(thin|extralight|light|normal|medium|semibold|bold|extrabold|black)$/],
  ["font-family", /^font-(sans|serif|mono|display)$/],
  ["leading", /^leading-/], ["opacity", /^opacity-/], ["shadow", /^shadow(-|$)/],
  ["justify", /^justify-(start|end|center|between|around|evenly|stretch|normal)$/],
  ["items", /^items-/], ["self", /^self-/],
  ["display", /^(block|inline-block|inline|flex|inline-flex|grid|inline-grid|hidden|contents|table|table-row|table-cell|flow-root)$/],
  ["position", /^(static|relative|absolute|fixed|sticky)$/],
  ["overflow", /^overflow-(auto|hidden|visible|scroll|clip)$/],
  ["cursor", /^cursor-/], ["origin", /^origin-/], ["z", /^z-/],
  ["transition", /^transition(-|$)/], ["duration", /^duration-/],
];
const CONFLICTS: Record<string, string[]> = {
  size: ["w", "h"], p: ["px", "py", "pt", "pr", "pb", "pl"], px: ["pr", "pl"], py: ["pt", "pb"],
  m: ["mx", "my", "mt", "mr", "mb", "ml"], mx: ["mr", "ml"], my: ["mt", "mb"], gap: ["gap-x", "gap-y"],
};

/** Split "hover:[&_svg]:size-4" into variants and the utility, ignoring ":" inside brackets. */
function splitVariants(cls: string): [string, string] {
  let depth = 0, cut = -1;
  for (let i = 0; i < cls.length; i++) {
    const c = cls[i];
    if (c === "[" || c === "(") depth++;
    else if (c === "]" || c === ")") depth--;
    else if (c === ":" && depth === 0) cut = i;
  }
  return cut < 0 ? ["", cls] : [cls.slice(0, cut + 1), cls.slice(cut + 1)];
}

function groupOf(utility: string): string | null {
  const u = utility.replace(/^-/, "");
  for (const [g, re] of GROUPS) if (re.test(u)) return g;
  return null;
}

/** clsx plus a small conflict-aware merge: later classes win (`cn("h-8 px-3", "h-7")` → "px-3 h-7"). */
export function cn(...inputs: ClassValue[]): string {
  const list = clsx(inputs).split(/\s+/).filter(Boolean);
  const seen = new Set<string>();
  const out: string[] = [];
  for (let i = list.length - 1; i >= 0; i--) {
    const cls = list[i];
    const [variants, rest] = splitVariants(cls);
    const important = rest.startsWith("!") || rest.endsWith("!");
    const utility = rest.replace(/^!|!$/g, "");
    const g = groupOf(utility);
    if (!g) { out.push(cls); continue; }
    const key = `${variants}|${important ? "!" : ""}|`;
    if (seen.has(key + g)) continue;
    seen.add(key + g);
    for (const c of CONFLICTS[g] ?? []) seen.add(key + c);
    out.push(cls);
  }
  return out.reverse().join(" ");
}

/** Keyboard focus ring for every custom clickable (buttons, rows, links). */
export const FOCUS_RING = "focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/45";
/**
 * Secondary row action that stays hidden until its row (a `group`) is hovered or holds focus (DESIGN §5
 * Row actions). Button and IconButton already transition opacity; add `transition-opacity` elsewhere.
 */
export const REVEAL = "opacity-0 focus-visible:opacity-100 group-hover:opacity-100 group-focus-within:opacity-100";
const hasWidth = (c?: string) => /(^|\s)w-/.test(c ?? "");

// ---------- buttons ----------

export type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: "primary" | "secondary" | "ghost" | "danger";
  size?: "sm" | "md";
  /** Danger tone for ghost and secondary buttons (red text, red hover). `variant="danger"` is the tinted red button. */
  tone?: "default" | "danger";
  loading?: boolean;
};

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = "secondary", size = "md", tone = "default", loading, className, children, disabled, ...rest },
  ref,
) {
  const danger = tone === "danger";
  return (
    <button
      ref={ref}
      {...rest}
      disabled={disabled || loading}
      className={cn(
        "inline-flex select-none items-center justify-center gap-1.5 rounded-lg font-medium transition-[background-color,border-color,color,opacity,transform,box-shadow] duration-150 ease-out active:scale-[0.98] disabled:pointer-events-none disabled:opacity-45 whitespace-nowrap [&_svg]:shrink-0",
        FOCUS_RING,
        size === "sm" ? "h-7 px-2.5 text-xs" : "h-8 px-3 text-[13px]",
        variant === "primary" && "lf-primary shadow-sm",
        variant === "secondary" && "bg-surface shadow-[0_0_0_1px_var(--lf-border-strong)]",
        variant === "secondary" && (danger ? "text-danger hover:bg-danger/10" : "text-fg hover:bg-surface-2"),
        variant === "ghost" && (danger ? "text-danger hover:bg-danger/10" : "text-fg-muted hover:bg-surface-2 hover:text-fg"),
        variant === "danger" && "bg-danger/12 text-danger hover:bg-danger/20",
        className,
      )}
    >
      {loading && <Loader2 className="size-3.5 animate-spin" />}
      {children}
    </button>
  );
});

export type IconButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  /** Accessible name and the tooltip text. Required. */
  label: string;
  /** Pressed / open look (a panel toggle that is on, a menu that is open). */
  active?: boolean;
  /** md: 28px hit area for a 16px icon (default). sm: 24px with a 14px icon, for inputs and the sidebar. */
  size?: "sm" | "md";
  /** danger: red on hover (delete, remove). */
  tone?: "default" | "danger";
  /** Keyboard shortcut shown in the tooltip, e.g. ["Ctrl", "K"] or "Esc". */
  shortcut?: string | string[];
  /** Replaces the tooltip content (defaults to `label` + `shortcut`). `false` shows no tooltip. */
  tip?: ReactNode | false;
  tipSide?: "top" | "bottom";
  tipAlign?: "center" | "start" | "end";
};

/** Square icon-only button. The styled tooltip is rendered inside the button, so no wrapper changes layout. */
export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(function IconButton(
  { label, className, children, active, size = "md", tone = "default", shortcut, tip, tipSide = "top", tipAlign = "center", ...rest },
  ref,
) {
  const keys = shortcut == null ? [] : Array.isArray(shortcut) ? shortcut : [shortcut];
  const content = tip === false ? null : tip ?? (keys.length ? <TipWithKeys label={label} keys={keys} /> : label);
  return (
    <button
      ref={ref}
      type="button"
      aria-label={label}
      {...rest}
      data-side={content != null ? tipSide : undefined}
      data-align={content != null ? tipAlign : undefined}
      className={cn(
        content != null && "lf-tip",
        "inline-flex shrink-0 items-center justify-center rounded-lg transition-[background-color,color,opacity,transform] duration-150 active:scale-95 disabled:pointer-events-none disabled:opacity-40",
        FOCUS_RING,
        size === "sm" ? "size-6 rounded-md [&_svg]:size-3.5" : "size-7",
        active ? "bg-surface-2 text-fg"
          : tone === "danger" ? "text-fg-muted hover:bg-danger/10 hover:text-danger"
            : "text-fg-muted hover:bg-surface-2 hover:text-fg",
        className,
      )}
    >
      {children}
      {content != null && <TipBubble>{content}</TipBubble>}
    </button>
  );
});

function TipWithKeys({ label, keys }: { label: ReactNode; keys: string[] }) {
  return (
    <span className="flex items-center gap-1.5">
      {label}
      <span className="flex gap-0.5">{keys.map((k) => <Kbd key={k}>{k}</Kbd>)}</span>
    </span>
  );
}

function TipBubble({ children }: { children: ReactNode }) {
  return (
    <span role="tooltip" className="rounded-lg bg-raised px-2 py-1 text-[11px] font-normal leading-snug text-fg shadow-pop">
      {children}
    </span>
  );
}

/**
 * Hover / keyboard-focus tooltip on a wrapper span. Use it for controls that are not an IconButton
 * (IconButton has its own). The wrapper also hosts the tip over a disabled trigger, which ignores the
 * pointer. `suppress` hides it without remounting the children, e.g. while the trigger's menu is open.
 * `shortcut` appends Kbd keys to the content.
 */
export function Tooltip({
  content, children, side = "top", align = "center", className, suppress, shortcut,
}: {
  content: ReactNode; children: ReactNode; side?: "top" | "bottom"; align?: "center" | "start" | "end";
  className?: string; suppress?: boolean; shortcut?: string | string[];
}) {
  const keys = shortcut == null ? [] : Array.isArray(shortcut) ? shortcut : [shortcut];
  const empty = content == null || content === "";
  return (
    <span className={cn("lf-tip", className)} data-side={side} data-align={align}>
      {children}
      {!suppress && !empty && <TipBubble>{keys.length ? <TipWithKeys label={content} keys={keys} /> : content}</TipBubble>}
    </span>
  );
}

/** Keyboard key. `inverse` sits on a primary (ink) button. */
export function Kbd({ children, className, tone = "default" }: { children: ReactNode; className?: string; tone?: "default" | "inverse" }) {
  return (
    <kbd
      className={cn(
        "inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-md px-1 font-sans text-[11px] font-medium leading-none",
        tone === "inverse" ? "bg-bg/20 text-bg" : "bg-surface-2 text-fg-muted shadow-[inset_0_-1px_0_var(--lf-border-strong)]",
        className,
      )}
    >
      {children}
    </kbd>
  );
}

// ---------- form controls ----------

/** Shared look of Input, Select and Textarea, disabled state included. */
const FIELD_BASE =
  "rounded-lg border border-border-strong bg-surface text-[13px] text-fg placeholder:text-fg-subtle transition-[border-color,box-shadow] duration-150 hover:border-fg-subtle/50 focus:outline-none focus:border-accent/60 focus:ring-3 focus:ring-accent/15 disabled:cursor-not-allowed disabled:bg-surface-2 disabled:text-fg-muted disabled:opacity-60";
/**
 * Read-only look for Input and Textarea. Not on Select: a <select> always matches :read-only, so the
 * variant would grey out every select.
 */
const FIELD_READONLY = "read-only:bg-surface-2 read-only:text-fg-muted read-only:focus:ring-0 read-only:focus:border-border-strong";

export type InputProps = Omit<InputHTMLAttributes<HTMLInputElement>, "size"> & {
  /** md: h-8 (page forms and page search). sm: h-7 (panel and sidebar search). */
  size?: "sm" | "md";
  /** Content inside the left edge, usually a 14px icon (pointer-events off). */
  leading?: ReactNode;
  /** Content inside the right edge, usually an IconButton size="sm" or a Kbd. */
  trailing?: ReactNode;
  /** Classes for the wrapper that exists only when `leading` or `trailing` is set (width, margins). */
  wrapperClassName?: string;
};

/** Text input. `className` styles the input itself; with slots, `wrapperClassName` styles the wrapper. */
export const Input = forwardRef<HTMLInputElement, InputProps>(function Input(
  { className, size = "md", leading, trailing, wrapperClassName, ...rest },
  ref,
) {
  const sm = size === "sm";
  const input = (
    <input
      ref={ref}
      {...rest}
      className={cn(
        FIELD_BASE,
        FIELD_READONLY,
        sm ? "h-7 px-2" : "h-8 px-2.5",
        !hasWidth(className) && "w-full",
        leading != null && (sm ? "pl-7" : "pl-8"),
        trailing != null && (sm ? "pr-7" : "pr-8"),
        className,
      )}
    />
  );
  if (leading == null && trailing == null) return input;
  return (
    <div className={cn("relative inline-flex min-w-0 items-center", !hasWidth(className) && !hasWidth(wrapperClassName) && "w-full", wrapperClassName)}>
      {leading != null && (
        <span aria-hidden className={cn("pointer-events-none absolute top-1/2 flex -translate-y-1/2 items-center text-fg-subtle [&_svg]:size-3.5", sm ? "left-2" : "left-2.5")}>
          {leading}
        </span>
      )}
      {input}
      {trailing != null && <span className="absolute inset-y-0 right-1 flex items-center">{trailing}</span>}
    </div>
  );
});

export const Textarea = forwardRef<HTMLTextAreaElement, TextareaHTMLAttributes<HTMLTextAreaElement>>(function Textarea({ className, ...rest }, ref) {
  return <textarea ref={ref} {...rest} className={cn(FIELD_BASE, FIELD_READONLY, "w-full px-2.5 py-2 leading-relaxed", className)} />;
});

export const Select = forwardRef<HTMLSelectElement, SelectHTMLAttributes<HTMLSelectElement>>(function Select({ className, children, ...rest }, ref) {
  return (
    <select ref={ref} {...rest} className={cn(FIELD_BASE, "h-8 px-2", !hasWidth(className) && "w-full", className)}>
      {children}
    </select>
  );
});

/** Password input with a show / hide toggle inside it. `className` sizes the wrapper. */
export function SecretInput({ className, ...rest }: Omit<InputProps, "type" | "trailing" | "wrapperClassName">) {
  const [shown, setShown] = useState(false);
  return (
    <Input
      {...rest}
      type={shown ? "text" : "password"}
      className="font-mono text-xs"
      wrapperClassName={cn(!hasWidth(className) && "w-full", className)}
      trailing={
        <IconButton size="sm" label={shown ? "Hide value" : "Show value"} aria-pressed={shown} onClick={() => setShown((v) => !v)}>
          {shown ? <EyeOff /> : <Eye />}
        </IconButton>
      }
    />
  );
}

export function Field({ label, hint, children, className }: { label: string; hint?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <label className={cn("block space-y-1.5", className)}>
      <span className="text-xs font-medium text-fg-muted">{label}</span>
      {children}
      {hint && <span className="block text-xs text-fg-subtle">{hint}</span>}
    </label>
  );
}

export function Toggle({ checked, onChange, label, disabled }: { checked: boolean; onChange: (v: boolean) => void; label?: string; disabled?: boolean }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cn("relative h-[18px] w-8 shrink-0 rounded-full transition-colors duration-200 disabled:opacity-45", FOCUS_RING, checked ? "bg-accent" : "bg-surface-3")}
    >
      <span className={cn("absolute left-0.5 top-0.5 size-3.5 rounded-full bg-white shadow-sm transition-transform duration-200 ease-[var(--ease-out)]", checked ? "translate-x-[14px]" : "translate-x-0")} />
    </button>
  );
}

// ---------- choice controls ----------

export type SegmentedItem<T extends string> = { id: T; label: ReactNode; title?: string; disabled?: boolean };

/** Segmented single choice with radio semantics and arrow keys (Theme, Permission, Runs on, list filters). */
export function Segmented<T extends string>({
  value, onChange, items, label, labelledBy, className, size = "md",
}: {
  value: T; onChange: (v: T) => void; items: SegmentedItem<T>[];
  label?: string; labelledBy?: string; className?: string;
  /** md: 28px segments (settings). sm: 24px segments (filters above a list). */
  size?: "sm" | "md";
}) {
  const ref = useRef<HTMLDivElement>(null);
  const move = (dir: 1 | -1) => {
    const enabled = items.filter((it) => !it.disabled);
    if (!enabled.length) return;
    const i = enabled.findIndex((it) => it.id === value);
    const next = enabled[(i + dir + enabled.length) % enabled.length];
    onChange(next.id);
    ref.current?.querySelector<HTMLButtonElement>(`[data-id="${CSS.escape(next.id)}"]`)?.focus();
  };
  const anyOn = items.some((it) => it.id === value && !it.disabled);
  return (
    <div
      ref={ref}
      role="radiogroup"
      aria-label={label}
      aria-labelledby={labelledBy}
      className={cn("inline-flex max-w-full gap-0.5 rounded-lg bg-surface-2 p-0.5", className)}
      onKeyDown={(e) => {
        if (e.key === "ArrowRight" || e.key === "ArrowDown") { e.preventDefault(); move(1); }
        else if (e.key === "ArrowLeft" || e.key === "ArrowUp") { e.preventDefault(); move(-1); }
      }}
    >
      {items.map((it, idx) => {
        const on = it.id === value;
        const firstEnabled = items.findIndex((x) => !x.disabled) === idx;
        return (
          <button
            key={it.id}
            type="button"
            role="radio"
            data-id={it.id}
            aria-checked={on}
            disabled={it.disabled}
            tabIndex={on || (!anyOn && firstEnabled) ? 0 : -1}
            title={it.title}
            onClick={() => onChange(it.id)}
            className={cn(
              "inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-md px-2.5 text-xs font-medium transition-[background-color,color,box-shadow] duration-150 disabled:pointer-events-none disabled:opacity-45",
              FOCUS_RING,
              size === "sm" ? "h-6" : "h-7",
              on ? "bg-surface text-fg shadow-[0_0_0_1px_var(--lf-border),0_1px_2px_rgb(0_0_0/0.12)]" : "text-fg-muted hover:text-fg",
            )}
          >
            {it.label}
          </button>
        );
      })}
    </div>
  );
}

export type UnderlineTabItem<T extends string> = { id: T; label: ReactNode; count?: number | null; disabled?: boolean };

/** Ids that tie an UnderlineTabs tab to its panel. Spread `underlineTabPanelProps(idBase, value)` on the panel. */
export const underlineTabId = (idBase: string, id: string) => `${idBase}-tab-${id}`;
export const underlineTabPanelId = (idBase: string) => `${idBase}-panel`;
export function underlineTabPanelProps(idBase: string, value: string) {
  return { role: "tabpanel" as const, id: underlineTabPanelId(idBase), "aria-labelledby": underlineTabId(idBase, value), tabIndex: -1 };
}

/**
 * Page-level text tabs with a 2px ink underline on the selected one. Roving tab stop; arrow keys,
 * Home and End move the selection. Pass `idBase` to wire aria-controls to a panel.
 */
export function UnderlineTabs<T extends string>({
  value, onChange, items, label, idBase, className,
}: {
  value: T; onChange: (v: T) => void; items: UnderlineTabItem<T>[];
  /** Accessible name of the tab list. */
  label: string; idBase?: string; className?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const enabled = items.filter((it) => !it.disabled);
    if (!enabled.length) return;
    const i = Math.max(0, enabled.findIndex((it) => it.id === value));
    let next: UnderlineTabItem<T> | undefined;
    if (e.key === "ArrowRight") next = enabled[(i + 1) % enabled.length];
    else if (e.key === "ArrowLeft") next = enabled[(i - 1 + enabled.length) % enabled.length];
    else if (e.key === "Home") next = enabled[0];
    else if (e.key === "End") next = enabled[enabled.length - 1];
    if (!next) return;
    e.preventDefault();
    onChange(next.id);
    ref.current?.querySelector<HTMLButtonElement>(`[data-id="${CSS.escape(next.id)}"]`)?.focus();
  };
  return (
    <div ref={ref} role="tablist" aria-label={label} onKeyDown={onKeyDown} className={cn("flex gap-5", className)}>
      {items.map((t) => {
        const on = t.id === value;
        return (
          <button
            key={t.id}
            type="button"
            role="tab"
            data-id={t.id}
            id={idBase ? underlineTabId(idBase, t.id) : undefined}
            aria-controls={idBase ? underlineTabPanelId(idBase) : undefined}
            aria-selected={on}
            disabled={t.disabled}
            tabIndex={on ? 0 : -1}
            onClick={() => onChange(t.id)}
            className={cn(
              "relative inline-flex h-8 items-center gap-1.5 rounded-md text-[13px] font-medium transition-colors duration-150 disabled:pointer-events-none disabled:opacity-45",
              FOCUS_RING,
              on ? "text-fg" : "text-fg-muted hover:text-fg",
            )}
          >
            {t.label}
            {t.count != null && <span className="tabular text-xs font-normal text-fg-subtle">{t.count}</span>}
            <span
              aria-hidden
              className={cn("absolute inset-x-0 -bottom-px h-0.5 rounded-full bg-accent transition-opacity duration-150", on ? "opacity-100" : "opacity-0")}
            />
          </button>
        );
      })}
    </div>
  );
}

// ---------- disclosure ----------

/**
 * Open state for a Collapse. The body mounts on first open (long lists stay cheap) and then stays
 * mounted so closing animates too. Spread `{ open, mounted }` on Collapse.
 */
export function useDisclosure(initial = false) {
  const [open, setOpenState] = useState(initial);
  const [mounted, setMounted] = useState(initial);
  const setOpen = (next: boolean) => {
    if (!next) { setOpenState(false); return; }
    if (mounted) { setOpenState(true); return; }
    setMounted(true);
    // Mount closed first, then open on the next frame so the height animates.
    requestAnimationFrame(() => requestAnimationFrame(() => setOpenState(true)));
  };
  const toggle = () => setOpen(!open);
  return { open, mounted, toggle, setOpen };
}

/**
 * Height-animated disclosure. Closed content is inert (skipped by Tab and screen readers). The
 * -mx-1 / px-1 pb-1 pair gives focus rings room inside the clipping box without moving content.
 * `mounted={false}` renders nothing (see useDisclosure). `className` styles the content box.
 */
export function Collapse({
  open, mounted = true, id, className, children,
}: { open: boolean; mounted?: boolean; id?: string; className?: string; children: ReactNode }) {
  if (!mounted) return null;
  return (
    <div id={id} className="lf-collapse -mx-1" data-open={open} inert={!open}>
      <div>
        <div className="px-1 pb-1">
          {className ? <div className={className}>{children}</div> : children}
        </div>
      </div>
    </div>
  );
}

// ---------- status ----------

export type StatusTone = "good" | "warn" | "bad" | "neutral" | "live";

const DOT_TONE: Record<StatusTone, string> = {
  good: "bg-good", warn: "bg-warn", bad: "bg-danger", neutral: "bg-fg-subtle", live: "bg-accent",
};

/** 6px status dot. `pulse` only for a live item in a list row; headers never pulse. */
export function Dot({ tone, pulse, label, className }: { tone: StatusTone; pulse?: boolean; label?: string; className?: string }) {
  return (
    <span
      role={label ? "img" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      title={label}
      className={cn("inline-block size-1.5 shrink-0 rounded-full", DOT_TONE[tone], pulse && "animate-pulse", className)}
    />
  );
}

/**
 * Status as a dot plus a word ("Running", "Queued 3m", "Failed"), with an optional detail after it.
 * The word is text-xs regular text-fg-muted; only warn, bad and live colour it.
 */
export function Status({
  tone, children, detail, pulse, title, className,
}: { tone: StatusTone; children: ReactNode; detail?: ReactNode; pulse?: boolean; title?: string; className?: string }) {
  return (
    <span className={cn("inline-flex min-w-0 items-center gap-1.5 text-xs", className)} title={title}>
      <Dot tone={tone} pulse={pulse} />
      <span className={cn("shrink-0", tone === "bad" ? "text-danger" : tone === "warn" ? "text-warn" : tone === "live" ? "text-accent" : "text-fg-muted")}>
        {children}
      </span>
      {detail != null && detail !== "" && <span className="min-w-0 truncate text-fg-subtle">{detail}</span>}
    </span>
  );
}

// ---------- confirms ----------

/**
 * Inline confirm for a destructive action: the question (13px medium), an optional one-line
 * consequence, then Cancel (ghost, focused) and the danger verb. Esc cancels. On cancel, focus goes
 * back to whatever `returnFocus` returns (the trigger).
 *
 * `layout="block"` (default) fills its container: question and consequence on the left, buttons on
 * the right. `layout="row"` sizes to its content so it can replace a trigger inside a list row or a
 * footer; the consequence follows the question on the same line.
 */
export function InlineConfirm({
  question, consequence, verb, busy, onConfirm, onCancel, returnFocus, layout = "block", size = "sm", className,
}: {
  question: string; consequence?: ReactNode; verb: string; busy?: boolean;
  onConfirm: () => void; onCancel: () => void;
  returnFocus?: () => HTMLElement | null | undefined;
  layout?: "block" | "row";
  /** Button size: sm (default) in rows and settings, md in a form footer next to md buttons. */
  size?: "sm" | "md";
  className?: string;
}) {
  const id = useId();
  const row = layout === "row";
  const cancel = () => {
    onCancel();
    requestAnimationFrame(() => returnFocus?.()?.focus());
  };
  return (
    <div
      role="group"
      aria-labelledby={`${id}-q`}
      aria-describedby={consequence ? `${id}-c` : undefined}
      onKeyDown={(e) => {
        if (e.key !== "Escape" || busy) return;
        e.preventDefault();
        e.stopPropagation();
        cancel();
      }}
      className={cn(
        "flex min-w-0 animate-lf-fade items-center gap-2",
        row && "inline-flex shrink-0",
        className,
      )}
    >
      {row ? (
        <span className="flex min-w-0 items-baseline gap-2">
          <span id={`${id}-q`} className="whitespace-nowrap text-[13px] font-medium text-fg">{question}</span>
          {consequence && <span id={`${id}-c`} className="truncate text-xs text-fg-subtle">{consequence}</span>}
        </span>
      ) : (
        <div className="min-w-0 flex-1">
          <span id={`${id}-q`} className="block truncate text-[13px] font-medium leading-5 text-fg" title={question}>{question}</span>
          {consequence && <span id={`${id}-c`} className="block text-xs leading-snug text-fg-subtle">{consequence}</span>}
        </div>
      )}
      <Button size={size} variant="ghost" onClick={cancel} disabled={busy} autoFocus className={row ? "hover:bg-surface-3" : undefined}>Cancel</Button>
      <Button size={size} variant="danger" onClick={onConfirm} loading={busy}>{verb}</Button>
    </div>
  );
}

// ---------- times ----------

/** Compact relative time for dense rows: "now", "5m", "2h", "3d", "2w", "4mo", "2y" (floored). */
export function shortAgo(ms?: number | null, now = Date.now()) {
  if (!ms) return "";
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return "now";
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86_400) return `${Math.floor(s / 3600)}h`;
  if (s < 7 * 86_400) return `${Math.floor(s / 86_400)}d`;
  if (s < 35 * 86_400) return `${Math.floor(s / (7 * 86_400))}w`;
  if (s < 365 * 86_400) return `${Math.max(1, Math.floor(s / (30 * 86_400)))}mo`;
  return `${Math.floor(s / (365 * 86_400))}y`;
}

/** Right-aligned relative time column with the absolute time as the title. Pass a ticking `now` (useNow). */
export function RelTime({ ms, now, className }: { ms?: number | null; now?: number; className?: string }) {
  if (!ms) return null;
  const d = new Date(ms);
  return (
    <time dateTime={d.toISOString()} title={d.toLocaleString()} className={cn("tabular min-w-7 shrink-0 text-right text-[11px] text-fg-subtle", className)}>
      {shortAgo(ms, now ?? Date.now())}
    </time>
  );
}

export function formatTime(ms?: number | null) {
  if (!ms) return "";
  const d = new Date(ms);
  const now = Date.now();
  if (now - ms < 86_400_000) return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return d.toLocaleDateString([], { month: "short", day: "numeric" }) + " " + d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

export function formatDuration(start?: number | null, end?: number | null) {
  if (!start) return "";
  const s = Math.max(0, Math.round(((end ?? Date.now()) - start) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

/** Compact elapsed clock: 42s, 3:07, 1:02:09. */
export function formatClock(ms: number) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  if (h) return `${h}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
  if (m) return `${m}:${String(r).padStart(2, "0")}`;
  return `${r}s`;
}

/** Current time, re-rendering every `intervalMs` while `active` (for ticking clocks). */
export function useNow(active = true, intervalMs = 1000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const t = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(t);
  }, [active, intervalMs]);
  return now;
}

/** Relative time for sentences only ("updated 5 min ago"). Columns use shortAgo / RelTime. */
export function timeAgo(ms?: number | null, now = Date.now()): string {
  if (!ms) return "";
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 45) return "just now";
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))} min ago`;
  if (s < 86_400) return `${Math.round(s / 3600)} h ago`;
  if (s < 7 * 86_400) return `${Math.round(s / 86_400)} d ago`;
  return new Date(ms).toLocaleDateString([], { month: "short", day: "numeric" });
}

// ---------- notes, errors, empty states ----------

export function ErrorNote({ error }: { error?: string | null }) {
  if (!error) return null;
  return <div role="alert" className="animate-lf-fade rounded-lg bg-danger/10 px-3 py-2 text-xs leading-relaxed text-danger whitespace-pre-wrap">{error}</div>;
}

/** Inline note on a page or in a panel: a missing provider, a Kaggle limit, a warning before an action. */
export function Notice({
  tone = "neutral", icon, action, children, role, className,
}: {
  tone?: "neutral" | "warn" | "danger"; icon?: ReactNode; action?: ReactNode; children: ReactNode;
  role?: "status" | "alert"; className?: string;
}) {
  return (
    <div
      role={role}
      className={cn(
        "flex animate-lf-fade items-start gap-2 rounded-lg px-3 py-2 text-xs leading-relaxed",
        tone === "warn" ? "bg-warn/10 text-fg" : tone === "danger" ? "bg-danger/10 text-fg" : "bg-surface-2 text-fg-muted",
        className,
      )}
    >
      {icon != null && (
        <span aria-hidden className={cn("mt-[3px] flex shrink-0 [&_svg]:size-3.5", tone === "warn" ? "text-warn" : tone === "danger" ? "text-danger" : "text-fg-subtle")}>
          {icon}
        </span>
      )}
      <div className="min-w-0 flex-1">{children}</div>
      {action != null && <div className="-my-0.5 flex shrink-0 items-center gap-1 self-center">{action}</div>}
    </div>
  );
}

/**
 * The one "no model provider" note (Home, onboarding, a chat). With `onAdd` it carries an
 * "Add provider" button; without it, `hint` says where to add one (the chat's model menu).
 */
export function MissingProviderNotice({
  onAdd, hint = "The agent needs one to answer.", className,
}: { onAdd?: () => void; hint?: ReactNode; className?: string }) {
  return (
    <Notice
      tone="warn"
      role="status"
      className={className}
      icon={<TriangleAlert />}
      action={onAdd ? <Button size="sm" onClick={onAdd}>Add provider</Button> : undefined}
    >
      <span className="font-medium">No model provider yet.</span> <span className="text-fg-muted">{hint}</span>
    </Notice>
  );
}

/**
 * Empty state: one short line of what is here, one line of what to do, at most one action (md size).
 * `align="start"` for an empty section inside a page; centred for an empty page or panel.
 */
export function EmptyState({
  title, children, action, compact, align = "center", className,
}: { title: string; children?: ReactNode; action?: ReactNode; compact?: boolean; align?: "center" | "start"; className?: string }) {
  const start = align === "start";
  return (
    <div
      className={cn(
        "flex animate-lf-rise flex-col",
        start ? "items-start gap-1 text-left" : "items-center justify-center gap-1.5 text-center",
        !start && (compact ? "py-6" : "py-14"),
        className,
      )}
    >
      <div className="text-[13px] font-medium text-fg">{title}</div>
      {children && <div className={cn("text-xs leading-relaxed text-fg-muted", start ? "max-w-[680px]" : "max-w-md")}>{children}</div>}
      {action && <div className={start ? "pt-2" : "mt-2"}>{action}</div>}
    </div>
  );
}

export function Skeleton({ className }: { className?: string }) {
  return <div aria-hidden className={cn("lf-skeleton rounded-md",className ?? "h-3 w-full")} />;
}

// ---------- layout ----------

const PAGE_WIDTH = { 680: "max-w-[680px]", 760: "max-w-[760px]", 960: "max-w-[960px]", 1040: "max-w-[1040px]" } as const;

/**
 * Page title row. Always render it outside the page's scroller so it stays fixed. `width` centres it
 * on the same column as the page body (680 forms, 760 reading, 960 settings with nav, 1040 lists).
 */
export function PageHeader({
  title, subtitle, actions, width, className,
}: { title: ReactNode; subtitle?: ReactNode; actions?: ReactNode; width?: keyof typeof PAGE_WIDTH; className?: string }) {
  const header = (
    <header className={cn("flex items-end justify-between gap-4 px-8 pb-4 pt-7", !width && className)}>
      <div className="min-w-0">
        <h1 className="font-display truncate text-[22px] font-semibold leading-tight text-fg">{title}</h1>
        {subtitle && <p className="mt-1 max-w-3xl text-[13px] leading-snug text-fg-muted">{subtitle}</p>}
      </div>
      {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
    </header>
  );
  if (!width) return header;
  return <div className={cn("mx-auto w-full shrink-0", PAGE_WIDTH[width], className)}>{header}</div>;
}

/**
 * Quiet label above a group of content: 12px medium text-fg-subtle, h-8, actions on the right and an
 * optional one-line description under it. Never a big heading.
 */
export function SectionHeader({
  title, description, actions, icon, as: As = "h2", id, className,
}: {
  title: ReactNode; description?: ReactNode; actions?: ReactNode;
  /** Accepted for old callers; drawn 14px subtle before the label. Prefer none. */
  icon?: ReactNode;
  as?: "h2" | "h3" | "h4"; id?: string; className?: string;
}) {
  return (
    <div className={cn("mb-1 flex min-h-8 items-center justify-between gap-3", className)}>
      <div className="min-w-0">
        {(title != null && title !== false && title !== "") && (
          <As id={id} className="flex items-center gap-1.5 text-xs font-medium text-fg-subtle">
            {icon && <span aria-hidden className="flex [&_svg]:size-3.5">{icon}</span>}
            {title}
          </As>
        )}
        {description && <p className="truncate text-xs text-fg-muted">{description}</p>}
      </div>
      {actions && <div className="flex shrink-0 items-center gap-1">{actions}</div>}
    </div>
  );
}

/**
 * A group of setting rows under a quiet 12px label (a SectionHeader h3), actions on the right and an
 * optional intro under it that may wrap. Every settings section opens with this, never a hand-made
 * header. Groups are separated by whitespace only.
 */
export function SettingGroup({
  title, description, actions, children, className, id,
}: { title?: ReactNode; description?: ReactNode; actions?: ReactNode; children: ReactNode; className?: string; id?: string }) {
  const autoId = useId();
  const hid = id ?? autoId;
  return (
    <section className={cn("min-w-0", className)} aria-labelledby={title ? hid : undefined}>
      {(title || actions) && <SectionHeader as="h3" id={title ? hid : undefined} title={title} actions={actions} className={description ? "mb-0" : undefined} />}
      {description && <p className="mb-1 text-xs leading-relaxed text-fg-muted">{description}</p>}
      {children}
    </section>
  );
}

/**
 * One setting: label (13px medium) and a one-line description on the left, the control on the right.
 * `below` renders full-width content under the row (a wide input, messages, a log).
 */
export function SettingRow({
  label, description, children, below, htmlFor, labelId, className, align = "center",
}: {
  label: ReactNode; description?: ReactNode; children?: ReactNode; below?: ReactNode;
  htmlFor?: string; labelId?: string; className?: string; align?: "center" | "start";
}) {
  const Label = htmlFor ? "label" : "div";
  return (
    <div className={cn("py-2.5", className)}>
      <div className={cn("flex min-h-8 justify-between gap-6", align === "center" ? "items-center" : "items-start")}>
        <div className="min-w-0 flex-1">
          <Label id={labelId} htmlFor={htmlFor} className="block text-[13px] font-medium leading-5 text-fg">{label}</Label>
          {description && <div className="mt-0.5 text-xs leading-snug text-fg-subtle">{description}</div>}
        </div>
        {children && <div className="flex shrink-0 items-center gap-2">{children}</div>}
      </div>
      {below && <div className="mt-2.5 space-y-2">{below}</div>}
    </div>
  );
}

// ---------- data ----------

const TONES = {
  neutral: "bg-surface-2 text-fg-muted",
  good: "bg-good/12 text-good",
  warn: "bg-warn/12 text-warn",
  bad: "bg-danger/12 text-danger",
  info: "bg-accent/12 text-accent",
} as const;

/** Tags only (a model id, "ML Intern"), never states: states use Status. */
export function Badge({ tone = "neutral", children, className }: { tone?: keyof typeof TONES; children: ReactNode; className?: string }) {
  return (
    <span className={cn("inline-flex h-5 items-center gap-1 rounded-md px-1.5 text-[11px] font-medium leading-none", TONES[tone], className)}>
      {children}
    </span>
  );
}

/**
 * Label over a value ("GPU time / 4.2 h"): 12px subtle label, 13px medium tabular value.
 * `dl` renders dt / dd, for use inside a <dl>.
 */
export function Stat({
  label, value, unit, hint, dl, className,
}: { label: ReactNode; value: ReactNode; unit?: string; hint?: string; dl?: boolean; className?: string }) {
  const L = dl ? "dt" : "div";
  const V = dl ? "dd" : "div";
  return (
    <div className={cn("min-w-0", className)} title={hint}>
      <L className="truncate text-xs text-fg-subtle">{label}</L>
      <V className="tabular mt-1 truncate text-[13px] font-medium text-fg">
        {value}{unit && <span className="ml-0.5 text-xs font-normal text-fg-muted">{unit}</span>}
      </V>
    </div>
  );
}

const BAR_TONES = { accent: "bg-accent", good: "bg-good", warn: "bg-warn", bad: "bg-danger", neutral: "bg-fg-subtle" } as const;

/** Horizontal meter. `value` and `max` may be null/NaN: the bar then renders empty and `aria-valuenow` is omitted. */
export function ProgressBar({
  value, max = 100, tone = "accent", className, label,
}: { value?: number | null; max?: number | null; tone?: keyof typeof BAR_TONES; className?: string; label?: string }) {
  const ok = value != null && Number.isFinite(value) && max != null && Number.isFinite(max) && max > 0;
  const pct = ok ? Math.min(100, Math.max(0, (value! / max!) * 100)) : 0;
  return (
    <div
      role="meter"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={ok ? max! : undefined}
      aria-valuenow={ok ? value! : undefined}
      className={cn("h-1.5 w-full overflow-hidden rounded-full bg-surface-3", className)}
    >
      <div className={cn("h-full rounded-full transition-[width] duration-500 ease-out", BAR_TONES[tone])} style={{ width: `${pct}%` }} />
    </div>
  );
}

/** Tiny pure-SVG trend line. Values are clamped to [min, max]; nulls break the line. */
export function Sparkline({
  values, min = 0, max = 100, width = 120, height = 24, className, label,
}: { values: (number | null | undefined)[]; min?: number; max?: number; width?: number; height?: number; className?: string; label?: string }) {
  const n = values.length;
  const span = max - min || 1;
  const pts: string[] = [];
  let seg: string[] = [];
  const flush = () => { if (seg.length) pts.push((seg.length === 1 ? seg.concat(seg) : seg).join(" ")); seg = []; };
  values.forEach((v, i) => {
    if (v == null || !Number.isFinite(v)) return flush();
    const x = n <= 1 ? width : (i / (n - 1)) * width;
    const y = height - 1 - ((Math.min(max, Math.max(min, v)) - min) / span) * (height - 2);
    seg.push(`${x.toFixed(1)},${y.toFixed(1)}`);
  });
  flush();
  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      width="100%"
      height={height}
      preserveAspectRatio="none"
      role="img"
      aria-label={label ?? "trend"}
      className={cn("block overflow-visible", className)}
    >
      <line x1="0" x2={width} y1={height - 0.5} y2={height - 0.5} stroke="currentColor" strokeOpacity="0.15" strokeWidth="1" vectorEffect="non-scaling-stroke" />
      {pts.map((p, i) => (
        <polyline key={i} points={p} fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
      ))}
    </svg>
  );
}

/** Label + value + bar, with an optional sparkline under it. `pct` is 0..100 or null. */
export function Meter({
  label, value, detail, pct, history, tone, sparkClass = "text-accent", className,
}: {
  label: ReactNode; value: ReactNode; detail?: ReactNode; pct: number | null | undefined;
  history?: (number | null | undefined)[]; tone?: keyof typeof BAR_TONES; sparkClass?: string; className?: string;
}) {
  const auto = pct == null || !Number.isFinite(pct) ? "neutral" : pct >= 90 ? "bad" : pct >= 75 ? "warn" : "accent";
  return (
    <div className={cn("space-y-1", className)}>
      <div className="flex items-baseline gap-2 text-xs">
        <span className="text-fg-muted">{label}</span>
        <span className="tabular ml-auto font-medium text-fg">{value}</span>
        {detail && <span className="tabular text-[11px] text-fg-subtle">{detail}</span>}
      </div>
      <ProgressBar value={pct ?? null} tone={tone ?? auto} label={typeof label === "string" ? label : undefined} />
      {history && history.length > 1 && <Sparkline values={history} className={cn("mt-0.5", sparkClass)} height={18} />}
    </div>
  );
}

/** Hours with one decimal ("4.2 h"); minutes under an hour ("25 min"). */
export function formatHours(seconds?: number | null): string {
  if (seconds == null || !Number.isFinite(seconds)) return "–";
  if (seconds < 60) return seconds <= 0 ? "0 min" : "< 1 min";
  if (seconds < 3600) return `${Math.round(seconds / 60)} min`;
  return `${(seconds / 3600).toFixed(1)} h`;
}

/** Megabytes as "812 MB" or "3.4 GB". */
export function formatMb(mb?: number | null): string {
  if (mb == null || !Number.isFinite(mb)) return "–";
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`;
}
