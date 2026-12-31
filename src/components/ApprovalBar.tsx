// Tool approval, docked above the composer's text box. Shows the oldest pending call of the chat as a
// calm card: what the agent wants to do, where it runs (shell, place, CPU or GPU), the command or path
// once in a mono block, the difference for edits and overwrites, and Allow once / Always allow / Deny.
// Enter allows once (when the message box is empty), Esc denies; "always" is a click only.
import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { FilePen, FilePlus, FlaskConical, SquareTerminal, Users, Wrench } from "lucide-react";
import { KAGGLE_ACCELERATORS, api, errText, type ApprovalInfo, type Part, type Project, type RunCheckpoint } from "../lib/api";
import { editPairs } from "../lib/steps";
import { parseUnified } from "../lib/diff";
import { midPath } from "../lib/chatFacts";
import { backendLabel } from "../lib/labels";
import { Button, Collapse, ErrorNote, Kbd, cn, useDisclosure } from "./ui";
import { DisclosureButton } from "./MessageView";

export type ToolPart = Extract<Part, { type: "tool" }>;

type Obj = Record<string, unknown>;
function parse(input: string): Obj | string {
  try {
    const v = JSON.parse(input);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : input;
  } catch { return input; }
}
const str = (o: Obj, ...keys: string[]) => {
  for (const k of keys) { const v = o[k]; if (typeof v === "string" && v.trim()) return v; }
  return "";
};
const oneLine = (s: string, max = 80) => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? t.slice(0, max - 1) + "…" : t;
};
const lines = (s: string) => (s ? s.replace(/\r\n/g, "\n").split("\n") : []);

/** Changed lines of an edit: common leading/trailing lines are context, the rest is -/+. */
function lineDiff(oldText: string, newText: string) {
  const a = lines(oldText), b = lines(newText);
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const removed = a.slice(pre, a.length - suf), added = b.slice(pre, b.length - suf);
  return { before: a.slice(Math.max(0, pre - 3), pre), removed, added, after: a.slice(a.length - suf, a.length - suf + 3) };
}

function gpuLabel(id: string) {
  const a = KAGGLE_ACCELERATORS.find((x) => x.id === id);
  return a ? a.label.replace(/\s*\(.*\)\s*$/, "") : id;
}

/** True / "true" / "1" / "yes" (any case, trimmed), like builtin.rs arg_bool. Undefined when absent or unreadable. */
function argBool(o: Obj, key: string): boolean | undefined {
  const v = o[key];
  if (typeof v === "boolean") return v;
  if (typeof v === "string") return ["true", "1", "yes"].includes(v.trim().toLowerCase());
  return undefined;
}

/**
 * Where a launch_run call runs and whether it uses a Kaggle GPU, resolved exactly like the backend
 * (builtin.rs effective_backend + launch_input, compute::effective_gpu / effective_accelerator):
 * an explicit "gpu" wins; otherwise on Kaggle a non-empty "accelerator" or the project's Kaggle GPU
 * setting turns the GPU on.
 */
function launchPlan(o: Obj, project: Project | null) {
  const backend = (str(o, "backend") || project?.defaultBackend || "local").trim().toLowerCase();
  const accArg = str(o, "accelerator").trim();
  const explicit = argBool(o, "gpu");
  const gpu = backend === "kaggle" && (explicit ?? (!!accArg || !!project?.settings?.kaggleGpu));
  const accelerator = accArg || project?.settings?.kaggleAccelerator?.trim() || "NvidiaTeslaT4";
  return { backend, gpu, accelerator };
}

