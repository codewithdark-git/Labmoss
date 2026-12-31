// The rules of dictation without the page around them: which engine listens, how the words join what is
// already in the box, and what to say when it does not work.
import type { DictationEngine, SpeechLanguage } from "./api";

/** The recording ends by itself here. */
export const MAX_MS = 5 * 60_000;
/** From here on the time shows the limit too. */
export const WARN_MS = MAX_MS - 30_000;
/** Held at least this long, the button is push to talk; shorter, it is a click that leaves it on. */
export const HOLD_MS = 400;
/** Loudest sample (0 to 1) below which a recording holds no speech. A quiet room is well under it. */
export const SILENT_PEAK = 0.012;

export const SHORTCUT = ["Ctrl", "Shift", "D"];

/** "" finds the language out. Two codes: both are spoken. */
export const LANGUAGES: { id: string; label: string }[] = [
  { id: "", label: "Find out by itself" },
  { id: "ur,en", label: "Urdu and English" },
  { id: "ps,en", label: "Pashto and English" },
  { id: "en", label: "English" },
  { id: "ur", label: "Urdu" },
  { id: "ps", label: "Pashto" },
  { id: "af", label: "Afrikaans" },
  { id: "sq", label: "Albanian" },
  { id: "am", label: "Amharic" },
  { id: "ar", label: "Arabic" },
  { id: "hy", label: "Armenian" },
  { id: "as", label: "Assamese" },
  { id: "az", label: "Azerbaijani" },
  { id: "ba", label: "Bashkir" },
  { id: "be", label: "Belarusian" },
  { id: "bn", label: "Bengali" },
  { id: "bs", label: "Bosnian" },
  { id: "bg", label: "Bulgarian" },
  { id: "my", label: "Burmese" },
  { id: "yue", label: "Cantonese" },
  { id: "zh", label: "Chinese" },
  { id: "hr", label: "Croatian" },
  { id: "cs", label: "Czech" },
  { id: "da", label: "Danish" },
  { id: "nl", label: "Dutch" },
  { id: "et", label: "Estonian" },
  { id: "fi", label: "Finnish" },
  { id: "fr", label: "French" },
  { id: "ka", label: "Georgian" },
  { id: "de", label: "German" },
  { id: "el", label: "Greek" },
  { id: "gu", label: "Gujarati" },
  { id: "he", label: "Hebrew" },
  { id: "hi", label: "Hindi" },
  { id: "hu", label: "Hungarian" },
  { id: "is", label: "Icelandic" },
  { id: "id", label: "Indonesian" },
  { id: "it", label: "Italian" },
  { id: "ja", label: "Japanese" },
  { id: "kn", label: "Kannada" },
  { id: "kk", label: "Kazakh" },
  { id: "km", label: "Khmer" },
  { id: "ko", label: "Korean" },
  { id: "ku", label: "Kurdish (Kurmanji)" },
  { id: "ky", label: "Kyrgyz" },
  { id: "lo", label: "Lao" },
  { id: "lv", label: "Latvian" },
  { id: "lt", label: "Lithuanian" },
  { id: "mk", label: "Macedonian" },
  { id: "ms", label: "Malay" },
  { id: "ml", label: "Malayalam" },
  { id: "mr", label: "Marathi" },
  { id: "mn", label: "Mongolian" },
  { id: "no", label: "Norwegian" },
  { id: "or", label: "Odia" },
  { id: "fa", label: "Persian" },
  { id: "pl", label: "Polish" },
  { id: "pt", label: "Portuguese" },
  { id: "pa", label: "Punjabi" },
  { id: "ro", label: "Romanian" },
  { id: "ru", label: "Russian" },
  { id: "sr", label: "Serbian" },
  { id: "si", label: "Sinhala" },
  { id: "sk", label: "Slovak" },
  { id: "sl", label: "Slovenian" },
  { id: "es", label: "Spanish" },
  { id: "sv", label: "Swedish" },
  { id: "tg", label: "Tajik" },
  { id: "ta", label: "Tamil" },
  { id: "tt", label: "Tatar" },
  { id: "te", label: "Telugu" },
  { id: "th", label: "Thai" },
  { id: "tr", label: "Turkish" },
  { id: "tk", label: "Turkmen" },
  { id: "uk", label: "Ukrainian" },
  { id: "uz", label: "Uzbek" },
  { id: "vi", label: "Vietnamese" },
];
export const languageLabel = (id: string) => LANGUAGES.find((l) => l.id === id)?.label ?? id;

const TERMS = [
  "PyTorch", "CUDA", "GPU", "Kaggle", "Hugging Face", "LoRA", "ablation", "baseline", "checkpoint", "learning rate",
  "batch size", "epochs", "CIFAR-10", "ImageNet", "fine-tune", "dropout", "hyperparameter", "overfitting", "validation loss", "F1", "AUROC", "Optuna", "tokenizer",
];
/** Words a speech service would not expect, spelled right: the project's name first. */
export const hintTerms = (projectName?: string | null) => [projectName?.trim() ?? "", ...TERMS].filter(Boolean);

export interface DictationSettings { engine: string; language: string; autoSend: boolean }

export function readSettings(s: Record<string, unknown>): DictationSettings {
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  return {
    engine: str(s["dictation.engine"]) || "auto",
    language: LANGUAGES.some((l) => l.id === s["dictation.language"]) ? str(s["dictation.language"]) : "",
    autoSend: s["dictation.autoSend"] === true,
  };
}

