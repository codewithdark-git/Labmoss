import { useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { Check, MoreHorizontal, Pencil, Plus, Search } from "lucide-react";
import {
  api, errText, PROVIDER_PRESETS,
  type Provider, type ProviderPreset, type ProviderTest,
} from "../../lib/api";
import {
  Button, EmptyState, ErrorNote, Field, IconButton, Input, SecretInput, Select, SettingGroup, SettingRow, Status, Toggle, Tooltip, cn, type StatusTone,
} from "../ui";
import { checkModels, modelWorks, useModelChecks } from "../../lib/modelStatus";
import { MenuItem, MenuSeparator, Popover } from "../PermissionPicker";
import { ExtLink, InlineConfirm, RowsSkeleton, TextButton, providerUsable } from "./common";

const PRESET_ORDER: ProviderPreset[] = ["nim", "openrouter", "groq", "together", "openai", "ollama", "lmstudio", "custom"];
const PRESET_LABELS = new Set(Object.values(PROVIDER_PRESETS).map((p) => p.label));

/** Setting "llm.context.<model>": a context-window override in tokens (the agent budgets history with it). */
const ctxKey = (model: string) => `llm.context.${model}`;

function readCtx(settings: Record<string, unknown>, model?: string | null): number | null {
  if (!model) return null;
  const v = settings[ctxKey(model)];
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v.trim()) : NaN;
  return Number.isFinite(n) && n >= 1 ? Math.round(n) : null;
}

function fmtTokens(n: number) {
  return n >= 1000 ? `${Math.round(n / 1024) === n / 1024 ? n / 1024 : Math.round(n / 100) / 10}k` : String(n);
}

interface Draft {
  id?: string;
  preset: ProviderPreset;
  name: string;
  baseUrl: string;
  apiKey: string;
  defaultModel: string;
  enabled: boolean;
  hasKey: boolean;
  models: string[];
  test: ProviderTest | null;
}

function newDraft(preset: ProviderPreset = "nim"): Draft {
  const p = PROVIDER_PRESETS[preset];
  return { preset, name: p.label, baseUrl: p.baseUrl, apiKey: "", defaultModel: "", enabled: true, hasKey: false, models: [], test: null };
}

function draftFrom(p: Provider): Draft {
  return {
    id: p.id, preset: p.preset, name: p.name, baseUrl: p.baseUrl, apiKey: "", defaultModel: p.defaultModel ?? "",
    enabled: p.enabled, hasKey: p.hasKey, models: p.models, test: null,
  };
}

