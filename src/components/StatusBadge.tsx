// What a chat's agent is doing right now, as a 6px dot plus a word. Idle renders nothing.
// Built on the shared Dot / Status (ui.tsx), so it reads the same as run and setup states.
import type { ChatState, ChatStatus } from "../lib/api";
import { JOB_WORD, askReason, jobState } from "../lib/jobs";
import { Dot, Status, cn, type StatusTone } from "./ui";

type Busy = Exclude<ChatState, "idle">;

const META: Record<Busy, { label: string; tone: StatusTone }> = {
  thinking: { label: "Thinking", tone: "live" },
  running_tools: { label: JOB_WORD.working, tone: "live" },
  waiting_approval: { label: JOB_WORD.needs, tone: "warn" },
  waiting_run: { label: JOB_WORD.waiting, tone: "neutral" },
  paused: { label: JOB_WORD.paused, tone: "neutral" },
  error: { label: JOB_WORD.failed, tone: "bad" },
};

/**
 * `variant="pill"` (default): dot + word, for headers and the composer. Never pulses (headers stay still).
 * `variant="icon"`: the dot only (the word is the tooltip and accessible name), for dense list rows;
 * a live state pulses there.
 * When `showMessage` is set, the backend's message (e.g. "Reviewing new results") follows the word as
 * a quieter detail that truncates.
 */
export default function StatusBadge({
  status, variant = "pill", showMessage, className,
}: { status?: ChatStatus | ChatState | null; variant?: "pill" | "icon"; showMessage?: boolean; className?: string }) {
  const own: ChatState = !status ? "idle" : typeof status === "string" ? status : status.state;
  // A chat that says paused because nobody answered still needs the person.
  const asks = typeof status === "object" && jobState(status) === "needs";
  const state: ChatState = asks ? "waiting_approval" : own;
  if (state === "idle" || !(state in META)) return null;
  const m = META[state as Busy];
  const said = typeof status === "object" ? status?.message?.trim() ?? "" : "";
  const msg = asks ? askReason(said) : said;
  const tip = msg ? `${m.label}: ${msg}` : m.label;

  if (variant === "icon") {
    return (
      <span role="status" aria-label={tip} title={tip} className={cn("inline-flex size-3 shrink-0 items-center justify-center", className)}>
        <Dot tone={m.tone} pulse={m.tone === "live"} />
      </span>
    );
  }
  return (
    <span role="status" title={tip} className={cn("inline-flex h-5 min-w-0 max-w-full items-center", className)}>
      <Status tone={m.tone} detail={showMessage && state !== "error" ? msg : undefined}>{m.label}</Status>
    </span>
  );
}
