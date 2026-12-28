import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { ChevronRight, Download, Gauge, RefreshCw } from "lucide-react";
import { api, errText, type GoogleStatus, type KaggleQuota, type KaggleStatus, type SystemReport } from "../../lib/api";
import {
  Button, Collapse, ErrorNote, Field, IconButton, Input, ProgressBar, SecretInput, SettingGroup, SettingRow, Skeleton, Status, Textarea, cn, formatHours, formatMb, timeAgo,
  useDisclosure, FOCUS_RING,
} from "../ui";
import { ExtLink, InlineConfirm, LogBlock, RowsSkeleton, gpuSummary, systemReportCache, toneOf } from "./common";
import { GOOGLE_ENABLED } from "../../lib/features";
import { QUOTA_SOURCE, resetText } from "../../lib/kaggleQuota";

/** Compute backends: local GPU summary, Kaggle credentials + CLI, Colab (via Google Drive). */
export default function ComputeSetup({
  onGoToGoogle, onChange,
}: { onGoToGoogle: () => void; onChange?: () => void }) {
  return (
    <div className="space-y-8">
      <LocalSection />
      <KaggleSection onChange={onChange} titled />
      {GOOGLE_ENABLED && <ColabSection onGoToGoogle={onGoToGoogle} />}
    </div>
  );
}

/** Settings → Kaggle: credentials, CLI and the live weekly GPU quota (app-wide, not per project). */
export function KaggleAccount() {
  return <KaggleSection />;
}

// ---------------- local ----------------

function LocalSection() {
  const [report, setReport] = useState<SystemReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = async (force: boolean) => {
    setLoading(true);
    setError(null);
    try {
      setReport(await systemReportCache.get(force));
    } catch (e) {
      setError(`Could not check the local GPU: ${errText(e)}`);
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => { void load(false); }, []);

  const summary = report ? gpuSummary(report) : null;
  const gpus = report?.gpus.map((g) => [g.name, g.memoryMb ? formatMb(g.memoryMb) : null, g.driver && `driver ${g.driver}`].filter(Boolean).join(" · ")).join("; ");
  return (
    <SettingGroup
      title="This PC"
      actions={
        <IconButton label="Re-check local GPU" tip="Refresh" aria-busy={loading} onClick={() => { if (!loading) void load(true); }}>
          <RefreshCw className={cn("size-4", loading && "animate-spin")} />
        </IconButton>
      }
    >
      <ErrorNote error={error} />
      {!report && !error && <RowsSkeleton rows={1} />}
      {report && summary && (
        <SettingRow
          label="Local runs"
          align="start"
          description={
            <>
              <span className="block">{summary.text}.</span>
              <span className="block">
                No setup needed: they use your Python
                {report.python.found ? <> (<span className="font-mono">{report.python.version}</span>)</> : " (not found yet; see the system check)"}
                {report.gpus.some((g) => g.cuda) ? " and your NVIDIA GPU." : " on the CPU."}
              </span>
              {gpus && <span className="block truncate" title={gpus}>{gpus}</span>}
            </>
          }
        >
          <Status tone={toneOf(summary.state)}>{summary.state === "ok" ? "GPU ready" : report.gpus.some((g) => g.cuda) ? "Needs PyTorch CUDA" : "CPU only"}</Status>
        </SettingRow>
      )}
    </SettingGroup>
  );
}

// ---------------- kaggle quota (shared with the launch dialog and the Runs page) ----------------

export type QuotaLevel = "ok" | "low" | "out" | "unknown";

/** Remaining GPU hours and how worried to be. "low" is under 3 h or 10% of the week. */
export function quotaInfo(q: KaggleQuota | null | undefined): { level: QuotaLevel; usedH: number | null; totalH: number | null; leftH: number | null } {
  const used = q?.usedS, total = q?.totalS;
  if (!q || q.source === "unavailable" || used == null || total == null || !Number.isFinite(used) || !Number.isFinite(total) || total <= 0) {
    return { level: "unknown", usedH: used != null && Number.isFinite(used) ? used / 3600 : null, totalH: null, leftH: null };
  }
  const left = Math.max(0, total - used);
  const level: QuotaLevel = left <= 60 ? "out" : left < 3 * 3600 || left < total * 0.1 ? "low" : "ok";
  return { level, usedH: used / 3600, totalH: total / 3600, leftH: left / 3600 };
}

/** Load the cached quota once; `refresh()` asks Kaggle again (runs the CLI, can take a few seconds). */
export function useKaggleQuota(enabled = true) {
  const [quota, setQuota] = useState<KaggleQuota | null>(null);
  const [loading, setLoading] = useState(enabled);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    if (!enabled) { setLoading(false); return () => { alive.current = false; }; }
    setLoading(true);
    api.getKaggleQuota()
      .then((q) => { if (alive.current) { setQuota(q); setError(null); } })
      .catch((e) => { if (alive.current) setError(`Could not read the Kaggle quota: ${errText(e)}`); })
      .finally(() => { if (alive.current) setLoading(false); });
    return () => { alive.current = false; };
  }, [enabled]);
  const refresh = useCallback(async () => {
    setRefreshing(true);
    setError(null);
    try {
      const q = await api.refreshKaggleQuota();
      if (alive.current) setQuota(q);
    } catch (e) {
      if (alive.current) setError(`Could not refresh the Kaggle quota: ${errText(e)}`);
    } finally {
      if (alive.current) setRefreshing(false);
    }
  }, []);
  return { quota, loading, refreshing, error, refresh };
}

