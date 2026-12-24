// Skills (SKILL.md playbooks the agent can load with use_skill) and sub-agents (helpers the agent
// can hand a self-contained task to with the delegate tool). Global page; when a project is
// selected its project-scoped skills are listed too and new skills can be saved to it.
import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent } from "react";
import { Download, Eye, Pencil, Plus, ShieldAlert, Trash2 } from "lucide-react";
import { api, errText, SUB_AGENT_TOOLS, type AgentDef, type AgentInfo, type ExternalAgentId, type Provider, type Skill } from "../lib/api";
import { agentLabel } from "../lib/labels";
import { useApp } from "../lib/store";
import {
  Button, EmptyState, ErrorNote, Field, IconButton, Input, Kbd, Notice, PageHeader, SectionHeader, Select, Skeleton, Textarea, Toggle,
  UnderlineTabs, cn, underlineTabPanelProps, FOCUS_RING, REVEAL,
} from "../components/ui";
import { Modal } from "../components/dialog";
import { InlineConfirm, RowsSkeleton, agentsCache } from "../components/setup/common";

type Tab = "skills" | "agents";
type Scope = Skill["scope"];

const SKILL_TEMPLATE = `---
name: my-skill
description: What it does and when to use it.
---

# Title

Steps...
`;

const AGENT_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const TABS: { id: Tab; label: string }[] = [{ id: "skills", label: "Skills" }, { id: "agents", label: "Sub-agents" }];
const TAB_ID = "lf-skills";

export default function SkillsPage() {
  const [tab, setTab] = useState<Tab>("skills");
  // Each tab owns its "new" action; the header button asks the active tab to open its editor.
  const [newSignal, setNewSignal] = useState(0);
  const [installSignal, setInstallSignal] = useState(0);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageHeader
        title="Skills"
        width={1040}
        actions={
          tab === "skills" ? (
            <>
              <Button onClick={() => setInstallSignal((n) => n + 1)}><Download className="size-3.5" /> Install from GitHub</Button>
              <Button variant="primary" onClick={() => setNewSignal((n) => n + 1)}><Plus className="size-3.5" /> New skill</Button>
            </>
          ) : (
            <Button variant="primary" onClick={() => setNewSignal((n) => n + 1)}><Plus className="size-3.5" /> New sub-agent</Button>
          )
        }
      />
      <div className="mx-auto w-full max-w-[1040px] shrink-0 px-8">
        <UnderlineTabs
          value={tab}
          onChange={(t) => { setTab(t); setNewSignal(0); setInstallSignal(0); }}
          items={TABS}
          label="Skills and sub-agents"
          idBase={TAB_ID}
        />
      </div>
      <div className="lf-page-scroll min-h-0 flex-1 overflow-y-auto">
        <div key={tab} {...underlineTabPanelProps(TAB_ID, tab)} className="mx-auto max-w-[1040px] animate-lf-fade space-y-4 px-8 pb-16 pt-5 focus:outline-none">
          <RenamedNotice />
          {tab === "skills"
            ? <SkillsTab newSignal={newSignal} installSignal={installSignal} />
            : <AgentsTab newSignal={newSignal} />}
        </div>
      </div>
    </div>
  );
}

/** An update gave a skill or agent a new name because both share the / menu. Shown until dismissed. */
function RenamedNotice() {
  const [notes, setNotes] = useState<string[]>([]);
  useEffect(() => {
    api.getSettings().then((s) => { const v = s["names.renamed"]; if (Array.isArray(v)) setNotes(v.map(String)); }, () => { /* only a note */ });
  }, []);
  if (!notes.length) return null;
  return (
    <Notice
      tone="neutral"
      role="status"
      action={<Button size="sm" variant="secondary" onClick={() => { setNotes([]); void api.setSetting("names.renamed", []).catch(() => { /* shown again next time */ }); }}>OK</Button>}
    >
      Skills and agents now share one / menu, so each name is used once. {notes.join(" ")}
    </Notice>
  );
}

/** Calls `fn` each time `signal` goes up (header buttons open the active tab's dialogs). */
function useSignal(signal: number, fn: () => void) {
  useEffect(() => { if (signal > 0) fn(); }, [signal]);
}

