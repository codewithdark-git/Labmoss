// Steps with no text between them, as a chatcn Trace. Finished steps fold behind one TraceGroup
// line ("Ran 3 commands, edited train.py · 1 failed"); what is running or waiting stays in view
// below it and eases in. A lone finished step needs no line. Reasoning keeps its place among steps.
import { useEffect, useRef, useState } from "react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { Trace, TraceConnector, TraceItem } from "@/components/ui/chatcn/trace";
import { TraceGroup } from "@/components/ui/chatcn/trace-group";
import { Reasoning } from "@/components/ui/chatcn/reasoning";
import type { Part } from "../../lib/api";
import { deniedSteps, failedSteps, groupLabel, type ToolPart } from "../../lib/steps";
import { Markdown } from "./SafeMarkdown";
import { ToolStep } from "./ToolStep";
import { SubagentStep } from "./AgentWork";
import { syntaxErrorOf } from "../../lib/chatFacts";
import { describeTool, isEdit, normPath, pathOf, toolTiming } from "./toolView";

// Client-side timing for reasoning (stored parts have no timestamps): first seen thinking, first seen done.
const thoughtTimes = new Map<string, { start: number; end?: number }>();
function thoughtTime(key: string, live: boolean): { startedAt?: number; durationMs?: number } {
  const t = thoughtTimes.get(key);
  if (live) {
    if (!t) thoughtTimes.set(key, { start: Date.now() });
    return { startedAt: thoughtTimes.get(key)!.start };
  }
  if (!t) return {};
  if (t.end == null) t.end = Date.now();
  return { startedAt: t.start, durationMs: Math.max(1000, t.end - t.start) };
}

/**
 * Reasoning as a step: open while it streams, folded once it is done. "Thought for 12 s" only when
 * this window saw it think; a reloaded chat does not know, so it says "Thought process".
 */
function ReasoningStep({ text, live, timeKey }: { text: string; live: boolean; timeKey: string }) {
  const time = thoughtTime(timeKey, live);
  const [open, setOpen] = useState(live);
  useEffect(() => { setOpen(live); }, [live]);
  if (!text.trim()) return null;
  return (
    <Reasoning
      variant="inline"
      state={live ? "streaming" : "done"}
      startedAt={time.startedAt}
      durationMs={time.durationMs}
      doneLabel={time.durationMs == null ? "Thought process" : undefined}
      open={open}
      onOpenChange={setOpen}
    >
      <Markdown text={text} size="sm" streaming={live} className="text-fg-subtle" />
    </Reasoning>
  );
}

const STEP_EASE = [0.22, 1, 0.36, 1] as const;

/** From the first step's start to the last step's end, when the steps know their times. */
function groupSpan(parts: Part[]): number | undefined {
  const t = parts.flatMap((p) => (p.type === "tool" ? [toolTiming(p)] : []));
  const starts = t.flatMap((x) => (x.startedAt ? [x.startedAt] : []));
  const ends = t.flatMap((x) => (x.startedAt && x.durationMs != null ? [x.startedAt + x.durationMs] : []));
  if (!starts.length || !ends.length) return undefined;
  const ms = Math.max(...ends) - Math.min(...starts);
  return ms > 0 ? ms : undefined;
}

/** Files whose last edit in these steps left a syntax error. */
function brokenFiles(parts: Part[]): number {
  const last = new Map<string, boolean>();
  for (const p of parts) if (p.type === "tool" && p.status === "done" && isEdit(p.name)) last.set(normPath(pathOf(p)), !!syntaxErrorOf(p));
  return [...last.values()].filter(Boolean).length;
}

