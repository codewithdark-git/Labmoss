// Permission picker for the composer toolbar (Plan / Manual / Auto / YOLO), plus the small Popover
// primitive the composer, model picker and chat header menus share.
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { TriangleAlert, Check, ChevronDown, ClipboardList, Shield, ShieldCheck, Zap } from "lucide-react";
import { api, errText, PERMISSION_INFO, type PermissionMode } from "../lib/api";
import { Button, Tooltip, cn, FOCUS_RING } from "./ui";

// ---------- popover ----------

/**
 * A button that opens a floating panel. Closes on outside click and Escape (Escape is swallowed in
 * the capture phase so the approval bar and composer never see it while a menu is open).
 */
export function Popover({
  open, onOpenChange, trigger, triggerClass, triggerTitle, triggerLabel, disabled,
  side = "top", align = "start", panelClass, children, full, className, triggerSize = "default", triggerRef,
}: {
  open: boolean; onOpenChange: (o: boolean) => void; trigger: ReactNode;
  /** Merged last (cn), so overrides need no "!". */
  triggerClass?: string;
  triggerTitle?: string; triggerLabel?: string; disabled?: boolean;
  side?: "top" | "bottom"; align?: "start" | "end"; panelClass?: string; children: ReactNode;
  /** Wrapper and trigger take the full width of their container (sidebar rows, form fields). */
  full?: boolean;
  /** Classes for the wrapper (layout only: margins, flex, visibility). */
  className?: string;
  /** "icon": a square 28px trigger for a single 16px icon (a "…" menu). */
  triggerSize?: "default" | "icon";
  /** Receives the trigger button, e.g. to return focus to it after a confirm the menu opened. */
  triggerRef?: { current: HTMLButtonElement | null };
}) {
  const wrap = useRef<HTMLDivElement>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  // Keep the panel inside whatever would cut it off (a scroll area, the window).
  useLayoutEffect(() => {
    const el = panel.current;
    if (!open || !el) return;
    const fit = () => {
      el.style.translate = "";
      let left = 0, right = window.innerWidth;
      for (let p = el.parentElement; p; p = p.parentElement) {
        if (getComputedStyle(p).overflowX === "visible") continue;
        const r = p.getBoundingClientRect();
        left = Math.max(left, r.left); right = Math.min(right, r.right);
      }
      // offsetWidth, not the box on screen: the opening animation scales that.
      const x = el.offsetParent!.getBoundingClientRect().left + el.offsetLeft;
      const over = Math.max(0, x + el.offsetWidth - (right - 8));
      const shift = Math.max(-over, left + 8 - x);
      if (Math.abs(shift) >= 1 && (over > 0 || x < left + 8)) el.style.translate = `${shift}px`;
    };
    fit();
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
  }, [open]);
  const closeRef = useRef(onOpenChange);
  closeRef.current = onOpenChange;

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (wrap.current && !wrap.current.contains(e.target as Node)) closeRef.current(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      closeRef.current(false);
      btn.current?.focus();
    };
    document.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [open]);

  useEffect(() => { if (disabled && open) onOpenChange(false); }, [disabled, open, onOpenChange]);

  return (
    <div ref={wrap} className={cn("relative inline-flex min-w-0", full && "flex w-full", className)}>
      <button
        ref={(el) => { btn.current = el; if (triggerRef) triggerRef.current = el; }}
        type="button"
        disabled={disabled}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={triggerLabel}
        title={triggerTitle}
        onClick={() => onOpenChange(!open)}
        className={cn(
          `inline-flex h-7 min-w-0 items-center gap-1.5 rounded-lg px-2 text-xs transition-[background-color,color] duration-150 ${FOCUS_RING} disabled:pointer-events-none disabled:opacity-45`,
          open ? "bg-surface-2 text-fg" : "text-fg-muted hover:bg-surface-2 hover:text-fg",
          triggerSize === "icon" && "w-7 justify-center px-0",
          full && "w-full",
          triggerClass,
        )}
      >
        {trigger}
      </button>
      {open && (
        <div
          ref={panel}
          role="menu"
          className={cn(
            "animate-lf-pop absolute z-40 rounded-xl bg-raised p-1 shadow-pop",
            side === "top" ? "bottom-full mb-2" : "top-full mt-2",
            align === "start" ? "left-0" : "right-0",
            side === "top" ? (align === "start" ? "origin-bottom-left" : "origin-bottom-right") : (align === "start" ? "origin-top-left" : "origin-top-right"),
            panelClass ?? "w-72",
          )}
        >
          {children}
        </div>
      )}
    </div>
  );
}

