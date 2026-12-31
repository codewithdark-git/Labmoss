//! colab compute backend. See compute/mod.rs for the backend contract.
//!
//! Consumer Colab has no job API, so runs go through Google Drive:
//!   1. Labmoss creates `MyDrive/Labmoss/<run id>/` and uploads `snapshot.zip`,
//!      `lf_runner.py` and a notebook `lf_<run id>.ipynb`, plus empty receipt files
//!      (`started`, `heartbeat`, `run.log`, `exit.json`).
//!   2. The user opens the notebook in Colab, picks a GPU runtime and presses Run all.
//!   3. The notebook runs `lf_run` into a local folder and mirrors the receipts *into the
//!      pre-created Drive files, in place*. This matters: Labmoss only holds the
//!      `drive.file` scope, which can see files Labmoss created, not files Colab creates.
//!   4. Labmoss polls the folder every 15 s for status, log bytes and metrics.
//!   5. Cancel uploads `cancel.request`; the notebook forwards it to the runner.
use std::path::Path;
use std::time::Duration;

use anyhow::{anyhow, bail, Context, Result};
use serde_json::{json, Value};
use tauri::AppHandle;
use tauri_plugin_opener::OpenerExt;

use crate::auth_google;
use crate::compute::{self, Run, RunPatch};
use crate::db::{self, Project};
use crate::state::SharedState;

const FILES_URL: &str = "https://www.googleapis.com/drive/v3/files";
const UPLOAD_URL: &str = "https://www.googleapis.com/upload/drive/v3/files";
const FOLDER_MIME: &str = "application/vnd.google-apps.folder";
const NOTEBOOK_MIME: &str = "application/vnd.google.colaboratory";
const ROOT_FOLDER: &str = "Labmoss";

const POLL: Duration = Duration::from_secs(15);
const MAX_BACKOFF: Duration = Duration::from_secs(120);
const SIMPLE_UPLOAD_MAX: u64 = 5 * 1024 * 1024;
const CHUNK: usize = 8 * 1024 * 1024; // multiple of 256 KiB, as Drive requires
const HEARTBEAT_STALE_SECS: f64 = 10.0 * 60.0;
/// Polls to wait for the tail of run.log after exit.json appears.
const MAX_EXIT_WAITS: u64 = 4;
/// A run nobody started: poll slower after an hour, give up (lost) after 3 days.
const WAIT_SLOW_MS: i64 = 60 * 60 * 1000;
const WAIT_EXPIRE_MS: i64 = 3 * 24 * 60 * 60 * 1000;
const SLOW_POLL: Duration = Duration::from_secs(60);
const STILL_WAITING_NOTE: &str =
    "Still waiting for Run all in Colab — open the notebook from this run, or cancel it if you no longer need it";

const WAITING_NOTE: &str = "Open the notebook in Colab, choose a GPU runtime, then Run all";
const RUNNING_NOTE: &str = "Running on Colab";
const CANCEL_NOTE: &str = "Cancel requested — waiting for the Colab runner to stop";
const RECEIPTS: &[&str] = &["started", "heartbeat", "run.log", "exit.json"];

// ---------- Drive client ----------

struct Drive<'a> {
    http: &'a reqwest::Client,
    token: String,
}

#[derive(Debug, Clone)]
struct DriveFile {
    id: String,
    name: String,
    size: u64,
}

/// Turn a Drive error response into an actionable message.
fn drive_error(what: &str, status: reqwest::StatusCode, body: &str) -> anyhow::Error {
    let v: Value = serde_json::from_str(body).unwrap_or(Value::Null);
    let msg = v.pointer("/error/message").and_then(|m| m.as_str()).unwrap_or("").to_string();
    let reason = v
        .pointer("/error/errors/0/reason")
        .and_then(|r| r.as_str())
        .or_else(|| v.pointer("/error/status").and_then(|r| r.as_str()))
        .unwrap_or("")
        .to_string();
    let lower = format!("{msg} {reason}").to_lowercase();
    let hint = if status.as_u16() == 401 {
        "Google rejected the sign-in — sign in again in Settings → Google".to_string()
    } else if lower.contains("accessnotconfigured") || lower.contains("has not been used") || lower.contains("service_disabled") {
        "the Google Drive API is not enabled for your OAuth client's Cloud project — enable it at https://console.cloud.google.com/apis/library/drive.googleapis.com and retry".to_string()
    } else if lower.contains("insufficient") && lower.contains("scope") {
        "Labmoss is missing Drive access — sign out and sign in again in Settings → Google and allow Drive access".to_string()
    } else if lower.contains("storagequotaexceeded") || (lower.contains("quota") && lower.contains("storage")) {
        "your Google Drive is full — free up space and retry".to_string()
    } else if lower.contains("ratelimit") || status.as_u16() == 429 {
        "Google Drive is rate limiting requests — Labmoss will retry".to_string()
    } else if msg.is_empty() {
        format!("HTTP {status}")
    } else {
        format!("{msg} (HTTP {status})")
    };
    anyhow!("Google Drive: {what} failed: {hint}")
}