/** Weekly GPU quota: a meter plus used / total / reset. `compact` is a single line for dialogs and the run header. */
export function QuotaMeter({ quota, compact, className }: { quota: KaggleQuota; compact?: boolean; className?: string }) {
  const info = quotaInfo(quota);
  const resetAt = resetText(quota.refreshAt);
  const reset = resetAt ? `resets ${resetAt}` : null;
  const src = QUOTA_SOURCE[quota.source] ?? QUOTA_SOURCE.unavailable;
  const estimated = quota.source === "estimate";
  const hours = (h: number) => formatHours(h * 3600);
  if (info.level === "unknown") {
    return (
      <div className={cn("text-xs text-fg-muted", className)}>
        {quota.detail || "Kaggle did not report a GPU quota."}
      </div>
    );
  }
  const tone = info.level === "out" ? "bad" : info.level === "low" ? "warn" : "accent";
  const summary = (
    <>
      <span className={cn("tabular font-medium", info.level === "out" ? "text-danger" : info.level === "low" ? "text-warn" : "text-fg")}>
        {hours(info.leftH!)} left
      </span>
      <span className="tabular text-fg-muted"> of {Math.round(info.totalH!)} h this week</span>
    </>
  );
  if (compact) {
    return (
      <div className={cn("flex min-w-0 items-center gap-2 text-xs", className)} title={quota.detail ?? undefined}>
        <Gauge className="size-3.5 shrink-0 text-fg-subtle" aria-hidden />
        <span className="min-w-0 truncate">
          GPU quota: {summary}
          {reset && <span className="text-fg-subtle">, {reset}</span>}
          {estimated && <span className="text-fg-subtle"> · {src.label}</span>}
        </span>
        <ProgressBar value={info.usedH} max={info.totalH} tone={tone} className="w-16 shrink-0" label="Kaggle GPU quota used" />
      </div>
    );
  }
  return (
    <div className={cn("space-y-2", className)}>
      <div className="flex flex-wrap items-baseline gap-x-2 text-[13px]">
        <span>{summary}</span>
        <span className="tabular text-xs text-fg-subtle">
          {hours(info.usedH!)} used{reset ? `, ${reset}` : ""}
        </span>
        <Status tone={src.tone} title={src.hint} className="ml-auto self-center">{src.label}</Status>
      </div>
      <ProgressBar value={info.usedH} max={info.totalH} tone={tone} label="Kaggle GPU quota used" />
      <div className="text-xs text-fg-subtle">
        {estimated
          ? `Estimated from Labmoss's own Kaggle runs, so notebooks you ran elsewhere are not counted${quota.detail ? `: ${quota.detail}` : "."}`
          : quota.detail || `From kaggle quota, checked ${timeAgo(quota.fetchedAt)}.`}
      </div>
    </div>
  );
}