/** Model provider list + add/edit/test, and the default provider for the agent. */
export default function ProvidersSetup({ onChange }: { onChange?: (providers: Provider[]) => void }) {
  const [providers, setProviders] = useState<Provider[] | null>(null);
  const [defaultId, setDefaultId] = useState<string>("");
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [editorKey, setEditorKey] = useState(0);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [settings, setSettings] = useState<Record<string, unknown>>({});
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  const openEditor = (d: Draft) => {
    setDraft(d);
    setEditingId(d.id ?? null);
    setEditorKey((k) => k + 1);
    setConfirmDelete(null);
  };
  const closeEditor = () => {
    setDraft(null);
    setEditingId(null);
  };

  const publish = (list: Provider[]) => {
    setProviders(list);
    onChangeRef.current?.(list);
  };

  const load = async () => {
    setLoadError(null);
    try {
      const [list, settings] = await Promise.all([api.listProviders(), api.getSettings()]);
      publish(list);
      setSettings(settings);
      const d = settings["builtin.providerId"];
      setDefaultId(typeof d === "string" ? d : "");
    } catch (e) {
      setLoadError(`Could not load providers: ${errText(e)}`);
    }
  };
  useEffect(() => { void load(); }, []);

  const refreshList = async () => {
    const [list, settings] = await Promise.all([api.listProviders(), api.getSettings()]);
    publish(list);
    setSettings(settings);
    const d = settings["builtin.providerId"];
    setDefaultId(typeof d === "string" ? d : "");
  };

  const setDefault = async (id: string) => {
    setError(null);
    const prev = defaultId;
    setDefaultId(id);
    try {
      await api.setSetting("builtin.providerId", id || null);
    } catch (e) {
      setDefaultId(prev);
      setError(`Could not save the default provider: ${errText(e)}`);
    }
  };

  const toggleEnabled = async (p: Provider, enabled: boolean) => {
    setError(null);
    setBusyId(p.id);
    try {
      await api.saveProvider({ id: p.id, name: p.name, preset: p.preset, baseUrl: p.baseUrl, defaultModel: p.defaultModel, enabled });
      await refreshList();
    } catch (e) {
      setError(`Could not update ${p.name}: ${errText(e)}`);
    } finally {
      setBusyId(null);
    }
  };

  const remove = async (p: Provider) => {
    setError(null);
    setBusyId(p.id);
    try {
      await api.deleteProvider(p.id);
      setConfirmDelete(null);
      if (editingId === p.id) closeEditor();
      await refreshList();
    } catch (e) {
      setError(`Could not delete ${p.name}: ${errText(e)}`);
    } finally {
      setBusyId(null);
    }
  };

  if (loadError) {
    return (
      <div className="space-y-3">
        <ErrorNote error={loadError} />
        <Button size="sm" onClick={() => void load()}>Try again</Button>
      </div>
    );
  }
  if (!providers) {
    return <RowsSkeleton rows={3} variant="list" />;
  }

  // Mirrors the backend: the saved default if it exists and is enabled, else the first enabled provider.
  const effectiveDefault =
    providers.find((p) => p.id === defaultId && p.enabled)?.id ?? providers.find((p) => p.enabled)?.id ?? null;

  const editor = draft && (
    <Editor
      key={editorKey}
      initial={draft}
      settings={settings}
      onClose={closeEditor}
      onSaved={async (id) => { setEditingId(id); await refreshList(); }}
    />
  );

  const empty = providers.length === 0 && !draft;

  return (
    <div className="space-y-8">
      <ErrorNote error={error} />

      <SettingGroup
        title="Providers"
        description={empty ? undefined : "Keys are kept in Windows Credential Manager."}
        actions={!draft && !empty && (
          <Button size="sm" variant="ghost" onClick={() => openEditor(newDraft())}><Plus className="size-3.5" /> Add provider</Button>
        )}
      >
      {empty ? (
        <EmptyState
          align="start"
          title="No model providers yet"
          action={<Button variant="primary" onClick={() => openEditor(newDraft())}><Plus className="size-3.5" /> Add provider</Button>}
        >
          NVIDIA NIM and OpenRouter have free tiers. A local Ollama or LM Studio server, or any OpenAI-compatible endpoint, works too.
        </EmptyState>
      ) : (
          <ul className="-mx-2">
            {providers.map((p) => {
              // An existing provider is edited in place; a new one opens below the list.
              if (draft?.id === p.id) return <li key={p.id} className="px-2 py-2">{editor}</li>;
              if (editingId === p.id) return null;
              return (
                <ProviderRow
                  key={p.id}
                  p={p}
                  isDefault={effectiveDefault === p.id}
                  contextOverride={readCtx(settings, p.defaultModel)}
                  busy={busyId === p.id}
                  confirming={confirmDelete === p.id}
                  editingOther={!!draft}
                  onEdit={() => openEditor(draftFrom(p))}
                  onToggle={(v) => void toggleEnabled(p, v)}
                  onAskDelete={() => setConfirmDelete(p.id)}
                  onCancelDelete={() => setConfirmDelete(null)}
                  onDelete={() => void remove(p)}
                  onMakeDefault={() => void setDefault(p.id)}
                />
              );
            })}
          </ul>
      )}

      {draft && !draft.id && <div className="mt-3">{editor}</div>}
      </SettingGroup>

      {providers.length > 0 && (
        <SettingGroup title="Requests">
          <RpmRow initial={readRpm(settings["llm.rpm"])} />
        </SettingGroup>
      )}
    </div>
  );
}

