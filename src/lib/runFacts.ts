// What a run's numbers say, in the words and shapes the Runs pages show: its name, where its steps went, and each
// metric split where training began again. No runtime dependencies outside this folder, tested.
import type { InvalidValues, MetricPoint, Run, RunFacts, RunFailure, RunStatus, StepReset } from "./api";
import { settings } from "./sweep.ts";

type Named = Pick<Run, "command"> & { handle?: Record<string, unknown> };

const ENDED: RunStatus[] = ["succeeded", "diverged", "failed", "cancelled", "lost"];
const ended = (s: RunStatus) => ENDED.includes(s);

// ---------- names ----------

const NAME_KEYS = ["run_name", "exp_name", "experiment_name", "name", "run_id"];
const DIR_KEYS = ["output_dir", "out_dir", "save_dir", "run_dir", "logging_dir", "log_dir", "out"];

/** The name a command gives its own run (`run_name=ladder_G`, `--name x`), else the last folder of its output path. As `run_name` in compute/mod.rs. */
export function scriptName(command: string): string | null {
  const set = [...settings(command)];
  const get = (names: string[]) => {
    for (const n of names) {
      const v = set.find(([k]) => k.toLowerCase().replace(/-/g, "_") === n)?.[1].trim();
      if (v && v !== "on") return v;
    }
    return null;
  };
  const name = get(NAME_KEYS);
  if (name) return name;
  const dir = get(DIR_KEYS)?.replace(/[/\\]+$/, "").split(/[/\\]/).pop();
  return dir && !dir.startsWith(".") ? dir : null;
}

const label = (r: Named) => (typeof r.handle?.label === "string" && r.handle.label.trim()) || null;

/** What a run is called: the name its script uses, else the note given at launch, else its command. */
export const runTitle = (r: Named): string => scriptName(r.command) ?? label(r) ?? (r.command || "Run");
/** The note given at launch, when the title does not say it already. */
export const runNote = (r: Named): string | null => { const l = label(r); return l && l !== runTitle(r) ? l : null; };
/** The title is a command: shown in the code font. */
export const titleIsCommand = (r: Named) => !scriptName(r.command) && !label(r);

// ---------- steps ----------

export const fmtStep = (v: number) => v.toLocaleString("en-US", { maximumFractionDigits: 2 });

const restarts = (f?: RunFacts | null): StepReset[] => (f?.resets ?? []).filter((r) => r.kind === "restart");

/** "Restarted at step 0 (was at 900)". */
export const resetText = (r: { from: number; to: number }) => `Restarted at step ${fmtStep(r.to)} (was at ${fmtStep(r.from)})`;

/** Where a run's steps went: "step 0 to 42,450", "step 500 to 900, then 0 to 400". Null when it logged none. */
export function stepRange(r: { facts?: RunFacts | null; metrics?: Record<string, number> | null }): string | null {
  const f = r.facts;
  const last = f?.lastStep ?? (typeof r.metrics?.step === "number" ? r.metrics.step : null);
  if (last == null) return null;
  const first = f?.firstStep;
  const span = (a: number, b: number) => (a === b ? fmtStep(a) : `${fmtStep(a)} to ${fmtStep(b)}`);
  if (first == null) return `step ${fmtStep(last)}`;
  const back = restarts(f);
  if (back.length === 1) return `step ${span(first, back[0].from)}, then ${span(back[0].to, last)}`;
  if (back.length > 1) return `step ${span(back[back.length - 1].to, last)} after ${back.length} restarts`;
  // Steps that count from 0 in each epoch end wherever the last epoch stopped.
  return `step ${span(first, Math.max(last, f?.maxStep ?? last))}`;
}

/** One or two words for a list row when a run's numbers need a look; null when they do not. */
export function healthWord(f?: RunFacts | null): string | null {
  if (!f) return null;
  if (f.startedOver) return "Started over";
  if (restarts(f).length) return "Restarted";
  if (f.resets.some((r) => r.kind === "unclear")) return "May have restarted";
  if (f.invalid.some((i) => i.recoveredAt == null)) return "Invalid value";
  if (f.invalid.length) return "Invalid value, recovered";
  return f.health.level === "bad" || f.health.level === "warn" ? f.health.text : null;
}

