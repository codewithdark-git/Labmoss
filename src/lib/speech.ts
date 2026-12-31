// Writing speech down on this PC: the speech files (one download at a time, shown wherever it is asked about) and
// one dictation, whose pieces go to Rust in the order they were spoken.
import { create } from "zustand";
import { api, errText, type SpeechLanguage } from "./api";
import { toBase64 } from "./recorder";

interface SpeechFiles {
  languages: SpeechLanguage[] | null;
  /** The download that is on its way. */
  job: { language: string; done: number; total: number } | null;
  error: string | null;
  load: () => Promise<SpeechLanguage[]>;
  /** True when the files are there. */
  download: (language: string) => Promise<boolean>;
  stop: () => void;
  remove: (language: string) => Promise<void>;
}

export const useSpeechFiles = create<SpeechFiles>((set, get) => ({
  languages: null,
  job: null,
  error: null,
  load: async () => {
    const languages = await api.speechLanguages();
    set({ languages });
    return languages;
  },
  download: async (language) => {
    if (get().job) return false;
    set({ job: { language, done: 0, total: 0 }, error: null });
    let ok = false;
    try {
      await api.speechDownload(language, (p) => set((s) => (s.job ? { job: { ...s.job, ...p } } : {})));
      ok = true;
    } catch (e) {
      if (errText(e) !== "stopped") set({ error: errText(e) });
    }
    await get().load().catch(() => { /* asked again at the next press */ });
    set({ job: null });
    return ok;
  },
  stop: () => void api.speechDownloadStop().catch(() => { /* it is over then */ }),
  remove: async (language) => {
    set({ error: null });
    try { await api.speechRemove(language); } catch (e) { set({ error: errText(e) }); }
    await get().load();
  },
}));

export interface Writing {
  push: (pcm: Int16Array) => void;
  /** The whole text. Rejects with { kind, message }. */
  finish: () => Promise<string>;
  cancel: () => void;
}

/** Starts at once; sound may come before the other side is ready. `onText`: what is written down so far. */
export function startWriting(language: string, terms: string[], onText?: (text: string) => void): Writing {
  const start = api.speechStart(language, terms);
  let line: Promise<unknown> = start;
  let over = false;
  start.catch(() => { /* finish tells */ });
  const push = (pcm: Int16Array) => {
    line = line.then(async () => {
      if (over) return;
      const text = await api.speechPush(await start, await toBase64(new Blob([pcm as Int16Array<ArrayBuffer>])));
      if (!over) onText?.(text);
    });
    line.catch(() => { /* finish tells */ });
  };
  return {
    push,
    finish: async () => {
      await line;
      over = true;
      return api.speechFinish(await start);
    },
    cancel: () => {
      over = true;
      start.then((id) => api.speechCancel(id)).catch(() => { /* never began */ });
    },
  };
}

/** Writes a kept recording down once more. */
export function writeAgain(language: string, terms: string[], sound: Int16Array[], began: (w: Writing) => void): Promise<string> {
  const w = startWriting(language, terms);
  began(w);
  for (const pcm of sound) w.push(pcm);
  return w.finish();
}
