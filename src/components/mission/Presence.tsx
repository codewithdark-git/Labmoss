// Labmoss's character: a cushion of moss with three stalks, the same as on the app's icon. The stalks bend and
// move with its mood, and the mood always comes from facts (lib/mood.ts). One word and one colour go with it.
import type { CSSProperties, ReactNode } from "react";
import { JOB_WORD, type JobState } from "../../lib/jobs";
import { MOOD_WORD, stateMood, type Mood } from "../../lib/mood";
import { cn } from "../ui";

const X = [6.5, 12, 17.5];
/** Where each head is, and how far the stalk bends on its way there. */
type Pose = [x: number, y: number, bend?: number][];
const straight = (...y: number[]): Pose => y.map((v, i) => [X[i], v]);
const RISE = straight(11.5, 8.5, 5.5);
const POSE: Record<Mood, Pose> = {
  rest: RISE, grow: RISE, up: RISE, cheer: RISE, ask: RISE,
  down: straight(5.5, 8.5, 11.5),
  flat: straight(8.5, 8.5, 8.5),
  sleep: straight(14, 13.2, 12.4),
  worse: [[7.7, 6.4, 0.5], [13.6, 9.6, 0.5], [19.5, 12.8, 0.5]],
  // Wilted: the outer two hang to their own side, so that no stalk crosses another.
  upset: [[1.9, 16, 6.6], [12.9, 9.4, 3.6], [22.1, 16, 6.6]],
};
const TONE: Record<Mood, string> = {
  rest: "text-fg-subtle", grow: "text-accent", up: "text-good", down: "text-good", cheer: "text-good",
  flat: "text-fg-muted", worse: "text-warn", ask: "text-warn", upset: "text-danger", sleep: "text-fg-subtle",
};
const stalk = (x: number, [hx, hy, bend = 0]: Pose[number]) => {
  // A bent stalk goes up first, then over: the head hangs `bend` below the top of the curve.
  const top = hy - bend;
  return `M ${x} 18 C ${x} ${bend ? top : (18 + hy) / 2} ${hx} ${bend ? top : (18 + hy) / 2} ${hx} ${hy}`;
};

/** `className` sets the size (size-4 by default). Decorative: put a word beside it, or give it a `label`. */
export function Moss({ mood, className, label, tone, still }: { mood: Mood; className?: string; label?: string; tone?: string; /** No motion of its own: for lists of things that are over. */ still?: boolean }) {
  return (
    <svg
      viewBox="0 0 24 24" data-mood={mood} data-still={still || undefined} role={label ? "img" : undefined} aria-label={label} aria-hidden={label ? undefined : true}
      className={cn("lf-moss size-4 shrink-0 overflow-visible", tone ?? TONE[mood], className)}
    >
      {label && <title>{label}</title>}
      <path d="M2.5 20.5a9.5 5.4 0 0 1 19 0z" fill="currentColor" opacity="0.35" />
      {POSE[mood].map((p, i) => {
        const d = stalk(X[i], p);
        return (
          <g key={i} className="lf-moss-stalk" style={{ "--i": i, transformOrigin: `${X[i]}px 18px` } as CSSProperties}>
            {/* The curve is set as a style too, so that one pose bends into the next. */}
            <path d={d} style={{ d: `path("${d}")` } as CSSProperties} className="lf-moss-line" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
            <circle r="2.3" fill="currentColor" className="lf-moss-head" style={{ transform: `translate(${p[0]}px, ${p[1]}px)` }} />
          </g>
        );
      })}
    </svg>
  );
}

/** The character for a job. A job that waits for a run is calm, not idle, so it keeps the accent colour. */
export function AgentMark({ state, className }: { state: JobState; className?: string }) {
  return <Moss mood={stateMood(state)} className={className} tone={state === "waiting" ? "text-accent lf-moss-breathe" : undefined} />;
}

/** The character with its word, for a run or a result. */
export function MoodLine({ mood, children, className }: { mood: Mood; children?: ReactNode; className?: string }) {
  return (
    <span className={cn("inline-flex min-w-0 items-center gap-1.5 text-xs font-medium", TONE[mood], className)}>
      <Moss mood={mood} /><span className="truncate">{children ?? MOOD_WORD[mood]}</span>
    </span>
  );
}

export function StatePill({ state, children, className }: { state: JobState; children?: ReactNode; className?: string }) {
  return (
    <span className={cn("inline-flex h-6 min-w-0 shrink-0 items-center gap-1.5 rounded-full bg-surface-2 pl-1.5 pr-2.5 text-xs font-medium", state === "waiting" ? "text-accent" : TONE[stateMood(state)], className)}>
      <AgentMark state={state} className="size-3.5" />
      <span className="truncate">{children ?? JOB_WORD[state]}</span>
    </span>
  );
}