fn is_retryable_status(s: reqwest::StatusCode) -> bool {
    s.is_server_error() || s.as_u16() == 429 || s.as_u16() == 408
}

impl<'a> Drive<'a> {
    async fn new(st: &'a SharedState) -> Result<Drive<'a>> {
        let token = auth_google::access_token(st)
            .await
            .map_err(|e| anyhow!("Colab runs need Google sign-in: {e:#}"))?;
        Ok(Drive { http: &st.http, token })
    }

    async fn check(&self, what: &str, resp: reqwest::Response) -> Result<reqwest::Response> {
        if resp.status().is_success() {
            return Ok(resp);
        }
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        Err(drive_error(what, status, &body))
    }

    async fn list(&self, q: &str) -> Result<Vec<DriveFile>> {
        let mut out = Vec::new();
        let mut page: Option<String> = None;
        loop {
            let mut req = self
                .http
                .get(FILES_URL)
                .bearer_auth(&self.token)
                .timeout(Duration::from_secs(60))
                .query(&[
                    ("q", q),
                    ("fields", "nextPageToken,files(id,name,size,modifiedTime)"),
                    ("pageSize", "200"),
                    ("spaces", "drive"),
                ]);
            if let Some(p) = &page {
                req = req.query(&[("pageToken", p.as_str())]);
            }
            let resp = req.send().await.context("could not reach Google Drive")?;
            let v: Value = self.check("listing files", resp).await?.json().await?;
            for f in v.get("files").and_then(|f| f.as_array()).into_iter().flatten() {
                out.push(DriveFile {
                    id: f.get("id").and_then(|x| x.as_str()).unwrap_or_default().to_string(),
                    name: f.get("name").and_then(|x| x.as_str()).unwrap_or_default().to_string(),
                    size: f
                        .get("size")
                        .and_then(|x| x.as_str().and_then(|s| s.parse().ok()).or_else(|| x.as_u64()))
                        .unwrap_or(0),
                });
            }
            match v.get("nextPageToken").and_then(|p| p.as_str()) {
                Some(p) => page = Some(p.to_string()),
                None => return Ok(out),
            }
        }
    }

    async fn create_folder(&self, name: &str, parent: &str) -> Result<String> {
        let resp = self
            .http
            .post(FILES_URL)
            .bearer_auth(&self.token)
            .timeout(Duration::from_secs(60))
            .query(&[("fields", "id")])
            .json(&json!({ "name": name, "mimeType": FOLDER_MIME, "parents": [parent] }))
            .send()
            .await
            .context("could not reach Google Drive")?;
        let v: Value = self.check(&format!("creating folder '{name}'"), resp).await?.json().await?;
        v.get("id").and_then(|i| i.as_str()).map(|s| s.to_string()).ok_or_else(|| anyhow!("Google Drive returned no folder id"))
    }

    async fn find_or_create_root(&self) -> Result<String> {
        let q = format!("name='{ROOT_FOLDER}' and mimeType='{FOLDER_MIME}' and 'root' in parents and trashed=false");
        if let Some(f) = self.list(&q).await?.into_iter().next() {
            return Ok(f.id);
        }
        self.create_folder(ROOT_FOLDER, "root").await
    }

    /// Small upload: one multipart/related request.
    async fn upload_multipart(&self, name: &str, parent: &str, mime: &str, data: Vec<u8>) -> Result<String> {
        let boundary = format!("lf_{}", uuid::Uuid::new_v4().simple());
        let meta = json!({ "name": name, "parents": [parent], "mimeType": mime });
        let mut body = Vec::with_capacity(data.len() + 512);
        body.extend_from_slice(format!("--{boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n{meta}\r\n").as_bytes());
        body.extend_from_slice(format!("--{boundary}\r\nContent-Type: {mime}\r\n\r\n").as_bytes());
        body.extend_from_slice(&data);
        body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
        let mut attempt = 0;
        loop {
            attempt += 1;
            let res = self
                .http
                .post(UPLOAD_URL)
                .bearer_auth(&self.token)
                .timeout(Duration::from_secs(300))
                .query(&[("uploadType", "multipart"), ("fields", "id")])
                .header(reqwest::header::CONTENT_TYPE, format!("multipart/related; boundary={boundary}"))
                .body(body.clone())
                .send()
                .await;
            match res {
                Ok(r) if r.status().is_success() => {
                    let v: Value = r.json().await?;
                    return v
                        .get("id")
                        .and_then(|i| i.as_str())
                        .map(|s| s.to_string())
                        .ok_or_else(|| anyhow!("Google Drive returned no file id for {name}"));
                }
                Ok(r) if is_retryable_status(r.status()) && attempt < 4 => {}
                Ok(r) => return Err(self.check(&format!("uploading {name}"), r).await.unwrap_err()),
                Err(_) if attempt < 4 => {}
                Err(e) => return Err(anyhow!(e).context(format!("uploading {name} to Google Drive failed"))),
            }
            tokio::time::sleep(Duration::from_secs(2u64.pow(attempt))).await;
        }
    }

    /// Large upload: resumable session, sent in chunks with per-chunk retries.
    async fn upload_resumable(&self, name: &str, parent: &str, mime: &str, path: &Path) -> Result<String> {
        use tokio::io::{AsyncReadExt, AsyncSeekExt};
        let total = tokio::fs::metadata(path).await?.len();
        let resp = self
            .http
            .post(UPLOAD_URL)
            .bearer_auth(&self.token)
            .timeout(Duration::from_secs(60))
            .query(&[("uploadType", "resumable"), ("fields", "id")])
            .header("X-Upload-Content-Type", mime)
            .header("X-Upload-Content-Length", total.to_string())
            .json(&json!({ "name": name, "parents": [parent], "mimeType": mime }))
            .send()
            .await
            .context("could not reach Google Drive")?;
        let resp = self.check(&format!("starting upload of {name}"), resp).await?;
        let session = resp
            .headers()
            .get(reqwest::header::LOCATION)
            .and_then(|l| l.to_str().ok())
            .map(|s| s.to_string())
            .ok_or_else(|| anyhow!("Google Drive did not return an upload session for {name}"))?;

        let mut file = tokio::fs::File::open(path).await?;
        let mut offset: u64 = 0;
        let mut failures = 0u32;
        loop {
            file.seek(std::io::SeekFrom::Start(offset)).await?;
            let len = ((total - offset) as usize).min(CHUNK);
            let mut buf = vec![0u8; len];
            file.read_exact(&mut buf).await?;
            let range = if len == 0 {
                format!("bytes */{total}")
            } else {
                format!("bytes {}-{}/{}", offset, offset + len as u64 - 1, total)
            };
            let res = self
                .http
                .put(&session)
                .timeout(Duration::from_secs(600))
                .header(reqwest::header::CONTENT_RANGE, range)
                .body(buf)
                .send()
                .await;
            let retry = match res {
                Ok(r) if r.status().is_success() => {
                    let v: Value = r.json().await?;
                    return v
                        .get("id")
                        .and_then(|i| i.as_str())
                        .map(|s| s.to_string())
                        .ok_or_else(|| anyhow!("Google Drive returned no file id for {name}"));
                }
                Ok(r) if r.status().as_u16() == 308 => {
                    offset = committed_offset(&r).unwrap_or(0);
                    failures = 0;
                    false
                }
                Ok(r) if is_retryable_status(r.status()) => true,
                Ok(r) => return Err(self.check(&format!("uploading {name}"), r).await.unwrap_err()),
                Err(_) => true,
            };
            if retry {
                failures += 1;
                if failures > 6 {
                    bail!("uploading {name} to Google Drive kept failing; check your connection and launch the run again");
                }
                tokio::time::sleep(Duration::from_secs(2u64.pow(failures).min(60))).await;
                // Ask the session how much it has.
                if let Ok(r) = self
                    .http
                    .put(&session)
                    .timeout(Duration::from_secs(60))
                    .header(reqwest::header::CONTENT_RANGE, format!("bytes */{total}"))
                    .header(reqwest::header::CONTENT_LENGTH, "0")
                    .send()
                    .await
                {
                    if r.status().is_success() {
                        let v: Value = r.json().await?;
                        if let Some(id) = v.get("id").and_then(|i| i.as_str()) {
                            return Ok(id.to_string());
                        }
                    } else if r.status().as_u16() == 308 {
                        offset = committed_offset(&r).unwrap_or(0);
                    }
                }
            }
        }
    }

    async fn upload_file(&self, name: &str, parent: &str, mime: &str, path: &Path) -> Result<String> {
        let size = tokio::fs::metadata(path).await.with_context(|| format!("cannot read {}", path.display()))?.len();
        if size > SIMPLE_UPLOAD_MAX {
            self.upload_resumable(name, parent, mime, path).await
        } else {
            let data = tokio::fs::read(path).await?;
            self.upload_multipart(name, parent, mime, data).await
        }
    }

    /// Download bytes from `from` to the end. Returns an empty vec if nothing new.
    async fn download_from(&self, id: &str, from: u64) -> Result<Vec<u8>> {
        let resp = self
            .http
            .get(format!("{FILES_URL}/{id}"))
            .bearer_auth(&self.token)
            .timeout(Duration::from_secs(300))
            .query(&[("alt", "media")])
            .header(reqwest::header::RANGE, format!("bytes={from}-"))
            .send()
            .await
            .context("could not reach Google Drive")?;
        if resp.status().as_u16() == 416 {
            return Ok(Vec::new());
        }
        let full = resp.status().as_u16() == 200;
        let bytes = self.check("downloading a run file", resp).await?.bytes().await?;
        if full {
            // Range ignored: we got the whole file.
            Ok(bytes.get(from as usize..).map(|b| b.to_vec()).unwrap_or_default())
        } else {
            Ok(bytes.to_vec())
        }
    }
}

fn committed_offset(r: &reqwest::Response) -> Option<u64> {
    let range = r.headers().get(reqwest::header::RANGE)?.to_str().ok()?;
    let end: u64 = range.rsplit('-').next()?.trim().parse().ok()?;
    Some(end + 1)
}

// ---------- notebook ----------

fn py_str(s: &str) -> String {
    // A JSON string literal is a valid Python string literal.
    serde_json::to_string(s).unwrap_or_else(|_| "''".into())
}

fn source(code: &str) -> Value {
    let lines: Vec<String> = code.split_inclusive('\n').map(|l| l.to_string()).collect();
    json!(lines)
}

fn code_cell(code: &str) -> Value {
    json!({ "cell_type": "code", "execution_count": null, "metadata": {}, "outputs": [], "source": source(code) })
}

fn build_notebook(run: &Run) -> Value {
    let id = &run.id;
    let rid = py_str(id);
    let intro = format!(
        "# Labmoss run `{id}`\n\n\
         **Command:** `{cmd}`\n\n\
         1. **Runtime → Change runtime type → {hw}**, then Save.\n\
         2. **Runtime → Run all.** Allow Google Drive access when asked (use the account you signed in with in Labmoss).\n\n\
         Labmoss follows the run from Google Drive: logs, metrics and status appear in the app. \
         Keep this tab open until the run finishes. To stop the run, cancel it from Labmoss.\n",
        cmd = run.command.replace('`', "'"),
        hw = if run.gpu { "T4 GPU (or any GPU)" } else { "CPU (or any runtime)" },
    );
    let mount = "from google.colab import drive\ndrive.mount('/content/drive')\n";
    let locate = format!(
        "import glob, os\n\
         RUN = '/content/drive/MyDrive/Labmoss/' + {rid}\n\
         if not os.path.isdir(RUN):\n\
         \x20   _found = sorted(glob.glob('/content/drive/MyDrive/*/' + {rid}))\n\
         \x20   if not _found:\n\
         \x20       raise FileNotFoundError('Labmoss run folder ' + {rid} + ' was not found in Google Drive. '\n\
         \x20                               'Mount the Drive of the Google account you signed in with in Labmoss.')\n\
         \x20   RUN = _found[0]\n\
         print('[labmoss] run folder:', RUN)\n"
    );
    let main = format!(
        r#"import json, shutil, sys, threading, time, traceback
OUT = '/content/lf_out'
os.makedirs(OUT, exist_ok=True)

def _size(p):
    try:
        return os.path.getsize(p)
    except OSError:
        return 0

def _mirror(final=False):
    # Receipts are written into the files Labmoss created, in place, so they keep
    # their Drive ids (Labmoss can only read files it created).
    src, dst = os.path.join(OUT, 'run.log'), os.path.join(RUN, 'run.log')
    have, n = _size(dst), _size(src)
    if n > have:
        with open(src, 'rb') as f:
            f.seek(have)
            data = f.read(n - have)
        with open(dst, 'ab') as f:
            f.write(data)
    for name in ('started', 'heartbeat'):
        s = os.path.join(OUT, name)
        if os.path.exists(s):
            with open(s, 'rb') as f:
                data = f.read()
            with open(os.path.join(RUN, name), 'wb') as f:
                f.write(data)
    if os.path.exists(os.path.join(RUN, 'cancel.request')) and not os.path.exists(os.path.join(OUT, 'cancel.request')):
        open(os.path.join(OUT, 'cancel.request'), 'w').close()
    if final and os.path.exists(os.path.join(OUT, 'exit.json')):
        with open(os.path.join(OUT, 'exit.json')) as f:
            ex = json.load(f)
        ex['log_bytes'] = _size(dst)
        with open(os.path.join(RUN, 'exit.json'), 'w') as f:
            json.dump(ex, f)

if _size(os.path.join(RUN, 'exit.json')) > 0:
    print('[labmoss] this run already finished; launch a new run from Labmoss')
elif os.path.exists(os.path.join(RUN, 'cancel.request')):
    print('[labmoss] this run was cancelled in Labmoss; launch a new run from Labmoss')
else:
    shutil.copy(os.path.join(RUN, 'snapshot.zip'), '/content/snapshot.zip')
    sys.dont_write_bytecode = True  # keep __pycache__ out of the Drive run folder
    sys.path.insert(0, RUN)
    from lf_runner import lf_run
    _stop = threading.Event()
    def _sync_loop():
        while not _stop.wait(10):
            try:
                _mirror()
            except Exception as e:
                print('[labmoss] Drive sync warning:', e)
    _syncer = threading.Thread(target=_sync_loop, daemon=True)
    _syncer.start()
    try:
        lf_run('/content/snapshot.zip', OUT, {cmd}, {rid}, '/content/lf_work')
    except BaseException as e:
        with open(os.path.join(OUT, 'run.log'), 'a') as f:
            f.write('\n[labmoss] runner error: %r\n%s' % (e, traceback.format_exc()))
        if not os.path.exists(os.path.join(OUT, 'exit.json')):
            with open(os.path.join(OUT, 'exit.json'), 'w') as f:
                json.dump({{'exit_code': -1, 'ended_at': time.time(), 'cancelled': isinstance(e, KeyboardInterrupt)}}, f)
    finally:
        _stop.set()
        _syncer.join(timeout=120)  # never mirror concurrently (would duplicate log bytes)
        for _i in range(5):
            try:
                _mirror(final=True)
                break
            except Exception as e:
                print('[labmoss] Drive sync warning (retrying):', e)
                time.sleep(5)
        print('[labmoss] done; syncing results to Google Drive')
"#,
        cmd = py_str(&run.command),
    );
    let flush = "# Force Google Drive to sync the final log and exit receipt.\ndrive.flush_and_unmount()\nprint('[labmoss] synced — Labmoss will pick up the result shortly')\n";

    let mut colab = json!({ "name": format!("lf_{id}.ipynb"), "provenance": [] });
    let mut metadata = json!({
        "kernelspec": { "name": "python3", "display_name": "Python 3" },
        "language_info": { "name": "python" },
    });
    if run.gpu {
        colab["gpuType"] = json!("T4");
        metadata["accelerator"] = json!("GPU");
    }
    metadata["colab"] = colab;
    json!({
        "nbformat": 4,
        "nbformat_minor": 0,
        "metadata": metadata,
        "cells": [
            { "cell_type": "markdown", "metadata": {}, "source": source(&intro) },
            code_cell(mount),
            code_cell(&locate),
            code_cell(&main),
            code_cell(flush),
        ],
    })
}

// ---------- handle helpers ----------

fn h_str(h: &Value, k: &str) -> Option<String> {
    h.get(k).and_then(|v| v.as_str()).map(|s| s.to_string())
}

fn h_u64(h: &Value, k: &str) -> u64 {
    h.get(k).and_then(|v| v.as_u64()).unwrap_or(0)
}

/// Merge `fields` into the run's handle and persist it (plus any other patch fields).
fn patch_handle(app: &AppHandle, st: &SharedState, run_id: &str, fields: Value, mut patch: RunPatch) -> Result<Run> {
    let run = compute::get_run(st, run_id)?;
    let mut h = if run.handle.is_object() { run.handle.clone() } else { json!({}) };
    if let (Some(obj), Some(add)) = (h.as_object_mut(), fields.as_object()) {
        for (k, v) in add {
            obj.insert(k.clone(), v.clone());
        }
    }
    patch.handle = Some(h);
    compute::update_run(app, st, run_id, patch)
}

fn set_note(app: &AppHandle, st: &SharedState, run: &Run, note: &str) {
    if run.note.as_deref() != Some(note) {
        let _ = compute::update_run(app, st, &run.id, RunPatch { note: Some(note.to_string()), ..Default::default() });
    }
}

fn phase_note(run: &Run) -> &'static str {
    if run.handle.get("cancelRequested").and_then(|v| v.as_bool()).unwrap_or(false) {
        CANCEL_NOTE
    } else if run.status == "running" {
        RUNNING_NOTE
    } else {
        WAITING_NOTE
    }
}

