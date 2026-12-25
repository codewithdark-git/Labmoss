// The building blocks of the Overview panel: a titled section, a one-line row and a two-line row.
import { useId, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { Dot, SectionHeader, cn, FOCUS_RING, type StatusTone } from "./ui";

export function Section({ title, count, actions, children }: { title: string; count?: number; actions?: ReactNode; children: ReactNode }) {
  const id = useId();
  return (
    <section className="border-t border-border px-2 py-3 first:border-t-0 first:pt-0" aria-labelledby={id}>
      <SectionHeader
        id={id}
        title={<>{title}{!!count && <span className="tabular font-normal"><span className="sr-only">, </span>{count}</span>}</>}
        actions={actions}
        className="mb-0 min-h-7 px-2"
      />
      {children}
    </section>
  );
}

/** Two-line rows. */
export const ROW = `lf-row flex w-full items-start gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-surface-2 ${FOCUS_RING}`;
/** First line of such a row: 13px title, meta on the right. */
export const LINE = "flex h-5 items-center gap-2";

/** Lead dot of a two-line row, centred on the first (20px) line; 12px wide like StatusBadge's icon. */
export function LeadDot({ tone, pulse }: { tone: StatusTone; pulse?: boolean }) {
  return <span className="flex h-5 w-3 shrink-0 items-center justify-center"><Dot tone={tone} pulse={pulse} /></span>;
}

/** One line: an icon, a label, a quiet detail after it, and what a click does on the right. */
export function Row({ icon, label, detail, right, title, onClick, chevron }: {
  icon: ReactNode; label: ReactNode; detail?: ReactNode; right?: ReactNode; title?: string; onClick?: () => void;
  /** It opens a page of the panel. */
  chevron?: boolean;
}) {
  const body = (
    <>
      <span aria-hidden className="flex shrink-0 text-fg-subtle [&_svg]:size-4">{icon}</span>
      <span className="flex min-w-0 flex-1 items-baseline gap-1.5">
        <span className="max-w-full shrink-0 truncate text-fg">{label}</span>
        {detail != null && <span className="min-w-0 truncate text-xs text-fg-subtle">{detail}</span>}
      </span>
      {right != null && <span className="shrink-0 text-xs text-fg-subtle">{right}</span>}
      {chevron && <ChevronRight aria-hidden className="size-3.5 shrink-0 text-fg-subtle" />}
    </>
  );
  const cls = "flex h-8 w-full min-w-0 items-center gap-2.5 rounded-lg px-2 text-left text-[13px]";
  return onClick
    ? <button type="button" onClick={onClick} title={title} className={cn("lf-row hover:bg-surface-2", cls, FOCUS_RING)}>{body}</button>
    : <div title={title} className={cls}>{body}</div>;
}

export function Counts({ added, removed }: { added?: number | null; removed?: number | null }) {
  if (added == null && removed == null) return null;
  return (
    <span className="tabular shrink-0 font-mono text-[11px]">
      <span className="text-good">+{(added ?? 0).toLocaleString()}</span> <span className="text-danger">−{(removed ?? 0).toLocaleString()}</span>
    </span>
  );
}