/** One row of a Popover menu. */
export function MenuItem({
  onSelect, selected, icon, label, hint, tone, disabled,
}: {
  onSelect: () => void; selected?: boolean; icon?: ReactNode; label: ReactNode; hint?: ReactNode;
  tone?: "danger"; disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="menuitemradio"
      aria-checked={!!selected}
      disabled={disabled}
      onClick={onSelect}
      className={cn(
        "lf-row flex w-full items-start gap-2.5 rounded-lg px-2 py-1.5 text-left text-[13px] hover:bg-surface-2 focus:outline-none focus-visible:bg-surface-2 disabled:opacity-45",
        tone === "danger" ? "text-danger" : "text-fg",
      )}
    >
      {icon && <span className="mt-0.5 shrink-0 text-fg-muted [&_svg]:size-3.5">{icon}</span>}
      <span className="min-w-0 flex-1">
        <span className="block leading-5">{label}</span>
        {hint && <span className="block text-xs leading-snug text-fg-subtle">{hint}</span>}
      </span>
      <Check className={cn("mt-[3px] size-3.5 shrink-0 text-fg", !selected && "invisible")} />
    </button>
  );
}

/** Space between menu sections: a 4px gap, never a rule. */
export function MenuSeparator() {
  return <div role="separator" aria-hidden className="h-1" />;
}

/** Quiet 11px label at the top of a menu section ("New chat with"). */
export function MenuLabel({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn("px-2 pb-1 pt-1.5 text-[11px] font-medium text-fg-subtle", className)}>{children}</div>;
}

// ---------- permission picker ----------

/** Map any stored value (including legacy "full" / "bypass" / "autoresearch") to the four modes. */
export function normalizePermission(m?: string | null): PermissionMode {
  const v = (m ?? "").trim().toLowerCase();
  if (v === "auto" || v === "autoresearch") return "auto";
  if (v === "yolo" || v === "full" || v === "bypass") return "yolo";
  if (v === "plan") return "plan";
  return "ask";
}

const ICONS: Record<PermissionMode, typeof Shield> = { ask: Shield, auto: ShieldCheck, yolo: Zap, plan: ClipboardList };
const ORDER: PermissionMode[] = ["plan", "ask", "auto", "yolo"];

// Chats whose YOLO warning was confirmed this session (also remembered per chat in localStorage).
const yoloOk = new Set<string>();
function yoloConfirmed(chatId: string) {
  if (yoloOk.has(chatId)) return true;
  try { return localStorage.getItem(`lf.yolo.${chatId}`) === "1"; } catch { return false; }
}
function rememberYolo(chatId: string) {
  yoloOk.add(chatId);
  try { localStorage.setItem(`lf.yolo.${chatId}`, "1"); } catch { /* ignore */ }
}

// Modes of the local agent CLIs (agents/external.rs norm_perm). Shown read-only: they are not the
// built-in agent's Manual / Auto / YOLO and must not be rewritten as those.
const EXTERNAL_MODES: Record<string, { label: string; hint: string; icon: typeof Shield }> = {
  ask: { label: "Ask first", hint: "Reads and file edits; shell commands are blocked or need approval, depending on the agent.", icon: Shield },
  auto: { label: "Sandboxed", hint: "Works on its own inside its sandbox or allowlist (Pi: reads and file edits, no shell).", icon: ShieldCheck },
  full: { label: "Full access", hint: "No sandbox and no approvals.", icon: Zap },
  plan: { label: "Plan only", hint: "Reads and plans; does not change files.", icon: Shield },
};
const EXTERNAL_ALIASES: Record<string, string> = {
  default: "ask", acceptedits: "ask", manual: "ask", yolo: "full", bypass: "full", "read-only": "plan", readonly: "plan",
};

function ExternalMode({ value }: { value: string }) {
  const raw = (value ?? "").trim();
  const key = EXTERNAL_ALIASES[raw.toLowerCase()] ?? raw.toLowerCase();
  const info = EXTERNAL_MODES[key];
  const I = info?.icon ?? Shield;
  const label = info?.label ?? (raw || "Default");
  return (
    <Tooltip content={`Permissions: ${label}.${info ? ` ${info.hint}` : ""} Change it in Settings → Local agents.`} className="min-w-0">
      <span className={cn("inline-flex h-7 min-w-0 items-center gap-1.5 px-2 text-xs text-fg-muted", key === "full" && "text-warn")}>
        <I className="size-3.5 shrink-0" />
        <span className="truncate">{label}</span>
      </span>
    </Tooltip>
  );
}

