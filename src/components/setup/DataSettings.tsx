// Settings → General → Data for runs (datasets folder, accounts in local runs) and Web search (the agents' search API).
import { useEffect, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { api, errText } from "../../lib/api";
import { Button, ErrorNote, SecretInput, Select, SettingGroup, SettingRow, Status, Toggle, formatMb } from "../ui";
import { ExtLink, TextButton } from "./common";

export default function DataSettings({ settings }: { settings: Record<string, unknown> }) {
  const [dir, setDir] = useState<{ path: string; free: number | null } | null>(null);
  const [custom, setCustom] = useState(typeof settings["datasets.dir"] === "string" && !!settings["datasets.dir"]);
  const [dirError, setDirError] = useState<string | null>(null);
  const [pass, setPass] = useState(settings["compute.passTokens"] !== false);
  const [passError, setPassError] = useState<string | null>(null);

  const [grace, setGrace] = useState(typeof settings["compute.stopGrace"] === "number" ? settings["compute.stopGrace"] : 60);
  const [graceError, setGraceError] = useState<string | null>(null);

  const load = () => api.datasetsDir().then(setDir, (e) => setDirError(`Could not read the datasets folder: ${errText(e)}`));
  useEffect(() => { void load(); }, []);

  const saveDir = async (path: string | null) => {
    setDirError(null);
    try {
      await api.setSetting("datasets.dir", path);
      setCustom(!!path);
      await load();
    } catch (e) {
      setDirError(`Could not save the folder: ${errText(e)}`);
    }
  };

  const change = async () => {
    setDirError(null);
    try {
      const picked = await open({ directory: true, multiple: false, title: "Choose the datasets folder", defaultPath: dir?.path });
      if (typeof picked === "string" && picked) await saveDir(picked);
    } catch (e) {
      setDirError(`Could not open the folder picker: ${errText(e)}`);
    }
  };

  const changePass = async (v: boolean) => {
    setPass(v);
    setPassError(null);
    try {
      await api.setSetting("compute.passTokens", v);
    } catch (e) {
      setPass(!v);
      setPassError(`Could not save this setting: ${errText(e)}`);
    }
  };

  const changeGrace = async (v: number) => {
    const before = grace;
    setGrace(v);
    setGraceError(null);
    try {
      await api.setSetting("compute.stopGrace", v);
    } catch (e) {
      setGrace(before);
      setGraceError(`Could not save this setting: ${errText(e)}`);
    }
  };
  const waits = [...new Set([0, 15, 60, 300, 900, grace])].sort((a, b) => a - b);

  return (
    <SettingGroup title="Data for runs">
      <SettingRow
        label="Datasets folder"
        description={dir
          ? <><span className="break-all font-mono">{dir.path}</span>{dir.free != null && <span className="tabular"> · {formatMb(dir.free / 1048576)} free</span>}</>
          : "Loading"}
        below={(custom || dirError) && (
          <>
            {custom && (
              <p className="text-xs text-fg-subtle">
                Data in the previous folder stays there. <TextButton onClick={() => void saveDir(null)}>Use the default folder</TextButton>
              </p>
            )}
            <ErrorNote error={dirError} />
          </>
        )}
      >
        <Button type="button" size="sm" onClick={() => void change()}>Change…</Button>
      </SettingRow>
      <SettingRow
        label="Use my accounts in local runs"
        description="Scripts on this PC can load your private Hugging Face and Kaggle data without a login. The tokens are hidden in logs."
        below={passError && <ErrorNote error={passError} />}
      >
        <Toggle checked={pass} onChange={(v) => void changePass(v)} label="Use my accounts in local runs" />
      </SettingRow>
      <SettingRow
        label="Time to save when a run is stopped"
        htmlFor="lf-stop-grace"
        description="Stop asks a script on this PC to end, as Ctrl+C does, and waits this long before it ends the script. Pressing Stop again ends it at once."
        below={graceError && <ErrorNote error={graceError} />}
      >
        <Select id="lf-stop-grace" className="w-40" value={String(grace)} onChange={(e) => void changeGrace(Number(e.target.value))}>
          {waits.map((s) => <option key={s} value={s}>{s === 0 ? "Do not wait" : s < 60 ? `${s} seconds` : s === 60 ? "1 minute" : `${Math.round(s / 60)} minutes`}</option>)}
        </Select>
      </SettingRow>
    </SettingGroup>
  );
}

type SearchApi = "brave" | "tavily";
const KEY_PAGE: Record<SearchApi, string> = { brave: "https://api-dashboard.search.brave.com/app/keys", tavily: "https://app.tavily.com/home" };

/** Agents search the web through an API the user has a key for. */
export function WebSearchSettings() {
  const [api_, setApi] = useState<SearchApi>("brave");
  const [configured, setConfigured] = useState<boolean | null>(null);
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api.webSearchStatus().then((s) => { setApi(s.provider); setConfigured(s.configured); }, (e) => setError(`Could not read the web search setting: ${errText(e)}`));
  }, []);
  const save = async (provider: SearchApi, k: string | null) => {
    setBusy(true);
    setError(null);
    try {
      const s = await api.saveWebSearch(provider, k);
      setApi(s.provider);
      setConfigured(s.configured);
      setKey("");
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <SettingGroup title="Web search">
      <SettingRow
        label="Search with"
        description={<>Lets the agents search the web. Both have a free plan: <ExtLink href={KEY_PAGE[api_]}>get a key</ExtLink>. Papers, the Hub and web pages work without one.</>}
      >
        <Select value={api_} disabled={busy} onChange={(e) => void save(e.target.value as SearchApi, null)} aria-label="Search API" className="w-40">
          <option value="brave">Brave Search</option>
          <option value="tavily">Tavily</option>
        </Select>
      </SettingRow>
      <SettingRow label="API key" description="Kept in Windows Credential Manager." below={error && <ErrorNote error={error} />}>
        {configured ? (
          <div className="flex items-center gap-3">
            <Status tone="good">Saved</Status>
            <Button type="button" size="sm" loading={busy} onClick={() => void save(api_, "")}>Remove</Button>
          </div>
        ) : (
          <form className="flex items-center gap-2" onSubmit={(e) => { e.preventDefault(); if (key.trim()) void save(api_, key.trim()); }}>
            <SecretInput value={key} onChange={(e) => setKey(e.target.value)} placeholder="Paste the key" autoComplete="off" spellCheck={false} aria-label="Web search API key" />
            <Button type="submit" size="sm" loading={busy} disabled={!key.trim()}>Save</Button>
          </form>
        )}
      </SettingRow>
    </SettingGroup>
  );
}
