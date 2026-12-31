// Renders one chat message: user bubble, notice card (hidden notice deliveries), or assistant
// parts in the order they happened, drawn with chatcn: a trace of steps behind one line, what the
// agent said, the next trace. Research sub-agents are research progress cards, update_plan is a
// chatcn Plan, render_ui is generative UI. A finished turn ends with the files it changed and its
// actions. NOTHING_NEW replies collapse to one line.
import { memo, useEffect, useState, type MouseEvent, type ReactNode } from "react";
import { Check, ChevronRight, Copy, Cpu } from "lucide-react";
import type { Message, Part } from "../lib/api";
import { useApp } from "../lib/store";
import { useChats } from "../lib/chats";
import { AttachmentChip, splitAttachments } from "./Composer";
import { MentionChip } from "./SlashMenu";
import { splitMentions } from "../lib/mentions";
import { isNothingNew } from "../lib/notify";
import { segments, workSpan, type Segment, type ToolPart } from "../lib/steps";
import { Plan, type PlanStep } from "@/components/ui/chatcn/plan";
import { MessageActionCopy, MessageActions } from "@/components/ui/chatcn/message-actions";
import {
  Button, Collapse, Dot, ErrorNote, IconButton, SectionHeader, cn, formatClock, formatTime, useDisclosure, type StatusTone,
} from "./ui";
import FailureDetails from "./FailureDetails";
import { RunCard } from "./RunProgress";
import { type PlanItem } from "./PlanChecklist";
import { normalizePermission } from "./PermissionPicker";
import { Markdown, safeOpen } from "./chat/SafeMarkdown";
import { StepGroup } from "./chat/StepTrace";
import { ResearchAgentCard } from "./chat/AgentWork";
import { GenUIPart } from "./chat/GenUIPart";
import { TurnFiles } from "./chat/TurnFiles";
import { AnswerSelection } from "./chat/AnswerSelection";
import { isResearchDelegate, parseInput } from "./chat/toolView";
import { openModelPicker } from "./ModelPicker";

export { Markdown };

type NoticePart = Extract<Part, { type: "notice" }>;



/** Copies text to the clipboard; the icon turns into a tick for a moment. */
export function CopyButton({ text, label = "Copy", tipSide, className }: {
  text: () => string; label?: string; tipSide?: "top" | "bottom"; className?: string;
}) {
  const [done, setDone] = useState(false);
  useEffect(() => {
    if (!done) return;
    const t = window.setTimeout(() => setDone(false), 1500);
    return () => window.clearTimeout(t);
  }, [done]);
  return (
    <IconButton
      size="sm"
      label={label}
      tip={done ? "Copied" : label}
      tipSide={tipSide}
      className={className}
      onClick={() => { navigator.clipboard.writeText(text()).then(() => setDone(true)).catch(() => { /* clipboard unavailable */ }); }}
    >
      {done ? <Check /> : <Copy />}
    </IconButton>
  );
}


// ---------- disclosure ----------

export function Chevron({ open, className }: { open: boolean; className?: string }) {
  return <ChevronRight aria-hidden className={cn("size-3.5 shrink-0 transition-transform duration-200 ease-[var(--ease-out)]", open && "rotate-90", className)} />;
}

/** The quiet text disclosure ("Worked for …", "Details", "No new findings"): label, then a chevron. */
export function DisclosureButton({ open, onClick, children, className }: {
  open: boolean; onClick: () => void; children: ReactNode; className?: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-expanded={open}
      className={cn(
        "-ml-1.5 inline-flex h-7 max-w-full items-center gap-1.5 rounded-lg px-1.5 text-ui text-fg-subtle transition-colors duration-150 hover:bg-surface-2 hover:text-fg-muted focus:outline-none focus-visible:bg-surface-2 focus-visible:ring-2 focus-visible:ring-ring",
        className,
      )}
    >
      {children}
      <Chevron open={open} />
    </button>
  );
}

// ---------- plan + sub-agents ----------

export type { PlanItem };