/** Which checkpoint file a resumed launch loads, and where it came from. */
function ResumeNote({ from }: { from: string }) {
  const [c, setC] = useState<RunCheckpoint | null | "error" | undefined>(undefined);
  useEffect(() => {
    let on = true;
    api.resumeSource(from).then((v) => on && setC(v), () => on && setC("error"));
    return () => { on = false; };
  }, [from]);
  if (c === undefined) return <span>Continues run {from}. Looking up its checkpoint…</span>;
  if (c === null) return <span>Continues run {from}, but it left no checkpoint, so this launch will be refused</span>;
  if (c === "error") return <span className="text-warn">Continues run {from}. Labmoss could not read which checkpoint it loads; deny it if you are not sure</span>;
  return (
    <span className="break-all">
      Continues run {from}{c.step != null ? ` from step ${c.step}` : ""}, loading <span className="font-mono">{c.path}</span>
      {!c.own && <span className="text-warn"> · this file is not in the run's own output folder; allow it only if you know it</span>}
    </span>
  );
}

/** The file that continuing this run loads, when it is not one of the run's own. */
function ContinueNote({ id }: { /** Null until it is known which run is meant. */ id: string | null }) {
  const [c, setC] = useState<RunCheckpoint | null | "error" | undefined>(undefined);
  useEffect(() => {
    if (!id) return;
    let on = true;
    api.continueInfo(id).then((v) => on && setC(v?.how === "checkpoint" ? v.checkpoint ?? null : null), () => on && setC("error"));
    return () => { on = false; };
  }, [id]);
  if (c === undefined) return <span>Looking up its checkpoint…</span>;
  if (c === "error") return <span className="text-warn">Labmoss could not read which checkpoint it loads; deny it if you are not sure</span>;
  if (!c || c.own) return null;
  return <span className="break-all text-warn">Loads <span className="font-mono">{c.path}</span>, which is not in the run's own output folder; allow it only if you know it</span>;
}

interface Described {
  icon: typeof Wrench; plain: string; risky?: boolean;
  /** Short sentence-case heading ("Run a shell command"). */
  title: string;
  /** The command, path or argument, shown in a mono block. */
  detail?: string;
  /** Small trailing facts (line counts, quota note). */
  meta?: ReactNode;
}

/** continue_run names only the run it goes on from: the command that will run is shown here. */
function ContinuedCommand({ id }: { id: string | null }) {
  const [text, setText] = useState<string | null>(null);
  useEffect(() => {
    if (!id) return;
    let alive = true;
    api.getRun(id).then((r) => { if (alive) setText(r.command); }, () => { if (alive) setText("The command of that run could not be read."); });
    return () => { alive = false; };
  }, [id]);
  return <pre className={PRE}>{text ?? "Reading the command…"}</pre>;
}

/** The run a continue_run means, once Labmoss has said so; without its answer, as the agent named it. */
const continued = (o: Obj, info: ApprovalInfo | null) => (info ? info.run ?? str(o, "run_id").trim() : null);

/** Plain-language summary of what approving this call will do. */
export function describeTool(part: ToolPart, project: Project | null, info: ApprovalInfo | null = null): Described {
  const v = parse(part.input);
  const o: Obj = typeof v === "string" ? {} : v;
  const name = part.name.toLowerCase();

  if (name === "launch_run") {
    const { backend, gpu, accelerator } = launchPlan(o, project);
    const cmd = str(o, "command") || project?.runCommand || "the project's run command";
    if (backend === "kaggle") {
      const where = gpu ? `Kaggle · GPU ${gpuLabel(accelerator)}` : "Kaggle · CPU only";
      return {
        icon: FlaskConical, risky: gpu, plain: `Run ${cmd} on ${where}`,
        title: "Launch a run?", detail: cmd,
        meta: gpu ? <span className="text-warn">Uses your weekly GPU quota</span> : undefined,
      };
    }
    if (backend === "local") {
      return { icon: FlaskConical, plain: `Run on this PC: ${cmd}`, title: "Launch a run?", detail: cmd, meta: str(o, "resume_from") ? <ResumeNote from={str(o, "resume_from").trim()} /> : undefined };
    }
    const known = backendLabel(backend);
    const label = known !== backend ? known : backend.charAt(0).toUpperCase() + backend.slice(1);
    return { icon: FlaskConical, plain: `Run ${cmd} on ${label}`, title: "Launch a run?", detail: cmd };
  }
  if (name === "continue_run") {
    return { icon: FlaskConical, plain: `Continue run ${str(o, "run_id")} from its last checkpoint`, title: "Continue this run?", detail: `Goes on from run ${str(o, "run_id")}, with the command below`, meta: str(o, "run_id") ? <ContinueNote id={continued(o, info)} /> : undefined };
  }
  if (name === "delegate") {
    const who = str(o, "agent") || "a sub-agent";
    return {
      icon: Users, risky: true, plain: `Hand this task to ${who}: ${oneLine(str(o, "task"), 160)}`,
      title: `Hand this task to ${who}?`, detail: str(o, "task"),
      meta: <span className="text-warn">Runs on an installed agent, which can edit files and run commands without asking again</span>,
    };
  }
  if (name === "start_as_admin") {
    const who = str(o, "agent") || "the agent";
    return {
      icon: SquareTerminal, risky: true, plain: `Let ${who} work with administrator rights for this turn`,
      title: `Let ${who} work with administrator rights?`,
      meta: <span className="text-warn">Labmoss runs as administrator, so its commands do too. This allows one turn.</span>,
    };
  }
  if (name === "remember" || name === "forget") {
    const gone = name === "forget";
    return {
      icon: FilePen, risky: true, plain: gone ? "Forget something you wrote in the project's memory" : "Change something you wrote in the project's memory",
      title: gone ? "Forget something you wrote in the project's memory?" : "Change something you wrote in the project's memory?",
      detail: gone ? str(o, "id") : str(o, "text"),
    };
  }
  if (/shell|bash|exec|command|powershell/.test(name)) {
    const cmd = str(o, "command", "cmd") || (typeof v === "string" ? v : "");
    return {
      icon: SquareTerminal, risky: true, plain: `Run shell command: ${cmd}`,
      title: "Run a shell command?", detail: cmd || "(empty)",
    };
  }
  const path = str(o, "path", "file_path", "filePath");
  if (/edit|patch|replace/.test(name) && path) {
    const pairs = editPairs(o);
    const every = pairs.some((p) => p.all);
    const diffs = pairs.map((p) => lineDiff(p.old, p.new));
    const added = diffs.reduce((n, d) => n + d.added.length, 0);
    const removed = diffs.reduce((n, d) => n + d.removed.length, 0);
    const counts = diffs.length
      ? <span className="tabular font-mono"><span className="text-good">+{added}</span> <span className="text-danger">−{removed}</span>{every && <span className="font-sans text-warn"> · changes every place the text appears</span>}</span>
      : null;
    return {
      icon: FilePen, plain: `Edit ${path} (+${added} −${removed})`,
      title: every ? "Edit a file, replacing every match?" : "Edit a file?", detail: path, meta: counts,
    };
  }
  if (/write|create/.test(name) && path) {
    const n = lines(str(o, "content")).length;
    return {
      icon: FilePlus,
      plain: `Create or overwrite ${path}`,
      title: "Create or overwrite a file?", detail: path,
      meta: n ? <span className="tabular">{n} line{n === 1 ? "" : "s"}</span> : undefined,
    };
  }
  const first = typeof v === "string" ? v : str(o, ...Object.keys(o));
  const human = part.name.replace(/[_-]+/g, " ").trim();
  const nice = human ? human.charAt(0).toUpperCase() + human.slice(1) : "Use a tool";
  return {
    icon: Wrench, plain: `${nice} (${part.name})`,
    title: nice, detail: first ? `${part.name}\n${oneLine(first, 200)}` : part.name,
  };
}

const PRE = "max-h-56 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-chrome px-3 py-2 font-mono text-xs leading-relaxed text-fg";

/** The lines a whole-file replacement changes. The backend cuts a very long one and says so in its last line. */
function Overwrite({ diff }: { diff: string }) {
  const cut = /\n\((\d+ more lines are not shown)\)$/.exec(diff);
  const rows = parseUnified(cut ? diff.slice(0, cut.index) : diff);
  return (
    <div className={cn(PRE, "whitespace-pre")} tabIndex={0} role="group" aria-label="What changes in the file">
      {rows.map((row, i) => row.kind === "gap" ? <div key={i} className="font-sans text-fg-subtle">line {row.n}</div>
        : row.kind === "del" ? <div key={i} className="-mx-3 bg-danger/10 px-3 text-fg-muted"><span className="select-none text-danger">- </span>{row.text}</div>
          : row.kind === "add" ? <div key={i} className="-mx-3 bg-good/10 px-3 text-fg"><span className="select-none text-good">+ </span>{row.text}</div>
            : <div key={i} className="text-fg-subtle">{"  "}{row.text}</div>)}
      {cut && <div className="font-sans text-fg-subtle">{cut[1]}</div>}
    </div>
  );
}

function Rows({ rows }: { rows: [string, string][] }) {
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 rounded-lg bg-chrome px-3 py-2 text-xs leading-relaxed">
      {rows.map(([k, val]) => (<Fragment key={k}><dt className="text-fg-subtle">{k}</dt><dd className="min-w-0 whitespace-pre-wrap break-words text-fg">{val}</dd></Fragment>))}
    </dl>
  );
}

