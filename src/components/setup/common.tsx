// Small helpers shared by the setup panels (onboarding wizard + Settings) and the settings pages:
// external links, copyable commands, check rows, the settings group header, inline confirms and
// loading skeletons. Layout primitives (SettingRow, Segmented, Collapse...) come from ../ui.
import { openableUrl } from "../../lib/safeUrl";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Check, CircleCheck, CircleX, Copy, ExternalLink, Loader2, TriangleAlert } from "lucide-react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { api, PROVIDER_PRESETS, type AgentInfo, type Provider, type SystemReport } from "../../lib/api";
import { IconButton, Skeleton, Status, cn, type StatusTone, FOCUS_RING } from "../ui";

/** Moved to ui.tsx; re-exported so older imports keep working. */
export { InlineConfirm } from "../ui";

// ---------- external links ----------

export async function openExternal(url: string) {
  // Dataset and provider links can come from outside data: only web and mail addresses open.
  const safe = openableUrl(url);
  if (!safe) return;
  try {
    await openUrl(safe);
  } catch {
    // Outside Tauri (e.g. plain vite preview) fall back to the browser.
    window.open(safe, "_blank", "noopener,noreferrer");
  }
}

export function ExtLink({ href, children, className }: { href: string; children: ReactNode; className?: string }) {
  return (
    <button
      type="button"
      onClick={() => void openExternal(href)}
      title={href}
      className={cn(
        `inline-flex items-center gap-0.5 rounded-md text-accent underline-offset-2 transition-colors duration-150 hover:underline ${FOCUS_RING}`,
        className,
      )}
    >
      {children}
      <ExternalLink className="size-3 shrink-0 opacity-70" aria-hidden />
    </button>
  );
}

/** Text-styled inline action ("Reset to 30", "Connect Kaggle"). */
export function TextButton({
  children, onClick, disabled, className, tone = "accent",
}: { children: ReactNode; onClick: () => void; disabled?: boolean; className?: string; tone?: "accent" | "muted" }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className={cn(
        `rounded-md text-xs underline-offset-2 transition-colors duration-150 hover:underline ${FOCUS_RING} disabled:pointer-events-none disabled:opacity-45`,
        tone === "accent" ? "text-accent" : "text-fg-muted hover:text-fg",
        className,
      )}
    >
      {children}
    </button>
  );
}

// ---------- copy ----------

export function CopyButton({ text, label = "Copy" }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  return (
    <IconButton
      label={copied ? "Copied" : label}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setCopied(true);
          window.clearTimeout(timer.current);
          timer.current = window.setTimeout(() => setCopied(false), 1500);
        } catch {
          /* clipboard unavailable: nothing useful to show */
        }
      }}
    >
      {copied ? <Check className="size-4 text-good" /> : <Copy className="size-4" />}
    </IconButton>
  );
}

/** A monospace command with a copy button. */
export function CommandLine({ cmd }: { cmd: string }) {
  return (
    <div className="flex h-8 items-center gap-1 rounded-lg bg-surface-2 pl-3 pr-0.5">
      <code className="min-w-0 flex-1 truncate font-mono text-xs text-fg" title={cmd}>{cmd}</code>
      <CopyButton text={cmd} label="Copy command" />
    </div>
  );
}

/** Tail of a pip / CLI log. */
export function LogBlock({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <pre className={cn("max-h-40 animate-lf-fade overflow-auto rounded-lg bg-surface-2 px-3 py-2 font-mono text-[11px] leading-relaxed text-fg-muted whitespace-pre-wrap", className)}>
      {children}
    </pre>
  );
}

// ---------- status ----------

export type CheckState = "ok" | "warn" | "bad" | "loading";
export type Tone = StatusTone;

/** Icon form of a check state (used by the onboarding checklist). */
export function StatusIcon({ state, className }: { state: CheckState; className?: string }) {
  const cls = cn("size-4 shrink-0", className);
  if (state === "ok") return <CircleCheck className={cn(cls, "text-good")} aria-label="OK" />;
  if (state === "warn") return <TriangleAlert className={cn(cls, "text-warn")} aria-label="Warning" />;
  if (state === "bad") return <CircleX className={cn(cls, "text-danger")} aria-label="Missing" />;
  return <Loader2 className={cn(cls, "animate-spin text-fg-subtle")} aria-label="Checking" />;
}

export const toneOf = (s: CheckState): Tone => (s === "ok" ? "good" : s === "warn" ? "warn" : s === "bad" ? "bad" : "neutral");