// ---------- backend API ----------

pub async fn launch(app: AppHandle, st: SharedState, run: Run, project: Project) -> anyhow::Result<()> {
    let drive = Drive::new(&st).await?;
    let log = |s: &str| compute::append_log(&app, &st, &run.id, &format!("[labmoss] {s}\n"));

    let dir = compute::run_dir(&st, &run.id);
    let snap = dir.join("snapshot.zip");
    let (proj, snap2) = (std::path::PathBuf::from(&project.path), snap.clone());
    let (files, bytes) = tokio::task::spawn_blocking(move || compute::make_snapshot(&proj, &snap2))
        .await
        .map_err(|e| anyhow!("snapshot task failed: {e}"))??;
    log(&format!("snapshot: {files} files, {:.1} MB", bytes as f64 / 1_048_576.0));

    log("uploading to Google Drive (MyDrive/Labmoss)…");
    let root = drive.find_or_create_root().await?;
    let folder = drive.create_folder(&run.id, &root).await?;
    drive.upload_file("snapshot.zip", &folder, "application/zip", &snap).await?;
    drive
        .upload_multipart("lf_runner.py", &folder, "text/x-python", compute::RUNNER_PY.as_bytes().to_vec())
        .await?;
    let mut receipts = serde_json::Map::new();
    for name in RECEIPTS {
        let id = drive.upload_multipart(name, &folder, "text/plain", Vec::new()).await?;
        receipts.insert(name.to_string(), json!(id));
    }
    let nb = serde_json::to_vec_pretty(&build_notebook(&run))?;
    let notebook_id = drive
        .upload_multipart(&format!("lf_{}.ipynb", run.id), &folder, NOTEBOOK_MIME, nb)
        .await?;
    let url = format!("https://colab.research.google.com/drive/{notebook_id}");
    log(&format!("notebook ready: {url}"));
    log("waiting for you to press Runtime → Run all in Colab");

    let updated = compute::update_run(&app, &st, &run.id, RunPatch {
        status: Some("waiting_user".into()),
        external_url: Some(url.clone()),
        handle: Some(json!({
            "folderId": folder,
            "notebookId": notebook_id,
            "logOffset": 0,
            "files": Value::Object(receipts),
        })),
        note: Some(WAITING_NOTE.into()),
        ..Default::default()
    })?;
    if let Err(e) = app.opener().open_url(url.as_str(), None::<&str>) {
        log(&format!("could not open the browser ({e}); open {url} yourself"));
    }
    watch(app.clone(), st.clone(), updated);
    Ok(())
}

