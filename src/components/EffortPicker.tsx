// Effort and AutoResearch for the composer toolbar: a button that opens a horizontal slider (Low →
// Medium → High → XHigh → Ultra), and next to it the AutoResearch switch, which works at every level.
import { useEffect, useRef, useState } from "react";
import { FlaskConical } from "lucide-react";
import { AUTORESEARCH_HINT, EFFORT_INFO, type Effort } from "../lib/api";
import { Popover } from "./PermissionPicker";
import { Button, Tooltip, cn } from "./ui";

export const EFFORT_ORDER: Effort[] = ["low", "medium", "high", "xhigh", "ultra"];
const TICK: Record<Effort, string> = { low: "Low", medium: "Medium", high: "High", xhigh: "XHigh", ultra: "Ultra" };

/** Five small bars, filled up to the level. */
function Meter({ level }: { level: Effort }) {
  const n = EFFORT_ORDER.indexOf(level) + 1;
  return (
    <span className="inline-flex h-3 items-end gap-[2px]" aria-hidden>
      {EFFORT_ORDER.map((_, i) => (
        <span
          key={i}
          className={cn("w-[3px] rounded-[1px]", i < n ? "bg-current" : "bg-fg-subtle/35")}
          style={{ height: `${4 + i * 2}px` }}
        />
      ))}
    </span>
  );
}

export function normalizeEffort(e?: string | null): Effort {
  return (EFFORT_ORDER as string[]).includes(e ?? "") ? (e as Effort) : "medium";
}

/**
 * The horizontal effort slider: a native range input (keyboard and screen readers) laid over a drawn
 * thin track with stops, a 14px thumb and clickable tick labels.
 */
export function EffortSlider({ value, onChange, disabled }: { value: Effort; onChange: (e: Effort) => void; disabled?: boolean }) {
  const i = EFFORT_ORDER.indexOf(value);
  const last = EFFORT_ORDER.length - 1;
  const pct = (i / last) * 100;
  return (
    <div className={cn("min-w-0 flex-1", disabled && "opacity-50")}>
      {/* 7px inset on both sides so the thumb's centre lands exactly on the first and last stop. */}
      <div className="relative h-5 px-[7px]">
        <div className="relative h-full">
          <div className="absolute inset-x-0 top-1/2 h-[3px] -translate-y-1/2 rounded-full bg-surface-3" />
          <div
            className="absolute left-0 top-1/2 h-[3px] -translate-y-1/2 rounded-full bg-fg transition-[width] duration-150 ease-[var(--ease-out)]"
            style={{ width: `${pct}%` }}
          />
          {EFFORT_ORDER.map((e, k) => (
            <span
              key={e}
              aria-hidden
              className={cn("absolute top-1/2 size-[5px] -translate-x-1/2 -translate-y-1/2 rounded-full", k <= i ? "bg-fg" : "bg-fg-subtle/50")}
              style={{ left: `${(k / last) * 100}%` }}
            />
          ))}
          <input
            type="range"
            min={0}
            max={last}
            step={1}
            value={i}
            disabled={disabled}
            onChange={(e) => onChange(EFFORT_ORDER[Number(e.target.value)])}
            aria-label="Effort"
            aria-valuetext={EFFORT_INFO[value].label}
            className="peer absolute -inset-x-[7px] inset-y-0 z-10 m-0 cursor-pointer opacity-0 disabled:cursor-default"
          />
          <span
            aria-hidden
            className="pointer-events-none absolute top-1/2 size-3.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-fg shadow-[0_0_0_2px_var(--lf-raised),0_1px_3px_rgb(0_0_0/0.25)] transition-[left] duration-150 ease-[var(--ease-out)] peer-focus-visible:ring-2 peer-focus-visible:ring-ring peer-focus-visible:ring-offset-2 peer-focus-visible:ring-offset-raised"
            style={{ left: `${pct}%` }}
          />
        </div>
      </div>
      <div className="relative mt-1 h-4">
        {EFFORT_ORDER.map((e, k) => (
          <button
            key={e}
            type="button"
            tabIndex={-1}
            disabled={disabled}
            onClick={() => onChange(e)}
            className={cn(
              "absolute top-0 whitespace-nowrap text-micro leading-4 transition-colors duration-150",
              k === 0 ? "left-0" : k === last ? "right-0" : "-translate-x-1/2",
              k === i ? "font-medium text-fg" : "text-fg-subtle hover:text-fg-muted",
            )}
            style={k === 0 || k === last ? undefined : { left: `calc(7px + (100% - 14px) * ${k / last})` }}
          >
            {TICK[e]}
          </button>
        ))}
      </div>
    </div>
  );
}

function arConfirmed(chatId: string) {
  try { return localStorage.getItem(`lf.yolo.ar.${chatId}`) === "1"; } catch { return false; }
}
function rememberAr(chatId: string) {
  try { localStorage.setItem(`lf.yolo.ar.${chatId}`, "1"); } catch { /* ignore */ }
}

