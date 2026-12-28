// The sections of the Overview panel that are about the open project: where it lives, how its goal is
// going, what the model has in view, what changed on disk, and the runs that ended.
import { webUrl } from "../lib/safeUrl";
import { useState } from "react";
import {
  Brain, CircleCheck, FileDiff, FolderOpen, GitBranch, HardDrive, Layers, Cloud, NotebookPen, Package, TrendingUp,
} from "lucide-react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { api, errText, isBuiltinAgent, type GitInfo, type Project } from "../lib/api";
import { BACKEND_LABEL } from "../lib/labels";
import { fmtMetric, isTerminalRun, useLive } from "../lib/status";
import { useGit, useMemory, useProjectRuns, useResearch } from "../lib/projectState";
import { useApp } from "../lib/store";
import { ContextBar, formatTokens, useContextUse } from "./ContextPanel";
import { Counts, Row, Section } from "./PanelRow";
import { Button, ErrorNote, Notice, Textarea } from "./ui";

// The remote URL comes from the repository's own config: only a web address is opened.
const openWeb = (url: string) => { const u = webUrl(url); if (u) void openUrl(u).catch(() => { /* no browser */ }); };

function Environment({ project, git }: { project: Project; git: GitInfo | null }) {
  const openPage = useApp((s) => s.openPage);
  const memory = useMemory(project.id).value;
  const words = project.settings?.instructions?.trim();
  const sync = git ? [git.ahead ? `${git.ahead} to push` : null, git.behind ? `${git.behind} to pull` : null].filter(Boolean).join(" · ") : "";
  return (
    <Section title="Environment">
      <Row
        icon={project.defaultBackend === "local" ? <HardDrive /> : <Cloud />}
        label={BACKEND_LABEL[project.defaultBackend]}
        detail="where runs go"
        right="Change"
        onClick={() => useApp.getState().setView("project-settings")}
      />
      <Row icon={<FolderOpen />} label={project.name} detail={project.path} title={`Browse ${project.path}`} onClick={() => useApp.getState().openPanel("files")} chevron />
      {git?.repo && <Row icon={<GitBranch />} label={git.branch ?? "No branch"} detail={git.inside ? "of a larger repository" : undefined} right={sync || undefined} />}
      {git?.remote && (
        <Row
          icon={<Package />}
          label={git.remote}
          title={git.remoteUrl ?? undefined}
          onClick={git.remoteUrl ? () => openWeb(git.remoteUrl!) : undefined}
          right={git.remoteUrl ? "Open" : undefined}
        />
      )}
      <Row icon={<NotebookPen />} label="Instructions" detail={words ? words.split("\n")[0] : undefined} right={words ? "Edit" : "Add"} onClick={() => openPage({ kind: "instructions" })} />
      <Row
        icon={<Brain />}
        label="Memory"
        detail={memory ? (memory.length ? "what the agents remember" : "nothing remembered yet") : undefined}
        right={memory?.length || undefined}
        onClick={() => openPage({ kind: "memory" })}
        chevron
      />
    </Section>
  );
}

/** The best result against the goal, and what Labmoss tells the agent to do next. */
function Improvement({ project }: { project: Project }) {
  const r = useResearch(project.id).value;
  const best = r?.experiments.find((e) => e.id === r.bestId);
  if (!r?.goal || !r.strategy) return null;
  const s = r.strategy;
  const tested = r.experiments.filter((e) => e.status !== "baseline").length;
  return (
    <Section title="Improvement">
      <Row
        icon={<TrendingUp />}
        label={best?.metric != null ? `${r.goal.metric} ${fmtMetric(best.metric)}` : r.goal.metric}
        detail={best?.metric != null ? (s.gain ? `${s.gain > 0 ? "better" : "worse"} by ${fmtMetric(Math.abs(s.gain))}` : "the starting point") : "no result yet"}
        right={tested ? `${tested} tried` : undefined}
        onClick={() => useApp.getState().setView("research")}
        chevron
      />
      <p className="px-2 pt-0.5 text-xs leading-relaxed text-fg-muted">{s.advice}</p>
    </Section>
  );
}

function Context({ chatId }: { chatId: string }) {
  const use = useContextUse(chatId);
  const openPage = useApp((s) => s.openPage);
  const files = use?.files.filter((f) => !f.dropped).length ?? 0;
  const facts = use ? [
    files ? `${files} file${files === 1 ? "" : "s"} in view` : null,
    use.parts.summary ? "earlier messages summarized" : null,
  ].filter(Boolean).join(" · ") : "";
  return (
    <Section title="Context">
      <Row
        icon={<Layers />}
        label={use ? `${Math.round((use.used / Math.max(1, use.window)) * 100)}% used` : "What the agent sees"}
        detail={use ? `${formatTokens(use.used)} of ${formatTokens(use.window)}` : undefined}
        onClick={() => openPage({ kind: "context" })}
        chevron
      />
      {use && <div className="space-y-1 px-2 pt-0.5"><ContextBar u={use} />{facts && <p className="text-xs text-fg-subtle">{facts}</p>}</div>}
    </Section>
  );
}

