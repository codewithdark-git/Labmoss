// Model picker for the composer toolbar: provider + model of a built-in agent chat.
// The trigger shows the short model name (full id in the tooltip); the menu lists every
// enabled provider's working models with a filter, and accepts any typed model id.
import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, Cpu, Search, Settings2 } from "lucide-react";
import type { Provider } from "../lib/api";
import { checkModels, modelWorks, useModelChecks } from "../lib/modelStatus";
import { useApp } from "../lib/store";
import { MenuItem, MenuLabel, MenuSeparator, Popover } from "./PermissionPicker";
import { Input, Tooltip, cn, FOCUS_RING } from "./ui";

/** "meta/llama-3.3-70b-instruct" -> "llama-3.3-70b-instruct". */
export function shortModel(id?: string | null): string {
  if (!id) return "";
  const parts = id.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? id;
}

/**
 * The provider a chat actually uses, mirroring the backend: its own if still enabled, else the
 * app default (if enabled), else the first enabled one.
 */
export function effectiveProvider(providers: Provider[], providerId?: string | null, defaultId?: string | null): Provider | null {
  const enabled = providers.filter((p) => p.enabled);
  return enabled.find((p) => p.id === providerId) ?? enabled.find((p) => p.id === defaultId) ?? enabled[0] ?? null;
}

const MAX_PER_PROVIDER = 200;
const OPEN = "lf:choose-model";

/** Opens the composer's model menu, for a chat whose model does not work. */
export const openModelPicker = () => { window.dispatchEvent(new Event(OPEN)); };