/** AutoResearch on or off, in plain sight next to the effort. The first time in a chat it says what it does. */
export function AutoResearchSwitch({ chatId, on, onChange, planMode, disabled }: {
  chatId: string; on: boolean; onChange: (on: boolean) => void;
  /** Plan mode changes nothing, so there is nothing to iterate on. */
  planMode?: boolean; disabled?: boolean;
}) {
  const [asking, setAsking] = useState(false);
  useEffect(() => { setAsking(false); }, [chatId]);
  const press = (open: boolean) => {
    if (!open) return setAsking(false);
    if (on) return onChange(false);
    if (arConfirmed(chatId)) return onChange(true);
    setAsking(true);
  };
  const off = disabled || planMode;
  return (
    <Tooltip suppress={asking} className="min-w-0" content={planMode ? "AutoResearch is paused in Plan mode" : <>AutoResearch is {on ? "on" : "off"}. {AUTORESEARCH_HINT}</>}>
      <Popover
        open={asking}
        onOpenChange={press}
        disabled={off}
        triggerLabel={`AutoResearch: ${on ? "on" : "off"}`}
        triggerClass={on ? "text-accent hover:text-accent" : undefined}
        trigger={<><FlaskConical className="size-3.5 shrink-0" />{on && <span className="hidden @2xl:inline">AutoResearch</span>}</>}
        panelClass="w-[400px]"
      >
        <div className="p-2">
          <div className="text-ui font-medium text-fg">Turn on AutoResearch in this chat?</div>
          <div className="mt-1.5 space-y-1.5 text-xs leading-relaxed text-fg-muted">
            <p>
              The agent works on its own toward the project's research goal: it proposes an idea, edits the code, launches a run,
              keeps or discards it by the goal metric, and repeats, up to the experiment budget on the Research page.
            </p>
            <p>
              With Auto permissions, edits inside the project and runs of a project script (like <code className="rounded-md bg-surface-2 px-1 font-mono text-micro text-fg-muted">python train.py</code>) go
              ahead without asking; in a local project those runs execute code the agent wrote on this PC. Shell commands and other run
              commands still ask. Kaggle GPUs are used only if you allowed them there.
            </p>
          </div>
          <div className="mt-3 flex justify-end gap-1.5">
            <Button size="sm" variant="ghost" autoFocus onClick={() => setAsking(false)}>Cancel</Button>
            <Button size="sm" variant="primary" onClick={() => { rememberAr(chatId); setAsking(false); onChange(true); }}>
              Turn on AutoResearch
            </Button>
          </div>
        </div>
      </Popover>
    </Tooltip>
  );
}

export default function EffortPicker({ chatId, value, onChange, disabled }: {
  chatId: string; value?: string | null; onChange: (e: Effort) => void; disabled?: boolean;
}) {
  const saved = normalizeEffort(value);
  // The slider moves at once (optimistic); the save goes out after the pointer settles, so dragging
  // across several stops sends one change and the menu stays open while it saves.
  const [effort, setEffort] = useState<Effort>(saved);
  const pending = useRef<number | undefined>(undefined);
  const latest = useRef(onChange);
  latest.current = onChange;
  const target = useRef<Effort | null>(null);
  useEffect(() => { if (target.current == null) setEffort(saved); }, [saved]);
  const flush = () => {
    window.clearTimeout(pending.current);
    const t = target.current;
    target.current = null;
    if (t && t !== saved) latest.current(t);
  };
  const pick = (e: Effort) => {
    setEffort(e);
    target.current = e;
    window.clearTimeout(pending.current);
    pending.current = window.setTimeout(flush, 250);
  };
  // Send a pending change when the picker unmounts; drop it when another chat opens (the new
  // chat's onChange must not receive the old chat's effort).
  const flushRef = useRef(flush);
  flushRef.current = flush;
  const chatRef = useRef(chatId);
  chatRef.current = chatId;
  useEffect(() => {
    const id = chatId;
    return () => {
      if (chatRef.current === id) flushRef.current();
      else { window.clearTimeout(pending.current); target.current = null; }
    };
  }, [chatId]);
  const [open, setOpen] = useState(false);
  useEffect(() => { if (!open) flushRef.current(); }, [open]);

  return (
    <Tooltip suppress={open} className="min-w-0" content={`Effort: ${EFFORT_INFO[effort].label}. ${EFFORT_INFO[effort].hint}`}>
    <Popover
      open={open}
      onOpenChange={setOpen}
      disabled={disabled}
      triggerLabel={`Effort: ${EFFORT_INFO[effort].label}`}
      trigger={<Meter level={effort} />}
      panelClass="w-[320px]"
    >
      <div className="px-2 pb-2 pt-1.5">
        <div className="mb-1.5 text-xs font-medium text-fg-subtle">Effort</div>
        <EffortSlider value={effort} onChange={pick} disabled={disabled} />
        <p className="mt-3.5 text-xs leading-snug text-fg-muted">{EFFORT_INFO[effort].hint}</p>
      </div>
    </Popover>
    </Tooltip>
  );
}
