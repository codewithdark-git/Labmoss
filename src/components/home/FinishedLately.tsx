// "Finished": new answers and ended runs since yesterday, one line each on a time line.
import { useState } from "react";
import { SquareTerminal } from "lucide-react";
import { fmtMetric, openChatAnywhere, openRunAnywhere } from "../../lib/status";
import { AgentMark, Moss } from "../mission/Presence";
import { Button } from "../ui";
import { WorkGroup, WorkRow } from "./WorkRow";
import { dayOf, type DoneItem } from "./facts";

const LIMIT = 8;
const WORD = { good: "Finished", bad: "Failed", neutral: "Ended" } as const;

function Sign({ i }: { i: DoneItem }) {
  if (i.kind === "answer") return <AgentMark state="done" />;
  if (i.kind === "command") return <SquareTerminal className="size-3.5 text-fg-subtle" />;
  return <Moss mood={i.tone === "good" ? "up" : i.tone === "bad" ? "upset" : "sleep"} still />;
}

const clock = (at: number, now: number) => {
  const d = new Date(at);
  const day = dayOf(at, now);
  return day === "today" ? d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : day === "yesterday" ? "Yesterday" : d.toLocaleDateString([], { month: "short", day: "numeric" });
};

export default function FinishedLately({ items, since, now, projectNames }: { items: DoneItem[]; /** When the person last looked. */ since: number; now: number; projectNames: Record<string, string> }) {
  const [all, setAll] = useState(false);
  if (!items.length) return null;
  const several = Object.keys(projectNames).length > 1;
  const fresh = items.filter((i) => i.at > since).length;
  const shown = all ? items : items.slice(0, LIMIT);
  const open = (i: DoneItem) => { if (i.runId && i.projectId) void openRunAnywhere({ id: i.runId, projectId: i.projectId }); else if (i.chatId) void openChatAnywhere(i.chatId); };
  return (
    <div>
      <WorkGroup id="lf-home-done" title="Finished" count={fresh > 0 ? `${fresh} new` : undefined}>
        {shown.map((i) => (
          <WorkRow
            key={i.id} result strong={i.at > since} title={i.title} project={several && i.projectId ? projectNames[i.projectId] : undefined}
            sign={<><Sign i={i} /><span className="sr-only">{WORD[i.tone]}: </span></>}
            note={i.metric
              ? <span className="tabular"><span className="font-medium text-fg">{fmtMetric(i.metric[1])}</span> {i.metric[0]}{i.best && <span className="text-good"> · Best so far</span>}</span>
              : i.note && <span className={i.kind === "answer" ? "text-good" : i.tone === "bad" ? "text-danger" : undefined} title={i.note}>{i.note}</span>}
            time={clock(i.at, now)} timeTitle={new Date(i.at).toLocaleString()} onOpen={() => open(i)}
          />
        ))}
      </WorkGroup>
      {items.length > LIMIT && <Button size="sm" variant="ghost" className="ml-6" aria-expanded={all} onClick={() => setAll((v) => !v)}>{all ? "Show fewer" : `Show ${items.length - LIMIT} more`}</Button>}
    </div>
  );
}
