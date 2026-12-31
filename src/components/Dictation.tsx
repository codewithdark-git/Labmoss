// Dictate into a message box: the microphone button and, while it listens, a bar over the box's toolbar with
// a live level, the time, Cancel and Done. The words land at the cursor and wait there to be read and changed.
//
// Three engines (lib/dictation.ts picks): this PC itself, a speech service the user has a key for, or Windows voice
// typing. The parent must be `relative`: the bar lies over it with room for one round button (Send or Stop) at its
// end, or hangs under it.
import { useEffect, useRef, useState, type RefObject } from "react";
import { Loader2, Mic, MicOff } from "lucide-react";
import { api, errText, type DictationEngine, type SpeechLanguage } from "../lib/api";
import {
  HOLD_MS, LANGUAGES, MAX_MS, NOTHING_HEARD, SHORTCUT, WARN_MS, clock, consentText, hasFiles, hintTerms, joinAt, microphoneProblem, pickEngine,
  readSettings, serviceProblem, speaks, tailOf, type DictationProblem, type DictationSettings, type Pick,
} from "../lib/dictation";
import { record, toBase64, type Recording } from "../lib/recorder";
import { startWriting, useSpeechFiles, writeAgain, type Writing } from "../lib/speech";
import { useApp } from "../lib/store";
import SpeechDownload from "./SpeechDownload";
import { Button, IconButton, Kbd, Select, cn } from "./ui";
import { Popover, PopoverAnchor, PopoverContent, PopoverDescription, PopoverTitle } from "./ui/popover";

/** The box the words go into. */
export interface DictationTarget {
  /** Text just before and after the cursor. */
  around: () => { before: string; after: string };
  /** Puts text at the cursor as one step that undo takes back. */
  insert: (text: string) => void;
  focus: () => void;
}

/** A plain textarea, by id. It is told the way typing is, so React and undo both see it. */
export function textareaTarget(id: string): DictationTarget {
  const box = () => document.getElementById(id) as HTMLTextAreaElement | null;
  return {
    around: () => {
      const b = box();
      return b ? { before: b.value.slice(0, b.selectionStart), after: b.value.slice(b.selectionEnd) } : { before: "", after: "" };
    },
    insert: (text) => {
      const b = box();
      if (!b) return;
      b.focus();
      if (document.execCommand("insertText", false, text)) return;
      b.setRangeText(text, b.selectionStart, b.selectionEnd, "end");
      b.dispatchEvent(new Event("input", { bubbles: true }));
    },
    focus: () => box()?.focus(),
  };
}

const ON_WINDOWS = typeof navigator !== "undefined" && /Windows/.test(navigator.userAgent);

/** What a recording can be given to. */
type Source = Extract<Pick, { kind: "local" | "service" }>;

type State =
  | { is: "idle" }
  /** The speech files are not here yet, or just came. */
  | { is: "files" }
  | { is: "asking"; engine: DictationEngine }
  | { is: "starting" }
  | { is: "listening"; since: number }
  | { is: "writing"; full: boolean }
  | { is: "problem"; problem: DictationProblem };

const LIMIT_NOTE: DictationProblem = {
  title: "Stopped at 5 minutes", text: "What you said is in the box. Press the microphone to go on.", action: "none",
};

const SAYS: Partial<Record<State["is"], string>> = {
  starting: "Starting the microphone", listening: "Listening", writing: "Writing it down",
};

const BARS = 28;

/** The last two seconds of the real microphone level, newest at the right. */
function Meter({ recording }: { recording: RefObject<Recording | null> }) {
  const row = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const past = new Array<number>(BARS).fill(0);
    // With reduced motion it still shows that the microphone hears, a step now and then.
    const every = window.matchMedia("(prefers-reduced-motion: reduce)").matches ? 800 : 80;
    const t = window.setInterval(() => {
      past.push(recording.current?.level() ?? 0);
      past.shift();
      const bars = row.current?.children;
      if (bars) for (let i = 0; i < BARS; i++) (bars[i] as HTMLElement).style.transform = `scaleY(${Math.max(0.12, past[i])})`;
    }, every);
    return () => window.clearInterval(t);
  }, [recording]);
  return (
    <span ref={row} aria-hidden className="flex h-5 min-w-0 items-center gap-[3px] overflow-hidden text-accent">
      {Array.from({ length: BARS }, (_, i) => (
        <span key={i} style={{ transform: "scaleY(0.12)" }} className="h-full w-[2px] shrink-0 rounded-full bg-current transition-transform duration-75 ease-linear motion-reduce:transition-none" />
      ))}
    </span>
  );
}