// ---------- skills ----------

type SkillEditor =
  | { mode: "new" }
  | { mode: "edit"; skill: Skill };

function SkillsTab({ newSignal, installSignal }: { newSignal: number; installSignal: number }) {
  const projectId = useApp((s) => s.projectId);
  const projectName = useApp((s) => s.projects.find((p) => p.id === s.projectId)?.name ?? null);
  const [skills, setSkills] = useState<Skill[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editor, setEditor] = useState<SkillEditor | null>(null);
  const [installing, setInstalling] = useState(false);

  const load = useCallback(async () => {
    try {
      setSkills(await api.listSkills(projectId));
      setError(null);
    } catch (e) {
      setError(errText(e));
      setSkills((s) => s ?? []);
    }
  }, [projectId]);
  useEffect(() => { void load(); }, [load]);

  const sorted = useMemo(
    () => [...(skills ?? [])].sort((a, b) => (a.scope === b.scope ? 0 : a.scope === "project" ? -1 : 1) || a.name.localeCompare(b.name)),
    [skills],
  );
  useSignal(newSignal, () => setEditor({ mode: "new" }));
  useSignal(installSignal, () => setInstalling(true));
  const groups = [
    { id: "project", title: projectName ? `This project (${projectName})` : "This project", items: sorted.filter((s) => s.scope === "project") },
    { id: "global", title: "Global", items: sorted.filter((s) => s.scope !== "project") },
  ].filter((g) => g.items.length > 0);

  return (
    <>
      <p className="max-w-[760px] text-xs leading-relaxed text-fg-muted">
        Playbooks the agent loads with <code className="font-mono text-fg">use_skill</code> when they fit. Labmoss never runs their scripts.
      </p>

      <ErrorNote error={error} />

      {skills == null ? (
        <RowsSkeleton rows={4} variant="list" />
      ) : sorted.length === 0 ? (
        <EmptyState title="No skills yet">
          Write a playbook for something you do often, like a training recipe or an evaluation checklist, or install one from GitHub.
        </EmptyState>
      ) : (
        <div className="space-y-6">
          {groups.map((g) => (
            <section key={g.id}>
              {groups.length > 1 || g.id === "project" ? (
                <SectionHeader title={<>{g.title}<span className="tabular font-normal">{g.items.length}</span></>} />
              ) : null}
              <ul className="-mx-3">
                {g.items.map((s) => (
                  <SkillRow
                    key={s.path}
                    skill={s}
                    onEdit={() => setEditor({ mode: "edit", skill: s })}
                    onChanged={() => void load()}
                    onToggled={(enabled) => setSkills((list) => list?.map((x) => (x.path === s.path ? { ...x, enabled } : x)) ?? list)}
                  />
                ))}
              </ul>
            </section>
          ))}
        </div>
      )}

      {editor && (
        <SkillEditorModal
          editor={editor}
          projectId={projectId}
          projectName={projectName}
          onClose={() => setEditor(null)}
          onSaved={() => { setEditor(null); void load(); }}
        />
      )}
      {installing && (
        <InstallModal
          projectId={projectId}
          projectName={projectName}
          onClose={() => setInstalling(false)}
          onInstalled={() => { setInstalling(false); void load(); }}
        />
      )}
    </>
  );
}

