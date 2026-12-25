import { useEffect, useRef } from "react";
import type { DiffRow } from "../lib/diff";
import { cn } from "./ui";

/** A file with its changes in place. */
export function ChangesView({ rows }: { rows: DiffRow[] }) {
  const first = useRef<HTMLDivElement>(null);
  const at = rows.findIndex((r) => r.kind === "add" || r.kind === "del");
  useEffect(() => { first.current?.scrollIntoView({ block: "center" }); }, [rows]);
  return (
    <div className="min-w-max pb-4 font-mono text-xs leading-[18px]">
      {rows.map((r, i) => r.kind === "gap" ? (
        <div key={i} className="my-1 bg-surface-2 px-3 text-[11px] text-fg-subtle">{r.text ? `line ${r.n} · ${r.text}` : `line ${r.n}`}</div>
      ) : (
        <div key={i} ref={i === at ? first : undefined} className={cn("flex", r.kind === "add" ? "bg-good/10" : r.kind === "del" && "bg-danger/10 text-fg-muted")}>
          <span aria-hidden className="w-12 shrink-0 select-none pr-2 text-right text-fg-subtle">{r.kind === "del" ? "" : r.n}</span>
          <span className={cn("w-4 shrink-0 select-none", r.kind === "add" ? "text-good" : "text-danger")}>{r.kind === "add" ? "+" : r.kind === "del" ? "−" : ""}</span>
          <span className="whitespace-pre pr-3">{r.text || " "}</span>
        </div>
      ))}
    </div>
  );
}