function ProviderRow({
  p, isDefault, contextOverride, busy, confirming, editingOther, onEdit, onToggle, onAskDelete, onCancelDelete, onDelete, onMakeDefault,
}: {
  p: Provider; isDefault: boolean; contextOverride: number | null; busy: boolean; confirming: boolean; editingOther: boolean;
  onEdit: () => void; onToggle: (v: boolean) => void; onAskDelete: () => void; onCancelDelete: () => void; onDelete: () => void;
  onMakeDefault: () => void;
}) {
  const [menu, setMenu] = useState(false);
  const moreRef = useRef<HTMLButtonElement>(null);
  const preset = PROVIDER_PRESETS[p.preset] ?? PROVIDER_PRESETS.custom;
  const host = (() => { try { return new URL(p.baseUrl).host; } catch { return p.baseUrl; } })();
  const checks = useModelChecks()[p.id];
  const down = !!p.defaultModel && !modelWorks(checks, p.defaultModel);
  const standIn = down && checks?.defaultModel !== p.defaultModel ? checks?.defaultModel : null;
  const status: { tone: StatusTone; word: string } = busy
    ? { tone: "live", word: "Saving" }
    : !p.enabled
    ? { tone: "neutral", word: "Off" }
    : !providerUsable(p)
      ? { tone: "warn", word: "Key missing" }
      : !p.defaultModel
        ? { tone: "warn", word: "No model" }
        : down
          ? { tone: "warn", word: "Default model fails" }
          : { tone: "good", word: "Ready" };
  const ctx = p.defaultModel ? (contextOverride ? `${fmtTokens(contextOverride)} context (set by you)` : null) : null;
  return (
    <li className="group lf-row flex min-h-11 items-center gap-4 rounded-lg px-2 py-1.5 hover:bg-surface-2">
      <div className={cn("min-w-0 flex-1 transition-opacity duration-150", !p.enabled && "opacity-55")}>
        <div className="flex min-w-0 items-baseline gap-2">
          <span className="truncate text-[13px] font-medium leading-5 text-fg" title={p.name}>{p.name}</span>
          {isDefault && p.enabled && <span className="shrink-0 text-xs text-fg-subtle">Default</span>}
        </div>
        <div className="flex min-w-0 items-baseline gap-1.5 text-xs leading-4 text-fg-subtle">
          {p.defaultModel
            ? <span className="truncate font-mono text-fg-muted" title={p.defaultModel}>{p.defaultModel}</span>
            : <span className="text-warn">No default model: edit and test to pick one</span>}
          <span aria-hidden>·</span>
          <span className="min-w-0 truncate" title={p.baseUrl}>{p.name === preset.label ? host : `${preset.label}, ${host}`}</span>
          {down && (
            <><span aria-hidden>·</span><span className="shrink-0 text-warn" title={checks?.results[p.defaultModel!]?.reason ?? undefined}>
              {standIn ? `chats use ${standIn.split("/").pop()} instead` : "pick another default"}
            </span></>
          )}
          {ctx && <><span aria-hidden>·</span><span className="shrink-0" title="Context window the agent budgets its history against">{ctx}</span></>}
        </div>
      </div>
      {confirming ? (
        <InlineConfirm
          className="max-w-[60%] shrink-0"
          question={`Delete ${p.name}?`}
          verb="Delete provider"
          busy={busy}
          onConfirm={onDelete}
          onCancel={onCancelDelete}
          returnFocus={() => moreRef.current}
        />
      ) : (
        <div className="flex shrink-0 items-center gap-3">
          {/* Off is already said by the toggle; keep the column so rows stay aligned. */}
          {p.enabled || busy ? <Status tone={status.tone} className="w-24">{status.word}</Status> : <span className="w-24" aria-hidden />}
          {/* Secondary row actions appear on hover or keyboard focus; the toggle and status always show. */}
          <div
            className={cn(
              "flex items-center gap-0.5 transition-opacity duration-150 group-hover:opacity-100 group-focus-within:opacity-100",
              menu ? "opacity-100" : "opacity-0",
            )}
          >
            <IconButton label={`Edit ${p.name}`} tip="Edit" onClick={onEdit} disabled={editingOther || busy}><Pencil className="size-4" /></IconButton>
            <Tooltip content="More" suppress={menu}>
            <Popover
              open={menu}
              onOpenChange={setMenu}
              side="bottom"
              align="end"
              panelClass="w-56"
              triggerLabel={`More actions for ${p.name}`}
              triggerSize="icon"
              triggerRef={moreRef}
              trigger={<MoreHorizontal className="size-4" />}
            >
              <MenuItem
                label="Make default"
                hint="Used by every project unless it picks another"
                disabled={isDefault || !p.enabled}
                onSelect={() => { setMenu(false); onMakeDefault(); }}
              />
              <MenuSeparator />
              <MenuItem label="Delete provider…" tone="danger" onSelect={() => { setMenu(false); onAskDelete(); }} />
            </Popover>
            </Tooltip>
          </div>
          <Toggle checked={p.enabled} onChange={onToggle} label={p.name} />
        </div>
      )}
    </li>
  );
}