/** What the card does not say yet; null when it already says everything. */
function previewOf(part: ToolPart, project: Project | null, info: ApprovalInfo | null): ReactNode {
  const v = parse(part.input);
  const name = part.name.toLowerCase();
  const shell = /shell|bash|exec|command|powershell/.test(name);
  if (typeof v === "string") return shell || !v ? null : <pre className={PRE}>{v}</pre>;
  const pairs = /edit|patch|replace/.test(name) ? editPairs(v) : [];
  if (pairs.length) {
    return (
      <div className={cn(PRE, "whitespace-pre")}>
        {pairs.map((p, n) => { const d = lineDiff(p.old, p.new); return (
        <div key={n} className={cn(n > 0 && "mt-2 border-t border-border pt-2")}>
        {p.all && <div className="font-sans text-warn">Every place this text appears:</div>}
        {d.before.map((l, i) => <div key={`b${i}`} className="text-fg-subtle">{"  "}{l}</div>)}
        {d.removed.map((l, i) => <div key={`r${i}`} className="-mx-3 bg-danger/10 px-3 text-fg-muted"><span className="select-none text-danger">- </span>{l}</div>)}
        {d.added.map((l, i) => <div key={`a${i}`} className="-mx-3 bg-good/10 px-3 text-fg"><span className="select-none text-good">+ </span>{l}</div>)}
        {d.after.map((l, i) => <div key={`f${i}`} className="text-fg-subtle">{"  "}{l}</div>)}
        </div>); })}
      </div>
    );
  }
  if (/write|create/.test(name) && typeof v.content === "string") return <pre className={PRE}>{v.content || "(empty file)"}</pre>;
  if (name === "launch_run") {
    const { backend, gpu } = launchPlan(v, project);
    const rows: [string, string][] = [];
    if (backend === "kaggle" && gpu) rows.push(["GPU time", "Counts against your weekly Kaggle GPU quota"]);
    const data = Array.isArray(v.datasets) ? v.datasets.filter((d): d is string => typeof d === "string" && !!d.trim()) : [];
    if (data.length) rows.push(["Data", data.join(", ")]);
    const hub = backend === "kaggle" ? data.filter((d) => /^(hf:|https?:\/\/huggingface\.co\/)/i.test(d.trim())) : [];
    if (hub.length) {
      rows.push(["Upload", `If ${hub.length === 1 ? `${hub[0]} is` : `any of ${hub.join(", ")} is`} private on Hugging Face, a private copy is uploaded to your Kaggle account`]);
    }
    if (str(v, "resume_from")) rows.push(["Resumes", str(v, "resume_from")]);
    if (str(v, "note")) rows.push(["Note", str(v, "note")]);
    return rows.length ? <Rows rows={rows} /> : null;
  }
  if (name === "continue_run") {
    const rest = Object.entries(v).filter(([k, x]) => k !== "run_id" && x != null && x !== "");
    return <><ContinuedCommand id={continued(v, info)} />{rest.length > 0 && <Rows rows={rest.map(([k, x]) => [k.replace(/_/g, " "), typeof x === "string" ? x : JSON.stringify(x, null, 1)])} />}</>;
  }
  // The rest of the arguments: what the card shows in its mono block is not said twice.
  const told = shell ? ["command", "cmd", "shell"] : name === "delegate" ? ["agent", "task"] : name === "remember" ? ["text"] : name === "forget" ? ["id"] : [];
  const rest = Object.entries(v).filter(([k, x]) => !told.includes(k) && x !== null && x !== "");
  return rest.length ? <Rows rows={rest.map(([k, x]) => [k.replace(/_/g, " "), typeof x === "string" ? x : JSON.stringify(x, null, 1)])} /> : null;
}