export function planItems(part: ToolPart): PlanItem[] {
  const v = parseInput(part.input);
  const items = v && typeof v === "object" ? (v as { items?: unknown }).items : undefined;
  if (!Array.isArray(items)) return [];
  return items
    .filter((i): i is { content: string; status?: string } => !!i && typeof i === "object" && typeof (i as { content?: unknown }).content === "string")
    .map((i) => ({
      content: i.content,
      status: i.status === "completed" || i.status === "in_progress" ? i.status : "pending",
    }));
}

function PlanSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section>
      <SectionHeader as="h4" title={title} className="mb-0.5 min-h-6" />
      {children}
    </section>
  );
}

/** propose_plan (Plan mode): the structured plan, with Run this plan / Revise. */
function PlanProposalCard({ part, chatId, latest }: { part: ToolPart; chatId: string; latest: boolean }) {
  const v = parseInput(part.input);
  const o = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  const str = (k: string) => (typeof o[k] === "string" ? (o[k] as string).trim() : "");
  const list = (k: string) => (Array.isArray(o[k]) ? (o[k] as unknown[]).filter((x): x is string => typeof x === "string" && !!x.trim()) : []);
  const steps = list("steps"), files = list("files"), risks = list("risks");
  const mode = useChats((s) => s.chats?.find((c) => c.id === chatId)?.permissionMode);
  const inPlan = normalizePermission(mode) === "plan";
  return (
    <div data-perch="card" className="rounded-xl bg-surface px-5 py-4 shadow-sheet">
      <div className="flex items-baseline gap-1.5 text-xs text-fg-subtle">
        <span className="font-medium">Plan</span>
        {steps.length > 0 && <span className="tabular">· {steps.length} step{steps.length === 1 ? "" : "s"}</span>}
      </div>
      {str("goal") && <p className="mt-1 text-read font-medium leading-relaxed text-fg">{str("goal")}</p>}
      <div className="mt-3 space-y-3">
        {str("context") && (
          <PlanSection title="Context">
            <p className="whitespace-pre-wrap text-ui leading-relaxed text-fg-muted">{str("context")}</p>
          </PlanSection>
        )}
        {steps.length > 0 && (
          <PlanSection title="Steps">
            <ol className="space-y-1">
              {steps.map((x, i) => (
                <li key={i} className="flex gap-3 text-ui leading-relaxed text-fg">
                  <span className="tabular w-4 shrink-0 text-right text-fg-subtle">{i + 1}</span>
                  <span className="min-w-0">{x}</span>
                </li>
              ))}
            </ol>
          </PlanSection>
        )}
        {files.length > 0 && (
          <PlanSection title="Files to change">
            <ul className="space-y-0.5">
              {files.map((x, i) => <li key={i} className="truncate font-mono text-xs leading-5 text-fg-muted" title={x}>{x}</li>)}
            </ul>
          </PlanSection>
        )}
        {str("experiments") && (
          <PlanSection title="Experiments and compute">
            <p className="whitespace-pre-wrap text-ui leading-relaxed text-fg">{str("experiments")}</p>
          </PlanSection>
        )}
        {risks.length > 0 && (
          <PlanSection title="Risks">
            <ul className="list-disc space-y-0.5 pl-4 text-ui leading-relaxed text-fg-muted marker:text-fg-subtle">
              {risks.map((x, i) => <li key={i}>{x}</li>)}
            </ul>
          </PlanSection>
        )}
      </div>
      {latest && part.status === "done" && (
        <div className="mt-4 flex items-center gap-2">
          <Button size="sm" variant="primary" onClick={() => useChats.getState().requestPlanAction(chatId, "run")}>Run this plan</Button>
          <Button size="sm" variant="ghost" onClick={() => useChats.getState().requestPlanAction(chatId, "revise")}>Revise</Button>
          {inPlan && <span className="ml-auto truncate text-xs text-fg-subtle">Running switches this chat from Plan to Auto.</span>}
        </div>
      )}
    </div>
  );
}