function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(() => performance.now());
  useEffect(() => {
    const t = window.setInterval(() => setNow(performance.now()), 250);
    return () => window.clearInterval(t);
  }, []);
  const ms = Math.max(0, now - since);
  return (
    <span className={cn("tabular shrink-0 text-xs", ms >= WARN_MS ? "text-warn" : "text-fg-muted")} role="timer" aria-live="off">
      {clock(ms)}{ms >= WARN_MS && ` of ${clock(MAX_MS)}`}
    </span>
  );
}

/** Give it a `key` that changes with the chat: leaving a chat ends its recording, so words never land in the next one. */
export default function Dictation({ target, projectName, onSend, disabled, className, bar: place = "over" }: {
  target: DictationTarget;
  projectName?: string | null;
  /** Sends the box, for "Send when I finish speaking". */
  onSend?: () => void;
  disabled?: boolean;
  className?: string;
  /** Where the bar goes while it listens: over the row it is in, or under the box so a draft stays in view. */
  bar?: "over" | "under";
}) {
  const [state, setState] = useState<State>({ is: "idle" });
  const now = useRef(state);
  const go = (s: State) => { now.current = s; setState(s); };
  /** A recording that could not be written down, for Try again. In memory only. */
  const kept = useRef<{ again: () => Promise<string>; source: Source; full: boolean } | null>(null);
  /** What this PC has written down while the person still speaks. */
  const [soFar, setSoFar] = useState("");
  const [language, setLanguage] = useState("en");
  const speech = useSpeechFiles((s) => s.languages);
  const downloading = useSpeechFiles((s) => !!s.job);
  const writing = useRef<Writing | null>(null);
  const recording = useRef<Recording | null>(null);
  const settings = useRef<DictationSettings>({ engine: "auto", language: "", autoSend: false });
  const limit = useRef(0);
  /** Goes up when a dictation starts or is cancelled: late answers of an earlier one are dropped. */
  const turn = useRef(0);
  /** The button was let go before the microphone was open. */
  const letGo = useRef(false);
  const props = useRef({ target, projectName, onSend, disabled });
  props.current = { target, projectName, onSend, disabled };
  const anchor = useRef<HTMLSpanElement>(null);
  const [available, setAvailable] = useState(ON_WINDOWS);
  useEffect(() => {
    if (!ON_WINDOWS) api.dictationEngines().then((e) => setAvailable(e.length > 0), () => { /* stays hidden */ });
  }, []);

  const cancel = () => {
    turn.current++;
    window.clearTimeout(limit.current);
    recording.current?.cancel();
    recording.current = null;
    writing.current?.cancel();
    writing.current = null;
    kept.current = null;
    go({ is: "idle" });
  };
  const close = () => { cancel(); props.current.target.focus(); };
  const problem = (p: DictationProblem) => go({ is: "problem", problem: p });

  /** `first` asks for the text; `again` does the same with the kept recording. */
  const write = async (source: Source, full: boolean, first: () => Promise<string>, again = first) => {
    const mine = ++turn.current;
    kept.current = { again, source, full };
    go({ is: "writing", full });
    try {
      const heard = await first();
      if (mine !== turn.current) return;
      kept.current = null;
      writing.current = null;
      const { target: box } = props.current;
      const { before, after } = box.around();
      box.insert(joinAt(before, after, heard));
      if (full) { problem(LIMIT_NOTE); return; }
      go({ is: "idle" });
      // After the box has told its owner about the new text. Cut off by the limit is not finished speaking.
      if (settings.current.autoSend) window.setTimeout(() => { if (mine === turn.current) props.current.onSend?.(); }, 60);
    } catch (e) {
      if (mine !== turn.current) return;
      writing.current = null;
      const p = serviceProblem(e);
      if (p === NOTHING_HEARD) kept.current = null;
      problem(p);
    }
  };

  const listen = async (source: Source) => {
    const mine = ++turn.current;
    kept.current = null;
    setSoFar("");
    go({ is: "starting" });
    const words = hintTerms(props.current.projectName);
    const { language: spoken } = settings.current;
    const sound: Int16Array[] = [];
    // Before the microphone opens: the model loads meanwhile.
    const here = source.kind === "local" ? startWriting(spoken, words, (t) => { if (mine === turn.current) setSoFar(t); }) : null;
    writing.current = here;
    const drop = () => { here?.cancel(); if (writing.current === here) writing.current = null; };
    const finish = async (full: boolean) => {
      const r = recording.current;
      if (!r || mine !== turn.current) return;
      window.clearTimeout(limit.current);
      recording.current = null;
      go({ is: "writing", full });
      const { audio, silent } = await r.stop();
      if (mine !== turn.current) return;
      if (silent || (!audio.size && !sound.length)) { drop(); problem(NOTHING_HEARD); return; }
      // Again in the language that is chosen by then. Cancel ends the work on this PC as well.
      if (here) await write(source, full, here.finish, () => writeAgain(settings.current.language, words, sound, (w) => { writing.current = w; }));
      else if (source.kind === "service") await write(source, full, async () => api.dictate(source.engine.id, await toBase64(audio), audio.type, spoken, words));
    };
    end.current = () => void finish(false);
    try {
      const r = await record(() => void finish(false), here ? (pcm) => { sound.push(pcm); here.push(pcm); } : undefined);
      if (mine !== turn.current) { r.cancel(); drop(); return; }
      if (letGo.current) { r.cancel(); drop(); go({ is: "idle" }); return; }
      recording.current = r;
      limit.current = window.setTimeout(() => void finish(true), MAX_MS);
      go({ is: "listening", since: performance.now() });
    } catch (e) {
      drop();
      if (mine !== turn.current) return;
      const refused = await navigator.permissions?.query({ name: "microphone" as PermissionName }).then((p) => p.state === "denied", () => false) ?? false;
      if (mine === turn.current) problem(microphoneProblem(e instanceof DOMException ? e.name : "", refused, ON_WINDOWS));
    }
  };
  const end = useRef<() => void>(() => {});

  /** The card for the speech files, with the language that was chosen, or else English. */
  const askFiles = (known: SpeechLanguage[]) => {
    const { language: wanted } = settings.current;
    setLanguage(wanted && speaks(known, wanted) ? wanted : "en");
    useSpeechFiles.setState({ error: null });
    go({ is: "files" });
  };
  const speakNow = async () => {
    const mine = turn.current;
    letGo.current = false;
    settings.current = { ...settings.current, language };
    try { await api.setSetting("dictation.language", language); } catch { /* used now all the same */ }
    if (mine !== turn.current) return;
    props.current.target.focus();
    const k = kept.current;
    if (k) await write(k.source, k.full, k.again);
    else await listen({ kind: "local" });
  };

  const windowsTyping = async () => {
    const mine = ++turn.current;
    kept.current = null;
    go({ is: "idle" });
    try {
      // A popover that closes gives the focus back first; voice typing writes where the cursor is.
      await new Promise((r) => window.setTimeout(r, 60));
      props.current.target.focus();
      await api.windowsVoiceTyping();
    } catch (e) {
      if (mine === turn.current) problem({ title: "Voice typing did not open", text: errText(e), action: "none" });
    }
  };

  const start = async () => {
    if (props.current.disabled) return;
    const mine = ++turn.current;
    go({ is: "starting" });
    try {
      const [s, engines, known] = await Promise.all([api.getSettings(), api.dictationEngines(), useSpeechFiles.getState().load()]);
      if (mine !== turn.current) return;
      settings.current = readSettings(s);
      const { engine, language: spoken } = settings.current;
      const pick = pickEngine(engine, engines, known, spoken, ON_WINDOWS);
      if (pick.kind === "windows") await windowsTyping();
      else if (pick.kind === "none") problem({ title: "No speech service", text: "Add a provider that can write speech down, such as Groq or OpenAI.", action: "providers" });
      else if (pick.kind === "local") { if (hasFiles(known, spoken)) await listen(pick); else askFiles(known); }
      else if (pick.engine.allowed) await listen(pick);
      else go({ is: "asking", engine: pick.engine });
    } catch (e) {
      if (mine === turn.current) problem({ title: "Dictation did not start", text: errText(e), action: "retry" });
    }
  };

  const allow = async (engine: DictationEngine) => {
    const mine = turn.current;
    letGo.current = false;
    try {
      await api.dictationAllow(engine.id, true);
      if (mine !== turn.current) return;
      props.current.target.focus();
      await listen({ kind: "service", engine });
    } catch (e) {
      if (mine === turn.current) problem({ title: "Dictation did not start", text: errText(e), action: "retry" });
    }
  };

  const chooseWindows = async () => {
    try { await api.setSetting("dictation.engine", "windows"); } catch { /* used now all the same */ }
    await windowsTyping();
  };

  const retry = () => {
    const k = kept.current;
    letGo.current = false;
    props.current.target.focus();
    if (k) void write(k.source, k.full, k.again);
    else void start();
  };

  /** What a press does on a card: speak when the files are here, or write down the recording that is still kept. */
  const goOn = () => {
    const s = now.current.is;
    if (s === "files") { if (!downloading && speech && hasFiles(speech, language)) void speakNow(); return true; }
    if (s === "problem" && kept.current) { retry(); return true; }
    return false;
  };

  const toggle = () => {
    letGo.current = false;
    if (goOn()) return;
    const s = now.current.is;
    if (s === "listening") end.current();
    else if (s === "starting") cancel();
    else if (s !== "writing" && s !== "asking") void start();
  };

  // Press starts at once. Let go late: push to talk, and that was all. Let go early: a click, it stays on.
  const press = () => {
    if (goOn()) return;
    if (now.current.is !== "idle" && now.current.is !== "problem") return;
    letGo.current = false;
    const at = performance.now();
    const up = () => {
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      if (performance.now() - at < HOLD_MS) return;
      if (now.current.is === "listening") end.current();
      else if (now.current.is === "starting") letGo.current = true;
    };
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
    void start();
  };

  const act = useRef({ toggle, close });
  act.current = { toggle, close };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const s = now.current.is;
      const on = s === "starting" || s === "listening" || s === "writing";
      // Esc and Enter in a dialog, a menu or another field are for that one.
      const elsewhere = () => {
        if (document.querySelector("[role=dialog][aria-modal=true], [data-slot=dialog-content], [role=menu]")) return true;
        const field = (e.target as HTMLElement | null)?.closest?.("input, textarea, [contenteditable=true]");
        let box: HTMLElement | null = anchor.current;
        while (box && !box.querySelector("input, textarea, [contenteditable=true]")) box = box.parentElement;
        return !!field && !box?.contains(field);
      };
      // By its place on the keyboard: on an Urdu or Pashto layout the D key gives another letter.
      if (e.code === "KeyD" && e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey) {
        if (!on && document.querySelector("[role=dialog][aria-modal=true], [data-slot=dialog-content]")) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        if (!e.repeat) act.current.toggle();
      } else if (on && e.key === "Escape" && !elsewhere()) {
        // Before the box sees it: there, Esc stops the agent.
        e.preventDefault();
        e.stopImmediatePropagation();
        act.current.close();
      } else if (s === "listening" && e.key === "Enter" && !e.ctrlKey && !e.shiftKey && !e.altKey && !e.isComposing && !(e.target as HTMLElement | null)?.closest?.("button") && !elsewhere()) {
        // Enter would send the box without what is being said.
        e.preventDefault();
        e.stopImmediatePropagation();
        end.current();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);
  useEffect(() => () => {
    turn.current++;
    window.clearTimeout(limit.current);
    recording.current?.cancel();
    recording.current = null;
    writing.current?.cancel();
    writing.current = null;
  }, []);

  if (!available) return null;

  const { is } = state;
  const bar = is === "listening" || is === "writing";
  const problemNow = is === "problem" ? state.problem : null;
  const tries = problemNow && problemNow.action !== "files" && (problemNow.action === "retry" || kept.current);
  /** Keeps the cursor in the box while its bar and button are pressed. */
  const keepFocus = { onMouseDown: (e: React.MouseEvent) => e.preventDefault() };
  return (
    <>
      <span role="status" className="sr-only">{SAYS[is] ?? ""}</span>
      {bar && (
        <div
          {...keepFocus}
          className={cn(
            "absolute flex animate-lf-fade bg-raised",
            place === "over" ? "inset-y-0 left-0 right-11 z-10 items-start rounded-bl-xl pl-4 pr-2" : "inset-x-0 top-full z-20 mt-1.5 items-center rounded-xl py-1.5 pl-4 pr-2 shadow-pop",
          )}
        >
          <div className="flex h-7 min-w-0 flex-1 items-center gap-3">
            {state.is === "listening" ? (
              <>
                <Meter recording={recording} />
                <Elapsed since={state.since} />
                <span dir="auto" className="min-w-0 flex-1 truncate text-ui text-fg-muted">{tailOf(soFar)}</span>
                <Button size="sm" variant="ghost" onClick={close}>Cancel <Kbd>Esc</Kbd></Button>
                <Button size="sm" onClick={() => end.current()}>Done</Button>
              </>
            ) : (
              <>
                <Loader2 aria-hidden className="size-4 shrink-0 animate-spin text-fg-subtle" />
                <span className="min-w-0 flex-1 truncate text-ui text-fg-muted">
                  {state.is === "writing" && state.full ? "Stopped at 5 minutes. Writing it down…" : "Writing it down…"}
                </span>
                <Button size="sm" variant="ghost" onClick={close}>Cancel <Kbd>Esc</Kbd></Button>
              </>
            )}
          </div>
        </div>
      )}
      <Popover open={is === "asking" || is === "files" || is === "problem"} onOpenChange={(o) => { if (!o) cancel(); }}>
        <PopoverAnchor asChild>
          <span ref={anchor} {...keepFocus} className={cn("inline-flex", className)}>
            <IconButton
              label="Dictate"
              tip={(
                <span className="flex items-center gap-1.5">
                  Dictate, or hold to talk
                  <span className="flex gap-0.5">{SHORTCUT.map((k) => <Kbd key={k} tone="inverse">{k}</Kbd>)}</span>
                </span>
              )}
              tipAlign="end"
              aria-keyshortcuts="Control+Shift+D"
              aria-pressed={bar}
              aria-busy={is === "starting" || undefined}
              disabled={disabled}
              tabIndex={bar ? -1 : undefined}
              onPointerDown={(e) => { if (e.button === 0) press(); }}
              // From the keyboard or a screen reader; the mouse was handled on press.
              onClick={(e) => { if (e.detail === 0) toggle(); }}
            >
              {is === "starting" ? <Loader2 aria-hidden className="size-4 animate-spin" /> : is === "problem" && problemNow !== LIMIT_NOTE ? <MicOff aria-hidden className="size-4 text-danger" /> : <Mic aria-hidden className="size-4" />}
            </IconButton>
          </span>
        </PopoverAnchor>
        <PopoverContent
          side="top"
          align="end"
          sideOffset={8}
          collisionPadding={12}
          // A press beside it must not throw a kept recording away.
          onInteractOutside={(e) => { if (kept.current || downloading || anchor.current?.contains(e.target as Node)) e.preventDefault(); }}
          // On the card, not on a button: an Enter meant for the box answers nothing.
          onOpenAutoFocus={(e) => { e.preventDefault(); (e.currentTarget as HTMLElement | null)?.focus(); }}
          onCloseAutoFocus={(e) => { e.preventDefault(); if (now.current.is === "idle") props.current.target.focus(); }}
          tabIndex={-1}
          className="w-80 rounded-xl border-0 bg-raised p-4 outline-none! text-ui text-fg shadow-pop"
          role={problemNow ? "alertdialog" : "dialog"}
          aria-labelledby="lf-dictation-title"
          aria-describedby="lf-dictation-text"
        >
          {state.is === "asking" && (
            <>
              <PopoverTitle id="lf-dictation-title">Speak instead of typing</PopoverTitle>
              <PopoverDescription id="lf-dictation-text" className="mt-1 leading-relaxed text-fg-muted">{consentText(state.engine, projectName)}</PopoverDescription>
              <div className="mt-3 flex flex-wrap justify-end gap-2">
                {ON_WINDOWS && <Button size="sm" variant="ghost" onClick={() => void chooseWindows()}>Use Windows voice typing</Button>}
                <Button size="sm" variant="primary" onClick={() => void allow(state.engine)}>Allow and speak</Button>
              </div>
            </>
          )}
          {is === "files" && speech && (
            <>
              <PopoverTitle id="lf-dictation-title">{hasFiles(speech, language) ? "Ready to listen" : "Speak instead of typing"}</PopoverTitle>
              <PopoverDescription id="lf-dictation-text" className="mt-1 leading-relaxed text-fg-muted">
                {hasFiles(speech, language) ? "Press the microphone, or hold it while you speak." : "Labmoss writes it down on this PC. Your voice is not uploaded. It needs one download for your language, then works without internet."}
              </PopoverDescription>
              {!hasFiles(speech, language) && (
                <label className="mt-3 flex items-center justify-between gap-3 text-xs text-fg-muted">
                  Language you speak
                  <Select className="w-44" value={language} disabled={downloading} onChange={(e) => setLanguage(e.target.value)}>
                    {LANGUAGES.filter((l) => l.id && speaks(speech, l.id)).map((l) => <option key={l.id} value={l.id}>{l.label}</option>)}
                  </Select>
                </label>
              )}
              <div className="mt-3">
                {hasFiles(speech, language) && !downloading
                  ? <div className="flex justify-end"><Button size="sm" variant="primary" onClick={() => void speakNow()}>{kept.current ? "Write it down" : "Speak now"}</Button></div>
                  : <SpeechDownload language={language} primary />}
              </div>
              {ON_WINDOWS && !downloading && !hasFiles(speech, language) && (
                <p className="mt-3 border-t border-border pt-3 text-xs text-fg-subtle">
                  Or <button type="button" className="rounded-sm text-fg-muted underline underline-offset-2 hover:text-fg" onClick={() => void chooseWindows()}>use Windows voice typing</button>, which needs no download.
                </p>
              )}
            </>
          )}
          {problemNow && (
            <>
              <PopoverTitle id="lf-dictation-title">{problemNow.title}</PopoverTitle>
              <PopoverDescription id="lf-dictation-text" className="mt-1 leading-relaxed text-fg-muted">
                {problemNow.text}{kept.current && " Your recording is kept until you close this or leave the page."}
              </PopoverDescription>
              <div className="mt-3 flex flex-wrap justify-end gap-2">
                <Button size="sm" variant="ghost" onClick={close}>Close</Button>
                {problemNow.action === "providers" && <Button size="sm" onClick={() => useApp.getState().openSettings(kept.current?.source.kind === "service" && kept.current.source.engine.id === "huggingface" ? "huggingface" : "providers")}>Open settings</Button>}
                {problemNow.action === "files" && <Button size="sm" variant="primary" onClick={() => { const known = kept.current; void useSpeechFiles.getState().load().then((l) => { kept.current = known; askFiles(l); }, (e) => problem({ ...problemNow, text: errText(e) })); }}>Get the files</Button>}
                {problemNow.action === "microphone" && <Button size="sm" onClick={() => void api.openMicrophoneSettings().catch((e) => problem({ ...problemNow, text: errText(e) }))}>Open Windows settings</Button>}
                {problemNow.action === "windows" && <Button size="sm" variant="primary" onClick={() => void chooseWindows()}>Use Windows voice typing</Button>}
                {(tries || problemNow.action === "microphone") && <Button size="sm" variant="primary" onClick={retry}>Try again</Button>}
              </div>
            </>
          )}
        </PopoverContent>
      </Popover>
    </>
  );
}
