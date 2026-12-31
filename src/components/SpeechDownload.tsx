// The speech files of a language: the button that gets them, with its size, and the download on its way.
// The same in the message box's card and in Settings.
import { hasFiles, downloadSize, languageLabel } from "../lib/dictation";
import { useSpeechFiles } from "../lib/speech";
import { formatBytes } from "./Transfers";
import { Button, ErrorNote } from "./ui";

export default function SpeechDownload({ language, onReady, primary }: { language: string; onReady?: () => void; primary?: boolean }) {
  const { languages, job, error, download, stop } = useSpeechFiles();
  if (!languages || !language) return null;
  if (job) {
    const pct = job.total ? Math.min(100, (job.done / job.total) * 100) : 0;
    return (
      <div>
        <div
          role="progressbar" aria-label={`Downloading ${languageLabel(job.language)}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(pct)}
          className="h-1 overflow-hidden rounded-full bg-surface-3"
        >
          <div className="h-full rounded-full bg-accent transition-[width] duration-200 ease-linear motion-reduce:transition-none" style={{ width: `${pct}%` }} />
        </div>
        <div className="mt-2 flex items-center gap-2">
          <span className="tabular min-w-0 flex-1 truncate text-xs text-fg-muted">
            {job.total ? `${formatBytes(job.done)} of ${formatBytes(job.total)}` : "Connecting"}
          </span>
          <Button size="sm" variant="ghost" onClick={stop}>Stop</Button>
        </div>
      </div>
    );
  }
  if (hasFiles(languages, language)) return null;
  return (
    <div className="flex flex-col items-end gap-2">
      {error && <div className="self-stretch"><ErrorNote error={error} /></div>}
      <Button size="sm" variant={primary ? "primary" : "secondary"} onClick={() => void download(language).then((ok) => { if (ok) onReady?.(); })}>
        {error ? "Try again" : `Download ${formatBytes(downloadSize(languages, language))}`}
      </Button>
    </div>
  );
}