pub async fn cancel(app: AppHandle, st: SharedState, run: Run) -> anyhow::Result<()> {
    let folder = h_str(&run.handle, "folderId");
    if !started(&run) {
        // Best effort: if the user pressed Run all since the last poll, the runner still stops.
        if let Some(folder) = &folder {
            if let Ok(drive) = Drive::new(&st).await {
                let _ = drive.upload_multipart("cancel.request", folder, "text/plain", Vec::new()).await;
            }
        }
        if let Some(tok) = st.run_watchers.lock().unwrap().remove(&run.id) {
            tok.cancel();
        }
        compute::append_log(&app, &st, &run.id, "[labmoss] cancelled before the run started on Colab\n");
        compute::update_run(&app, &st, &run.id, RunPatch {
            status: Some("cancelled".into()),
            note: Some("Cancelled before it started on Colab".into()),
            ..Default::default()
        })?;
        return Ok(());
    }
    let folder = folder.ok_or_else(|| anyhow!("this Colab run has no Drive folder recorded; abandon it instead"))?;
    let drive = Drive::new(&st).await?;
    drive.upload_multipart("cancel.request", &folder, "text/plain", Vec::new()).await?;
    compute::append_log(&app, &st, &run.id, "[labmoss] cancel requested\n");
    patch_handle(&app, &st, &run.id, json!({ "cancelRequested": true }), RunPatch {
        note: Some(CANCEL_NOTE.into()),
        ..Default::default()
    })?;
    Ok(())
}