function QuotaRow() {
  const { quota, loading, refreshing, error, refresh } = useKaggleQuota();
  return (
    <SettingRow
      label="Weekly GPU time"
      below={
        <>
          <ErrorNote error={error} />
          {loading && !quota ? (
            <div className="space-y-2" aria-busy="true"><Skeleton className="h-3 w-48" /><Skeleton className="h-1.5 w-full rounded-full" /></div>
          ) : quota ? (
            <QuotaMeter quota={quota} className="animate-lf-fade" />
          ) : null}
        </>
      }
    >
      {refreshing && <span className="animate-lf-fade text-xs text-fg-subtle" role="status">Asking Kaggle…</span>}
      <IconButton
        label="Refresh the Kaggle GPU quota"
        tip="Refresh"
        aria-busy={refreshing}
        disabled={loading}
        onClick={() => { if (!refreshing) void refresh(); }}
      >
        <RefreshCw className={cn("size-4", refreshing && "animate-spin")} />
      </IconButton>
    </SettingRow>
  );
}

// ---------------- kaggle ----------------

function parseKaggleJson(text: string): { username: string; key: string } | string {
  const t = text.trim();
  if (!t) return "Paste the contents of kaggle.json.";
  let v: unknown;
  try {
    v = JSON.parse(t);
  } catch {
    return "That isn’t valid JSON. Open kaggle.json in a text editor and copy everything, including the braces.";
  }
  if (!v || typeof v !== "object") return "Expected an object like {\"username\": \"…\", \"key\": \"…\"}.";
  const o = v as Record<string, unknown>;
  const username = typeof o.username === "string" ? o.username.trim() : "";
  const key = typeof o.key === "string" ? o.key.trim() : "";
  if (!username || !key) return "kaggle.json must contain both \"username\" and \"key\".";
  return { username, key };
}

