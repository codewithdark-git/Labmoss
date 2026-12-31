// The order a turn is shown in: a group of steps, what the agent said, the next group of steps.
// Pure functions, tested in tests/steps.test.ts.
import type { Part } from "./api";
import { hideToolText } from "./toolText.ts";

export type ToolPart = Extract<Part, { type: "tool" }>;

export type Segment =
  /** Commands, reads, edits and thinking with no text between them. */
  | { type: "group"; key: string; parts: Part[] }
  /** What the agent said. */
  | { type: "text"; key: string; text: string }
  /** The plan checklist, shown once where it first appeared. */
  | { type: "plan"; key: string }
  /** A launched run, live until it ends. */
  | { type: "run"; key: string; runId: string }
  /** Errors, notices and proposed plans: never folded away. */
  | { type: "block"; key: string; part: Part };

/** Splits a message into segments in the order things happened. */
export function segments(parts: Part[], live = false): Segment[] {
  const out: Segment[] = [];
  let planShown = false;
  parts.forEach((p, i) => {
    const key = (p.type === "tool" && p.id) || String(i);
    const last = out[out.length - 1];
    if (p.type === "text") {
      const text = hideToolText(p.text, live && i === parts.length - 1);
      if (!text.trim()) return;
      if (last?.type === "text") last.text += `\n\n${text}`;
      else out.push({ type: "text", key, text });
      return;
    }
    if (p.type === "reasoning" && !p.text.trim()) return;
    if (p.type === "tool" && p.name === "update_plan" && p.status !== "error") {
      if (!planShown) out.push({ type: "plan", key });
      planShown = true;
      return;
    }
    if (p.type === "error" || p.type === "notice" || p.type === "said" || (p.type === "tool" && p.name === "propose_plan" && p.status !== "error")) {
      out.push({ type: "block", key, part: p });
      return;
    }
    const runId = p.type === "tool" ? launchedRun(p) : null;
    if (runId) {
      out.push({ type: "run", key, runId });
      return;
    }
    if (last?.type === "group") last.parts.push(p);
    else out.push({ type: "group", key, parts: [p] });
  });
  return out;
}

/** The run a finished launch_run started. */
export function launchedRun(p: ToolPart): string | null {
  if ((p.name !== "launch_run" && p.name !== "continue_run") || p.status !== "done") return null;
  return /\brun_[A-Za-z0-9_]+/.exec(p.output ?? "")?.[0] ?? null;
}

export const isShell = (name: string) => /^(run_shell|bash|shell|exec_command|run_command|powershell)$/i.test(name);
export const isEdit = (name: string) => /^(edit_file|write_file|edit|write|multiedit|apply_patch)$/i.test(name);
export const isRead = (name: string) => /^(read_file|read|view)$/i.test(name);

/** Verb, then how to say one and how to say many. */
const KINDS: { test: (n: string) => boolean; say: (names: string[]) => string }[] = [
  { test: isShell, say: (n) => `ran ${count(n.length, "command")}` },
  { test: isEdit, say: (n) => { const f = unique(n); return f.length === 1 && f[0] ? `edited ${f[0]}` : `edited ${count(f.length, "file")}`; } },
  { test: isRead, say: (n) => { const f = unique(n); return f.length === 1 && f[0] ? `read ${f[0]}` : `read ${count(f.length, "file")}`; } },
  { test: (n) => /^(list_files|ls|glob|grep|search_files)$/i.test(n), say: () => "looked through the project" },
  { test: (n) => /^(search_papers|get_paper|hf_search|find_dataset|web_?search|fetch_url|web_?fetch)$/i.test(n), say: (n) => `searched ${count(n.length, "source")}` },
  { test: (n) => n === "continue_run", say: (n) => (n.length === 1 ? "continued a run" : `continued ${n.length} runs`) },
  { test: (n) => n === "launch_run", say: (n) => (n.length === 1 ? "launched a run" : `launched ${n.length} runs`) },
  { test: (n) => /^(run_status|wait_for_run)$/.test(n), say: () => "checked runs" },
  { test: (n) => n === "delegate", say: (n) => `asked ${count(n.length, "sub-agent")}` },
];