function SkillRow({
  skill, onEdit, onChanged, onToggled,
}: { skill: Skill; onEdit: () => void; onChanged: () => void; onToggled: (enabled: boolean) => void }) {
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const deleteRef = useRef<HTMLButtonElement>(null);

  const toggle = async (enabled: boolean) => {
    setError(null);
    onToggled(enabled);
    try {
      await api.setSkillEnabled(skill.name, enabled);
    } catch (e) {
      onToggled(!enabled);
      setError(errText(e));
    }
  };
  const remove = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.deleteSkill(skill.path);
      onChanged();
    } catch (e) {
      setError(errText(e));
      setBusy(false);
    }
  };

  return (
    <li>
      <div className="group lf-row flex min-h-11 items-center gap-4 rounded-lg px-3 py-1.5 hover:bg-surface-2">
        <button
          type="button"
          onClick={onEdit}
          className={cn(`min-w-0 flex-1 rounded-md text-left transition-opacity duration-150 ${FOCUS_RING}`, !skill.enabled && "opacity-55")}
        >
          <span className="block truncate font-mono text-[13px] font-medium leading-5 text-fg" title={skill.path}>{skill.name}</span>
          <span className="block truncate text-xs leading-4 text-fg-muted" title={skill.description || undefined}>
            {skill.description || <span className="text-fg-subtle">No description</span>}
          </span>
        </button>
        {confirm ? (
          <InlineConfirm
            className="max-w-[60%] shrink-0"
            question={`Delete “${skill.name}” and its folder?`}
            verb="Delete skill"
            busy={busy}
            onConfirm={() => void remove()}
            onCancel={() => setConfirm(false)}
            returnFocus={() => deleteRef.current}
          />
        ) : (
          <div className="flex shrink-0 items-center gap-3">
            {skill.bundled && <span className="text-xs text-fg-subtle">Built-in</span>}
            <div className={cn("flex items-center gap-0.5 transition-opacity duration-150", REVEAL)}>
              <IconButton label={`${skill.bundled ? "View" : "Edit"} skill ${skill.name}`} tip={skill.bundled ? "View" : "Edit"} onClick={onEdit} tabIndex={-1}>
                {skill.bundled ? <Eye className="size-4" /> : <Pencil className="size-4" />}
              </IconButton>
              {!skill.bundled && (
                <IconButton ref={deleteRef} label={`Delete skill ${skill.name}`} tip="Delete" tone="danger" onClick={() => setConfirm(true)}>
                  <Trash2 className="size-4" />
                </IconButton>
              )}
            </div>
            <Toggle checked={skill.enabled} onChange={(v) => void toggle(v)} label={`Skill ${skill.name}`} />
          </div>
        )}
      </div>
      {error && <div className="px-3 pb-2"><ErrorNote error={error} /></div>}
    </li>
  );
}

function ScopeField({
  value, onChange, projectId, projectName, disabled,
}: { value: Scope; onChange: (s: Scope) => void; projectId: string | null; projectName: string | null; disabled?: boolean }) {
  return (
    <Field label="Scope" hint={value === "global" ? "Available in every project." : "Only available in chats of this project."}>
      <Select value={value} onChange={(e) => onChange(e.target.value === "project" ? "project" : "global")} disabled={disabled || !projectId} className="max-w-xs">
        <option value="global">Global</option>
        {projectId && <option value="project">This project{projectName ? ` (${projectName})` : ""}</option>}
      </Select>
    </Field>
  );
}