function KaggleSection({ onChange, titled }: { onChange?: () => void; titled?: boolean }) {
  const [status, setStatus] = useState<KaggleStatus | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [username, setUsername] = useState("");
  const [key, setKey] = useState("");
  const [paste, setPaste] = useState("");
  const [pasteMsg, setPasteMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const pasteBox = useDisclosure();
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState<"save" | "clear" | "install" | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [installLog, setInstallLog] = useState<string | null>(null);
  const [installOk, setInstallOk] = useState<boolean | null>(null);
  const removeRef = useRef<HTMLButtonElement>(null);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  const apply = (s: KaggleStatus) => {
    setStatus(s);
    onChangeRef.current?.();
  };

  const load = async () => {
    setLoadError(null);
    try {
      setStatus(await api.kaggleStatus());
    } catch (e) {
      setLoadError(`Could not read the Kaggle status: ${errText(e)}`);
    }
  };
  useEffect(() => { void load(); }, []);

  const onPaste = (text: string) => {
    setPaste(text);
    if (!text.trim()) { setPasteMsg(null); return; }
    const r = parseKaggleJson(text);
    if (typeof r === "string") {
      setPasteMsg({ ok: false, text: r });
    } else {
      setUsername(r.username);
      setKey(r.key);
      setPasteMsg({ ok: true, text: `Filled in “${r.username}” and the key. Save to verify.` });
    }
  };

  const save = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setBusy("save");
    try {
      apply(await api.kaggleSave(username.trim(), key.trim()));
      setKey("");
      setPaste("");
      setPasteMsg(null);
      pasteBox.setOpen(false);
      setEditing(false);
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(null);
    }
  };

  const clear = async () => {
    setError(null);
    setBusy("clear");
    try {
      apply(await api.kaggleClear());
      setUsername("");
      setConfirmRemove(false);
    } catch (err) {
      setError(`Could not remove the Kaggle credentials: ${errText(err)}`);
    } finally {
      setBusy(null);
    }
  };

  const install = async () => {
    setBusy("install");
    setInstallLog("");
    setInstallOk(null);
    try {
      const out = await api.installPythonPackage("kaggle");
      setInstallLog(out.trim() || "Installed.");
      setInstallOk(true);
      systemReportCache.clear();
      apply(await api.kaggleStatus());
    } catch (err) {
      setInstallLog(errText(err));
      setInstallOk(false);
    } finally {
      setBusy(null);
    }
  };

  const configured = !!status?.configured;
  const showForm = !configured || editing;

  const intro = <>GPU runs need a <ExtLink href="https://www.kaggle.com/settings">phone-verified account</ExtLink>.</>;
  const groupTitle = titled ? "Kaggle" : "Account";

  if (loadError) {
    return (
      <SettingGroup title={groupTitle}>
        <div className="space-y-3">
          <ErrorNote error={loadError} />
          <Button size="sm" onClick={() => void load()}>Try again</Button>
        </div>
      </SettingGroup>
    );
  }
  if (!status) {
    return (
      <SettingGroup title={groupTitle} description={intro}>
        <RowsSkeleton rows={2} />
      </SettingGroup>
    );
  }

  return (
    <div className="space-y-8">
      <SettingGroup title={groupTitle} description={intro}>
        <div>
          {configured && !editing ? (
            <SettingRow
              label={<>Signed in as <span className="font-mono">{status.username}</span></>}
              description="The key is kept in Windows Credential Manager."
            >
              <Status tone="good">Connected</Status>
              <Button size="sm" variant="ghost" onClick={() => { setUsername(status.username ?? ""); setEditing(true); }}>Replace key</Button>
            </SettingRow>
          ) : (
            <form onSubmit={save} className="animate-lf-fade space-y-3 py-2.5">
              <p className="text-xs leading-relaxed text-fg-muted">
                On <ExtLink href="https://www.kaggle.com/settings">kaggle.com/settings</ExtLink>, under <span className="font-medium text-fg">API</span>,
                choose <span className="font-medium text-fg">Create New Token</span>. It downloads <span className="font-mono">kaggle.json</span>: paste
                its contents or type the two values.
              </p>
              <div className="grid grid-cols-2 gap-3">
                <Field label="Username">
                  <Input value={username} onChange={(e) => setUsername(e.target.value)} placeholder="your-kaggle-username" autoComplete="off" spellCheck={false} required />
                </Field>
                <Field label="API key">
                  <SecretInput value={key} onChange={(e) => setKey(e.target.value)} placeholder="32-character key" autoComplete="off" spellCheck={false} required />
                </Field>
              </div>
              <div>
                <button
                  type="button"
                  onClick={pasteBox.toggle}
                  aria-expanded={pasteBox.open}
                  className={`inline-flex h-7 items-center gap-1 rounded-md text-xs text-fg-muted transition-colors duration-150 hover:text-fg ${FOCUS_RING}`}
                >
                  <ChevronRight className={cn("size-3.5 transition-transform duration-200 ease-out", pasteBox.open && "rotate-90")} aria-hidden />
                  Paste kaggle.json instead
                </button>
                <Collapse open={pasteBox.open} mounted={pasteBox.mounted}>
                    <div className="space-y-1.5 pt-1">
                      <Textarea
                        rows={3}
                        value={paste}
                        onChange={(e) => onPaste(e.target.value)}
                        placeholder='{"username":"your-name","key":"0123456789abcdef…"}'
                        className="font-mono text-xs"
                        spellCheck={false}
                        aria-label="kaggle.json contents"
                      />
                      {pasteMsg && <p className={cn("animate-lf-fade text-xs", pasteMsg.ok ? "text-fg-muted" : "text-danger")}>{pasteMsg.text}</p>}
                    </div>
                </Collapse>
              </div>
              <ErrorNote error={error} />
              <div className="flex items-center justify-end gap-2">
                {editing && <Button type="button" variant="ghost" onClick={() => { setEditing(false); setKey(""); setError(null); }}>Cancel</Button>}
                <Button type="submit" variant="primary" loading={busy === "save"} disabled={!username.trim() || !key.trim()}>
                  {busy === "save" ? "Verifying…" : "Save and verify"}
                </Button>
              </div>
            </form>
          )}
          {!showForm && <ErrorNote error={error} />}
          {configured && <QuotaRow />}
          <SettingRow
            label="Kaggle CLI"
            description={status.cliInstalled ? status.cliVersion ?? "Installed" : "Needed to push and fetch notebooks."}
            below={installLog !== null && (
              <>
                {busy === "install" && <p className="text-xs text-fg-muted">Running pip install --user kaggle. This can take a minute.</p>}
                {installOk === false && <p className="text-xs text-danger">Install failed. Check that Python is installed (General → This PC) and try again.</p>}
                {installOk && !status.cliInstalled && (
                  <p className="text-xs text-warn">pip finished, but the kaggle command is still not found. Restart Labmoss so it picks up the new Scripts folder.</p>
                )}
                {installLog && <LogBlock>{installLog}</LogBlock>}
              </>
            )}
          >
            {status.cliInstalled ? (
              <Status tone="good">Installed</Status>
            ) : (
              <Button size="sm" onClick={() => void install()} loading={busy === "install"}>
                {busy !== "install" && <Download className="size-3.5" />} {busy === "install" ? "Installing…" : "Install"}
              </Button>
            )}
          </SettingRow>
        </div>
      </SettingGroup>

      {configured && !editing && (
        <SettingGroup>
          {confirmRemove ? (
            <InlineConfirm
              className="min-h-8 py-2.5"
              question="Remove the Kaggle key?"
              consequence="Kaggle runs stop working until you add one again."
              verb="Remove key"
              busy={busy === "clear"}
              onConfirm={() => void clear()}
              onCancel={() => setConfirmRemove(false)}
              returnFocus={() => removeRef.current}
            />
          ) : (
            <SettingRow
              label="Remove Kaggle key"
              description="Deletes the key from Windows Credential Manager. Kaggle runs stop working until you add one again."
            >
              <Button ref={removeRef} size="sm" variant="secondary" tone="danger" onClick={() => setConfirmRemove(true)}>Remove…</Button>
            </SettingRow>
          )}
        </SettingGroup>
      )}
    </div>
  );
}

