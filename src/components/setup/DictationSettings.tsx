// Settings → General → Dictation: who writes speech down, in which language, and whether it is sent at once.
import { useEffect, useState } from "react";
import { Trash2 } from "lucide-react";
import { api, errText, type DictationEngine } from "../../lib/api";
import { LANGUAGES, hasFiles, languageLabel, pickEngine, readSettings, speaks, type DictationSettings as Values } from "../../lib/dictation";
import { useSpeechFiles } from "../../lib/speech";
import SpeechDownload from "../SpeechDownload";
import { ErrorNote, IconButton, Kbd, Select, SettingGroup, SettingRow, Toggle } from "../ui";
import { TextButton } from "./common";

const ON_WINDOWS = /Windows/.test(navigator.userAgent);

export default function DictationSettings({ settings }: { settings: Record<string, unknown> }) {
  const [v, setV] = useState<Values>(() => readSettings(settings));
  const [engines, setEngines] = useState<DictationEngine[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = () => api.dictationEngines().then(setEngines, (e) => { setEngines([]); setError(`Could not read the speech services: ${errText(e)}`); });
  const { languages: speech, job, error: filesError, remove } = useSpeechFiles();
  useEffect(() => {
    void load();
    useSpeechFiles.getState().load().catch((e) => { useSpeechFiles.setState({ languages: [] }); setError(`Could not look for the speech files: ${errText(e)}`); });
  }, []);

  const change = async <K extends keyof Values>(key: K, value: Values[K]) => {
    const before = v[key];
    setV((o) => ({ ...o, [key]: value }));
    setError(null);
    try {
      await api.setSetting(`dictation.${key}`, value);
    } catch (e) {
      setV((o) => ({ ...o, [key]: before }));
      setError(`Could not save this setting: ${errText(e)}`);
    }
  };
  const forget = async (id: string) => {
    setError(null);
    try { await api.dictationAllow(id, false); await load(); } catch (e) { setError(errText(e)); }
  };

  const list = engines ?? [];
  const pick = engines && speech ? pickEngine(v.engine, engines, speech, v.language, ON_WINDOWS) : null;
  const local = !!speech && speaks(speech, v.language);
  /** One line for each set of files on this PC. */
  const packs = [...new Map((speech ?? []).filter((l) => l.here).map((l) => [[l.id, ...l.with].sort().join(), [l.id, ...l.with]])).values()];
  const known = v.engine === "auto" || v.engine === "local" || (v.engine === "windows" && ON_WINDOWS) || list.some((e) => e.id === v.engine);
  const uses = !pick ? "Loading"
    : pick.kind === "local" ? "Labmoss writes down what you say on this PC. Your voice is not uploaded, and it works without internet."
    : pick.kind === "service" ? `${pick.engine.name} writes down what you say, on your account there.`
      : pick.kind === "windows" ? "Windows types what you say, in your keyboard language, through Microsoft's online speech service. It needs no key."
        : "Add a provider such as Groq or OpenAI to dictate.";
  return (
    <SettingGroup title="Dictation">
      <SettingRow
        label="Written down by"
        htmlFor="lf-dictation-engine"
        description={uses}
        below={(error || (pick?.kind === "service" && pick.engine.allowed)) && (
          <>
            {pick?.kind === "service" && pick.engine.allowed && (
              <p className="text-xs text-fg-subtle">
                Recordings may go to {pick.engine.host}. <TextButton onClick={() => void forget(pick.engine.id)}>Ask me again first</TextButton>
              </p>
            )}
            <ErrorNote error={error} />
          </>
        )}
      >
        <Select id="lf-dictation-engine" className="w-56" value={known || !engines ? v.engine : "auto"} disabled={!engines} onChange={(e) => void change("engine", e.target.value)}>
          <option value="auto">Automatic</option>
          <option value="local">This PC</option>
          {list.map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}
          {ON_WINDOWS && <option value="windows">Windows voice typing</option>}
        </Select>
      </SettingRow>
      {pick && pick.kind !== "windows" && pick.kind !== "none" && (
        <>
          <SettingRow label="Language you speak" htmlFor="lf-dictation-language" description={pick.kind === "local"
              ? "With two languages, each dictation is written in the one it hears. English words in Urdu speech come out in Urdu letters."
              : "Choosing it helps with short sentences. Most services take one language; mixed speech is then left to them to find out."}
            below={pick.kind === "local" && speech && (job || (v.language && !hasFiles(speech, v.language))) ? <SpeechDownload language={v.language} /> : null}>
            <Select id="lf-dictation-language" className="w-56" value={v.language} onChange={(e) => void change("language", e.target.value)}>
              {LANGUAGES.map((l) => <option key={l.id} value={l.id}>{l.label}</option>)}
            </Select>
          </SettingRow>
          {packs.length > 0 && (
            <SettingRow label="Speech files on this PC" description="About 35 MB each, by TinyASR." below={<ErrorNote error={filesError} />}>
              <ul className="space-y-0.5">
                {packs.map((ids) => (
                  <li key={ids[0]} className="flex items-center justify-end gap-1 text-xs text-fg-muted">
                    <span className="max-w-52 truncate" title={ids.map(languageLabel).join(", ")}>{ids.map(languageLabel).join(", ")}</span>
                    <IconButton size="sm" tone="danger" label={`Remove ${ids.map(languageLabel).join(", ")}`} disabled={!!job} onClick={() => void remove(ids[0])}><Trash2 /></IconButton>
                  </li>
                ))}
              </ul>
            </SettingRow>
          )}
          <SettingRow label="Send when I finish speaking" description="Off, your words wait in the box until you send them.">
            <Toggle checked={v.autoSend} onChange={(on) => void change("autoSend", on)} label="Send when I finish speaking" />
          </SettingRow>
        </>
      )}
      {speech && !local && (v.engine === "auto" || v.engine === "local") && (
        <p className="py-1 text-xs text-fg-muted">{languageLabel(v.language)} cannot be written down on this PC yet, so {pick?.kind === "service" ? pick.engine.name : pick?.kind === "windows" ? "Windows voice typing" : "a provider"} is used.</p>
      )}
      <p className="flex flex-wrap items-center gap-1.5 py-1 text-xs text-fg-muted">
        Start and stop with <span className="flex gap-0.5"><Kbd>Ctrl</Kbd><Kbd>Shift</Kbd><Kbd>D</Kbd></span> in any message box, or hold the microphone button while you speak.
      </p>
    </SettingGroup>
  );
}