// ---------- notices ----------

function noticeTone(n: NoticePart): StatusTone {
  const t = n.title.toLowerCase();
  if (n.kind === "attention") return "warn";
  if (n.kind === "recovered" || n.kind === "started") return "good";
  if (n.kind === "shell_done") return "neutral";
  if (/fail|lost|error/.test(t)) return "bad";
  if (/cancel/.test(t)) return "neutral";
  if (n.kind === "terminal") return "good";
  return "neutral";
}

/** Another model answers than the chosen one: one quiet line, with the way to choose again. */
function ModelNotice({ part, live, last }: { part: NoticePart; live: boolean; last?: boolean }) {
  return (
    <div className="flex min-h-7 min-w-0 items-center gap-2 text-xs text-fg-muted">
      <Cpu aria-hidden className="size-3.5 shrink-0 text-fg-subtle" />
      <span className="min-w-0 [overflow-wrap:anywhere]" title={part.detail?.trim() || undefined}>{part.title}</span>
      {last && (
        <Button size="sm" variant="ghost" className="shrink-0" disabled={live} title={live ? "You can change the model when the agent is idle" : undefined} onClick={openModelPicker}>
          Change model
        </Button>
      )}
    </div>
  );
}

function NoticeCard({ part, at }: { part: NoticePart; at: number }) {
  const failed = part.kind === "terminal" && noticeTone(part) === "bad";
  const d = useDisclosure();
  const detail = part.detail?.trim() ?? "";
  const firstLine = detail.split("\n")[0];
  return (
    <div className="rounded-lg bg-surface shadow-sheet">
      <div className="flex h-10 min-w-0 items-center gap-2.5 pl-3 pr-2">
        <Dot tone={noticeTone(part)} />
        <span className="min-w-0 flex-1 truncate text-ui" title={detail ? `${part.title}\n${detail}` : part.title}>
          <span className="text-fg">{part.title}</span>
          {firstLine && !d.open && <span className="ml-2 text-xs text-fg-subtle">{firstLine}</span>}
        </span>
        {part.runId && (
          <Button size="sm" variant="ghost" className="shrink-0" onClick={() => useApp.getState().openRun(part.runId!)}>
            Open run
          </Button>
        )}
        {detail && (
          <IconButton size="sm" tipSide="bottom" label={d.open ? "Hide details" : "Show details"} aria-expanded={d.open} onClick={d.toggle} className="text-fg-subtle">
            <Chevron open={d.open} />
          </IconButton>
        )}
        <time className="tabular shrink-0 pl-0.5 text-micro text-fg-subtle" dateTime={new Date(at).toISOString()} title={new Date(at).toLocaleString()}>{formatTime(at)}</time>
      </div>
      <Collapse open={d.open} mounted={d.mounted} className="pb-2 pl-7 pr-3">
        <div className="whitespace-pre-wrap break-words text-xs leading-relaxed text-fg-muted">{detail}</div>
      </Collapse>
      {failed && part.runId && <FailureDetails runId={part.runId} className="pb-3 pl-7 pr-3" />}
    </div>
  );
}

function NoticeMessage({ message }: { message: Message }) {
  const cards = message.parts.filter((p): p is NoticePart => p.type === "notice");
  return (
    <div className="animate-lf-rise space-y-1.5" aria-label="Background update">
      {cards.length ? cards.map((p, i) => (p.kind === "model" ? <ModelNotice key={i} part={p} live={false} /> : <NoticeCard key={i} part={p} at={message.createdAt} />)) : (
        <div className="flex h-7 items-center gap-2 px-1.5 text-xs text-fg-subtle">
          <Dot tone="neutral" /> Background update delivered to the agent
        </div>
      )}
    </div>
  );
}