// ---------------- colab ----------------

function ColabSection({ onGoToGoogle }: { onGoToGoogle: () => void }) {
  const [g, setG] = useState<GoogleStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api.googleStatus().then(setG).catch((e) => setError(`Could not read the Google sign-in status: ${errText(e)}`));
  }, []);

  return (
    <SettingGroup title="Google Colab">
      <ErrorNote error={error} />
      <SettingRow
        label="Drive access"
        description={g?.signedIn ? <>Using Drive as <span className="text-fg-muted">{g.email}</span></> : "Colab needs Google sign-in (drive.file scope only)."}
      >
        {!g ? (
          <Skeleton className="h-3 w-20" />
        ) : g.signedIn ? (
          <Status tone="good">Ready</Status>
        ) : (
          <Button size="sm" onClick={onGoToGoogle}>Set up Google sign-in</Button>
        )}
      </SettingRow>
      <div className="space-y-2 py-1 text-xs leading-relaxed text-fg-muted">
        <p>Colab runs go through your Google Drive, because consumer Colab has no job API:</p>
        <ol className="list-decimal space-y-1 pl-5 marker:text-fg-subtle">
          <li>Labmoss uploads a snapshot of your project and a ready-made notebook to <span className="font-mono">Drive/Labmoss/runs/</span>.</li>
          <li>It opens the notebook in Colab. You pick a GPU runtime (Runtime → Change runtime type) and choose <span className="font-medium text-fg">Run all</span>.</li>
          <li>Labmoss reads logs and metrics back from Drive every 15 seconds, and can ask the notebook to stop.</li>
        </ol>
        <p className="text-fg-subtle">
          Free-tier limits apply: sessions end after about 12 hours or when idle, GPU availability varies, and the browser tab must stay open.
          Save checkpoints often for long runs.
        </p>
      </div>
    </SettingGroup>
  );
}
