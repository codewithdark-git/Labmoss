// Downloads and uploads as they happen: how much of how much, how fast, how long left. The backend
// (transfers.rs) reports every one of them; this shows them in the Overview panel and on run cards.
import { useEffect } from "react";
import { create } from "zustand";
import { ArrowDownToLine, ArrowUpFromLine } from "lucide-react";
import { api, events, type Transfer } from "../lib/api";
import { shortDuration } from "../lib/kaggleTiming";
import { cn } from "./ui";

/** A finished transfer stays this long, so a quick one can be seen. */
const LINGER_MS = 6000;

const useStore = create<{ items: Record<number, Transfer> }>(() => ({ items: {} }));
let listening = false;

function put(t: Transfer) {
  useStore.setState((s) => ({ items: { ...s.items, [t.id]: t } }));
  if (t.state !== "active") {
    window.setTimeout(() => useStore.setState((s) => {
      const { [t.id]: _gone, ...items } = s.items;
      return { items };
    }), LINGER_MS);
  }
}

function listenOnce() {
  if (listening) return;
  listening = true;
  void events.onTransfer(put);
  // Those that began before the page listened; a newer event for the same one wins.
  api.listTransfers().then((l) => useStore.setState((s) => ({ items: { ...Object.fromEntries(l.map((t) => [t.id, t])), ...s.items } })), () => { /* events still come */ });
}

/** Transfers now under way, newest last; only one run's with `runId`. */
export function useTransfers(runId?: string): Transfer[] {
  useEffect(listenOnce, []);
  const items = useStore((s) => s.items);
  return Object.values(items).filter((t) => !runId || t.runId === runId).sort((a, b) => a.id - b.id);
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1024, i = 0;
  while (v >= 1000 && i < units.length - 1) { v /= 1024; i++; }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

export function TransferRow({ t, className }: { t: Transfer; className?: string }) {
  const Icon = t.kind === "download" ? ArrowDownToLine : ArrowUpFromLine;
  const active = t.state === "active";
  const pct = t.total ? Math.min(100, (t.done / t.total) * 100) : null;
  const status = t.state === "done" ? "Done" : t.state === "stopped" ? "Did not finish" : t.note;
  return (
    <div className={cn("space-y-1", className)}>
      <div className="flex h-5 items-center gap-2 text-[13px] text-fg">
        <Icon aria-hidden className="size-3.5 shrink-0 text-fg-subtle" />
        <span className="min-w-0 flex-1 truncate" title={t.what}>{t.what}</span>
        <span className="shrink-0 text-xs text-fg-subtle">{t.kind === "download" ? "from" : "to"} {t.place}</span>
      </div>
      <div
        className="h-1 overflow-hidden rounded-full bg-surface-3" role="progressbar"
        aria-label={`${t.kind === "download" ? "Downloading" : "Uploading"} ${t.what}`}
        aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct == null ? undefined : Math.round(pct)}
      >
        {pct != null || !active
          ? <div className={cn("h-full rounded-full transition-[width] duration-500 ease-linear", t.state === "stopped" ? "bg-fg-subtle" : "bg-accent")} style={{ width: `${pct ?? 100}%` }} />
          : <div className="h-full w-1/3 animate-pulse rounded-full bg-accent" />}
      </div>
      <div className="tabular flex justify-between gap-3 text-[11px] leading-4 text-fg-subtle">
        <span>
          {formatBytes(t.done)}{t.total ? ` of ${formatBytes(t.total)}` : ""}{pct != null ? ` · ${Math.floor(pct)}%` : ""}
          {active && t.speed ? ` · ${formatBytes(t.speed)}/s` : ""}
        </span>
        <span>{status ?? (t.leftS != null ? `about ${shortDuration(t.leftS * 1000)} left` : "")}</span>
      </div>
    </div>
  );
}