function SkillEditorModal({
  editor, projectId, projectName, onClose, onSaved,
}: { editor: SkillEditor; projectId: string | null; projectName: string | null; onClose: () => void; onSaved: () => void }) {
  const editing = editor.mode === "edit" ? editor.skill : null;
  const readOnly = !!editing?.bundled;
  const [content, setContent] = useState<string | null>(editing ? null : SKILL_TEMPLATE);
  const [scope, setScope] = useState<Scope>(editing?.scope ?? "global");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ids = useId();

  useEffect(() => {
    if (!editing) return;
    let alive = true;
    api.readSkill(editing.path).then(
      (c) => { if (alive) setContent(c); },
      (e) => { if (alive) { setError(`Could not read the skill: ${errText(e)}`); setContent(""); } },
    );
    return () => { alive = false; };
  }, [editing]);

  const hasFrontMatter = content != null && /^---\s*\r?\n[\s\S]*?\bname\s*:\s*\S[\s\S]*?\bdescription\s*:\s*\S[\s\S]*?\r?\n---/.test(content.trimStart());

  const save = async (e?: FormEvent) => {
    e?.preventDefault();
    if (content == null || readOnly || saving) return;
    setSaving(true);
    setError(null);
    try {
      await api.saveSkill(scope, content, scope === "project" ? projectId : null);
      onSaved();
    } catch (err) {
      setError(errText(err));
      setSaving(false);
    }
  };

  return (
    <Modal
      title={readOnly ? `Skill: ${editing?.name}` : editing ? `Edit ${editing.name}` : "New skill"}
      onClose={onClose}
      size="wide"
      footer={
        <>
          <span className="min-w-0 flex-1 text-xs text-fg-subtle">
            {readOnly ? "Built into Labmoss, read-only." : content != null && !hasFrontMatter ? (
              <span className="text-warn">Start with front matter that has a name and a description.</span>
            ) : <>Press <Kbd>Ctrl</Kbd> <Kbd>S</Kbd> to save</>}
          </span>
          <Button variant="ghost" onClick={onClose} disabled={saving}>{readOnly ? "Close" : "Cancel"}</Button>
          {!readOnly && (
            <Button variant="primary" type="submit" form={`${ids}-form`} loading={saving} disabled={content == null || !content.trim()}>Save skill</Button>
          )}
        </>
      }
    >
      <form
        id={`${ids}-form`}
        onSubmit={save}
        onKeyDown={(e) => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") { e.preventDefault(); void save(); } }}
        className="space-y-4"
      >
        {!editing && <ScopeField value={scope} onChange={setScope} projectId={projectId} projectName={projectName} />}
        <div className="space-y-1.5">
          <label htmlFor={`${ids}-content`} className="text-xs font-medium text-fg-muted">SKILL.md</label>
          {content == null ? (
            <Skeleton className="h-80" />
          ) : (
            <Textarea
              id={`${ids}-content`}
              rows={20}
              value={content}
              readOnly={readOnly}
              onChange={(e) => setContent(e.target.value)}
              spellCheck={false}
              className="resize-y font-mono text-xs leading-relaxed"
              autoFocus={!readOnly}
            />
          )}
          <p className="text-xs text-fg-subtle">
            The <code className="font-mono">name</code> is lowercase with dashes; the <code className="font-mono">description</code> says what the skill does
            and when to use it, because that is all the agent sees until it loads the skill.
          </p>
        </div>
        <ErrorNote error={error} />
      </form>
    </Modal>
  );
}

function InstallModal({
  projectId, projectName, onClose, onInstalled,
}: { projectId: string | null; projectName: string | null; onClose: () => void; onInstalled: () => void }) {
  const [url, setUrl] = useState("");
  const [scope, setScope] = useState<Scope>("global");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ids = useId();
  const trimmed = url.trim();
  const looksValid = /^https:\/\/github\.com\/[^/\s]+\/[^/\s]+/i.test(trimmed);

  const install = async (e?: FormEvent) => {
    e?.preventDefault();
    if (!looksValid || busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.installSkill(trimmed, scope, scope === "project" ? projectId : null);
      onInstalled();
    } catch (err) {
      setError(errText(err));
      setBusy(false);
    }
  };

  return (
    <Modal
      title="Install a skill from GitHub"
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>Cancel</Button>
          <Button variant="primary" type="submit" form={`${ids}-form`} loading={busy} disabled={!looksValid}>Install</Button>
        </>
      }
    >
      <form id={`${ids}-form`} onSubmit={install} className="space-y-4">
        <Field label="GitHub URL of the skill folder" hint={<>A folder that contains a SKILL.md. For agents, whole repositories and the Labmoss library, run <span className="font-mono">npx labmoss owner/repo</span> in a terminal.</>}>
          <Input
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            placeholder="https://github.com/huggingface/skills/tree/main/skills/hf-cli"
            className="font-mono text-xs"
            spellCheck={false}
            autoFocus
            aria-invalid={!!trimmed && !looksValid}
          />
        </Field>
        {trimmed && !looksValid && <p className="-mt-2 animate-lf-fade text-xs text-danger">Enter a https://github.com/… link.</p>}
        <ScopeField value={scope} onChange={setScope} projectId={projectId} projectName={projectName} />
        <Notice tone="warn" icon={<ShieldAlert />}>
          A skill is a set of instructions the agent will follow. Install skills only from sources you trust, and read them first.
        </Notice>
        <ErrorNote error={error} />
      </form>
    </Modal>
  );
}

// ---------- sub-agents ----------

type AgentEditor = { mode: "new" } | { mode: "edit"; def: AgentDef };

function AgentsTab({ newSignal }: { newSignal: number }) {
  const [defs, setDefs] = useState<AgentDef[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editor, setEditor] = useState<AgentEditor | null>(null);

  const load = useCallback(async () => {
    try {
      setDefs(await api.listAgentDefs());
      setError(null);
    } catch (e) {
      setError(errText(e));
      setDefs((d) => d ?? []);
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const sorted = useMemo(
    () => [...(defs ?? [])].sort((a, b) => Number(b.builtin) - Number(a.builtin) || a.name.localeCompare(b.name)),
    [defs],
  );
  useSignal(newSignal, () => setEditor({ mode: "new" }));

  return (
    <>
      <p className="max-w-[760px] text-xs leading-relaxed text-fg-muted">
        Helpers with their own tools and model. The agent hands them work on its own; you can pick one with / in a message. Each can run in Labmoss or on an installed agent such as Pi.
      </p>

      <ErrorNote error={error} />

      {defs == null ? (
        <RowsSkeleton rows={3} variant="list" />
      ) : sorted.length === 0 ? (
        <EmptyState title="No sub-agents yet">
          Create a focused helper, for example one that only audits data loaders.
        </EmptyState>
      ) : (
        <ul className="-mx-3">
          {sorted.map((d) => (
            <AgentRow key={d.name} def={d} onEdit={() => setEditor({ mode: "edit", def: d })} onChanged={() => void load()} />
          ))}
        </ul>
      )}

      {editor && (
        <AgentEditorModal
          editor={editor}
          existing={(defs ?? []).map((d) => d.name)}
          onClose={() => setEditor(null)}
          onSaved={() => { setEditor(null); void load(); }}
        />
      )}
    </>
  );
}

function AgentRow({ def, onEdit, onChanged }: { def: AgentDef; onEdit: () => void; onChanged: () => void }) {
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const deleteRef = useRef<HTMLButtonElement>(null);
  const remove = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.deleteAgentDef(def.name);
      onChanged();
    } catch (e) {
      setError(errText(e));
      setBusy(false);
    }
  };
  const tools = def.tools.join(", ");
  return (
    <li>
      <div className="group lf-row flex min-h-11 items-center gap-4 rounded-lg px-3 py-1.5 hover:bg-surface-2">
        <button
          type="button"
          onClick={onEdit}
          className={`min-w-0 flex-1 rounded-md text-left ${FOCUS_RING}`}
        >
          <span className="flex min-w-0 items-baseline gap-2">
            <span className="truncate font-mono text-[13px] font-medium leading-5 text-fg" title={def.name}>{def.name}</span>
            {def.builtin && <span className="shrink-0 text-xs text-fg-subtle">Built-in</span>}
          </span>
          <span className="block truncate text-xs leading-4 text-fg-muted" title={def.description || undefined}>
            {def.description || <span className="text-fg-subtle">No description</span>}
          </span>
        </button>
        {confirm ? (
          <InlineConfirm
            className="max-w-[60%] shrink-0"
            question={`Delete “${def.name}”?`}
            verb="Delete sub-agent"
            busy={busy}
            onConfirm={() => void remove()}
            onCancel={() => setConfirm(false)}
            returnFocus={() => deleteRef.current}
          />
        ) : (
          <div className="flex shrink-0 items-center gap-3">
            {(def.runsOn || def.model) && (
              <span className="max-w-[220px] truncate text-xs text-fg-muted" title={[def.runsOn ? `Runs on ${agentLabel(def.runsOn)}` : null, def.model].filter(Boolean).join(", ")}>
                {[def.runsOn ? agentLabel(def.runsOn) : null, def.model?.split("/").pop()].filter(Boolean).join(" · ")}
              </span>
            )}
            {def.tools.length > 0 && (
              <span className="max-w-[260px] truncate font-mono text-[11px] text-fg-subtle" title={`Tools: ${tools}`}>
                <span className="sr-only">Tools: </span>{tools}
              </span>
            )}
            <div className={cn("flex items-center gap-0.5 transition-opacity duration-150", REVEAL)}>
              <IconButton label={`Set up sub-agent ${def.name}`} tip="Set up" onClick={onEdit} tabIndex={-1}>
                <Pencil className="size-4" />
              </IconButton>
              {!def.builtin && (
                <IconButton ref={deleteRef} label={`Delete sub-agent ${def.name}`} tip="Delete" tone="danger" onClick={() => setConfirm(true)}>
                  <Trash2 className="size-4" />
                </IconButton>
              )}
            </div>
          </div>
        )}
      </div>
      {error && <div className="px-3 pb-2"><ErrorNote error={error} /></div>}
    </li>
  );
}

function AgentEditorModal({
  editor, existing, onClose, onSaved,
}: { editor: AgentEditor; existing: string[]; onClose: () => void; onSaved: () => void }) {
  const def = editor.mode === "edit" ? editor.def : null;
  // A built-in agent keeps its name and instructions; where it runs, its model and its tools are the user's.
  const readOnly = !!def?.builtin;
  const [runsOn, setRunsOn] = useState<ExternalAgentId | "">(def?.runsOn ?? "");
  const [providerId, setProviderId] = useState(def?.providerId ?? "");
  const [model, setModel] = useState(def?.model ?? "");
  const [providers, setProviders] = useState<Provider[]>([]);
  const [clis, setClis] = useState<AgentInfo[] | null>(null);
  useEffect(() => {
    api.listProviders().then(setProviders, () => { /* the list stays empty; the saved choice still shows */ });
    agentsCache.get().then((a) => setClis(a.filter((x) => x.installed)), () => setClis([]));
  }, []);
  const [name, setName] = useState(def?.name ?? "");
  const [description, setDescription] = useState(def?.description ?? "");
  const [tools, setTools] = useState<string[]>(def?.tools ?? ["list_files", "read_file"]);
  const [prompt, setPrompt] = useState(def?.prompt ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Missing fields show as a quiet hint until the user tries to save, then in red.
  const [tried, setTried] = useState(false);
  const ids = useId();

  const n = name.trim();
  const nameError = !n
    ? "Give it a name."
    : !AGENT_NAME_RE.test(n)
      ? "Use lowercase letters, digits and dashes, e.g. data-auditor."
      : !def && existing.includes(n)
        ? "A sub-agent with this name already exists."
        : null;
  const problem = !tools.length ? "Leave it at least one tool." : nameError ?? (!description.trim() ? "Describe when the agent should delegate to it." : !prompt.trim() ? "Write its instructions." : null);
  // Custom tools from an older definition stay selectable even if they are no longer in the list.
  const toolOptions = useMemo(() => [...new Set([...SUB_AGENT_TOOLS, ...tools])], [tools]);

  const toggleTool = (t: string, on: boolean) => setTools((list) => (on ? [...new Set([...list, t])] : list.filter((x) => x !== t)));

  const save = async (e?: FormEvent) => {
    e?.preventDefault();
    setTried(true);
    if (problem || saving) return;
    setSaving(true);
    setError(null);
    try {
      const chosen = toolOptions.filter((t) => tools.includes(t));
      if (!readOnly) await api.saveAgentDef({ name: n, description: description.trim(), tools: chosen, prompt: prompt.trim() });
      await api.saveAgentRole(n, { runsOn: runsOn || null, providerId: providerId || null, model: model.trim() || null, tools: readOnly ? chosen : null });
      onSaved();
    } catch (err) {
      setError(errText(err));
      setSaving(false);
    }
  };

  return (
    <Modal
      title={def ? `Edit ${def.name}` : "New sub-agent"}
      onClose={onClose}
      size="wide"
      footer={
        <>
          {readOnly && !problem ? (
            <span className="min-w-0 flex-1 text-xs text-fg-subtle">Built into Labmoss: its name and instructions are fixed.</span>
          ) : (
            <span role={tried && problem ? "alert" : undefined} className={cn("min-w-0 flex-1 text-xs", tried ? "text-danger" : "text-fg-subtle")}>
              {tried || n || description || prompt ? problem : null}
            </span>
          )}
          <Button variant="ghost" onClick={onClose} disabled={saving}>Cancel</Button>
          <Button variant="primary" type="submit" form={`${ids}-form`} loading={saving}>Save sub-agent</Button>
        </>
      }
    >
      <form id={`${ids}-form`} onSubmit={save} className="space-y-4">
        <Field label="Name" hint={readOnly ? undefined : def ? "The name cannot be changed; create a new sub-agent instead." : "Lowercase with dashes. The agent calls it by this name."}>
          <Input
            value={name}
            onChange={(e) => setName(e.target.value.toLowerCase().replace(/\s+/g, "-"))}
            placeholder="data-auditor"
            className="font-mono text-xs"
            spellCheck={false}
            readOnly={!!def}
            autoFocus={!def}
            aria-invalid={!!n && !!nameError}
          />
        </Field>
        <Field label="Description" hint="When the main agent should delegate to it.">
          <Input value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Audits data loading code for leakage and shuffling bugs." autoFocus={!!def && !readOnly} readOnly={readOnly}  />
        </Field>
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="Runs on">
            <Select value={runsOn} onChange={(e) => { setRunsOn(e.target.value as ExternalAgentId | ""); setProviderId(""); setModel(""); }}>
              <option value="">Labmoss</option>
              {clis === null && <option disabled>Looking for installed agents…</option>}
              {(clis ?? []).map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
              {runsOn && !clis?.some((a) => a.id === runsOn) && <option value={runsOn}>{agentLabel(runsOn)}</option>}
            </Select>
          </Field>
          <Field label="Provider">
            <Select value={providerId} disabled={runsOn === "claude"} onChange={(e) => { setProviderId(e.target.value); setModel(""); }}>
              <option value="">{runsOn ? "Its own sign-in" : "Same as the chat"}</option>
              {providers.filter((p) => p.enabled || p.id === providerId).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </Select>
          </Field>
          <Field label="Model">
            <Input
              value={model}
              onChange={(e) => setModel(e.target.value)}
              list={`${ids}-models`}
              placeholder={providerId ? providers.find((p) => p.id === providerId)?.defaultModel ?? "Model id" : runsOn ? "Its default" : "Same as the chat"}
              className="font-mono text-xs"
              spellCheck={false}
            />
            <datalist id={`${ids}-models`}>
              {(providers.find((p) => p.id === providerId)?.models ?? []).map((m) => <option key={m} value={m} />)}
            </datalist>
          </Field>
        </div>
        <fieldset className="space-y-1.5">
          <legend className="text-xs font-medium text-fg-muted">Tools</legend>
          <div className="-mx-2 grid gap-x-2 sm:grid-cols-3">
            {toolOptions.map((t) => {
              const on = tools.includes(t);
              return (
                <label
                  key={t}
                  className={cn(
                    "lf-row flex h-7 items-center gap-2 rounded-lg px-2 font-mono text-xs hover:bg-surface-2 focus-within:ring-2 focus-within:ring-accent/45",
                    on ? "text-fg" : "text-fg-muted",
                    "cursor-pointer",
                  )}
                >
                  <input type="checkbox" checked={on} onChange={(e) => toggleTool(t, e.target.checked)} className="size-3.5 accent-[var(--lf-accent)] focus:outline-none" />
                  {t}
                </label>
              );
            })}
          </div>
          <p className="text-xs text-fg-subtle">
            {runsOn
              ? `${agentLabel(runsOn)} uses its own tools. Checking write_file, edit_file or run_shell here lets it edit or run; Labmoss then asks you once before each task.`
              : "Writing files and running commands follow the chat's permission mode, like the main agent."}
          </p>
        </fieldset>
        <Field label="Instructions">
          <Textarea
            rows={9}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            readOnly={readOnly}
            placeholder={"You review data loading code. Look for train/test leakage, missing shuffling and wrong normalization.\nReport each finding with the file, the line and why it matters."}
            className="text-xs leading-relaxed"
          />
        </Field>
        <ErrorNote error={error} />
      </form>
    </Modal>
  );
}