/** "Invalid value at step 400, recovered at step 500". */
export function invalidText(i: InvalidValues): string {
  const what = i.count > 1 ? `${fmtStep(i.count)} invalid values` : "Invalid value";
  const at = i.step != null ? `${i.count > 1 ? " from" : " at"} step ${fmtStep(i.step)}` : "";
  return `${what}${at}, ${i.recoveredAt != null ? `recovered at step ${fmtStep(i.recoveredAt)}` : "not recovered"}`;
}

// ---------- ending, stopping, going on ----------

/** The exit code says something: never for a run the user stopped, whose code only says that it was ended. */
export const showExitCode = (r: Pick<Run, "status" | "exitCode">) =>
  r.exitCode != null && r.status !== "cancelled" && (r.exitCode !== 0 || r.status === "failed" || r.status === "lost");

/** Asked to stop, and still saving (on this PC and on Kaggle). Stop now ends it at once. */
export const isStopping = (r: Pick<Run, "status"> & { handle?: Record<string, unknown> }) => !ended(r.status) && typeof r.handle?.stoppingAt === "number";

/** A run older than this is asked about before it is stopped. */
export const ASK_AFTER_MS = 3 * 60_000;
export const askBeforeStop = (r: Pick<Run, "startedAt" | "createdAt">, now: number) => now - (r.startedAt ?? r.createdAt) > ASK_AFTER_MS;

const runId = (v: unknown, k: string) => {
  const id = (v as Record<string, unknown> | null | undefined)?.[k];
  return typeof id === "string" && id ? id : null;
};
/** The run this one goes on from. */
export const continuesFrom = (r: { handle?: Record<string, unknown> }) => runId(r.handle?.continues, "from") ?? runId(r.handle?.resume, "from");

/** Offering Continue makes sense: no other run goes on from this one already, or none that got any further. */
export function canGoOn(run: Pick<Run, "id" | "status" | "facts" | "metrics">, next: Pick<Run, "status" | "facts" | "metrics">[]): boolean {
  if (!ended(run.status)) return false;
  const at = (r: Pick<Run, "facts" | "metrics">) => r.facts?.lastStep ?? r.metrics?.step ?? -1;
  return !next.some((n) => !ended(n.status) || at(n) > at(run));
}

/** What the agent is asked about a failed run. The user reads it and sends it. */
export function fixMessage(run: Pick<Run, "id" | "command" | "status"> & { handle?: Record<string, unknown> }, why?: Pick<RunFailure, "title" | "evidence" | "cause"> | null): string {
  const lines = [
    `Run ${run.id} (${runTitle(run)}) ${run.status === "diverged" ? "ended with an invalid loss" : "failed"}. Read its log, find the cause and fix it. Show me what you changed before you start it again.`,
    "",
    `Command: ${run.command}`,
  ];
  if (why) lines.push(`Labmoss read from the log: ${why.title}. ${why.cause}`);
  if (why?.evidence) lines.push(...why.evidence.trim().split("\n").slice(-6).map((l) => `> ${l}`));
  return lines.join("\n");
}

// ---------- metric series ----------

export interface Point { x: number; y: number; /** The step the script logged. */ step: number }
/** One attempt: from a start (or a restart) to where the steps went back. */
export interface Segment {
  /** Finite points in x order, broken where values were invalid. */
  pieces: Point[][];
  /** First and highest step. */
  from: number; to: number;
  /** How it began: the first one, after a restart, or in a run that goes on from the one before. */
  start: "first" | "restart" | "joined" | "unclear";
}
export interface Series {
  key: string;
  /** x is the step; otherwise the number of the point. */
  usesStep: boolean;
  segments: Segment[];
  /** Epochs or stages that each counted their steps from the start; x counts on across them. */
  phases: number;
  total: number;
  invalid: InvalidValues[];
  /** The last finite value logged, whatever its step. */
  last: number | null;
  min: number | null; max: number | null;
}
/** The points of one run, in the order they were logged. */
export interface Part { points: MetricPoint[]; resets?: StepReset[] }

/** An evaluation line that arrives a step or two late is not a restart (LATE in run_facts.rs). */
const LATE = 2;