/** Where it runs, as short labelled facts. Labmoss works them out; without its answer, what the call itself says. */
function factsOf(part: ToolPart, project: Project | null, info: ApprovalInfo | null): [string, string][] {
  const name = part.name.toLowerCase();
  const v = parse(part.input);
  const out: [string, string][] = [];
  if (name === "launch_run") {
    const plan = launchPlan(typeof v === "string" ? {} : v, project);
    const backend = info?.backend ?? plan.backend;
    const gpu = info?.gpu ?? (backend === "kaggle" ? plan.gpu : typeof v === "string" ? undefined : argBool(v, "gpu"));
    out.push(["Runs on", backendLabel(backend)]);
    if (gpu != null) out.push(["Uses", !gpu ? "CPU only" : backend === "kaggle" ? `GPU, ${gpuLabel(plan.accelerator)}` : "GPU"]);
  } else if (name === "continue_run") {
    if (info?.backend) out.push(["Runs on", backendLabel(info.backend)]);
    if (info?.gpu != null) out.push(["Uses", info.gpu ? "GPU" : "CPU only"]);
  } else if (/shell|bash|exec|command|powershell/.test(name)) {
    out.push(["Runs on", "This PC"]);
    if (info?.gpu != null) out.push(["Uses", info.gpu ? "GPU" : "CPU only"]);
  }
  if (info?.shell) out.push(["Shell", info.shell]);
  return out;
}