pub fn watch(app: AppHandle, st: SharedState, run: Run) {
    if run.is_terminal() {
        return;
    }
    let tok = compute::watcher_token(&st, &run.id);
    let run_id = run.id.clone();
    tauri::async_runtime::spawn(async move {
        let mut delay = Duration::from_secs(3);
        let mut failing = false;
        loop {
            tokio::select! {
                _ = tok.cancelled() => break,
                _ = tokio::time::sleep(delay) => {}
            }
            let Ok(run) = compute::get_run(&st, &run_id) else { break };
            if run.is_terminal() {
                break;
            }
            match poll_once(&app, &st, &run).await {
                Ok(done) => {
                    if failing {
                        failing = false;
                        if let Ok(r) = compute::get_run(&st, &run_id) {
                            if !r.is_terminal() {
                                set_note(&app, &st, &r, phase_note(&r));
                            }
                        }
                    }
                    if done {
                        break;
                    }
                    delay = match compute::get_run(&st, &run_id) {
                        Ok(r) if !started(&r) && db::now_ms() - r.created_at > WAIT_SLOW_MS => SLOW_POLL,
                        _ => POLL,
                    };
                }
                Err(e) => {
                    if !failing {
                        failing = true;
                        let msg = format!("{e:#}");
                        compute::append_log(&app, &st, &run_id, &format!("[labmoss] Colab poll error: {msg}\n"));
                        set_note(&app, &st, &run, &format!("Having trouble following the run on Google Drive ({msg}) — retrying"));
                        delay = POLL;
                    }
                    delay = (delay * 2).min(MAX_BACKOFF);
                }
            }
        }
        // Retire our token; a newer watcher's token is never cancelled here.
        tok.cancel();
        let mut w = st.run_watchers.lock().unwrap();
        if w.get(&run_id).is_some_and(|t| t.is_cancelled()) {
            w.remove(&run_id);
        }
    });
}

