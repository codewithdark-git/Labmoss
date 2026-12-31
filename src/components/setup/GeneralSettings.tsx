import { useEffect, useState, type FormEvent } from "react";
import { Check, FolderOpen } from "lucide-react";
import { open } from "@tauri-apps/plugin-dialog";
import { isPermissionGranted, requestPermission, sendNotification } from "@tauri-apps/plugin-notification";
import { api, errText } from "../../lib/api";
import { useApp } from "../../lib/store";
import { PALETTES } from "../../lib/palettes";
import { applyLook, asMode, asPalette, type Mode } from "../../lib/theme";
import { Button, FOCUS_RING, SettingGroup, ErrorNote, Input, Segmented, SettingRow, Toggle, cn } from "../ui";
import DataSettings, { WebSearchSettings } from "./DataSettings";
import DictationSettings from "./DictationSettings";
import SystemCheck from "./SystemCheck";
import { useCompanion } from "../mission/Companion";
import { GOOGLE_ENABLED } from "../../lib/features";
import { RowsSkeleton, TextButton, systemReportCache } from "./common";
import { clearPromptHistory, recallPrompts } from "../../lib/promptHistory";

/** One colour theme as a small picture of the app: sidebar, page, a button and a line of text. */
function PaletteCard({ p, dark, on, pick }: { p: (typeof PALETTES)[number]; dark: boolean; on: boolean; pick: () => void }) {
  const [chrome, bg, primary, second] = dark ? p.dark : p.light;
  return (
    <button
      type="button"
      role="radio"
      aria-checked={on}
      onClick={pick}
      className={cn("rounded-lg p-1 text-left transition-[box-shadow,transform] duration-[160ms] ease-out active:scale-[0.97]", FOCUS_RING, on ? "shadow-[0_0_0_2px_var(--lf-accent)]" : "shadow-[0_0_0_1px_var(--lf-border)] hover:shadow-[0_0_0_1px_var(--lf-border-strong)]")}
    >
      <span aria-hidden className="flex h-10 overflow-hidden rounded-md" style={{ background: bg }}>
        <span className="flex w-1/3 flex-col gap-1 p-1.5" style={{ background: chrome }}>
          <span className="h-1 w-full rounded-full" style={{ background: primary }} />
          <span className="h-1 w-2/3 rounded-full" style={{ background: second }} />
        </span>
        <span className="flex flex-1 items-end justify-end gap-1 p-1.5">
          <span className="size-2 rounded-full" style={{ background: second }} />
          <span className="h-2 w-4 rounded-sm" style={{ background: primary }} />
        </span>
      </span>
      <span className="flex items-center justify-between px-1 pb-px pt-1 text-xs text-fg">{p.label}{on && <Check className="size-3.5 text-accent" aria-hidden />}</span>
    </button>
  );
}

/** Follows Windows when the mode is System. */
function useDark(mode: Mode) {
  const [sys, setSys] = useState(() => matchMedia("(prefers-color-scheme: dark)").matches);
  useEffect(() => {
    const q = matchMedia("(prefers-color-scheme: dark)");
    const on = () => setSys(q.matches);
    q.addEventListener("change", on);
    return () => q.removeEventListener("change", on);
  }, []);
  return mode === "system" ? sys : mode === "dark";
}

/** Desktop notifications on/off (setting "ui.notifications", default on) with a test button. */
function NotificationsRow({ initial }: { initial: boolean }) {
  const [on, setOn] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);

  const permit = async () => {
    try {
      if (await isPermissionGranted()) return true;
      return (await requestPermission()) === "granted";
    } catch {
      return false;
    }
  };

  const change = async (v: boolean) => {
    setOn(v);
    setError(null);
    setMsg(null);
    try {
      await api.setSetting("ui.notifications", v);
      if (v && !(await permit())) setMsg("Windows has notifications for Labmoss turned off. Allow them in Settings → System → Notifications.");
    } catch (e) {
      setOn(!v);
      setError(`Could not save the notification setting: ${errText(e)}`);
    }
  };

  const test = async () => {
    setTesting(true);
    setError(null);
    setMsg(null);
    try {
      if (!(await permit())) {
        setMsg("Windows has notifications for Labmoss turned off. Allow them in Settings → System → Notifications, then try again.");
        return;
      }
      sendNotification({ title: "Labmoss", body: "Notifications work. You will see one when a run report arrives while Labmoss is in the background." });
      setMsg("Sent. If nothing appeared, check Do not disturb in Windows.");
    } catch (e) {
      setError(`Could not send a test notification: ${errText(e)}`);
    } finally {
      setTesting(false);
    }
  };

  return (
    <SettingRow
      label="Desktop notifications"
      description="When Labmoss is in the background: a run report arrives, an agent needs approval, or a run fails."
      below={(msg || error) && (
        <>
          {msg && <p className="animate-lf-fade text-xs text-fg-muted">{msg}</p>}
          <ErrorNote error={error} />
        </>
      )}
    >
      <Button size="sm" variant="secondary" onClick={() => void test()} loading={testing} disabled={!on}>Send a test</Button>
      <Toggle checked={on} onChange={(v) => void change(v)} label="Desktop notifications" />
    </SettingRow>
  );
}

