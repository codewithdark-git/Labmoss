import { useEffect, useRef, useState, type FormEvent } from "react";
import { ChevronRight, LogOut } from "lucide-react";
import { api, errText, type GoogleStatus } from "../../lib/api";
import { Button, SettingGroup, Collapse, ErrorNote, Field, Input, SecretInput, SettingRow, Status, cn, useDisclosure, FOCUS_RING } from "../ui";
import { ExtLink, RowsSkeleton, TextButton } from "./common";

const CREDENTIALS_URL = "https://console.cloud.google.com/apis/credentials";
const DRIVE_API_URL = "https://console.cloud.google.com/apis/library/drive.googleapis.com";
const CONSENT_URL = "https://console.cloud.google.com/apis/credentials/consent";
const PROJECT_URL = "https://console.cloud.google.com/projectcreate";

/** Google OAuth client setup + sign-in (used for the Colab backend via Drive). */
export default function GoogleSetup({ onChange }: { onChange?: (s: GoogleStatus) => void }) {
  const [status, setStatus] = useState<GoogleStatus | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<"save" | "signin" | "signout" | null>(null);
  const [editing, setEditing] = useState(false);
  const guide = useDisclosure();
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const mounted = useRef(true);
  useEffect(() => () => { mounted.current = false; }, []);

  const apply = (s: GoogleStatus) => {
    if (!mounted.current) return;
    setStatus(s);
    onChangeRef.current?.(s);
  };

  const load = async () => {
    setLoadError(null);
    try {
      const s = await api.googleStatus();
      apply(s);
      if (!s.clientConfigured) guide.setOpen(true);
    } catch (e) {
      setLoadError(`Could not read the Google sign-in status: ${errText(e)}`);
    }
  };
  useEffect(() => { void load(); }, []);

  const importClientFile = async () => {
    setError(null);
    const { open } = await import("@tauri-apps/plugin-dialog");
    const picked = await open({
      multiple: false,
      directory: false,
      title: "Choose the client_secret_….json file from Google Cloud Console",
      filters: [{ name: "Google OAuth client", extensions: ["json"] }],
    });
    if (typeof picked !== "string") return;
    setBusy("save");
    try {
      const s = await api.googleImportClient(picked);
      apply(s);
      setEditing(false);
      setClientId("");
      setClientSecret("");
    } catch (err) {
      setError(errText(err));
    } finally {
      if (mounted.current) setBusy(null);
    }
  };

  const saveClient = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setBusy("save");
    try {
      const s = await api.googleSetClient(clientId.trim(), clientSecret.trim() || undefined);
      apply(s);
      setEditing(false);
      setClientSecret("");
    } catch (err) {
      setError(errText(err));
    } finally {
      if (mounted.current) setBusy(null);
    }
  };

  const signIn = async () => {
    setError(null);
    setBusy("signin");
    try {
      apply(await api.googleSignIn());
    } catch (err) {
      if (mounted.current) setError(`Sign-in did not complete: ${errText(err)}`);
    } finally {
      if (mounted.current) setBusy(null);
    }
  };

  const signOut = async () => {
    setError(null);
    setBusy("signout");
    try {
      apply(await api.googleSignOut());
    } catch (err) {
      setError(`Could not sign out: ${errText(err)}`);
    } finally {
      if (mounted.current) setBusy(null);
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
  if (!status) return <RowsSkeleton rows={2} />;

  const showClientForm = !status.clientConfigured || editing;

  return (
    <div className="space-y-8">
      <SettingGroup
        title="Account"
        description={<>Used for Colab runs. Labmoss asks only for the <span className="font-mono">drive.file</span> scope, so it sees only the files it creates.</>}
      >
        <div>
          <ErrorNote error={error} />
          {status.signedIn ? (
            <div className="flex min-h-11 items-center gap-3 py-2.5">
              <Avatar status={status} />
              <div className="min-w-0 flex-1">
                <div className="truncate text-[13px] font-medium text-fg">{status.name || "Google account"}</div>
                <div className="truncate text-xs text-fg-subtle">{status.email}</div>
              </div>
              <Status tone="good">Signed in</Status>
              <Button size="sm" variant="ghost" onClick={() => void signOut()} loading={busy === "signout"}>
                {busy !== "signout" && <LogOut className="size-3.5" />} Sign out
              </Button>
            </div>
          ) : status.clientConfigured && !editing ? (
            <SettingRow
              label="Sign in with Google"
              description={status.builtIn
                ? "Opens your browser. Choose your account, approve access, then come back."
                : <>OAuth client <span className="font-mono">{shortId(status.clientId)}</span>. Opens your browser; approve access there and come back.</>}
              below={
                <>
                  {busy === "signin" && (
                    <p className="animate-lf-fade" role="status">
                      <Status tone="live" detail="Times out after 5 minutes">Waiting for your browser</Status>
                    </p>
                  )}
                  {!status.builtIn && (
                    <p className="text-xs leading-relaxed text-fg-subtle">
                      Seeing “Google hasn’t verified this app”? That is expected for your own OAuth client in testing mode: choose Continue. If
                      access is blocked, add your account as a test user on the <ExtLink href={CONSENT_URL}>OAuth consent screen</ExtLink>.
                    </p>
                  )}
                  <TextButton
                    tone="muted"
                    onClick={() => { setClientId(status.builtIn ? "" : status.clientId ?? ""); setEditing(true); }}
                    disabled={busy === "signin"}
                  >
                    {status.builtIn ? "Use my own OAuth client" : "Change OAuth client"}
                  </TextButton>
                </>
              }
            >
              <Button size="sm" variant="primary" onClick={() => void signIn()} loading={busy === "signin"}>
                Sign in
              </Button>
            </SettingRow>
          ) : null}
        </div>
      </SettingGroup>

      {showClientForm && !status.signedIn && (
        <SettingGroup title={editing ? "Change OAuth client" : "Your OAuth client"}>
          <Guide open={guide.open} mounted={guide.mounted} onToggle={guide.toggle} />
          <form className="space-y-3" onSubmit={saveClient}>
            <SettingRow label="Import client file" description="The client_secret….json Google Cloud Console downloads for a Desktop app client.">
              <Button type="button" onClick={() => void importClientFile()} loading={busy === "save"}>Import…</Button>
            </SettingRow>
            <p className="text-xs text-fg-subtle">Or enter the values.</p>
            <Field label="Client ID" hint="Ends with .apps.googleusercontent.com">
              <Input
                value={clientId}
                onChange={(e) => setClientId(e.target.value)}
                placeholder="1234567890-abc123.apps.googleusercontent.com"
                className="font-mono text-xs"
                spellCheck={false}
                autoComplete="off"
                autoFocus={editing}
                required
              />
            </Field>
            <Field label="Client secret" hint="Desktop app clients come with a secret. It is kept in Windows Credential Manager.">
              <SecretInput
                value={clientSecret}
                onChange={(e) => setClientSecret(e.target.value)}
                placeholder="GOCSPX-…"
                spellCheck={false}
                autoComplete="off"
              />
            </Field>
            {editing && (
              <p className="text-xs text-fg-subtle">Switching to a different client signs you out, because tokens belong to the client that issued them.</p>
            )}
            <div className="flex items-center justify-end gap-2 pt-1">
              {editing && <Button type="button" variant="ghost" onClick={() => { setEditing(false); setError(null); }}>Cancel</Button>}
              <Button type="submit" variant="primary" loading={busy === "save"} disabled={!clientId.trim()}>Save client</Button>
            </div>
          </form>
        </SettingGroup>
      )}
    </div>
  );
}

function shortId(id?: string | null) {
  if (!id) return "(built in)";
  const head = id.split(".apps.googleusercontent.com")[0];
  return head.length > 24 ? `${head.slice(0, 12)}…${head.slice(-8)}` : head;
}

function Avatar({ status }: { status: GoogleStatus }) {
  const [broken, setBroken] = useState(false);
  const initials = (status.name || status.email || "?")
    .split(/[\s@.]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]!.toUpperCase())
    .join("");
  if (status.picture && !broken) {
    return (
      <img
        src={status.picture}
        alt=""
        referrerPolicy="no-referrer"
        onError={() => setBroken(true)}
        className="size-8 shrink-0 rounded-full object-cover shadow-[0_0_0_1px_var(--lf-border)]"
      />
    );
  }
  return (
    <div className="flex size-8 shrink-0 items-center justify-center rounded-full bg-surface-3 text-xs font-semibold text-fg-muted">{initials}</div>
  );
}