const ARM_MS = 400;

/** The composer's rich editor (chatcn, contenteditable). */
const RICH_BOX = "[data-slot=rich-prompt-input-editor]";

function isTypingTarget(t: EventTarget | null) {
  if (!(t instanceof HTMLElement)) return false;
  // The composer's editor counts as typed-in once it has text or a chip; any other editable always does.
  const rich = t.closest(RICH_BOX);
  if (rich) return (rich.textContent ?? "").trim().length > 0;
  if (t.isContentEditable) return true;
  if (t instanceof HTMLTextAreaElement || t instanceof HTMLInputElement) return t.value.trim().length > 0;
  return false;
}

/**
 * Popups that close on Esc themselves: menus, dialogs, popovers, selects, the @ and / menus. A
 * tooltip is not one: Radix tooltips call preventDefault on Esc, and one showing over Stop must not
 * eat Esc-to-stop (or Esc-to-deny).
 */
const ESC_POPUPS = "[role=menu], [role=dialog], [role=alertdialog], [data-slot=mention-menu], [data-radix-popper-content-wrapper]";
const isTooltip = (el: Element) => el.matches("[data-slot=tooltip-content]") || !!el.querySelector("[role=tooltip], [data-slot=tooltip-content]");
function popupOpen(target: EventTarget | null) {
  const t = target instanceof Element ? target : null;
  if (t?.closest("[role=listbox], [role=menu], [role=dialog], [role=alertdialog], [data-slot=mention-menu]")) return true;
  return Array.from(document.querySelectorAll(ESC_POPUPS)).some((el) => !isTooltip(el));
}
const tooltipOpen = () => Array.from(document.querySelectorAll("[data-radix-popper-content-wrapper]")).some(isTooltip);