/// Decode as much valid UTF-8 as possible; returns (text, bytes consumed).
/// An incomplete multi-byte sequence at the end is left for the next poll.
fn decode_utf8_prefix(bytes: &[u8]) -> (String, usize) {
    match std::str::from_utf8(bytes) {
        Ok(s) => (s.to_string(), bytes.len()),
        Err(e) if e.error_len().is_none() && bytes.len() - e.valid_up_to() < 4 => {
            (String::from_utf8_lossy(&bytes[..e.valid_up_to()]).into_owned(), e.valid_up_to())
        }
        Err(_) => (String::from_utf8_lossy(bytes).into_owned(), bytes.len()),
    }
}

fn pick<'f>(files: &'f [DriveFile], handle: &Value, name: &str) -> Option<&'f DriveFile> {
    let known = handle.pointer(&format!("/files/{}", name.replace('~', "~0").replace('/', "~1"))).and_then(|v| v.as_str());
    known
        .and_then(|id| files.iter().find(|f| f.id == id))
        .or_else(|| files.iter().filter(|f| f.name == name).max_by_key(|f| f.size))
}

fn started(run: &Run) -> bool {
    !matches!(run.status.as_str(), "submitting" | "waiting_user" | "queued")
}

/// One poll. Returns true when the run reached a terminal state.
async fn poll_once(app: &AppHandle, st: &SharedState, run: &Run) -> Result<bool> {
    let Some(folder) = h_str(&run.handle, "folderId") else {
        if run.status == "submitting" {
            // Labmoss was closed while the launch was uploading; nothing will ever run.
            compute::update_run(app, st, &run.id, RunPatch {
                status: Some("lost".into()),
                note: Some("Labmoss closed before this run was uploaded to Google Drive — launch it again".into()),
                ..Default::default()
            })?;
            return Ok(true);
        }
        bail!("this Colab run has no Drive folder recorded; abandon it");
    };
    let drive = Drive::new(st).await?;
    let files = drive
        .list(&format!("'{folder}' in parents and trashed=false"))
        .await
        .map_err(|e| {
            if e.to_string().contains("404") || e.to_string().to_lowercase().contains("not found") {
                anyhow!("the run folder is no longer accessible in Google Drive (deleted?) — abandon the run if it is gone")
            } else {
                e
            }
        })?;
    if files.is_empty() {
        // Labmoss always uploads snapshot.zip etc.; an empty listing means the folder was trashed.
        bail!("the run folder in Google Drive is empty or was deleted — abandon the run if it is gone");
    }
    let h = &run.handle;
    let mut run = run.clone();

    // started → running
    if let Some(f) = pick(&files, h, "started").filter(|f| f.size > 0) {
        if !matches!(run.status.as_str(), "running") {
            let started_ms = drive
                .download_from(&f.id, 0)
                .await
                .ok()
                .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
                .and_then(|v| v.get("started_at").and_then(|t| t.as_f64()))
                .map(|t| (t * 1000.0) as i64);
            compute::append_log(app, st, &run.id, "[labmoss] the run started on Colab\n");
            run = compute::update_run(app, st, &run.id, RunPatch {
                status: Some("running".into()),
                started_at: started_ms.or(Some(db::now_ms())),
                ..Default::default()
            })?;
            set_note(app, st, &run, phase_note(&run));
        }
    }

    // new log bytes
    let mut offset = h_u64(h, "logOffset");
    if let Some(f) = pick(&files, h, "run.log") {
        if f.size > offset {
            let bytes = drive.download_from(&f.id, offset).await?;
            let (text, used) = decode_utf8_prefix(&bytes);
            if used > 0 {
                compute::append_log(app, st, &run.id, &text);
                offset += used as u64;
                run = patch_handle(app, st, &run.id, json!({ "logOffset": offset }), RunPatch::default())?;
            }
        }
    }

    // exit.json → terminal
    if let Some(f) = pick(&files, &run.handle, "exit.json").filter(|f| f.size > 0) {
        let raw = drive.download_from(&f.id, 0).await?;
        let Ok(ex) = serde_json::from_slice::<Value>(&raw) else {
            return Ok(false); // partially synced; try again next poll
        };
        let log_bytes = ex.get("log_bytes").and_then(|v| v.as_u64()).unwrap_or(0);
        let waits = h_u64(&run.handle, "exitWaits");
        if log_bytes > offset && waits < MAX_EXIT_WAITS {
            patch_handle(app, st, &run.id, json!({ "exitWaits": waits + 1 }), RunPatch::default())?;
            return Ok(false);
        }
        let code = ex.get("exit_code").and_then(|c| c.as_i64());
        let cancelled = ex.get("cancelled").and_then(|c| c.as_bool()).unwrap_or(false);
        let (status, note) = if cancelled {
            ("cancelled", "Cancelled on Colab".to_string())
        } else if code == Some(0) {
            ("succeeded", "Finished on Colab".to_string())
        } else {
            ("failed", format!("Exited with code {}", code.map(|c| c.to_string()).unwrap_or_else(|| "unknown".into())))
        };
        let ended = ex.get("ended_at").and_then(|t| t.as_f64()).map(|t| (t * 1000.0) as i64);
        compute::update_run(app, st, &run.id, RunPatch {
            status: Some(status.into()),
            exit_code: code,
            note: Some(note),
            ended_at: ended,
            ..Default::default()
        })?;
        return Ok(true);
    }

    // never started: remind, and eventually give up so the poller does not run forever
    if !started(&run) {
        let age = db::now_ms() - run.created_at;
        if age > WAIT_EXPIRE_MS {
            // If the notebook is ever run later, the runner refuses to start.
            let _ = drive.upload_multipart("cancel.request", &folder, "text/plain", Vec::new()).await;
            compute::append_log(app, st, &run.id, "[labmoss] the run was never started in Colab; giving up
");
            compute::update_run(app, st, &run.id, RunPatch {
                status: Some("lost".into()),
                note: Some("Never started in Colab (nobody pressed Run all within 3 days)".into()),
                ..Default::default()
            })?;
            return Ok(true);
        }
        if age > WAIT_SLOW_MS && !run.handle.get("cancelRequested").and_then(|v| v.as_bool()).unwrap_or(false) {
            set_note(app, st, &run, STILL_WAITING_NOTE);
        }
        return Ok(false);
    }

    // heartbeat watchdog (never terminal on a timer)
    if run.status == "running" {
        if let Some(f) = pick(&files, &run.handle, "heartbeat").filter(|f| f.size > 0) {
            let hb = drive
                .download_from(&f.id, 0)
                .await
                .ok()
                .and_then(|b| String::from_utf8_lossy(&b).trim().parse::<f64>().ok());
            if let Some(hb) = hb {
                let age = db::now_ms() as f64 / 1000.0 - hb;
                if age > HEARTBEAT_STALE_SECS {
                    let mins = (age / 60.0).floor() as i64;
                    set_note(app, st, &run, &format!(
                        "No heartbeat from Colab for {mins} min — the runtime may have disconnected"
                    ));
                } else if run.note.as_deref().is_some_and(|n| n.starts_with("No heartbeat")) {
                    set_note(app, st, &run, phase_note(&run));
                }
            }
        }
    }
    Ok(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_run(gpu: bool) -> Run {
        Run {
            id: "run_abc123".into(),
            project_id: "prj_x".into(),
            chat_id: None,
            backend: "colab".into(),
            command: "python train.py --name 'it''s' \"q\"".into(),
            status: "submitting".into(),
            exit_code: None,
            external_url: None,
            handle: json!({}),
            metrics: Default::default(),
            note: None,
            gpu,
            created_at: 0,
            started_at: None,
            ended_at: None,
            facts: None,
        }
    }

    #[test]
    fn notebook_shape() {
        let nb = build_notebook(&sample_run(true));
        assert_eq!(nb["nbformat"], 4);
        assert_eq!(nb["metadata"]["accelerator"], "GPU");
        assert_eq!(nb["metadata"]["colab"]["gpuType"], "T4");
        assert_eq!(nb["cells"].as_array().unwrap().len(), 5);
        let main: String = nb["cells"][3]["source"].as_array().unwrap().iter().map(|l| l.as_str().unwrap()).collect();
        assert!(main.contains(r#"lf_run('/content/snapshot.zip', OUT, "python train.py --name 'it''s' \"q\"", "run_abc123", '/content/lf_work')"#));
        let cpu = build_notebook(&sample_run(false));
        assert!(cpu["metadata"].get("accelerator").is_none());
    }

    #[test]
    fn notebook_paths_match_upload() {
        let nb = build_notebook(&sample_run(true));
        let text = serde_json::to_string(&nb).unwrap();
        let back: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(back, nb);
        let cell = |i: usize| -> String {
            nb["cells"][i]["source"].as_array().unwrap().iter().map(|l| l.as_str().unwrap()).collect()
        };
        // Same folder the launcher uploads into: MyDrive/<ROOT_FOLDER>/<run id>.
        assert!(cell(2).contains(&format!("'/content/drive/MyDrive/{ROOT_FOLDER}/' + \"run_abc123\"")));
        assert!(cell(3).contains("cancel.request')):
    print("));
    }

    #[test]
    fn utf8_prefix() {
        let s = "héllo".as_bytes();
        assert_eq!(decode_utf8_prefix(&s[..2]), ("h".to_string(), 1));
        assert_eq!(decode_utf8_prefix(s), ("héllo".to_string(), s.len()));
    }
}