function NothingNew({ message, runIds, children }: { message: Message; runIds?: string[]; children: ReactNode }) {
  const d = useDisclosure();
  const label = runIds?.length ? `No new findings from run ${runIds.join(", ")}` : "No new findings";
  return (
    <div className="animate-lf-rise">
      <DisclosureButton open={d.open} onClick={d.toggle}>
        <span className="truncate">{label}</span>
        <span className="tabular shrink-0 text-micro">· {formatTime(message.createdAt)}</span>
      </DisclosureButton>
      <Collapse open={d.open} mounted={d.mounted} className="pt-2">{children}</Collapse>
    </div>
  );
}

// ---------- message ----------

type Block =
  | Segment
  /** A research sub-agent: a research progress card that never folds away. */
  | { type: "agent"; key: string; part: ToolPart }
  /** A render_ui call: generative UI in the answer. */
  | { type: "genui"; key: string; part: ToolPart };

/** Research sub-agents and render_ui calls leave their step group and stand on their own. */
function blocksOf(list: Segment[]): Block[] {
  const out: Block[] = [];
  for (const s of list) {
    if (s.type !== "group") { out.push(s); continue; }
    let cur: Part[] = [];
    let n = 0;
    const flush = () => {
      if (cur.length) out.push({ type: "group", key: n ? `${s.key}/${n}` : s.key, parts: cur });
      cur = [];
      n++;
    };
    for (const p of s.parts) {
      const genui = p.type === "tool" && p.name === "render_ui" && p.status !== "error" && p.status !== "denied";
      if (p.type === "tool" && (genui || isResearchDelegate(p))) {
        flush();
        out.push({ type: genui ? "genui" : "agent", key: p.id || `${s.key}/${n}p`, part: p });
      } else cur.push(p);
    }
    flush();
  }
  return out;
}

/** update_plan as a chatcn Plan. While the turn runs it is folded: the line above the message box follows it. */
function PlanCard({ items, live, latest }: { items: PlanItem[]; live: boolean; latest: boolean }) {
  const steps: PlanStep[] = items.map((it, i) => ({
    id: String(i),
    title: it.content,
    status: it.status === "completed" ? "done" : it.status === "in_progress" ? "in-progress" : "pending",
  }));
  const current = items.findIndex((it) => it.status === "in_progress");
  return (
    <Plan
      title="Plan"
      steps={steps}
      state={items.every((it) => it.status === "completed") ? "done" : "running"}
      currentStepId={current >= 0 ? String(current) : undefined}
      collapsible
      defaultOpen={!live && latest}
    />
  );
}

/** Links in tool results and answers open in the system browser, never in the app window. */
function openLinksOutside(e: MouseEvent<HTMLDivElement>) {
  const a = (e.target as HTMLElement).closest?.("a[href]") as HTMLAnchorElement | null;
  if (!a || !e.currentTarget.contains(a)) return;
  e.preventDefault();
  e.stopPropagation();
  safeOpen(a.getAttribute("href") ?? undefined);
}