function Changes({ project, git, error, reload }: { project: Project; git: GitInfo | null; error: string | null; reload: () => Promise<void> }) {
  const openPage = useApp((s) => s.openPage);
  const [all, setAll] = useState(false);
  const [writing, setWriting] = useState(false);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  if (error) return <Section title="Changes"><div className="px-2"><ErrorNote error={error} /></div></Section>;
  if (!git) return null;
  if (!git.repo) {
    return (
      <Section title="Changes">
        <p className="px-2 py-1 text-xs leading-relaxed text-fg-subtle">
          {git.installed ? "This folder is not a git repository, so there is nothing to compare with. Run git init in the terminal to track changes." : "Git is not installed on this PC."}
        </p>
      </Section>
    );
  }
  const n = git.changes.length;
  const commit = async () => {
    setBusy(true);
    setFailed(null);
    try {
      const id = await api.gitCommit(project.id, message, git.changes.map((c) => c.path));
      setDone(id);
      setMessage("");
      setWriting(false);
      await reload();
    } catch (e) { setFailed(errText(e)); }
    finally { setBusy(false); }
  };
  return (
    <Section
      title="Changes"
      actions={n > 0 && !writing ? <Button size="sm" variant="ghost" onClick={() => { setWriting(true); setDone(null); }}>Commit</Button> : undefined}
    >
      {n === 0 && !done && <p className="px-2 py-1 text-xs text-fg-subtle">Nothing changed since the last commit.</p>}
      {done && <Notice role="status" icon={<CircleCheck />} className="mx-2">Committed as {done}. It is on this PC only until you push.</Notice>}
      {n > 0 && (
        <div className="flex h-7 items-center gap-2 px-2 text-xs text-fg-muted">
          <span>{n + git.more} file{n + git.more === 1 ? "" : "s"}</span><Counts added={git.added} removed={git.removed} />
        </div>
      )}
      {writing && (
        <form className="space-y-2 px-2 pb-2" onSubmit={(e) => { e.preventDefault(); void commit(); }}>
          <Textarea
            autoFocus rows={2} value={message} onChange={(e) => setMessage(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Escape") setWriting(false); if (e.key === "Enter" && e.ctrlKey) { e.preventDefault(); if (message.trim()) void commit(); } }}
            placeholder="What changed and why" aria-label="Commit message"
          />
          <ErrorNote error={failed} />
          <div className="flex items-center justify-end gap-1">
            <Button size="sm" variant="ghost" type="button" onClick={() => setWriting(false)}>Cancel</Button>
            <Button size="sm" variant="primary" type="submit" loading={busy} disabled={!message.trim()}>Commit {n} file{n === 1 ? "" : "s"}</Button>
          </div>
        </form>
      )}
      {(all ? git.changes : git.changes.slice(0, 5)).map((c) => {
        const at = c.path.replace(/\/$/, "").lastIndexOf("/");
        const folder = c.path.endsWith("/");
        return (
          <Row
            key={c.path}
            icon={folder ? <FolderOpen /> : <FileDiff />}
            label={c.path.slice(at + 1)}
            detail={[at > 0 ? c.path.slice(0, at) : null, c.status === "modified" ? null : folder ? "new folder" : c.status === "added" ? "new" : c.status].filter(Boolean).join(" · ") || undefined}
            title={c.path}
            right={folder ? undefined : <Counts added={c.added} removed={c.removed} />}
            onClick={folder ? undefined : () => openPage({ kind: "diff", path: c.path })}
          />
        );
      })}
      {n > 5 && <Button size="sm" variant="ghost" onClick={() => setAll((v) => !v)}>{all ? "Show fewer" : `Show ${n - 5} more`}</Button>}
      {all && git.more > 0 && <p className="px-2 text-xs text-fg-subtle">{git.more} more files are not listed.</p>}
    </Section>
  );
}

/** Top of the panel while a project is open. */
export function ProjectSections({ project }: { project: Project }) {
  const git = useGit(project.id);
  const chatId = useApp((s) => (s.view === "chat" ? s.chatId : null));
  const chat = useLive((s) => (chatId ? s.chats[chatId] : undefined));
  return (
    <>
      <Environment project={project} git={git.value} />
      <Improvement project={project} />
      {chat && isBuiltinAgent(chat.agent) && <Context key={chat.id} chatId={chat.id} />}
      <Changes project={project} git={git.value} error={git.error} reload={git.reload} />
    </>
  );
}

/** "12 finished, 2 failed": the way to the runs that ended. */
export function FinishedRow({ projectId }: { projectId: string }) {
  const runs = useProjectRuns(projectId).value?.filter((r) => isTerminalRun(r.status)) ?? [];
  const failed = runs.filter((r) => r.status === "failed" || r.status === "lost" || r.status === "diverged").length;
  if (!runs.length) return null;
  return (
    <Row
      icon={<CircleCheck />}
      label={`${runs.length} finished`}
      right={failed ? <span className="text-danger">{failed} failed</span> : undefined}
      onClick={() => useApp.getState().openPage({ kind: "finished" })}
      chevron
    />
  );
}
