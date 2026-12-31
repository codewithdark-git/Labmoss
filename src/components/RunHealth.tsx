// What is going wrong with a run, read from its numbers by the backend (health.rs) without a model.
import { useEffect, useState } from "react";
import { CircleAlert, Info, TriangleAlert } from "lucide-react";
import { api, events, type Finding, type Run, type RunFacts } from "../lib/api";
import { useRunChat } from "../lib/runChat";
import { Button, Dot, Notice, cn, type StatusTone } from "./ui";

/** Problems of a run, looked at again as new numbers arrive. */
export function useRunHealth(runId: string, status: string): Finding[] {
  const [list, setList] = useState<Finding[]>([]);
  useEffect(() => {
    let alive = true;
    let timer: number | null = null;
    const load = () => api.runHealth(runId).then((f) => { if (alive) setList(f); }, () => { /* the numbers are still on screen */ });
    setList([]);
    void load();
    const un = events.onRunLog(({ runId: id }) => {
      if (id !== runId || timer != null) return;
      timer = window.setTimeout(() => { timer = null; void load(); }, 10_000);
    });
    return () => {
      alive = false;
      if (timer != null) window.clearTimeout(timer);
      un.then((f) => f()).catch(() => { /* already gone */ });
    };
  }, [runId, status]);
  return list;
}

const TONE: Record<RunFacts["health"]["level"], StatusTone> = { good: "good", warn: "warn", bad: "bad", neutral: "neutral" };

/** One line that answers "is it working?", worked out by Labmoss from the run's numbers. */
export function HealthLine({ facts, className }: { facts?: RunFacts | null; className?: string }) {
  if (!facts?.health.text) return null;
  const { level, text } = facts.health;
  return (
    <p className={cn("flex min-w-0 items-baseline gap-2", className)}>
      <Dot tone={TONE[level] ?? "neutral"} className="translate-y-[-1px]" />
      <span className={cn("min-w-0", level === "bad" ? "text-danger" : level === "warn" ? "text-warn" : "text-fg")}>{text}</span>
    </p>
  );
}

/** The health line of a run, then each problem in detail. */
export function RunHealth({ run }: { run: Run }) {
  const runId = run.id;
  const list = useRunHealth(runId, run.status);
  const analyze = useRunChat((s) => s.analyze);
  if (!list.length) return <HealthLine facts={run.facts} className="text-ui leading-5" />;
  return (
    <section aria-label="Health of this run" className="space-y-2">
      <HealthLine facts={run.facts} className="text-ui font-medium leading-5" />
      {list.map((f, i) => (
        <Notice
          key={f.kind + f.title}
          tone={f.level === "stop" ? "danger" : f.level === "warn" ? "warn" : "neutral"}
          icon={f.level === "stop" ? <CircleAlert /> : f.level === "warn" ? <TriangleAlert /> : <Info />}
          role={f.level === "stop" ? "alert" : undefined}
          action={i === 0 ? <Button size="sm" onClick={() => analyze(runId)}>Analyze</Button> : undefined}
        >
          {/* The line above says it already when it is about this problem. */}
          {f.title !== run.facts?.health.text && <div className="text-ui font-medium leading-5 text-fg">{f.title}</div>}
          <p className="text-fg-muted">{f.detail} {f.hint}</p>
        </Notice>
      ))}
    </section>
  );
}