/** Mo lives in the app and shows how the work goes. */
function CompanionRows() {
  const { on, calm, setOn, setCalm } = useCompanion();
  return (
    <>
      <SettingRow label="Show Mo" description="Mo lives in the app and shows how your runs go: its stalks rise and fall with the numbers. Click it to ask, pick it up to move it. It notices how you put it down.">
        <Toggle checked={on} onChange={setOn} label="Show Mo" />
      </SettingRow>
      <SettingRow label="Calm" description="Mo stays in one corner and does not walk around.">
        <Toggle checked={calm} onChange={setCalm} disabled={!on} label="Calm" />
      </SettingRow>
    </>
  );
}

/** The home prompt's completions come from earlier prompts kept on this PC; this forgets them. */
function PromptHistoryRow() {
  const [count, setCount] = useState(() => recallPrompts().length);
  const [cleared, setCleared] = useState(false);
  return (
    <SettingRow
      label="Prompt history"
      description="Your earlier prompts, kept on this PC only to complete what you type on the home page. Prompts that look like they hold a key are never kept."
      below={cleared && <p className="animate-lf-fade text-xs text-fg-muted">Cleared.</p>}
    >
      <Button
        size="sm"
        variant="secondary"
        disabled={count === 0}
        onClick={() => { clearPromptHistory(); setCount(0); setCleared(true); }}
      >
        Clear prompt history
      </Button>
    </SettingRow>
  );
}