const count = (n: number, one: string) => (n === 1 ? (/^[aeiou]/.test(one) ? `an ${one}` : `a ${one}`) : `${n} ${one}s`);
const unique = (v: string[]) => [...new Set(v)];

function fileOf(p: ToolPart): string {
  try {
    const o = JSON.parse(p.input) as Record<string, unknown>;
    const path = [o.path, o.file_path, o.filePath].find((x) => typeof x === "string") as string | undefined;
    return path?.split(/[\\/]/).pop() ?? "";
  } catch { return ""; }
}

/** One line for a finished group, e.g. "Ran 3 commands, edited train.py". */
export function groupLabel(parts: Part[]): string {
  const all = parts.filter((p): p is ToolPart => p.type === "tool");
  if (!all.length) return "Thought about it";
  // What was denied or failed did not happen, so it is not said as if it had.
  const tools = all.filter((t) => t.status !== "denied" && !(t.status === "error" && isEdit(t.name)));
  if (!tools.length) {
    const f = unique(all.map(fileOf).filter(Boolean));
    const what = f.length === 1 && all.every((t) => isEdit(t.name)) ? `edit ${f[0]}` : count(all.length, "step");
    return all.every((t) => t.status === "denied") ? `Denied: ${what}` : `Not done: ${what}`;
  }
  const groups = new Map<number, string[]>();
  let other = 0;
  for (const t of tools) {
    const k = KINDS.findIndex((x) => x.test(t.name));
    if (k < 0) { other++; continue; }
    groups.set(k, [...(groups.get(k) ?? []), fileOf(t)]);
  }
  const said = [...groups].map(([k, names]) => KINDS[k].say(names));
  const shown = said.slice(0, 3);
  // Steps left out of the sentence are still counted.
  const rest = other + [...groups.values()].slice(3).reduce((n, v) => n + v.length, 0);
  if (rest) shown.push(shown.length ? `${rest} more ${rest === 1 ? "step" : "steps"}` : `did ${count(rest, "step")}`);
  const s = shown.join(", ");
  return s[0].toUpperCase() + s.slice(1);
}

export const failedSteps = (parts: Part[]) => parts.filter((p) => p.type === "tool" && p.status === "error").length;

export const deniedSteps = (parts: Part[]) => parts.filter((p) => p.type === "tool" && p.status === "denied").length;

/** The last lines of a running command's output. */
export function outputTail(output: string | undefined, lines = 5): string[] {
  return (output ?? "").split(/\r?\n/).map((l) => l.trimEnd()).filter(Boolean).slice(-lines);
}

/** How long the turn worked, from the message start to the last finished step, without the time it waited for an answer. */
export function workSpan(parts: Part[], startedAt: number): number | null {
  const ends = parts.flatMap((p) => (p.type === "tool" && p.endedAt ? [p.endedAt] : []));
  if (!ends.length) return null;
  const waited = parts.reduce((n, p) => n + (p.type === "tool" ? p.waitedMs ?? 0 : 0), 0);
  const ms = Math.max(...ends) - startedAt - waited;
  return ms > 0 ? ms : null;
}

const truthy = (v: unknown) => v === true || (typeof v === "string" && /^(true|1|yes)$/i.test(v.trim()));

/** The replacements in an edit call: a list of edits, or one edit in the shapes agents use. */
export function editPairs(input: Record<string, unknown>): { old: string; new: string; all?: true }[] {
  const text = (o: Record<string, unknown>, ...ks: string[]) => {
    for (const k of ks) if (typeof o[k] === "string") return o[k] as string;
    return "";
  };
  const list = Array.isArray(input.edits) ? (input.edits as unknown[]) : [input];
  return list
    .filter((e): e is Record<string, unknown> => !!e && typeof e === "object")
    .map((e) => ({ old: text(e, "old_text", "old_string", "oldText"), new: text(e, "new_text", "new_string", "newText"), ...(truthy(e.replace_all ?? e.replaceAll) && { all: true as const }) }))
    .filter((p) => p.old || p.new);
}