const isStep = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** Whether the steps that went back at time `t` were a restart or a new epoch or stage, as Labmoss judged it. */
function resetKind(resets: StepReset[] | undefined, t: number): StepReset["kind"] {
  if (!resets?.length) return "restart";
  let hit = resets[0];
  for (const r of resets) if (r.t <= t) hit = r;
  return hit.kind;
}

interface Attempt { start: Segment["start"]; from: number; to: number; rows: { x: number; y: number | null; step: number }[] }

function oneSeries(key: string, parts: Part[]): Series {
  const rows = parts.map((p) => p.points);
  const steps = new Set<number>();
  let stepped = true, total = 0;
  for (const r of rows) for (const p of r) { total++; if (isStep(p.step)) steps.add(p.step); else stepped = false; }
  // The step is x when it says something: present on every point, and not the same on all of them.
  const usesStep = stepped && (steps.size > 1 || total === 1);
  const s: Series = { key, usesStep, segments: [], phases: 0, total, invalid: [], last: null, min: null, max: null };
  let n = 0;
  rows.forEach((points, i) => {
    let seg: Attempt | null = null;
    let shift = 0, at = 0, fresh = true;
    let open: InvalidValues | null = null;
    let again: "restart" | "unclear" = "restart";
    const close = (seg: Attempt | null) => {
      if (!seg) return;
      // Late lines are put in their place, inside this attempt only.
      seg.rows.sort((a, b) => a.x - b.x);
      const pieces: Point[][] = [];
      let piece: Point[] = [];
      for (const r of seg.rows) {
        if (r.y != null) { if (!piece.length) pieces.push(piece); piece.push({ x: r.x, y: r.y, step: r.step }); } else piece = [];
      }
      if (pieces.length) s.segments.push({ pieces, from: seg.from, to: seg.to, start: seg.start });
    };
    for (const p of points) {
      const step = usesStep ? p.step : n++;
      if (seg && step < at - LATE) {
        const kind = resetKind(parts[i].resets, p.t);
        if (kind === "phase") {
          // The line goes on: the new epoch's steps follow the old one's.
          shift += at + 1 - step;
          s.phases++;
        } else {
          close(seg);
          seg = null;
          shift = 0;
          again = kind;
        }
        at = step;
      }
      if (!seg) {
        seg = { start: !s.segments.length ? "first" : fresh ? "joined" : again, from: step, to: step, rows: [] };
        fresh = false;
        at = step;
      }
      at = Math.max(at, step);
      seg.to = Math.max(seg.to, step);
      const y = typeof p.value === "number" && Number.isFinite(p.value) ? p.value : null;
      seg.rows.push({ x: step + shift, y, step });
      if (y == null) {
        if (open) open.count++;
        else s.invalid.push(open = { key, step: isStep(p.step) ? p.step : null, count: 1, recoveredAt: null });
        continue;
      }
      if (open) { open.recoveredAt = isStep(p.step) ? p.step : null; open = null; }
      s.last = y;
      if (s.min == null || y < s.min) s.min = y;
      if (s.max == null || y > s.max) s.max = y;
    }
    close(seg);
  });
  return s;
}

/** Every metric of a run, or of several runs that each go on from the one before. Never sorted across a restart. */
export function buildSeries(parts: Part[]): Series[] {
  const keys = new Map<string, Part[]>();
  parts.forEach((part, i) => {
    for (const p of part.points) {
      if (!p || typeof p.key !== "string" || p.key === "step") continue;
      let own = keys.get(p.key);
      if (!own) keys.set(p.key, own = parts.map((q) => ({ points: [], resets: q.resets })));
      own[i].points.push(p);
    }
  });
  return [...keys].map(([key, own]) => oneSeries(key, own.filter((p) => p.points.length)));
}

/** For each attempt, whether it leads to the result: the last one, and those that a later one went on from. */
export function currentSegments(segments: Segment[]): boolean[] {
  const out = segments.map(() => true);
  for (let i = segments.length - 2; i >= 0; i--) {
    const next = segments[i + 1];
    out[i] = out[i + 1] && next.start === "joined" && goesOn(segments[i], next);
  }
  return out;
}
/** A run that goes on starts near the end of the one before (its last checkpoint may be some way back). */
const goesOn = (before: Segment, next: Segment) => next.from >= before.to * 0.5 && next.from > 0;