function Editor({
  initial, settings, onClose, onSaved,
}: { initial: Draft; settings: Record<string, unknown>; onClose: () => void; onSaved: (id: string) => Promise<void> }) {
  const [d, setD] = useState<Draft>(initial);
  const checks = useModelChecks();
  const workingModels = d.id ? d.models.filter((m) => modelWorks(checks[d.id!], m)) : d.models;
  // True right after a save, until the next edit: then nothing would be lost, so the button reads "Close".
  const [clean, setClean] = useState(false);
  const initialCtx = readCtx(settings, initial.defaultModel);
  const [ctx, setCtx] = useState(initialCtx ? String(initialCtx) : "");
  const ctxNum = Number(ctx.trim());
  const ctxValid = ctx.trim() === "" || (Number.isInteger(ctxNum) && ctxNum >= 1024 && ctxNum <= 10_000_000);
  // The override belongs to a model: show the saved value of whichever model is picked.
  const modelForCtx = d.defaultModel.trim();
  const lastModel = useRef(initial.defaultModel.trim());
  useEffect(() => {
    if (modelForCtx === lastModel.current) return;
    lastModel.current = modelForCtx;
    const v = readCtx(settings, modelForCtx);
    setCtx(v ? String(v) : "");
  }, [modelForCtx, settings]);
  const [busy, setBusy] = useState<"test" | "save" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const preset = PROVIDER_PRESETS[d.preset] ?? PROVIDER_PRESETS.custom;
  const isNew = !initial.id;
  const set = (patch: Partial<Draft>) => { setD((prev) => ({ ...prev, ...patch })); setClean(false); };

  const changePreset = (next: ProviderPreset) => {
    setClean(false);
    const np = PROVIDER_PRESETS[next];
    setD((prev) => ({
      ...prev,
      preset: next,
      name: !prev.name.trim() || PRESET_LABELS.has(prev.name) ? np.label : prev.name,
      baseUrl: next === "custom" ? (prev.preset === "custom" ? prev.baseUrl : "") : np.baseUrl,
      models: [],
      test: null,
    }));
  };

  const persist = async () => {
    const saved = await api.saveProvider({
      id: d.id, name: d.name.trim(), preset: d.preset, baseUrl: d.baseUrl.trim(),
      apiKey: d.apiKey.trim() || undefined, defaultModel: d.defaultModel.trim() || null, enabled: d.enabled,
    });
    setD((prev) => ({ ...prev, id: saved.id, hasKey: saved.hasKey, apiKey: "", baseUrl: saved.baseUrl }));
    const model = d.defaultModel.trim();
    if (model) {
      const next = ctx.trim() ? ctxNum : null;
      if (next !== readCtx(settings, model)) {
        try {
          await api.setSetting(ctxKey(model), next);
        } catch (e) {
          throw new Error(`Saved the provider, but not the context window: ${errText(e)}`);
        }
      }
    }
    await onSaved(saved.id);
    setClean(true);
    return saved;
  };

  const saveAndTest = async (e?: FormEvent) => {
    e?.preventDefault();
    setError(null);
    if (!ctxValid) { setError("Context window must be a whole number of tokens from 1024 to 10,000,000, or blank for automatic."); return; }
    if (preset.needsKey && !d.hasKey && !d.apiKey.trim()) {
      setError(`${preset.label} needs an API key.${preset.keyUrl ? " Create one with the link next to the field." : ""}`);
      return;
    }
    setBusy("test");
    try {
      const saved = await persist();
      const t = await api.testProvider(saved.id);
      setD((prev) => ({
        ...prev,
        test: t,
        models: t.ok ? t.models : prev.models,
        defaultModel: prev.defaultModel || (t.ok && t.models.length === 1 ? t.models[0] : ""),
      }));
      if (t.ok) {
        void checkModels(saved.id).catch(() => {});
        await onSaved(saved.id);
      }
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(null);
    }
  };

  const saveAndClose = async () => {
    setError(null);
    if (!ctxValid) { setError("Context window must be a whole number of tokens from 1024 to 10,000,000, or blank for automatic."); return; }
    setBusy("save");
    try {
      await persist();
      onClose();
    } catch (err) {
      setError(errText(err));
      setBusy(null);
    }
  };

  const sectionRef = useRef<HTMLElement>(null);
  useEffect(() => { sectionRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" }); }, []);

  const keyPlaceholder = d.hasKey ? "Saved. Leave blank to keep it" : preset.needsKey ? "Paste your API key" : "Optional for local servers";

  return (
    <section ref={sectionRef} className="animate-lf-rise scroll-my-4 rounded-xl bg-surface p-5 shadow-sheet" aria-label={isNew ? "Add provider" : `Edit ${initial.name}`}>
      <h3 className="mb-4 truncate text-[13px] font-medium text-fg">{isNew ? "Add provider" : `Edit ${initial.name}`}</h3>
      <form className="space-y-4" onSubmit={saveAndTest}>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Preset">
            <Select value={d.preset} onChange={(e) => changePreset(e.target.value as ProviderPreset)} autoFocus={isNew}>
              {PRESET_ORDER.map((id) => <option key={id} value={id}>{PROVIDER_PRESETS[id].label}</option>)}
            </Select>
          </Field>
          <Field label="Name">
            <Input value={d.name} onChange={(e) => set({ name: e.target.value })} required autoComplete="off" />
          </Field>
        </div>
        <Field label="Base URL" hint={d.preset === "custom" ? "Any OpenAI-compatible /v1 endpoint. Must be HTTPS, or http on 127.0.0.1 / localhost." : undefined}>
          <Input
            value={d.baseUrl}
            onChange={(e) => {
              const baseUrl = e.target.value;
              // The backend drops the cached model list when the endpoint changes; don't offer stale models.
              const same = !!initial.id && baseUrl.trim().replace(/\/+$/, "") === initial.baseUrl.replace(/\/+$/, "");
              set({ baseUrl, test: null, models: same ? initial.models : [] });
            }}
            placeholder="https://example.com/v1"
            className="font-mono text-xs"
            spellCheck={false}
            required
          />
        </Field>
        <Field
          label={preset.needsKey ? "API key" : "API key (optional)"}
          hint={preset.keyUrl ? <>Get a key at <ExtLink href={preset.keyUrl}>{new URL(preset.keyUrl).host}</ExtLink></> : undefined}
        >
          <SecretInput value={d.apiKey} onChange={(e) => set({ apiKey: e.target.value })} placeholder={keyPlaceholder} autoComplete="off" spellCheck={false} />
        </Field>

        {d.test && !d.test.ok && (
          <ErrorNote error={`Test failed: ${d.test.error || "the endpoint did not return a model list."} Check the base URL and key, then test again.`} />
        )}
        {d.test?.ok && (
          <Status tone="good" detail={`${d.test.models.length} model${d.test.models.length === 1 ? "" : "s"} listed`} className="animate-lf-fade">
            Connected
          </Status>
        )}

        <Field label="Default model" hint={preset.hint}>
          <ModelPicker models={workingModels} value={d.defaultModel} onChange={(m) => set({ defaultModel: m })} />
        </Field>

        <Field
          label="Context window (optional)"
          hint={d.defaultModel.trim()
            ? <>Tokens the agent may use with <span className="font-mono">{d.defaultModel.trim()}</span>. Blank uses Labmoss's table for known models (32k otherwise, 8k for local servers).</>
            : "Pick a default model first."}
        >
          <Input
            type="number"
            inputMode="numeric"
            min={1024}
            step={1024}
            value={ctx}
            onChange={(e) => { setCtx(e.target.value); setClean(false); }}
            placeholder="Automatic"
            disabled={!d.defaultModel.trim()}
            aria-invalid={!ctxValid}
            className={cn("tabular w-40", !ctxValid && "border-danger/60")}
          />
        </Field>

        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-3">
            <span className="text-xs font-medium text-fg-muted">Enabled</span>
            <Toggle checked={d.enabled} onChange={(v) => set({ enabled: v })} label="Enabled" />
          </div>
          <span className="block text-xs text-fg-subtle">Disabled providers are hidden from model pickers.</span>
        </div>

        <ErrorNote error={error} />
        <div className="flex items-center justify-end gap-2 pt-1">
          <Button type="button" variant="ghost" onClick={onClose} disabled={!!busy}>{clean ? "Close" : "Cancel"}</Button>
          <Button type="submit" variant="secondary" loading={busy === "test"} disabled={!!busy || !d.name.trim() || !d.baseUrl.trim()}>
            {busy === "test" ? "Testing…" : d.test ? "Test again" : "Save and test"}
          </Button>
          <Button type="button" variant="primary" onClick={() => void saveAndClose()} loading={busy === "save"} disabled={!!busy || !d.name.trim() || !d.baseUrl.trim()}>
            Save
          </Button>
        </div>
      </form>
    </section>
  );
}

/** Free-text model input with a filtered, keyboard-navigable list of the provider's models. */
function ModelPicker({ models, value, onChange }: { models: string[]; value: string; onChange: (m: string) => void }) {
  const [filter, setFilter] = useState("");
  const [active, setActive] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);
  const matches = useMemo(() => {
    const f = filter.trim().toLowerCase();
    const list = f ? models.filter((m) => m.toLowerCase().includes(f)) : models;
    return list.slice(0, 300);
  }, [models, filter]);

  useEffect(() => { setActive(0); }, [filter, models]);
  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-idx="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active]);

  if (!models.length) {
    return (
      <Input
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder="Save and test to list models, or type a model id"
        className="font-mono text-xs"
        spellCheck={false}
      />
    );
  }

  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown") { e.preventDefault(); setActive((i) => Math.min(i + 1, matches.length - 1)); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setActive((i) => Math.max(i - 1, 0)); }
    else if (e.key === "Enter") {
      e.preventDefault();
      if (matches[active]) onChange(matches[active]);
      else if (filter.trim()) onChange(filter.trim());
    }
  };

  return (
    <div className="space-y-1.5">
      <div className="flex min-w-0 items-center gap-1.5 text-xs">
        <span className="text-fg-subtle">Selected</span>
        {value ? <span className="truncate font-mono text-fg" title={value}>{value}</span> : <span className="text-warn">None</span>}
      </div>
      <Input
        leading={<Search />}
        value={filter}
        onChange={(e) => setFilter(e.target.value)}
        onKeyDown={onKey}
        placeholder={`Search ${models.length} models`}
        spellCheck={false}
        role="combobox"
        aria-expanded="true"
        aria-controls="lf-model-list"
        aria-label="Search models"
      />
      <div className="overflow-hidden rounded-lg border border-border-strong bg-surface">
        <div ref={listRef} id="lf-model-list" role="listbox" className="max-h-44 overflow-y-auto p-1">
          {matches.length === 0 ? (
            <div className="px-2 py-1.5 text-xs text-fg-muted">
              No match.{filter.trim() && <> Press Enter to use <span className="font-mono text-fg">{filter.trim()}</span> anyway.</>}
            </div>
          ) : (
            matches.map((m, i) => (
              <button
                key={m}
                type="button"
                role="option"
                aria-selected={m === value}
                data-idx={i}
                tabIndex={-1}
                onMouseEnter={() => setActive(i)}
                onClick={() => onChange(m)}
                className={cn(
                  "flex h-7 w-full items-center gap-2 rounded-md px-2 text-left font-mono text-xs transition-colors duration-100",
                  i === active ? "bg-surface-2 text-fg" : "text-fg-muted",
                  m === value && "text-fg",
                )}
              >
                <span className="min-w-0 flex-1 truncate" title={m}>{m}</span>
                {m === value && <Check className="size-3.5 shrink-0 text-accent" aria-hidden />}
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
}

// ---------- rate limit ----------

const RPM_DEFAULT = 36;
const RPM_MIN = 1;
const RPM_MAX = 600;

function readRpm(v: unknown): number {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v.trim()) : NaN;
  return Number.isFinite(n) ? Math.min(RPM_MAX, Math.max(RPM_MIN, Math.round(n))) : RPM_DEFAULT;
}

/** LLM request rate per provider (setting "llm.rpm", 1–600, default 36). */
function RpmRow({ initial }: { initial: number }) {
  const [saved, setSaved] = useState(initial);
  const [text, setText] = useState(String(initial));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);

  const parsed = Number(text.trim());
  const valid = text.trim() !== "" && Number.isInteger(parsed) && parsed >= RPM_MIN && parsed <= RPM_MAX;

  const save = async (value: number) => {
    setBusy(true);
    setError(null);
    setMsg(null);
    try {
      await api.setSetting("llm.rpm", value);
      setSaved(value);
      setText(String(value));
      setMsg("Saved. Applies to the next request.");
    } catch (e) {
      setError(`Could not save the request rate: ${errText(e)}`);
    } finally {
      setBusy(false);
    }
  };

  const showMeta = !valid || (valid && msg) || saved !== RPM_DEFAULT || error;

  return (
    <form onSubmit={(e: FormEvent) => { e.preventDefault(); if (valid && parsed !== saved) void save(parsed); }}>
      <SettingRow
        label="Rate limit"
        htmlFor="lf-rpm"
        description={
          <span id="lf-rpm-help">
            The most Labmoss sends to one provider, over all chats and agents. 36 fits NVIDIA's free limit of 40. Labmoss waits and retries when a provider says slow down.
          </span>
        }
        below={showMeta && (
          <>
            <div className="flex items-center gap-3 text-xs">
              {!valid && <span className="text-danger">Enter a whole number from {RPM_MIN} to {RPM_MAX}.</span>}
              {valid && msg && <span className="animate-lf-fade text-fg-muted">{msg}</span>}
              {saved !== RPM_DEFAULT && (
                <TextButton onClick={() => void save(RPM_DEFAULT)} disabled={busy}>Reset to {RPM_DEFAULT}</TextButton>
              )}
            </div>
            <ErrorNote error={error} />
          </>
        )}
      >
        <Input
          id="lf-rpm"
          type="number"
          inputMode="numeric"
          min={RPM_MIN}
          max={RPM_MAX}
          step={1}
          value={text}
          onChange={(e) => { setText(e.target.value); setMsg(null); }}
          aria-describedby="lf-rpm-help"
          aria-invalid={!valid}
          aria-label="Requests per minute"
          className={cn("tabular w-20 text-right", !valid && "border-danger/60")}
        />
        <span className="text-xs text-fg-subtle">per minute</span>
        <Button type="submit" loading={busy} disabled={!valid || parsed === saved}>Save</Button>
      </SettingRow>
    </form>
  );
}