const codes = (language: string) => language.split(",").filter(Boolean);
/** This PC can write the language down ("": any it knows). */
export const speaks = (speech: SpeechLanguage[], language: string) =>
  speech.length > 0 && codes(language).every((c) => speech.some((l) => l.id === c));
/** And has the files for it. */
export const hasFiles = (speech: SpeechLanguage[], language: string) =>
  language ? codes(language).every((c) => speech.some((l) => l.id === c && l.here)) : speech.some((l) => l.here);
/** What is left to download for it, in bytes. Languages that share files count once. */
export function downloadSize(speech: SpeechLanguage[], language: string): number {
  const packs = new Map<string, number>();
  for (const c of codes(language)) {
    const l = speech.find((x) => x.id === c);
    if (l) packs.set([l.id, ...l.with].sort().join(), l.bytes);
  }
  return packs.size ? [...packs.values()].reduce((a, b) => a + b, speech[0].shared) : 0;
}

export type Pick = { kind: "local" } | { kind: "service"; engine: DictationEngine } | { kind: "windows" } | { kind: "none" };

/**
 * The chosen engine. Automatic, or a choice that is not possible now: this PC when it knows the language (free,
 * nothing is uploaded), else the best service, else Windows.
 */
export function pickEngine(choice: string, engines: DictationEngine[], speech: SpeechLanguage[], language: string, onWindows: boolean): Pick {
  if (choice === "windows" && onWindows) return { kind: "windows" };
  const own = engines.find((e) => e.id === choice);
  if (own) return { kind: "service", engine: own };
  if (speaks(speech, language)) return { kind: "local" };
  if (engines[0]) return { kind: "service", engine: engines[0] };
  return onWindows ? { kind: "windows" } : { kind: "none" };
}

/** The end of what was heard, short enough for one line, cut between words. */
export function tailOf(text: string, max = 80): string {
  if (text.length <= max) return text;
  const end = text.slice(-max);
  const at = end.search(/\s/);
  return `…${at >= 0 && at < max / 2 ? end.slice(at + 1) : end}`;
}

/** Where the recording goes, in one sentence. */
export function consentText(e: DictationEngine, projectName?: string | null): string {
  const what = projectName?.trim() ? "Your recording and this project's name go" : "Your recording goes";
  return `${what} to ${e.name} (${e.host})${e.passesOn ? ", which passes them on to a speech service," : ""} to be written down, on your account there.`;
}

/**
 * What to insert between `before` and `after` for the words heard: one space where two words would touch,
 * none after an opening bracket or a line start, none before punctuation.
 */
export function joinAt(before: string, after: string, heard: string): string {
  const text = heard.replace(/\s+/g, " ").trim();
  if (!text) return "";
  const lead = before && !/[\s([{"'“‘«/@#]$/.test(before) && !/^[.,;:!?)\]}%،؛؟۔…]/.test(text) ? " " : "";
  const tail = after && !/^[\s.,;:!?)\]}"'”’»%،؛؟۔…]/.test(after) ? " " : "";
  return lead + text + tail;
}

export function clock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** Loudness of the last samples as a bar height, 0 to 1. Speech sits around 0.05 to 0.2, so the root spreads it out. */
export function barLevel(samples: Float32Array): number {
  let sum = 0;
  for (const v of samples) sum += v * v;
  return samples.length ? Math.min(1, Math.sqrt(Math.sqrt(sum / samples.length)) * 1.6) : 0;
}

/** What went wrong and the one thing to do about it. "retry" sends the kept recording again, or records anew. */
export interface DictationProblem { title: string; text: string; action: "retry" | "microphone" | "windows" | "providers" | "files" | "none" }

/** For an error from opening the microphone. `refusedHere`: the app's own prompt was answered with no. */
export function microphoneProblem(name: string, refusedHere: boolean, onWindows: boolean): DictationProblem {
  if (name === "NotAllowedError" || name === "SecurityError") {
    return refusedHere && onWindows
      ? { title: "Microphone not allowed", text: "Labmoss was refused the microphone earlier. Windows voice typing works without it.", action: "windows" }
      : { title: "Microphone blocked", text: "Turn on microphone access for desktop apps in Windows settings, then try again.", action: "microphone" };
  }
  if (name === "NotFoundError" || name === "OverconstrainedError") {
    return { title: "No microphone found", text: "Connect a microphone, then try again.", action: "retry" };
  }
  if (name === "NotReadableError" || name === "AbortError") {
    return { title: "Microphone in use", text: "Another app may be using the microphone. Close it, then try again.", action: "retry" };
  }
  return { title: "Could not record", text: "The microphone did not start. Try again.", action: "retry" };
}

export const NOTHING_HEARD: DictationProblem = {
  title: "Nothing heard", text: "Check that the right microphone is on and not muted, then try again.", action: "retry",
};

/** For a refusal from the `dictate` and `speech_...` commands. */
export function serviceProblem(e: unknown): DictationProblem {
  const { kind, message } = e && typeof e === "object" ? (e as { kind?: string; message?: string }) : { kind: undefined, message: undefined };
  const text = message || (typeof e === "string" && e) || "The recording could not be written down. Try again.";
  if (kind === "silent") return NOTHING_HEARD;
  if (kind === "model") return { title: "Speech files needed", text, action: "files" };
  if (kind === "key") return { title: "Key not accepted", text, action: "providers" };
  const title = kind === "offline" ? "No connection" : kind === "size" ? "Too long" : "Not written down";
  return { title, text, action: kind === "size" ? "none" : "retry" };
}
