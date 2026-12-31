// What a new chat suggests, from the project itself: the run that stopped, the one that failed, the
// notes it has. Pure, tested in tests/suggestions.test.ts.
import type { Run } from "./api";

export type SuggestionKind = "continue" | "explain" | "notes" | "readme" | "compare" | "code";
export interface ProjectSuggestion { kind: SuggestionKind; title: string; prompt: string }

type RunLike = Pick<Run, "id" | "status" | "command" | "createdAt"> & { handle?: Record<string, unknown> };

const nameOf = (r: RunLike) => {
  const label = typeof r.handle?.label === "string" ? r.handle.label.trim() : "";
  const s = (label || r.command || r.id).replace(/\s+/g, " ");
  return s.length > 44 ? `${s.slice(0, 43).trimEnd()}…` : s;
};
/** The same work was finished later, so there is nothing left to continue or explain. */
const settled = (r: RunLike, runs: RunLike[]) => runs.some((x) => x.createdAt > r.createdAt && x.command === r.command && ["succeeded", "running", "queued", "submitting"].includes(x.status));

/** Empty for a project with nothing in it yet: the page then shows general starters. */
export function projectSuggestions(runs: RunLike[], files: string[]): ProjectSuggestion[] {
  const out: ProjectSuggestion[] = [];
  const sorted = runs.slice().sort((a, b) => b.createdAt - a.createdAt);
  const stopped = sorted.find((r) => (r.status === "cancelled" || r.status === "lost") && !settled(r, sorted));
  const failed = sorted.find((r) => (r.status === "failed" || r.status === "diverged") && !settled(r, sorted));
  if (stopped) {
    out.push({
      kind: "continue", title: `Continue ${nameOf(stopped)}`,
      prompt: `Continue the stopped run ${stopped.id} (${nameOf(stopped)}) with its own command, and check that its first step goes on from where it stopped.`,
    });
  }
  if (failed) {
    out.push({
      kind: "explain", title: `Explain why ${nameOf(failed)} failed`,
      prompt: `Explain why run ${failed.id} (${nameOf(failed)}) failed: read its log, name the cause and propose a fix.`,
    });
  }
  const has = (re: RegExp) => files.find((f) => re.test(f));
  const notes = has(/^(notes|todo)\.(md|txt)$/i);
  const readme = has(/^readme(\.(md|txt|rst))?$/i);
  if (notes) out.push({ kind: "notes", title: `Pick up from ${notes}`, prompt: `Read ${notes} and tell me what is still open and what to do next.` });
  if (sorted.filter((r) => r.status === "succeeded").length > 1) {
    out.push({ kind: "compare", title: "Compare my last runs", prompt: "Compare my last finished runs: what differed, which one is best, and what to try next." });
  }
  if (readme) out.push({ kind: "readme", title: "Get to know this project", prompt: `Read ${readme} and the code, then explain what this project does, how it trains and where its metrics are computed.` });
  else if (out.length && files.length) out.push({ kind: "code", title: "Understand the code", prompt: "Read the code and explain the training loop, the data pipeline and where the metrics are computed." });
  else if (has(/\.(py|ipynb|rs|ts|js|jl|r|cpp)$/i)) out.push({ kind: "code", title: "Understand the code", prompt: "Read the code and explain the training loop, the data pipeline and where the metrics are computed." });
  return out.slice(0, 4);
}