export default function ModelPicker({
  providers, providerId, defaultProviderId, model, onChange, disabled, loading,
}: {
  providers: Provider[]; providerId?: string | null; defaultProviderId?: string | null; model?: string | null;
  onChange: (providerId: string, model: string) => void; disabled?: boolean; loading?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const enabled = useMemo(() => providers.filter((p) => p.enabled), [providers]);
  const current = effectiveProvider(providers, providerId, defaultProviderId);
  const checks = useModelChecks();
  // Results are read when the composer appears and again when the menu opens (a check may be due).
  const ids = enabled.map((p) => p.id).join(" ");
  useEffect(() => {
    for (const id of ids.split(" ").filter(Boolean)) void checkModels(id).catch(() => {});
  }, [ids, open]);
  const currentModel = (model && model.trim()) || (current && (checks[current.id]?.defaultModel ?? current.defaultModel)) || "";
  const failing = !!current && !!currentModel && !modelWorks(checks[current.id], currentModel);

  useEffect(() => {
    if (disabled || loading) return;
    const show = () => setOpen(true);
    window.addEventListener(OPEN, show);
    return () => window.removeEventListener(OPEN, show);
  }, [disabled, loading]);

  useEffect(() => {
    if (!open) { setFilter(""); return; }
    const t = window.setTimeout(() => input.current?.focus(), 0);
    return () => window.clearTimeout(t);
  }, [open]);

  if (!loading && enabled.length === 0) {
    return (
      <Tooltip content="The agent needs a model provider to answer" className="min-w-0">
        <button
          type="button"
          onClick={() => useApp.getState().openSettings("providers")}
          className={`inline-flex h-7 items-center gap-1.5 rounded-lg px-2 text-xs text-warn transition-[background-color,transform] duration-150 hover:bg-surface-2 active:scale-[0.98] ${FOCUS_RING}`}
        >
          <Settings2 className="size-3.5 shrink-0" /> Add provider
        </button>
      </Tooltip>
    );
  }

  const q = filter.trim().toLowerCase();
  const groups = enabled.map((p) => {
    const listed = Array.from(new Set([...(p.defaultModel ? [p.defaultModel] : []), ...p.models]));
    const all = listed.filter((m) => modelWorks(checks[p.id], m));
    const hits = q ? all.filter((m) => m.toLowerCase().includes(q)) : all;
    return { p, models: hits.slice(0, MAX_PER_PROVIDER), more: Math.max(0, hits.length - MAX_PER_PROVIDER), hidden: listed.length - all.length, check: checks[p.id] };
  });
  const anyHit = groups.some((g) => g.models.length);
  // A typed id that was tested and does not work is not offered either.
  const broken = !!current && !modelWorks(checks[current.id], filter.trim());
  const exact = groups.some((g) => g.models.some((m) => m.toLowerCase() === q));
  const typed = filter.trim();

  const choose = (pid: string, m: string) => {
    setOpen(false);
    if (pid === current?.id && m === currentModel && pid === providerId) return;
    onChange(pid, m);
  };

  const label = currentModel ? shortModel(currentModel) : loading ? "Loading models…" : "Choose a model";
  const title = failing
    ? `${currentModel} does not work: ${checks[current!.id]?.results[currentModel]?.reason ?? "it did not answer"}. Choose another model`
    : currentModel
    ? `Model: ${currentModel}${current ? ` (${current.name})` : ""}`
    : "Choose the model this chat uses";

  return (
    <Tooltip suppress={open} className="min-w-0" content={disabled ? `${title}. You can change the model when the agent is idle.` : title}>
    <Popover
      open={open}
      onOpenChange={setOpen}
      disabled={disabled || loading}
      triggerLabel={title}
      triggerClass={cn("max-w-64", (!currentModel || failing) && "text-warn hover:text-warn")}
      trigger={<><Cpu className="size-3.5 shrink-0" /><span className="truncate">{label}</span><ChevronDown className="size-3 shrink-0 opacity-60" /></>}
      panelClass="w-96 max-w-[calc(100vw-2rem)]"
    >
      <div className="px-1 pb-1 pt-0.5">
        <Input
          ref={input}
          size="sm"
          leading={<Search />}
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && typed && current) {
              e.preventDefault();
              // Enter picks a listed model: the exact match, else the first hit. A typed id is used
              // as-is only when nothing listed matches, so a partial filter is never saved as the model.
              const exactHit = groups.find((g) => g.models.some((m) => m.toLowerCase() === q));
              const first = groups.find((g) => g.models.length);
              if (exactHit) choose(exactHit.p.id, exactHit.models.find((m) => m.toLowerCase() === q)!);
              else if (first) choose(first.p.id, first.models[0]);
              else if (!broken) choose(current.id, typed);
            }
          }}
          placeholder="Search models or type a model id"
          spellCheck={false}
          aria-label="Filter models"
        />
      </div>
      <div className="max-h-72 overflow-y-auto">
        {groups.map(({ p, models, more, hidden, check }) => (models.length || !q) ? (
          <div key={p.id}>
            <MenuLabel className="flex items-baseline gap-2">
              <span className="truncate" title={p.name}>{p.name}</span>
              {models.length > 0 && <span className="tabular font-normal">{models.length + more}</span>}
            </MenuLabel>
            {models.length === 0 && !hidden && (
              <div className="px-2 py-1 text-xs leading-snug text-fg-subtle">
                No model list yet. Type a model id above, or test this provider in Settings.
              </div>
            )}
            {models.map((m) => (
              <MenuItem
                key={m}
                selected={p.id === current?.id && m === currentModel}
                onSelect={() => choose(p.id, m)}
                hint={check?.results[m]?.tools === false ? "Cannot use tools: it can only talk, not edit or run" : undefined}
                label={<span className="block truncate" title={m}>{m !== shortModel(m) && <span className="text-fg-subtle">{m.slice(0, m.length - shortModel(m).length)}</span>}{shortModel(m)}</span>}
              />
            ))}
            {more > 0 && <div className="px-2 py-1 text-xs text-fg-subtle">{more} more. Type to narrow the list.</div>}
            {!q && check?.running ? (
              <div className="tabular px-2 py-1 text-xs text-fg-subtle" role="status">Checking which models work: {check.done} of {check.total}</div>
            ) : !q && hidden > 0 && (
              <div className="flex items-center gap-2 px-2 py-1 text-xs text-fg-subtle">
                <span>{hidden} hidden because {hidden === 1 ? "it does" : "they do"} not work</span>
                <button type="button" onClick={() => void checkModels(p.id, true).catch(() => {})} className={cn("rounded text-fg-muted underline-offset-2 hover:text-fg hover:underline", FOCUS_RING)}>
                  Check again
                </button>
              </div>
            )}
            {!q && check?.error && <div className="px-2 py-1 text-xs text-warn">Could not check the models: {check.error}</div>}
          </div>
        ) : null)}
        {q && !anyHit && <div className="px-2 py-2 text-xs text-fg-muted">No listed model matches “{typed}”.</div>}
      </div>
      {typed && broken && <div className="px-2 py-2 text-xs text-fg-muted">{typed} was tested and does not work: {checks[current!.id]?.results[typed]?.reason}.</div>}
      {typed && !exact && !broken && current && (
        <div>
          <MenuSeparator />
          <MenuItem
            onSelect={() => choose(current.id, typed)}
            label={<span className="block truncate">Use <span className="font-mono text-xs">{typed}</span></span>}
            hint={anyHit ? `On ${current.name}` : `On ${current.name}. Press Enter.`}
          />
        </div>
      )}
      <MenuSeparator />
      <div>
        <MenuItem
          onSelect={() => { setOpen(false); useApp.getState().openSettings("providers"); }}
          icon={<Settings2 />}
          label="Manage model providers"
        />
      </div>
    </Popover>
    </Tooltip>
  );
}