/** Whether commands have administrator rights (shown in every mode), and in YOLO the way to give them. */
function AdminRow({ yolo }: { yolo: boolean }) {
  const [admin, setAdmin] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { api.isAdmin().then(setAdmin).catch(() => setAdmin(null)); }, []);
  if (admin === null || (!admin && !yolo)) return null;
  const restart = async () => {
    setBusy(true); setError(null);
    try { await api.restartAsAdmin(); } catch (e) { setError(errText(e)); } finally { setBusy(false); }
  };
  return (
    <div className="mt-1 border-t border-border px-2 pb-1 pt-2 text-xs leading-snug text-fg-muted">
      {admin ? `Labmoss runs as administrator, and so does every command of the agent. ${yolo ? "In YOLO none of them asks first." : "Outside YOLO each one on this PC asks first."}` : (
        <>
          <p>If Windows blocks a command (“Access is denied”), Labmoss can restart with administrator rights. Every command of the agent then has them too, until you close Labmoss.</p>
          <Button size="sm" variant="ghost" className="mt-1.5" loading={busy} onClick={() => void restart()}>Restart as administrator</Button>
          {error && <p role="alert" className="mt-1 text-bad">{error}</p>}
        </>
      )}
    </div>
  );
}

export default function PermissionPicker({
  chatId, value, onChange, disabled, builtin = true, pendingCount = 0,
}: {
  chatId: string; value: string; onChange: (m: PermissionMode) => void; disabled?: boolean;
  /** False for local agent chats: their own mode is shown read-only. */
  builtin?: boolean;
  /** Tool calls waiting for approval right now (switching to YOLO approves them). */
  pendingCount?: number;
}) {
  const mode = normalizePermission(value);
  const [open, setOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const Icon = ICONS[mode];

  useEffect(() => { if (!open) setConfirming(false); }, [open]);

  if (!builtin) return <ExternalMode value={value} />;

  const pick = (m: PermissionMode) => {
    if (m === mode) return setOpen(false);
    if (m === "yolo" && !yoloConfirmed(chatId)) return setConfirming(true);
    if (m === "yolo") rememberYolo(chatId);
    onChange(m);
    setOpen(false);
  };

  return (
    <Tooltip suppress={open} className="min-w-0" content={`Permissions: ${PERMISSION_INFO[mode].label}. ${PERMISSION_INFO[mode].hint}`}>
    <Popover
      open={open}
      onOpenChange={setOpen}
      disabled={disabled}
      triggerLabel={`Permissions: ${PERMISSION_INFO[mode].label}`}
      triggerClass={mode === "yolo" ? "text-warn hover:text-warn" : undefined}
      trigger={<><Icon className="size-3.5 shrink-0" /><span>{PERMISSION_INFO[mode].label}</span><ChevronDown className="size-3 shrink-0 opacity-60" /></>}
      panelClass="w-80"
    >
      {confirming ? (
        <div className="p-2">
          <div className="flex items-center gap-2 text-[13px] font-medium text-fg">
            <TriangleAlert className="size-3.5 shrink-0 text-warn" />
            Turn on YOLO for this chat?
          </div>
          <p className="mt-1.5 text-xs leading-relaxed text-fg-muted">
            The agent will edit files, run any shell command on this PC and start Kaggle GPU runs without asking you.
            Use it only for a project you can restore, for example one in git.
          </p>
          {pendingCount > 0 && (
            <p className="mt-1.5 text-xs font-medium leading-snug text-warn">The request waiting now will be approved too.</p>
          )}
          <div className="mt-3 flex justify-end gap-1.5">
            <Button size="sm" variant="ghost" autoFocus onClick={() => setConfirming(false)}>Cancel</Button>
            <Button size="sm" variant="danger" onClick={() => { rememberYolo(chatId); onChange("yolo"); setOpen(false); }}>
              Turn on YOLO
            </Button>
          </div>
        </div>
      ) : (
        <>
          <MenuLabel className="pt-1">What the agent may do without asking</MenuLabel>
          {pendingCount > 0 && (
            <div className="px-2 pb-1.5 text-xs leading-snug text-fg-muted">
              YOLO also approves the request waiting now. Auto applies from the next request.
            </div>
          )}
          {ORDER.map((m) => {
            const I = ICONS[m];
            return (
              <MenuItem
                key={m}
                selected={m === mode}
                onSelect={() => pick(m)}
                icon={<I className={cn("size-3.5", m === "yolo" && "text-warn")} />}
                label={PERMISSION_INFO[m].label}
                hint={PERMISSION_INFO[m].hint}
              />
            );
          })}
          <AdminRow yolo={mode === "yolo"} />
        </>
      )}
    </Popover>
    </Tooltip>
  );
}