function Guide({ open, mounted, onToggle }: { open: boolean; mounted: boolean; onToggle: () => void }) {
  return (
    <div className="-mx-2 mb-2">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        className={`lf-row flex h-8 w-full items-center gap-1.5 rounded-lg px-2 text-left text-[13px] font-medium text-fg hover:bg-surface-2 ${FOCUS_RING}`}
      >
        <ChevronRight className={cn("size-3.5 shrink-0 text-fg-muted transition-transform duration-200 ease-out", open && "rotate-90")} aria-hidden />
        <span className="truncate">How to create a Google OAuth client</span>
        <span className="shrink-0 text-xs font-normal text-fg-subtle">About 5 minutes, free</span>
      </button>
      <Collapse open={open} mounted={mounted}>
          <ol className="list-decimal space-y-2 py-2 pl-9 pr-4 text-xs leading-relaxed text-fg-muted marker:text-fg-subtle">
            <li>
              Open the <ExtLink href={PROJECT_URL}>Google Cloud Console</ExtLink> and create a project (any name, for example “Labmoss”). Make
              sure it is selected in the top bar.
            </li>
            <li>
              Enable the <ExtLink href={DRIVE_API_URL}>Google Drive API</ExtLink> for that project.
            </li>
            <li>
              Set up the <ExtLink href={CONSENT_URL}>OAuth consent screen</ExtLink>: user type <span className="font-medium text-fg">External</span>,
              fill in the app name and your email. Under <span className="font-medium text-fg">Test users</span>, add your own Google account. Under
              scopes, add <span className="font-mono text-fg">…/auth/drive.file</span> (the app can stay in Testing mode).
            </li>
            <li>
              Go to <ExtLink href={CREDENTIALS_URL}>Credentials</ExtLink> → <span className="font-medium text-fg">Create credentials</span> →{" "}
              <span className="font-medium text-fg">OAuth client ID</span>, application type <span className="font-medium text-fg">Desktop app</span>.
            </li>
            <li>Import the downloaded file below, or copy the <span className="font-medium text-fg">Client ID</span> and <span className="font-medium text-fg">Client secret</span> into the fields. Then save and sign in.</li>
          </ol>
      </Collapse>
    </div>
  );
}
