// Which runs belong together in the list: one training that was continued, and one sweep. No runtime dependencies
// outside this folder, tested.
import type { Run } from "./api";
import { continuesFrom, runTitle } from "./runFacts.ts";
import { commandDiffs, isSetting, lowerIsBetter, settings } from "./sweep.ts";

type R = Pick<Run, "id" | "command" | "createdAt" | "backend" | "chatId"> & { handle: Record<string, unknown> };

/** The runs of one training, oldest first: what `run` goes on from, itself, and what went on from it (the newest). */
export function chainOf<T extends R>(run: T, runs: T[]): T[] {
  const byId = new Map(runs.map((r) => [r.id, r]));
  const chain = [run];
  const seen = new Set([run.id]);
  const add = (r: T | undefined, at: "start" | "end") => {
    if (!r || seen.has(r.id)) return false;
    seen.add(r.id);
    if (at === "start") chain.unshift(r); else chain.push(r);
    return true;
  };
  while (add(byId.get(continuesFrom(chain[0]) ?? ""), "start"));
  while (add(nextOf(chain[chain.length - 1].id, runs)[0], "end"));
  return chain;
}

/** The runs that go on from this one, newest first. */
export const nextOf = <T extends R>(id: string, runs: T[]): T[] =>
  runs.filter((r) => r.id !== id && continuesFrom(r) === id).sort((a, b) => b.createdAt - a.createdAt);

export interface Group<T> { id: string; kind: "chain" | "sweep"; title: string; /** Newest first. */ runs: T[] }
export type Item<T> = { run: T } | { group: Group<T> };

/** Runs of one sweep start one after the other; a run launched much later is a new idea. */
const SWEEP_GAP = 10 * 60_000;

/** What stays the same in every run of a sweep: the script, its other words, and which settings are given. */
function shape(r: R): string {
  const s = [...settings(r.command)];
  const words = s.map(([k, v]) => (k.startsWith("#") ? `#${v}` : k));
  return [r.backend, r.chatId ?? "", ...words].join("\u0000");
}

/** The settings that differ between these commands, by name. */
function differing(commands: string[]): string[] {
  const maps = commands.map(settings);
  const keys = [...new Set(maps.flatMap((m) => [...m.keys()]))];
  return keys.filter((k) => !k.startsWith("#") && new Set(maps.map((m) => m.get(k))).size > 1);
}

const NAMES = /^(run|exp|experiment)?[_-]?(name|id)$|dir$|^out(put)?$/i;

/** The list of runs (newest first) with the runs of one training or one sweep folded together, each at its newest run. */
export function groupRuns<T extends R>(runs: T[]): Item<T>[] {
  const of = new Map<string, Group<T>>();
  // Continued trainings first: everything reached from the same first run.
  const byId = new Map(runs.map((r) => [r.id, r]));
  const root = (r: T): string => {
    const seen = new Set<string>();
    let id = r.id;
    for (let at: T | undefined = r; at && !seen.has(at.id);) {
      seen.add(at.id);
      id = at.id;
      // A first run that is gone still holds its continuations together.
      const from = continuesFrom(at);
      if (from) id = from;
      at = from ? byId.get(from) : undefined;
    }
    return id;
  };
  const roots = new Map<string, T[]>();
  for (const r of runs) { const id = root(r); roots.set(id, [...(roots.get(id) ?? []), r]); }
  for (const [id, list] of roots) {
    if (list.length < 2) continue;
    const g: Group<T> = { id, kind: "chain", title: runTitle(list[0]), runs: list };
    for (const r of list) of.set(r.id, g);
  }
  // Then sweeps: the same command with other values, started close together.
  const open = new Map<string, T[]>();
  const close = (list: T[]) => {
    const keys = differing(list.map((r) => r.command));
    if (list.length < 2 || !keys.length) return;
    const real = keys.filter((k) => !NAMES.test(k));
    const newest = list.slice().reverse();
    const g: Group<T> = { id: list[0].id, kind: "sweep", title: `Sweep of ${(real.length ? real : keys).slice(0, 3).join(", ")}`, runs: newest };
    for (const r of list) of.set(r.id, g);
  };
  for (const r of runs.slice().sort((a, b) => a.createdAt - b.createdAt)) {
    if (of.has(r.id)) continue;
    const key = shape(r);
    const list = open.get(key);
    if (list && r.createdAt - list[list.length - 1].createdAt <= SWEEP_GAP) list.push(r);
    else { if (list) close(list); open.set(key, [r]); }
  }
  for (const list of open.values()) close(list);

  const out: Item<T>[] = [];
  const done = new Set<string>();
  for (const r of runs) {
    const g = of.get(r.id);
    if (!g) out.push({ run: r });
    else if (!done.has(g.id)) { done.add(g.id); out.push({ group: g }); }
  }
  return out;
}

/** Names for runs shown together: the title, plus what the command does differently where titles repeat. */
export function distinctNames(runs: Pick<R, "command" | "handle">[]): string[] {
  const titles = runs.map(runTitle);
  const diffs = commandDiffs(runs.map((r) => r.command));
  return titles.map((t, i) => {
    if (titles.indexOf(t) === titles.lastIndexOf(t)) return t;
    return diffs[i] && diffs[i] !== t ? `${t} (${diffs[i]})` : t;
  });
}

type Scored = R & Pick<Run, "projectId" | "status" | "metrics">;

/** The metric runs are ranked by: the goal's, else validation loss, loss, a score. */
export function mainMetric(metrics: Record<string, number> | null | undefined, goal?: string | null): string | null {
  const keys = Object.keys(metrics ?? {}).filter((k) => k !== "step" && !isSetting(k) && Number.isFinite(metrics![k])).sort();
  return keys.find((k) => k.toLowerCase() === goal?.toLowerCase()) ?? keys.find((k) => /(val|eval).*loss/i.test(k))
    ?? keys.find((k) => /loss/i.test(k)) ?? keys.find((k) => /acc|f1|auc|bleu/i.test(k)) ?? null;
}

/** The finished run to compare this one with: the one with the best last value of the same metric, itself left out. */
export function bestOther<T extends Scored>(run: T, runs: T[], goal?: { metric: string; direction: "max" | "min" } | null): T | null {
  const k = mainMetric(run.metrics, goal?.metric);
  if (!k) return null;
  const low = goal && k.toLowerCase() === goal.metric.toLowerCase() ? goal.direction === "min" : lowerIsBetter(k);
  const same = new Set(chainOf(run, runs).map((r) => r.id));
  let best: T | null = null;
  for (const r of runs) {
    if (same.has(r.id) || r.projectId !== run.projectId || r.status !== "succeeded" || !Number.isFinite(r.metrics?.[k])) continue;
    if (!best || (low ? r.metrics[k] < best.metrics[k] : r.metrics[k] > best.metrics[k])) best = r;
  }
  return best;
}