function AssistantParts({ message, chatId, live, last }: { message: Message; chatId: string; live: boolean; last?: boolean }) {
  // The plan is one card where it first appeared, with its latest items.
  const plans = message.parts.filter((p): p is ToolPart => p.type === "tool" && p.name === "update_plan" && p.status !== "error");
  const plan = plans.length ? planItems(plans[plans.length - 1]) : [];
  const list = blocksOf(segments(message.parts, live));
  const end = list[list.length - 1];
  const answer = end?.type === "text" ? end.text : "";
  const lastGroup = list.map((b) => b.type).lastIndexOf("group");
  const span = live ? null : workSpan(message.parts, message.createdAt);
  // Only the built-in agent's own edits are kept for undoing.
  const undoable = message.parts.some((p) => p.type === "tool" && p.status === "done" && (p.name === "edit_file" || p.name === "write_file"));
  const undone = message.parts.some((p) => p.type === "text" && p.text.includes("_The user undid the file changes of this answer"));
  // Parts have no ids of their own (reasoning); the message and the position are stable.
  const keyOf = (p: Part) => `${message.id}:${message.parts.indexOf(p)}`;
  return (
    <AnswerSelection chatId={chatId} disabled={live} className="group/answer group/message min-w-0 space-y-3" onClickCapture={openLinksOutside}>
      {list.map((s, i) => {
        switch (s.type) {
          case "text": return (
            // Only the text that ends the turn is read out: narration that a tool step follows is
            // not last when its streaming stops, so it stays quiet.
            <Markdown key={s.key} text={s.text} streaming={live && i === list.length - 1} announce={i === list.length - 1} />
          );
          case "plan": return plan.length ? <PlanCard key={s.key} items={plan} live={live} latest={!!last} /> : null;
          case "group": return <StepGroup key={s.key} parts={s.parts} live={live} current={live && i === lastGroup && i === list.length - 1} keyOf={keyOf} />;
          case "agent": return <ResearchAgentCard key={s.key} part={s.part} live={live} />;
          case "genui": return <GenUIPart key={s.key} part={s.part} chatId={chatId} live={live} />;
          case "run": return <RunCard key={s.key} runId={s.runId} />;
          case "block":
            if (s.part.type === "error") return <ErrorNote key={s.key} error={s.part.text} />;
            if (s.part.type === "said") return <UserBubble key={s.key} raw={s.part.text} />;
            if (s.part.type === "notice" && s.part.kind === "model") return <ModelNotice key={s.key} part={s.part} live={live} last={last} />;
            if (s.part.type === "notice") return <NoticeCard key={s.key} part={s.part} at={message.createdAt} />;
            return s.part.type === "tool" ? <PlanProposalCard key={s.key} part={s.part} chatId={chatId} latest={!!last && !live} /> : null;
        }
      })}
      {!live && <TurnFiles message={message} chatId={chatId} undoable={undoable} undone={undone} />}
      {!live && (answer || (span != null && span >= 1000)) && (
        <div className="!mt-1.5 flex min-h-7 items-center gap-1.5 text-xs text-fg-subtle">
          {span != null && span >= 1000 && <span className="tabular pl-0.5">Worked for {formatClock(span)}</span>}
          {/* The answer's actions: shown while the answer is hovered or one of them has focus. */}
          {answer && (
            <MessageActions visible={false} className="ms-0">
              <MessageActionCopy value={answer} label="Copy answer" />
            </MessageActions>
          )}
        </div>
      )}
    </AnswerSelection>
  );
}

/** What the user wrote, with its attachments and mentions as chips. */
function UserBubble({ raw }: { raw: string }) {
  const { text: body, paths } = splitAttachments(raw);
  const { text, mentions } = splitMentions(body);
  return (
    <div className="flex animate-lf-rise flex-col items-end gap-1.5">
      {(paths.length > 0 || mentions.length > 0) && (
        <div className="flex max-w-[85%] flex-wrap justify-end gap-1.5">
          {mentions.map((m) => <MentionChip key={`${m.kind}:${m.name}`} m={m} />)}
          {paths.map((p) => <AttachmentChip key={p} path={p} />)}
        </div>
      )}
      {text.trim() && (
        <div className="max-w-[85%] whitespace-pre-wrap break-words rounded-xl bg-surface-2 px-4 py-2.5 text-read leading-relaxed text-fg">
          {text}
        </div>
      )}
    </div>
  );
}

function MessageViewImpl({
  message, chatId, live = false, noticeRunIds, last,
}: { message: Message; chatId: string; live?: boolean; noticeRunIds?: string[]; last?: boolean }) {
  if (message.hidden) return <NoticeMessage message={message} />;
  if (message.role === "user") {
    return <UserBubble raw={message.parts.map((p) => ("text" in p ? p.text : "")).join("\n")} />;
  }
  if (!live && isNothingNew(message)) {
    return (
      <NothingNew message={message} runIds={noticeRunIds}>
        <AssistantParts message={message} chatId={chatId} live={false} />
      </NothingNew>
    );
  }
  return <div className="animate-lf-rise"><AssistantParts message={message} chatId={chatId} live={live} last={last} /></div>;
}

const MessageView = memo(MessageViewImpl);
export default MessageView;
