// One line of work on home. Every group of the list uses it, so signs, titles, projects and times share their columns.
import type { ReactNode } from "react";
import { FOCUS_RING, SectionHeader, cn } from "../ui";

export function WorkGroup({ id, title, count, children }: { id: string; title: string; count?: ReactNode; children: ReactNode }) {
  return (
    <section aria-labelledby={id}>
      <SectionHeader id={id} title={<>{title}{count != null && <span className="tabular font-normal text-fg-subtle">{count}</span>}</>} className="mb-0.5 px-2" />
      <ul>{children}</ul>
    </section>
  );
}

export function WorkRow({ sign, title, strong, note, result, project, time, timeTitle, onOpen, actions, perch, children }: {
  sign: ReactNode; title: string;
  /** New since the person last looked, or waiting for them. */
  strong?: boolean;
  note?: ReactNode;
  /** The note is a result: it stands in a column at the end, so results can be compared down the list. */
  result?: boolean; project?: string; time?: string; timeTitle?: string; onOpen: () => void;
  /** Icon buttons at the end of the row. */
  actions?: ReactNode;
  perch?: "card" | "run";
  /** What belongs to this job, below its line. */
  children?: ReactNode;
}) {
  return (
    <li data-perch={perch}>
      <div className="lf-row group/work flex h-8 items-center rounded-md pr-1 hover:bg-surface-2">
        <button type="button" onClick={onOpen} className={cn("flex h-full min-w-0 flex-1 items-center gap-2.5 rounded-md pl-2 pr-2 text-left focus-visible:ring-inset", FOCUS_RING)}>
          <span className="flex size-4 shrink-0 items-center justify-center">{sign}</span>
          <span className={cn("min-w-0 max-w-[62%] shrink-0 truncate text-ui text-fg", strong && "font-medium")} title={title}>{title}</span>
          <span className={cn("min-w-0 flex-1 truncate text-xs text-fg-subtle", result && "text-right")}>{note}</span>
          {project && <span className="hidden w-24 shrink-0 truncate text-right text-xs text-fg-subtle @2xl/home:block" title={project}>{project}</span>}
          <span className="tabular w-16 shrink-0 text-right text-xs text-fg-subtle" title={timeTitle}>{time}</span>
        </button>
        <span className="flex w-6 shrink-0 items-center justify-center">{actions}</span>
      </div>
      {children}
    </li>
  );
}