// What was open when Esc went down, seen before anything handles it (a popup that closes on Esc may
// be gone from the page by the time a bubbling listener runs).
let escSeen: { ev: Event; popup: boolean; tooltip: boolean } | null = null;
if (typeof window !== "undefined") {
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape") escSeen = { ev: e, popup: popupOpen(e.target), tooltip: tooltipOpen() };
  }, true);
}

/** True when this Esc belongs to an open popup (or something other than a tooltip already used it). */
export function escapeTaken(e: Event): boolean {
  const seen = escSeen?.ev === e ? escSeen : { popup: popupOpen(e.target), tooltip: tooltipOpen() };
  return seen.popup || (e.defaultPrevented && !seen.tooltip);
}

export default function ApprovalBar({
  chatId, pending, project, paused = false,
}: { chatId: string; pending: ToolPart[]; project: Project | null; /** Nobody answered for a while: the chat waits. */ paused?: boolean }) {
  const part = pending[0];
  if (!part) return null;
  return <ApprovalItem key={`${chatId}:${part.id}`} chatId={chatId} part={part} index={1} total={pending.length} project={project} paused={paused} />;
}

function ApprovalItem({
  chatId, part, index, total, project, paused,
}: { chatId: string; part: ToolPart; index: number; total: number; project: Project | null; paused: boolean }) {
  const details = useDisclosure();
  const [busy, setBusy] = useState<"yes" | "always" | "no" | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const root = useRef<HTMLDivElement>(null);
  // Without it (an older core, or no answer) the card still asks, only with less to read. Null: not asked yet.
  const [info, setInfo] = useState<ApprovalInfo | null>(null);
  const d = describeTool(part, project, info);
  const Icon = d.icon;
  useEffect(() => {
    let alive = true;
    api.approvalInfo(chatId, part.id).then((i) => { if (alive) setInfo(i ?? {}); }, () => { if (alive) setInfo({}); /* the plain card */ });
    return () => { alive = false; };
  }, [chatId, part.id]);
  const facts = factsOf(part, project, info);
  const preview = info?.diff ? null : previewOf(part, project, info);
  const isPath = /write|create|edit|patch|replace/.test(part.name.toLowerCase());

  const decide = async (approved: boolean, always = false) => {
    if (busy) return;
    setBusy(always ? "always" : approved ? "yes" : "no");
    setErr(null);
    // On success the buttons stay busy until the chat update removes this card, so a quick
    // second Enter cannot decide the same request again.
    try {
      const ok = await api.approveTool(chatId, part.id, approved, always);
      if (!ok) {
        setErr("This request is no longer active (the turn may have ended or been stopped).");
        setBusy(null);
      }
    } catch (e) {
      setErr(errText(e));
      setBusy(null);
    }
  };
  const decideRef = useRef(decide);
  decideRef.current = decide;
  // Keys pressed before this request appeared (a held or double Enter from the previous approval)
  // must not decide it.
  const mountedAt = useRef(0);

  useEffect(() => {
    mountedAt.current = performance.now();
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.altKey || e.metaKey || e.shiftKey || e.isComposing) return;
      if (e.key !== "Enter" && e.key !== "Escape") return;
      const t = e.target as HTMLElement | null;
      const composer = root.current?.closest("[data-composer]");
      // The message box of this composer: a textarea, or the rich editor, which takes every Enter
      // itself (an empty one sends nothing), so an Enter there still counts when nothing is typed.
      const box = !!t && !!composer?.contains(t) && (t instanceof HTMLTextAreaElement || !!t.closest(RICH_BOX));
      if (e.key === "Escape" ? escapeTaken(e) : e.defaultPrevented && !(box && !!t?.closest(RICH_BOX) && !isTypingTarget(t))) return;
      if (e.repeat || performance.now() - mountedAt.current < ARM_MS) return;
      if (document.querySelector("[role=dialog], [role=menu]")) return;
      if (e.key === "Enter") {
        // Enter approves only from the bar itself or the (empty) message box of this composer.
        if (!t || !(root.current?.contains(t) || box)) return;
        if (isTypingTarget(t)) return;
        if (t.closest("button")) return; // a focused button handles Enter itself
        e.preventDefault();
        decideRef.current(true);
      } else if (e.key === "Escape") {
        if (t && t.closest("select")) return;
        // Escape denies only from the bar, the message box, or when nothing has the focus: Escape in a
        // search field or a panel must not refuse the agent's request.
        const free = !t || t === document.body || root.current?.contains(t) || composer?.contains(t);
        if (!free) return;
        e.preventDefault();
        decideRef.current(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  return (
    <div
      ref={root}
      role="region"
      data-perch="ask"
      aria-label="Approval needed"
      className="mb-2 animate-lf-rise rounded-xl bg-raised px-4 pb-3 pt-3.5 shadow-composer"
    >
      <div className="flex items-start gap-3">
        <Icon className={cn("mt-0.5 size-4 shrink-0", d.risky ? "text-warn" : "text-fg-muted")} />
        <div className="min-w-0 flex-1">
          <div className="flex items-baseline gap-2">
            <span className="min-w-0 flex-1 text-ui font-medium text-fg" title={d.plain}>{d.title}</span>
            {total > 1 && <span className="tabular shrink-0 text-micro text-fg-subtle">{index} of {total}</span>}
          </div>
          {paused && <p className="mt-1 text-xs text-fg-muted">The chat is paused until you answer. Nothing else runs in the meantime.</p>}
          {facts.length > 0 && (
            <dl className="mt-1.5 flex flex-wrap gap-x-4 gap-y-0.5 text-xs">
              {facts.map(([k, val]) => <div key={k} className="flex gap-1.5"><dt className="text-fg-subtle">{k}</dt><dd className="text-fg">{val}</dd></div>)}
            </dl>
          )}
          {d.detail && (
            <pre className="mt-2 max-h-32 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-chrome px-3 py-2 font-mono text-xs leading-relaxed text-fg" title={isPath ? d.detail : undefined}>{isPath ? midPath(d.detail, 90) : d.detail}</pre>
          )}
          {d.meta && !info?.diff && <div className="mt-1.5 text-micro text-fg-muted">{d.meta}</div>}
          {info?.diff && <div className="mt-2 animate-lf-fade"><p className="mb-1 text-xs text-fg-muted">This replaces the whole file. What changes:</p><Overwrite diff={info.diff} /></div>}
          {preview && (
            <Collapse open={details.open} mounted={details.mounted} className="pt-2">
              {preview}
            </Collapse>
          )}
          {info?.rule && <p className="mt-2 text-xs text-fg-muted">Always allow covers <span className="text-fg [overflow-wrap:anywhere]">{info.rule}</span>. You can remove it in the project settings.</p>}
          {err && <div className="mt-2"><ErrorNote error={err} /></div>}
        </div>
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-2 pl-7">
        {preview && (
          <DisclosureButton open={details.open} onClick={details.toggle} className="text-xs">
            {details.open ? "Hide details" : "Details"}
          </DisclosureButton>
        )}
        <div className="flex-1" />
        <Button size="sm" variant="ghost" loading={busy === "no"} disabled={!!busy} onClick={() => decide(false)}>
          Deny <Kbd className="ml-0.5">Esc</Kbd>
        </Button>
        {info?.rule && (
          <Button size="sm" variant="secondary" loading={busy === "always"} disabled={!!busy} onClick={() => decide(true, true)}>
            Always allow in this project
          </Button>
        )}
        <Button size="sm" variant="primary" loading={busy === "yes"} disabled={!!busy} onClick={() => decide(true)}>
          Allow once <Kbd tone="inverse" className="ml-0.5">Enter</Kbd>
        </Button>
      </div>
    </div>
  );
}