/** One checked item (system check): name and value on the left, dot + word on the right, hints below. */
export function CheckRow({
  state, title, value, children, aside, word, tone,
}: {
  state: CheckState; title: string; value?: ReactNode; children?: ReactNode; aside?: ReactNode;
  /** Status word; defaults to Ready / Check / Missing. */
  word?: string;
  /** Overrides the dot colour, e.g. neutral for an optional tool that is not installed. */
  tone?: Tone;
}) {
  const label = word ?? (state === "ok" ? "Ready" : state === "warn" ? "Check" : state === "bad" ? "Missing" : "Checking");
  return (
    <div className="py-2.5">
      <div className="flex min-h-8 items-center gap-4">
        <div className="min-w-0 flex-1">
          <div className="text-[13px] font-medium text-fg">{title}</div>
          {state === "loading" ? (
            <Skeleton className="mt-1.5 h-2.5 w-40" />
          ) : (
            value && <div className="truncate text-xs text-fg-subtle" title={typeof value === "string" ? value : undefined}>{value}</div>
          )}
        </div>
        {aside}
        {state !== "loading" && <Status tone={tone ?? toneOf(state)} className="shrink-0">{label}</Status>}
      </div>
      {children && <div className="mt-2 space-y-2 text-xs leading-relaxed text-fg-muted">{children}</div>}
    </div>
  );
}

// ---------- settings layout ----------

/**
 * Skeleton for first loads. `rows` (default) is shaped like SettingRow with a toggle; `list` like a
 * provider / agent list row (h-11, name over detail, a status word and a toggle).
 */
export function RowsSkeleton({ rows = 3, variant = "rows", className }: { rows?: number; variant?: "rows" | "list"; className?: string }) {
  const list = variant === "list";
  return (
    <div className={cn("animate-lf-fade", list && "-mx-2", className)} aria-busy="true" aria-label="Loading">
      {Array.from({ length: rows }, (_, i) =>
        list ? (
          <div key={i} className="flex h-11 items-center gap-4 px-2">
            <div className="min-w-0 flex-1">
              <Skeleton className="h-3 w-32" />
              <Skeleton className={cn("mt-1.5 h-2.5", i % 2 ? "w-56" : "w-44")} />
            </div>
            <Skeleton className="h-2.5 w-24" />
            <Skeleton className="h-[18px] w-8 rounded-full" />
          </div>
        ) : (
          <div key={i} className="flex min-h-8 items-center gap-6 py-2.5">
            <div className="min-w-0 flex-1">
              <Skeleton className="h-3 w-32" />
              <Skeleton className={cn("mt-1.5 h-2.5", i % 2 ? "w-64" : "w-48")} />
            </div>
            <Skeleton className="h-[18px] w-8 rounded-full" />
          </div>
        ),
      )}
    </div>
  );
}

// ---------- short-lived caches (system checks spawn processes; don't run them twice per screen) ----------

function cached<T>(ttlMs: number, load: () => Promise<T>) {
  let entry: { at: number; p: Promise<T> } | null = null;
  return {
    get(force = false): Promise<T> {
      if (!force && entry && Date.now() - entry.at < ttlMs) return entry.p;
      const p = load();
      entry = { at: Date.now(), p };
      p.catch(() => { if (entry?.p === p) entry = null; });
      return p;
    },
    set(value: T) { entry = { at: Date.now(), p: Promise.resolve(value) }; },
    clear() { entry = null; },
  };
}

export const systemReportCache = cached<SystemReport>(60_000, () => api.systemCheck());
export const agentsCache = cached<AgentInfo[]>(30_000, () => api.detectAgents());

// ---------- readiness helpers ----------

export function gpuSummary(r: SystemReport): { state: CheckState; text: string } {
  const cuda = r.gpus.filter((g) => g.cuda);
  if (cuda.length) {
    const torchOk = r.python.found && r.python.torch && r.python.torchCuda;
    return {
      state: torchOk ? "ok" : "warn",
      text: torchOk
        ? `${cuda.map((g) => g.name).join(", ")} ready for local runs`
        : `${cuda[0].name} found; PyTorch with CUDA is ${r.python.torch ? "not CUDA-enabled" : "not installed"}`,
    };
  }
  if (r.gpus.length) return { state: "warn", text: `${r.gpus[0].name} (no CUDA): local runs use the CPU` };
  return { state: "warn", text: "No GPU detected: local runs use the CPU" };
}

export function providerUsable(p: Provider) {
  return p.enabled && (p.hasKey || !PROVIDER_PRESETS[p.preset]?.needsKey);
}

export function agentUsable(a: AgentInfo) {
  return a.installed && a.enabled;
}
