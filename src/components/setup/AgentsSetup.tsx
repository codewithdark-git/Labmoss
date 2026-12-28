import { useEffect, useRef, useState } from "react";
import { ChevronRight, Loader2, Plus, RefreshCw, Terminal, TriangleAlert, X } from "lucide-react";
import { api, errText, type AgentConfigInput, type AgentInfo, type ExternalAgentId, type Provider } from "../../lib/api";
import { useApp } from "../../lib/store";
import {
  Button, Collapse, EmptyState, ErrorNote, Field, IconButton, Input, Notice, SecretInput, SectionHeader, Select, SettingGroup, Status, Toggle, Tooltip, cn,
  useDisclosure, FOCUS_RING, REVEAL,
} from "../ui";
import { CommandLine, ExtLink, RowsSkeleton, agentsCache } from "./common";

/** Must match the Rust placeholder for saved secret env values (agents::external::MASK). */
const MASK = "••••••";

/** Agents whose traffic Labmoss can route through one of its own providers. */
const ROUTABLE: ExternalAgentId[] = ["opencode", "codex", "pi"];

const PERMISSION_MODES = [
  { id: "ask", label: "Manual", hint: "File edits go ahead; other actions ask first, or are blocked where the agent cannot ask (Pi gets no shell)." },
  { id: "auto", label: "Auto", hint: "Runs in the agent's sandbox or allowlist without asking (Pi: file edits, no shell)." },
  { id: "full", label: "Full access", hint: "No sandbox and no approvals. Only for projects you trust." },
  { id: "plan", label: "Plan", hint: "Read-only: the agent looks and proposes, and changes nothing." },
] as const;

function normPerm(m: string): string {
  if (m === "auto" || m === "full") return m;
  if (["plan", "read-only", "readonly"].includes(m)) return "plan";
  return "ask";
}

interface EnvRow { uid: number; name: string; value: string; saved: boolean }
interface Draft {
  enabled: boolean; model: string; permissionMode: string; providerId: string; extraArgs: string; env: EnvRow[];
}

/** The agent's config as saved in the backend (secret env values stay masked, so they are kept). */
function savedConfigOf(a: AgentInfo): AgentConfigInput {
  return {
    enabled: a.enabled,
    model: a.model ?? null,
    extraArgs: a.extraArgs ?? null,
    env: Object.fromEntries(Object.keys(a.env).map((k) => [k, MASK])),
    providerId: a.providerId ?? null,
    permissionMode: normPerm(a.permissionMode),
  };
}

let uidSeq = 1;
function draftOf(a: AgentInfo): Draft {
  return {
    enabled: a.enabled,
    model: a.model ?? "",
    permissionMode: normPerm(a.permissionMode),
    providerId: a.providerId ?? "",
    extraArgs: a.extraArgs ?? "",
    env: Object.keys(a.env).sort().map((name) => ({ uid: uidSeq++, name, value: "", saved: true })),
  };
}

