// What is going wrong with a run, read from its numbers by the backend (health.rs) without a model.
import { useEffect, useState } from "react";
import { CircleAlert, Info, TriangleAlert } from "lucide-react";
import { api, events, type Finding } from "../lib/api";
import { useRunChat } from "../lib/runChat";
import { Button, Notice } from "./ui";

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

export function RunHealth({ runId, status }: { runId: string; status: string }) {
  const list = useRunHealth(runId, status);
  const analyze = useRunChat((s) => s.analyze);
  if (!list.length) return null;
  return (
    <section aria-label="Problems found in this run" className="space-y-2">
      {list.map((f, i) => (
        <Notice
          key={f.kind + f.title}
          tone={f.level === "stop" ? "danger" : f.level === "warn" ? "warn" : "neutral"}
          icon={f.level === "stop" ? <CircleAlert /> : f.level === "warn" ? <TriangleAlert /> : <Info />}
          role={f.level === "stop" ? "alert" : undefined}
          action={i === 0 ? <Button size="sm" onClick={() => analyze(runId)}>Analyze</Button> : undefined}
        >
          <div className="text-[13px] font-medium leading-5 text-fg">{f.title}</div>
          <p className="text-fg-muted">{f.detail} {f.hint}</p>
        </Notice>
      ))}
    </section>
  );
}