/** App-wide basics: theme, notifications, Python interpreter, system check, setup wizard, privacy. */
export default function GeneralSettings() {
  const setView = useApp((s) => s.setView);
  const [settings, setSettings] = useState<Record<string, unknown> | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [theme, setTheme] = useState<Mode>("system");
  const [palette, setPalette] = useState(PALETTES[0].id);
  const dark = useDark(theme);
  const [themeError, setThemeError] = useState<string | null>(null);
  const [pyPath, setPyPath] = useState("");
  const [pySaved, setPySaved] = useState("");
  const [pyBusy, setPyBusy] = useState(false);
  const [pyError, setPyError] = useState<string | null>(null);
  const [pyMsg, setPyMsg] = useState<string | null>(null);
  const [checkKey, setCheckKey] = useState(0);
  const [wizardBusy, setWizardBusy] = useState(false);
  const [wizardError, setWizardError] = useState<string | null>(null);

  const load = async () => {
    setLoadError(null);
    try {
      const s = await api.getSettings();
      setSettings(s);
      setTheme(asMode(s["ui.theme"]));
      setPalette(asPalette(s["ui.palette"]));
      const p = typeof s["python.path"] === "string" ? (s["python.path"] as string) : "";
      setPyPath(p);
      setPySaved(p);
    } catch (e) {
      setLoadError(`Could not load settings: ${errText(e)}`);
    }
  };
  useEffect(() => { void load(); }, []);

  const changeLook = async (mode: Mode, pal: string) => {
    const [m0, p0] = [theme, palette];
    setTheme(mode);
    setPalette(pal);
    applyLook(mode, pal);
    setThemeError(null);
    try {
      if (mode !== m0) await api.setSetting("ui.theme", mode);
      if (pal !== p0) await api.setSetting("ui.palette", pal);
    } catch (e) {
      setTheme(m0);
      setPalette(p0);
      applyLook(m0, p0);
      setThemeError(`Could not save the look: ${errText(e)}`);
    }
  };

  const savePython = async (value: string) => {
    setPyBusy(true);
    setPyError(null);
    setPyMsg(null);
    try {
      const v = value.trim();
      await api.setSetting("python.path", v || null);
      setPyPath(v);
      setPySaved(v);
      setPyMsg(v ? "Saved. Checking this PC again with this interpreter." : "Cleared. Labmoss will auto-detect Python.");
      systemReportCache.clear();
      setCheckKey((k) => k + 1);
    } catch (e) {
      setPyError(`Could not save the interpreter path: ${errText(e)}`);
    } finally {
      setPyBusy(false);
    }
  };

  const browse = async () => {
    setPyError(null);
    try {
      const picked = await open({
        multiple: false,
        directory: false,
        title: "Choose python.exe",
        filters: [{ name: "Python interpreter", extensions: ["exe"] }],
      });
      if (typeof picked === "string" && picked) setPyPath(picked);
    } catch (e) {
      setPyError(`Could not open the file picker: ${errText(e)}`);
    }
  };

  const rerunWizard = async () => {
    setWizardBusy(true);
    setWizardError(null);
    try {
      await api.setSetting("onboarding.done", false);
      setView("onboarding");
    } catch (e) {
      setWizardError(`Could not restart the setup wizard: ${errText(e)}`);
      setWizardBusy(false);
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
  if (!settings) return <RowsSkeleton rows={4} />;

  const pyDirty = pyPath.trim() !== pySaved;

  return (
    <div className="space-y-8">
      <SettingGroup title="Appearance">
        <SettingRow
          label="Theme"
          labelId="lf-theme-label"
          description="System follows the Windows light or dark setting."
          below={
            <>
              <div role="radiogroup" aria-label="Colours" className="grid grid-cols-3 gap-2 pt-1 min-[1100px]:grid-cols-6">
                {PALETTES.map((p) => <PaletteCard key={p.id} p={p} dark={dark} on={p.id === palette} pick={() => void changeLook(theme, p.id)} />)}
              </div>
              <ErrorNote error={themeError} />
            </>
          }
        >
          <Segmented<Mode>
            value={theme}
            onChange={(t) => void changeLook(t, palette)}
            labelledBy="lf-theme-label"
            items={[
              { id: "system", label: "System" },
              { id: "light", label: "Light" },
              { id: "dark", label: "Dark" },
            ]}
          />
        </SettingRow>
      </SettingGroup>

      <SettingGroup title="Mo">
        <CompanionRows />
      </SettingGroup>

      <SettingGroup title="Notifications">
        <NotificationsRow initial={settings["ui.notifications"] !== false} />
      </SettingGroup>

      <DictationSettings settings={settings} />

      <SettingGroup title="This PC">
        <form onSubmit={(e: FormEvent) => { e.preventDefault(); void savePython(pyPath); }}>
          <SettingRow
            label="Python interpreter"
            htmlFor="lf-python"
            description="Blank auto-detects python on PATH, then py -3. A venv or conda python.exe works too."
            below={
              <>
                <div className="flex gap-2">
                  <Input
                    id="lf-python"
                    value={pyPath}
                    onChange={(e) => { setPyPath(e.target.value); setPyMsg(null); }}
                    placeholder="Auto-detect"
                    className="font-mono text-xs"
                    spellCheck={false}
                  />
                  <Button type="button" onClick={() => void browse()} aria-label="Browse for python.exe"><FolderOpen className="size-3.5" /> Browse</Button>
                  {pyDirty && <Button type="submit" loading={pyBusy}>Save</Button>}
                </div>
                {(pyMsg || (pySaved && !pyDirty)) && (
                  <div className="flex items-center gap-3 text-xs">
                    {pyMsg && <span className="animate-lf-fade text-fg-muted">{pyMsg}</span>}
                    {pySaved && !pyDirty && <TextButton onClick={() => void savePython("")} disabled={pyBusy}>Use auto-detect</TextButton>}
                  </div>
                )}
                <ErrorNote error={pyError} />
              </>
            }
          />
        </form>
        <div className="mt-2">
          <SystemCheck key={checkKey} />
        </div>
      </SettingGroup>

      <DataSettings settings={settings} />
      <WebSearchSettings />

      <SettingGroup title="Setup">
        <SettingRow
          label="Setup wizard"
          description="Walk through the setup steps again. Nothing you configured is lost."
          below={wizardError && <ErrorNote error={wizardError} />}
        >
          <Button size="sm" onClick={() => void rerunWizard()} loading={wizardBusy}>Run again</Button>
        </SettingRow>
      </SettingGroup>

      <SettingGroup title="Data and privacy">
        <PromptHistoryRow />
        <ul className="space-y-2 py-1 text-xs leading-relaxed text-fg-muted">
          <li>No server and no telemetry. Projects, chats, runs and settings live in a local SQLite database in your app data folder.</li>
          <li>API keys{GOOGLE_ENABLED ? ", Kaggle keys and Google tokens are" : " and Kaggle keys are"} stored in Windows Credential Manager, never in the database or in plain files.</li>
          <li>
            Data leaves this PC only when you use a service: prompts go to the model provider you chose,
            {GOOGLE_ENABLED ? " Kaggle and Colab runs upload a copy of your project to your own accounts," : " Kaggle runs upload a copy of your project to your own Kaggle account,"}
            {" "}dictation stays on this PC unless you choose a speech service or Windows voice typing, dataset search queries Hugging Face and Kaggle, and literature search queries arXiv.
          </li>
          {GOOGLE_ENABLED && <li>Google access is limited to the drive.file scope: Labmoss sees only the files it created in your Drive.</li>}
        </ul>
      </SettingGroup>
    </div>
  );
}