export function StepGroup({ parts, live, current, keyOf }: {
  parts: Part[]; live: boolean;
  /** The group the running turn is working on. */
  current: boolean;
  /** A stable key for a part (its message and position). */
  keyOf: (p: Part) => string;
}) {
  const busy = (p: Part) => live && (p.type === "tool"
    ? p.status === "running" || p.status === "pending_approval"
    : p.type === "reasoning" && current && p === parts[parts.length - 1]);
  const done = parts.filter((p) => !busy(p));
  const active = parts.filter(busy);
  const errors = failedSteps(done);
  const denied = deniedSteps(done);
  const broken = brokenFiles(done);
  const [open, setOpen] = useState(false);
  const reduce = useReducedMotion();
  // A failure opens the group while the agent is on it, and the group closes when the agent moves on.
  const alert = live && current && errors > 0;
  const wasAlert = useRef(false);
  useEffect(() => {
    if (alert !== wasAlert.current) setOpen(alert);
    wasAlert.current = alert;
  }, [alert]);

  const step = (p: Part, now: boolean) =>
    p.type === "tool"
      ? p.name === "delegate" ? <SubagentStep part={p as ToolPart} live={now} /> : <ToolStep part={p as ToolPart} live={now} />
      : p.type === "reasoning" ? <ReasoningStep text={p.text} live={busy(p)} timeKey={keyOf(p)} /> : null;
  const key = (p: Part) => (p.type === "tool" && p.id ? p.id : keyOf(p));
  const said = useStepAnnouncer(parts, live);

  const summary = errors || denied || broken ? (
    <span className="font-sans">
      {errors > 0 && <span className="text-danger">{errors} failed</span>}
      {errors > 0 && denied > 0 && " · "}
      {denied > 0 && <span className="text-warn">{denied} denied</span>}
      {(errors > 0 || denied > 0) && broken > 0 && " · "}
      {broken > 0 && <span className="text-danger">{broken === 1 ? "syntax error" : `${broken} syntax errors`}</span>}
    </span>
  ) : undefined;

  return (
    <>
    {/* Stays mounted while steps move from running to done (they remount there), so the change is heard. */}
    <span className="sr-only" aria-live="polite">{said}</span>
    <Trace>
      {done.length === 1 ? (
        <TraceItem key={key(done[0])}>{step(done[0], live)}</TraceItem>
      ) : done.length > 1 && (
        <TraceGroup status="done" title={groupLabel(done)} summary={summary} durationMs={groupSpan(done)} open={open} onOpenChange={setOpen}>
          {done.map((p) => <TraceItem key={key(p)}>{step(p, live)}</TraceItem>)}
        </TraceGroup>
      )}
      <AnimatePresence initial={false}>
        {active.map((p) => (
          <motion.li
            key={key(p)}
            data-slot="trace-item"
            className="group/trace-item relative min-w-0"
            initial={reduce ? false : { opacity: 0, y: 4 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.18, ease: STEP_EASE }}
          >
            <TraceConnector />
            {step(p, true)}
          </motion.li>
        ))}
      </AnimatePresence>
    </Trace>
    </>
  );
}

const OUTCOME: Partial<Record<ToolPart["status"], string>> = { done: "done", error: "failed", denied: "denied" };

/** A short sentence for the last tool in this group that finished while the turn was live. */
function useStepAnnouncer(parts: Part[], live: boolean): string {
  const seen = useRef<Map<string, ToolPart["status"]> | null>(null);
  const [said, setSaid] = useState("");
  useEffect(() => {
    const first = seen.current === null;
    const map = seen.current ?? new Map<string, ToolPart["status"]>();
    let line = "";
    for (const p of parts) {
      if (p.type !== "tool" || !p.id) continue;
      const before = map.get(p.id);
      map.set(p.id, p.status);
      // Steps already finished when the transcript loaded are not news.
      if (first || !live || before === p.status) continue;
      const outcome = OUTCOME[p.status];
      if (outcome && (before === "running" || before === "pending_approval")) {
        const [verb, what] = describeTool(p.name, p.input, false);
        line = `${verb}${what ? ` ${what.length > 60 ? `${what.slice(0, 59)}…` : what}` : ""}: ${outcome}`;
      }
    }
    seen.current = map;
    if (line) setSaid(line);
  }, [parts, live]);
  return said;
}