/** Local agent CLIs: detection, enable, per-agent config, open in terminal. */
export default function AgentsSetup({ onChange }: { onChange?: (agents: AgentInfo[]) => void }) {
  const [agents, setAgents] = useState<AgentInfo[] | null>(null);
  const [providers, setProviders] = useState<Provider[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  const publish = (list: AgentInfo[]) => {
    setAgents(list);
    agentsCache.set(list);
    onChangeRef.current?.(list);
  };

  const load = async (force: boolean) => {
    setLoading(true);
    setError(null);
    try {
      const [list, provs] = await Promise.all([agentsCache.get(force), api.listProviders().catch(() => [] as Provider[])]);
      setProviders(provs);
      publish(list);
    } catch (e) {
      setError(`Could not detect local agents: ${errText(e)}`);
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => { void load(false); }, []);

  const replace = (a: AgentInfo) => {
    if (!agents) return;
    publish(agents.map((x) => (x.id === a.id ? a : x)));
  };

  return (
    <SettingGroup
      title="Installed on this PC"
      description="Pick one for a new chat, or give it a sub-agent’s work on the Skills page. Labmoss never edits their own configuration."
      actions={
        <IconButton label="Refresh agent detection" tip="Refresh" aria-busy={loading} onClick={() => { if (!loading) void load(true); }}>
          <RefreshCw className={cn("size-4", loading && "animate-spin")} />
        </IconButton>
      }
    >
      <div className="space-y-3">
        <ErrorNote error={error} />
        {!agents ? (
          loading && <RowsSkeleton rows={4} variant="list" />
        ) : agents.length === 0 ? (
          <EmptyState align="start" title="No agent adapters">This build of Labmoss has no local agent adapters.</EmptyState>
        ) : (
          <ul className="-mx-2">
            {agents.map((a) => <AgentCard key={a.id} agent={a} providers={providers} onSaved={replace} />)}
          </ul>
        )}
      </div>
    </SettingGroup>
  );
}

function AgentCard({ agent: a, providers, onSaved }: { agent: AgentInfo; providers: Provider[]; onSaved: (a: AgentInfo) => void }) {
  const [d, setD] = useState<Draft>(() => draftOf(a));
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedAt, setSavedAt] = useState<number | null>(null);
  const [termBusy, setTermBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [tested, setTested] = useState<{ ok: boolean; message: string; ms: number } | null>(null);
  const [toggling, setToggling] = useState(false);
  // "Full access" is picked but not yet confirmed: the Select keeps the previous mode until then.
  const [askFull, setAskFull] = useState(false);
  const permRef = useRef<HTMLButtonElement>(null);
  const disclosure = useDisclosure();
  const projectId = useApp((s) => s.projectId);
  const projectName = useApp((s) => s.projects.find((p) => p.id === s.projectId)?.name);

  // Pick up fresh detection results unless the user is mid-edit.
  useEffect(() => { if (!dirty) setD(draftOf(a)); }, [a]);

  const update = (fn: (prev: Draft) => Draft) => { setD(fn); setDirty(true); setSavedAt(null); };
  const set = (patch: Partial<Draft>) => update((prev) => ({ ...prev, ...patch }));
  const setEnv = (uid: number, patch: Partial<EnvRow>) =>
    update((prev) => ({ ...prev, env: prev.env.map((r) => (r.uid === uid ? { ...r, ...patch } : r)) }));

  const routable = ROUTABLE.includes(a.id);

  const save = async () => {
    setError(null);
    const names = d.env.map((r) => r.name.trim()).filter(Boolean);
    const dup = names.find((n, i) => names.indexOf(n) !== i);
    if (dup) { setError(`Environment variable ${dup} is listed twice.`); return; }
    const unsaved = d.env.find((r) => r.name.trim() && !r.saved && !r.value);
    if (unsaved) { setError(`Enter a value for ${unsaved.name.trim()}, or remove the row.`); return; }
    const env: Record<string, string> = {};
    for (const r of d.env) {
      const name = r.name.trim();
      if (!name) continue;
      env[name] = r.saved && !r.value ? MASK : r.value;
    }
    setSaving(true);
    try {
      const next = await api.saveAgentConfig(a.id, {
        enabled: d.enabled,
        model: d.model.trim() || null,
        extraArgs: d.extraArgs.trim() || null,
        env,
        providerId: routable ? d.providerId || null : null,
        permissionMode: d.permissionMode,
      });
      setDirty(false);
      setD(draftOf(next));
      setSavedAt(Date.now());
      onSaved(next);
    } catch (e) {
      setError(errText(e));
    } finally {
      setSaving(false);
    }
  };

  // The row toggle saves at once, like provider and skill toggles. Other draft edits stay in the draft.
  const toggleEnabled = async (v: boolean) => {
    setError(null);
    setToggling(true);
    setD((prev) => ({ ...prev, enabled: v }));
    try {
      const next = await api.saveAgentConfig(a.id, { ...savedConfigOf(a), enabled: v });
      onSaved(next);
    } catch (e) {
      setD((prev) => ({ ...prev, enabled: !v }));
      setError(`Could not ${v ? "enable" : "disable"} ${a.name}: ${errText(e)}`);
      disclosure.setOpen(true);
    } finally {
      setToggling(false);
    }
  };

  const test = async () => {
    setTesting(true);
    setTested(null);
    try { setTested(await api.testAgent(a.id)); }
    catch (e) { setTested({ ok: false, message: errText(e), ms: 0 }); }
    finally { setTesting(false); }
  };

  const openTerminal = async () => {
    if (!projectId) return;
    setError(null);
    setTermBusy(true);
    try {
      await api.openAgentTerminal(a.id, projectId);
    } catch (e) {
      setError(`Could not open a terminal: ${errText(e)}`);
    } finally {
      setTermBusy(false);
    }
  };

  const termDisabledReason = !a.installed
    ? `${a.name} is not installed`
    : !projectId ? "Select or create a project first" : null;

  const panelId = `lf-agent-${a.id}`;
  return (
    <li>
      <div className="group lf-row flex min-h-11 items-center gap-3 rounded-lg px-2 py-1.5 hover:bg-surface-2">
        <button
          type="button"
          onClick={disclosure.toggle}
          aria-expanded={disclosure.open}
          aria-controls={panelId}
          className={`flex min-w-0 flex-1 items-center gap-2 rounded-md text-left ${FOCUS_RING}`}
        >
          <ChevronRight className={cn("size-3.5 shrink-0 text-fg-subtle transition-transform duration-200 ease-out", disclosure.open && "rotate-90")} aria-hidden />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-[13px] font-medium leading-5 text-fg" title={a.name}>{a.name}</span>
            <span className="block truncate font-mono text-[11px] leading-4 text-fg-subtle" title={a.installed ? a.path ?? undefined : a.installHint}>
              {a.installed ? a.path ?? "" : a.installHint}
            </span>
          </span>
        </button>
        {/* Row action, revealed on hover or keyboard focus. Disabled reasons show in the tip. */}
        <Tooltip
          align="end"
          content={termDisabledReason ?? `Open ${a.name} in Windows Terminal in ${projectName ?? "the project"}`}
          className={cn("transition-opacity duration-150", REVEAL)}
        >
          <IconButton
            label={`Open ${a.name} in terminal`}
            tip={false}
            aria-busy={termBusy}
            onClick={() => { if (!termBusy) void openTerminal(); }}
            disabled={!!termDisabledReason}
          >
            {termBusy ? <Loader2 className="size-4 animate-spin" /> : <Terminal className="size-4" />}
          </IconButton>
        </Tooltip>
        <Status tone={a.installed ? "good" : "neutral"} detail={a.installed ? a.version ?? undefined : undefined} title={a.installed ? a.version ?? undefined : undefined} className="max-w-40">
          {a.installed ? "Installed" : "Not installed"}
        </Status>
        <Toggle checked={d.enabled} onChange={(v) => { if (!toggling) void toggleEnabled(v); }} label={a.name} />
      </div>

      <Collapse id={panelId} open={disclosure.open} mounted={disclosure.mounted}>
          <div className="space-y-4 px-2 pb-5 pl-7 pt-2">
            {!a.installed && (
              <div className="space-y-1.5">
                <p className="text-xs text-fg-muted">Install it, then refresh. <ExtLink href={a.docsUrl}>Docs</ExtLink></p>
                <CommandLine cmd={a.installHint} />
              </div>
            )}

            <div className="grid grid-cols-2 gap-x-3 gap-y-4">
              <Field label="Model override" hint="Blank uses the agent’s own default.">
                <Input value={d.model} onChange={(e) => set({ model: e.target.value })} placeholder={modelPlaceholder(a.id)} className="font-mono text-xs" spellCheck={false} />
              </Field>
              <Field label="Permission mode" hint={PERMISSION_MODES.find((m) => m.id === d.permissionMode)?.hint}>
                <Select
                  ref={permRef}
                  value={d.permissionMode}
                  onChange={(e) => {
                    if (e.target.value === "full" && d.permissionMode !== "full") setAskFull(true);
                    else { setAskFull(false); set({ permissionMode: e.target.value }); }
                  }}
                >
                  {PERMISSION_MODES.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
                </Select>
              </Field>
              {askFull && (
                <Notice
                  tone="warn"
                  role="alert"
                  icon={<TriangleAlert />}
                  className="col-span-2"
                  action={
                    <div
                      className="flex items-center gap-1"
                      onKeyDown={(e) => {
                        if (e.key !== "Escape") return;
                        e.preventDefault();
                        e.stopPropagation();
                        setAskFull(false);
                        requestAnimationFrame(() => permRef.current?.focus());
                      }}
                    >
                      <Button size="sm" variant="ghost" autoFocus onClick={() => { setAskFull(false); requestAnimationFrame(() => permRef.current?.focus()); }}>Cancel</Button>
                      <Button size="sm" variant="danger" onClick={() => { setAskFull(false); set({ permissionMode: "full" }); }}>Allow full access</Button>
                    </div>
                  }
                >
                  Full access runs the agent with no sandbox and no approvals: it can run any command, install packages and reach the network on this machine. Use it only for projects you trust.
                </Notice>
              )}
              <Field
                label="Route through a Labmoss provider"
                hint={routable ? (providers.length ? "Sends the agent’s model calls to this provider with its saved key." : "Add one under Model providers to route through it.") : undefined}
              >
                {routable ? (
                  <Select value={d.providerId} onChange={(e) => set({ providerId: e.target.value })} disabled={!providers.length && !d.providerId}>
                    <option value="">None (agent’s own sign-in)</option>
                    {providers.map((p) => (
                      <option key={p.id} value={p.id}>{p.name}{p.enabled ? "" : " (disabled)"}</option>
                    ))}
                    {d.providerId && !providers.some((p) => p.id === d.providerId) && <option value={d.providerId}>Deleted provider</option>}
                  </Select>
                ) : (
                  <div className="flex h-8 items-center text-xs text-fg-subtle">Uses the agent’s own sign-in</div>
                )}
              </Field>
              <Field label="Extra arguments" hint="Added to its chats, not to sub-agents. Quote values with spaces.">
                <Input value={d.extraArgs} onChange={(e) => set({ extraArgs: e.target.value })} placeholder="--flag value" className="font-mono text-xs" spellCheck={false} />
              </Field>
            </div>

            <EnvEditor
              rows={d.env}
              onAdd={() => { const uid = uidSeq++; update((prev) => ({ ...prev, env: [...prev.env, { uid, name: "", value: "", saved: false }] })); }}
              onRemove={(uid) => update((prev) => ({ ...prev, env: prev.env.filter((r) => r.uid !== uid) }))}
              onEdit={setEnv}
            />

            <ErrorNote error={error} />
            {tested && (
              <Notice tone={tested.ok ? "neutral" : "danger"} role="status" icon={tested.ok ? undefined : <TriangleAlert />}>
                {tested.ok ? <>{a.name} answered in {(tested.ms / 1000).toFixed(1)} s: “{tested.message}”</> : <span className="whitespace-pre-wrap break-words">{tested.message}</span>}
              </Notice>
            )}
            <div className="flex items-center justify-end gap-2">
              <Tooltip content={dirty ? "Save your changes first" : "Asks one short question with these settings. Uses the agent’s own account."} className={cn(!(savedAt && !dirty) && "mr-auto")}>
                <Button size="sm" variant="secondary" loading={testing} disabled={!a.installed || dirty} onClick={() => void test()}>Test</Button>
              </Tooltip>
              {savedAt && !dirty && <Status tone="good" className="mr-auto animate-lf-fade">Saved</Status>}
              {dirty && <Button size="sm" variant="ghost" onClick={() => { setD(draftOf(a)); setDirty(false); setError(null); setAskFull(false); }}>Discard</Button>}
              <Button variant={dirty ? "primary" : "secondary"} size="sm" onClick={() => void save()} loading={saving} disabled={!dirty}>Save</Button>
            </div>
          </div>
      </Collapse>
    </li>
  );
}

function EnvEditor({
  rows, onAdd, onRemove, onEdit,
}: { rows: EnvRow[]; onAdd: () => void; onRemove: (uid: number) => void; onEdit: (uid: number, patch: Partial<EnvRow>) => void }) {
  return (
    <div className="space-y-2">
      <SectionHeader
        as="h4"
        title="Environment variables"
        description="Kept in Windows Credential Manager and set only for this agent’s process."
        actions={<Button size="sm" variant="ghost" onClick={onAdd}><Plus className="size-3.5" /> Add variable</Button>}
        className="mb-0"
      />
      {rows.length > 0 && (
        <div className="space-y-2">
          {rows.map((r) => (
            <div key={r.uid} className="flex animate-lf-fade items-center gap-2">
              <Input
                value={r.name}
                onChange={(e) => onEdit(r.uid, { name: e.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, "_") })}
                placeholder="KEY"
                className="w-48 font-mono text-xs"
                spellCheck={false}
                disabled={r.saved}
                aria-label="Variable name"
                autoFocus={!r.saved && !r.name}
              />
              <SecretInput
                value={r.value}
                onChange={(e) => onEdit(r.uid, { value: e.target.value })}
                placeholder={r.saved ? "Saved. Type to replace" : "Value"}
                className="flex-1"
                autoComplete="off"
                spellCheck={false}
                aria-label={`Value for ${r.name || "variable"}`}
              />
              <IconButton label={`Remove ${r.name || "variable"}`} tip="Remove" tone="danger" onClick={() => onRemove(r.uid)}>
                <X className="size-4" />
              </IconButton>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function modelPlaceholder(id: ExternalAgentId) {
  switch (id) {
    case "claude": return "e.g. sonnet, opus";
    case "codex": return "e.g. gpt-5-codex";
    case "opencode": return "provider/model";
    case "pi": return "model id";
  }
}
