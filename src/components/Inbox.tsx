// "Needs you" on the home page: every question, stopped job and run in trouble of all projects in one list.
// New answers are good news, not a question: they are under "Finished".
import { useMemo, useState } from "react";
import { X } from "lucide-react";
import type { Run } from "../lib/api";
import { addSeen, inboxItems, readSeen, type InboxItem } from "../lib/inbox";
import { openChatAnywhere, openRunAnywhere, runName, useLive } from "../lib/status";
import { AgentMark } from "./mission/Presence";
import { WorkGroup, WorkRow } from "./home/WorkRow";
import { Button, IconButton, shortAgo } from "./ui";

const LIMIT = 5;

export function useInbox(runs: Run[] | null, now: number) {
  const chats = useLive((s) => s.chats);
  const byChat = useLive((s) => s.byChat);
  const unseen = useLive((s) => s.unseen);
  const live = useLive((s) => s.runs);
  const [seen, setSeen] = useState(readSeen);
  const items = useMemo(
    () => inboxItems({ chats, byChat, unseen, runs: runs ?? [], live, seen, now, nameOf: runName }).filter((i) => i.kind !== "answer"),
    [chats, byChat, unseen, runs, live, seen, now],
  );
  return { items, putAway: (i: InboxItem) => { if (i.seenKey) setSeen(addSeen([i.seenKey])); } };
}

export default function Inbox({ items, putAway, now, projectNames }: { items: InboxItem[]; putAway: (i: InboxItem) => void; now: number; projectNames: Record<string, string> }) {
  const [all, setAll] = useState(false);
  if (!items.length) return null;
  const several = Object.keys(projectNames).length > 1;
  const open = (i: InboxItem) => {
    if (i.runId) { putAway(i); void openRunAnywhere({ id: i.runId, projectId: i.projectId }); }
    else if (i.chatId) void openChatAnywhere(i.chatId);
  };
  return (
    <div>
      <WorkGroup id="lf-home-inbox" title="Needs you" count={items.length}>
        {(all ? items : items.slice(0, LIMIT)).map((i) => {
          const asks = i.kind === "approval";
          return (
            <WorkRow
              key={i.id} perch="card" strong title={i.title} project={several ? projectNames[i.projectId] : undefined}
              sign={<AgentMark state={asks ? "needs" : "failed"} />}
              note={<span className={asks ? "text-warn" : "text-danger"} title={i.detail}>{i.detail}</span>}
              time={shortAgo(i.at, now)} timeTitle={new Date(i.at).toLocaleString()} onOpen={() => open(i)}
              // A question or a stopped job stays until it is answered; a run can be put away.
              actions={i.kind === "run" && <IconButton size="sm" label={`Remove ${i.title} from this list`} tip="Remove from this list" tipAlign="end" className="opacity-0 focus-visible:opacity-100 group-hover/work:opacity-100" onClick={() => putAway(i)}><X /></IconButton>}
            />
          );
        })}
      </WorkGroup>
      {items.length > LIMIT && <Button size="sm" variant="ghost" className="ml-6" aria-expanded={all} onClick={() => setAll((v) => !v)}>{all ? "Show fewer" : `Show ${items.length - LIMIT} more`}</Button>}
    </div>
  );
}