export interface Mark { x: number; from: number; to: number; kind: "restart" | "joined" | "unclear" }
/** Where to say that training began again, or that another run took over. */
export function segmentMarks(segments: Segment[]): Mark[] {
  return segments.slice(1).map((seg, i) => {
    const before = segments[i];
    const on = seg.start === "joined" && goesOn(before, seg);
    const end = before.pieces[before.pieces.length - 1];
    return { x: on ? seg.pieces[0][0].x : end[end.length - 1].x, from: before.to, to: seg.from, kind: on ? "joined" as const : seg.start === "unclear" ? "unclear" as const : "restart" as const };
  });
}

/** Where a logged stage or phase number changes, for the lines drawn through the other charts. Not in attempts that were given up. */
export function stageMarks(series: Series[]): { x: number; text: string }[] {
  const s = series.find((q) => /(^|[_/\-. ])(stage|phase)$/i.test(q.key) && q.usesStep);
  const now = currentSegments(s?.segments ?? []);
  const pts = (s?.segments ?? []).flatMap((g, i) => (now[i] ? g.pieces.flat() : []));
  const word = s && /phase$/i.test(s.key) ? "Phase" : "Stage";
  return pts.flatMap((p, i) => (i && p.y !== pts[i - 1].y ? [{ x: p.x, text: `${word} ${p.y}` }] : []));
}

// ---------- charts to show ----------

export type Split = "training" | "validation" | "test";
const SPLIT: Record<string, Split> = {
  train: "training", training: "training", tr: "training",
  val: "validation", valid: "validation", validation: "validation", eval: "validation", dev: "validation", test: "test",
};

/** "val_loss" is the validation side of "loss". A name without a side counts as training. */
export function splitOf(key: string): { base: string; split: Split } {
  const words = key.toLowerCase().split(/[_/\-. ]+/).filter(Boolean);
  const at = words.findIndex((w) => w in SPLIT);
  if (at < 0 || words.length < 2) return { base: words.join("_"), split: "training" };
  return { base: words.filter((_, i) => i !== at).join("_"), split: SPLIT[words[at]] };
}

/** One chart: a metric, with its validation (and test) line in the same chart. `id` is its first key. */
export interface Panel { id: string; series: Series[] }

/** Series in the order given; training and validation of the same metric share a chart. */
export function panels(series: Series[], alone: (key: string) => boolean): Panel[] {
  const groups = new Map<string, Series[]>();
  for (const s of series) {
    const { base } = splitOf(s.key);
    const id = alone(s.key) ? `=${s.key}` : `${s.usesStep}:${base}`;
    groups.set(id, [...(groups.get(id) ?? []), s]);
  }
  const order: Split[] = ["training", "validation", "test"];
  return [...groups.values()].flatMap((g) => {
    const splits = g.map((s) => splitOf(s.key).split);
    // Two metrics on one side ("loss" and "train_loss") are different things: each keeps its own chart.
    if (g.length > 1 && (new Set(splits).size < g.length || !splits.includes("training"))) return g.map((s) => ({ id: s.key, series: [s] }));
    const sorted = g.slice().sort((a, b) => order.indexOf(splitOf(a.key).split) - order.indexOf(splitOf(b.key).split));
    return [{ id: sorted[0].key, series: sorted }];
  });
}

/** Most charts pinned in one project. */
export const PIN_MAX = 3;
/** Pin or unpin a chart by its metric names. A fourth pin takes the place of the oldest. */
export function togglePin(pins: string[], keys: string[]): string[] {
  return pins.some((p) => keys.includes(p)) ? pins.filter((p) => !keys.includes(p)) : [...pins, keys[0]].slice(-PIN_MAX);
}

/** The metric a project's goal names, as a script may write it ("val/acc" for "val_acc"). */
export const sameMetric = (a: string, b: string) => a.toLowerCase().replace(/[/\-. ]/g, "_") === b.toLowerCase().replace(/[/\-. ]/g, "_");
