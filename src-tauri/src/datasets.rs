//! Datasets from the Hugging Face Hub, Kaggle and the web: find, inspect, download.
//!
//! Downloads go to one folder shared by all projects (setting "datasets.dir", by default
//! `<home>\Labmoss\datasets`), never into a project, so code snapshots stay small and a
//! dataset is fetched once. A finished folder carries `.labforge.json`; without it the
//! download is incomplete and continues where it stopped.
//!
//! Private and gated data uses the accounts saved in Settings. A Kaggle run gets Kaggle data
//! attached directly; private Hub data is uploaded once as a private Kaggle dataset, so the
//! Hugging Face token never leaves this PC.
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{anyhow, bail, Context, Result};
use futures_util::StreamExt;
use rusqlite::params;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, State};
use tokio::io::AsyncWriteExt;

use crate::commands::CmdResult;
use crate::compute::{self, local::free_disk};
use crate::state::{AppState, SharedState};
use crate::{db, hf, kaggle_auth, proc};

/// Bigger downloads need `allow_large`, which asks the user first.
pub const LARGE: u64 = 5 * 1024 * 1024 * 1024;
/// Disk space left free after a download.
const DISK_RESERVE: u64 = 2 * 1024 * 1024 * 1024;
const MARKER: &str = ".labforge.json";
const KAGGLE_TIMEOUT: Duration = Duration::from_secs(6 * 3600);
const NO_ANSWER: &str = "Kaggle did not answer in time";
const STALL: Duration = Duration::from_secs(60);
/// How long a URL download waits for the server's first answer (connect and headers).
const PROBE_TIMEOUT: Duration = Duration::from_secs(30);
const ATTEMPTS: u32 = 5;

// ---------- references ----------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Source {
    Hf,
    Kaggle,
    Competition,
    Url,
}

/// A dataset as the user or the agent names it. `key()` is its one spelling.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DatasetRef {
    pub source: Source,
    pub id: String,
}

impl DatasetRef {
    pub fn parse(raw: &str) -> Result<Self> {
        let s = raw.trim().trim_matches(['"', '\'']).trim_end_matches('/');
        let low = s.to_ascii_lowercase();
        let make = |source: Source, id: &str| -> Result<Self> {
            let id = id.trim().trim_matches('/').to_string();
            let seg = |p: &str| !p.is_empty() && p != "." && p != ".." && p.chars().all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c));
            let parts: Vec<&str> = id.split('/').collect();
            let ok = parts.iter().all(|p| seg(p))
                && match source {
                    Source::Hf => parts.len() <= 2,
                    Source::Kaggle => parts.len() == 2,
                    Source::Competition => parts.len() == 1,
                    Source::Url => true,
                };
            if !ok {
                bail!("\"{raw}\" is not a dataset name. Use hf:owner/name, kaggle:owner/name, competition:name or an https link to a file.");
            }
            Ok(Self { source, id })
        };
        let after = |p: &str| low.starts_with(p).then(|| &s[p.len()..]);
        let first = |t: &str, n: usize| t.split(['?', '#']).next().unwrap_or("").split('/').take(n).collect::<Vec<_>>().join("/");
        if let Some(id) = after("hf:") {
            return make(Source::Hf, id.trim_start_matches("//").trim_start_matches("datasets/"));
        }
        if let Some(id) = after("kaggle:") {
            return make(Source::Kaggle, id);
        }
        if let Some(id) = after("competition:") {
            return make(Source::Competition, id);
        }
        if low.starts_with("http://") || low.starts_with("https://") {
            let rest = s.split_once("://").map(|(_, r)| r).unwrap_or("");
            let rest = rest.strip_prefix("www.").unwrap_or(rest);
            if let Some(t) = rest.strip_prefix("huggingface.co/datasets/").filter(|t| !t.contains("/resolve/")) {
                let one = first(t, 2);
                // Datasets without an owner ("imdb") are followed by a page name such as /viewer or /tree.
                let one = match one.split_once('/') {
                    Some((a, "viewer" | "tree" | "blob" | "discussions")) => a.to_string(),
                    _ => one,
                };
                return make(Source::Hf, &one);
            }
            if let Some(t) = rest.strip_prefix("kaggle.com/datasets/") {
                return make(Source::Kaggle, &first(t, 2));
            }
            if let Some(t) = rest.strip_prefix("kaggle.com/competitions/").or_else(|| rest.strip_prefix("kaggle.com/c/")) {
                return make(Source::Competition, &first(t, 1));
            }
            let u = url::Url::parse(s).with_context(|| format!("\"{s}\" is not a valid link"))?;
            if !u.username().is_empty() || u.password().is_some() {
                bail!("links with a user name or password in them are not accepted");
            }
            // The parsed form: it has no spaces or line breaks, and it is stored and shown to the model.
            let id = u.to_string();
            if id.len() > 1000 {
                bail!("the link is too long");
            }
            return Ok(Self { source: Source::Url, id });
        }
        make(Source::Hf, s)
    }

    pub fn key(&self) -> String {
        match self.source {
            Source::Hf => format!("hf:{}", self.id),
            Source::Kaggle => format!("kaggle:{}", self.id),
            Source::Competition => format!("competition:{}", self.id),
            Source::Url => self.id.clone(),
        }
    }

    /// The page a person opens to look at it or accept its terms.
    pub fn page(&self) -> String {
        match self.source {
            Source::Hf => format!("https://huggingface.co/datasets/{}", self.id),
            Source::Kaggle => format!("https://www.kaggle.com/datasets/{}", self.id),
            Source::Competition => format!("https://www.kaggle.com/competitions/{}", self.id),
            Source::Url => self.id.clone(),
        }
    }

    fn folder(&self, root: &Path) -> PathBuf {
        let name = self.id.replace('/', "__");
        match self.source {
            Source::Hf => root.join("hf").join(name),
            Source::Kaggle => root.join("kaggle").join(name),
            Source::Competition => root.join("kaggle-competitions").join(name),
            Source::Url => {
                let hash = Sha256::digest(self.id.as_bytes());
                let host = url::Url::parse(&self.id).ok().and_then(|u| u.host_str().map(str::to_string)).unwrap_or_default();
                root.join("web").join(format!("{host}-{}", hash.iter().take(5).map(|b| format!("{b:02x}")).collect::<String>()))
            }
        }
    }
}

/// Where datasets are kept.
pub fn root(st: &AppState) -> PathBuf {
    db::get_setting::<String>(st, "datasets.dir")
        .map(|s| s.trim().to_string())
        .filter(|s| Path::new(s).is_absolute())
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            std::env::var_os("USERPROFILE").map(PathBuf::from).unwrap_or_else(|| st.data_dir.clone()).join("Labmoss").join("datasets")
        })
}

// ---------- records ----------

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct SavedDataset {
    pub project_id: String,
    pub key: String,
    pub source: String,
    pub path: Option<String>,
    pub bytes: i64,
    pub files: i64,
    pub license: Option<String>,
    pub url: String,
    pub chat_id: Option<String>,
    pub created_at: i64,
    /// The folder still exists and is complete.
    pub present: bool,
    /// Runs of the project that used it.
    pub runs: Vec<String>,
}

fn source_name(s: Source) -> &'static str {
    match s {
        Source::Hf => "hf",
        Source::Kaggle => "kaggle",
        Source::Competition => "competition",
        Source::Url => "web",
    }
}

fn record(st: &AppState, project_id: &str, chat_id: Option<&str>, r: &DatasetRef, m: Option<(&Path, &Marker)>) -> Result<()> {
    let db = st.db.lock().unwrap();
    db.execute(
        "INSERT INTO datasets(project_id,key,source,path,bytes,files,license,chat_id,created_at) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9)
         ON CONFLICT(project_id,key) DO UPDATE SET path=COALESCE(excluded.path,path), bytes=MAX(bytes,excluded.bytes),
         files=MAX(files,excluded.files), license=COALESCE(excluded.license,license)",
        params![
            project_id,
            r.key(),
            source_name(r.source),
            m.map(|(p, _)| p.display().to_string()),
            m.map(|(_, m)| m.bytes as i64).unwrap_or(0),
            m.map(|(_, m)| m.files as i64).unwrap_or(0),
            m.and_then(|(_, m)| m.license.clone()),
            chat_id,
            db::now_ms()
        ],
    )?;
    Ok(())
}

pub fn list(st: &SharedState, project_id: &str) -> Result<Vec<SavedDataset>> {
    let mut v = {
        let db = st.db.lock().unwrap();
        let mut stmt = db.prepare(
            "SELECT project_id,key,source,path,bytes,files,license,chat_id,created_at FROM datasets WHERE project_id=?1 ORDER BY created_at DESC",
        )?;
        let rows = stmt.query_map([project_id], |r| {
            Ok(SavedDataset {
                project_id: r.get(0)?,
                key: r.get(1)?,
                source: r.get(2)?,
                path: r.get(3)?,
                bytes: r.get::<_, Option<i64>>(4)?.unwrap_or(0),
                files: r.get::<_, Option<i64>>(5)?.unwrap_or(0),
                license: r.get(6)?,
                chat_id: r.get(7)?,
                created_at: r.get::<_, Option<i64>>(8)?.unwrap_or(0),
                ..Default::default()
            })
        })?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };
    let runs = compute::list_runs(st, Some(project_id)).unwrap_or_default();
    for d in v.iter_mut() {
        d.present = d.path.as_deref().is_some_and(|p| Path::new(p).join(MARKER).is_file());
        d.url = DatasetRef::parse(&d.key).map(|r| r.page()).unwrap_or_default();
        d.runs = runs.iter().filter(|r| run_datasets(r).contains(&d.key)).map(|r| r.id.clone()).collect();
    }
    Ok(v)
}

/// Dataset keys a run was launched with.
pub fn run_datasets(r: &compute::Run) -> Vec<String> {
    r.handle
        .get("datasets")
        .and_then(|v| v.as_array())
        .map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect())
        .unwrap_or_default()
}

/// The project's datasets for the system prompt.
pub fn prompt_block(st: &SharedState, project_id: &str) -> String {
    let Ok(list) = list(st, project_id) else { return String::new() };
    if list.is_empty() {
        return String::new();
    }
    let mut s = String::from("\n## Datasets of this project\n");
    for d in list.iter().take(12) {
        match d.path.as_deref().filter(|_| d.present) {
            Some(p) => s.push_str(&format!("- {} ({}) on this PC at {p}\n", d.key, human(d.bytes as u64))),
            None => s.push_str(&format!("- {} (not downloaded here)\n", d.key)),
        }
    }
    s
}

// ---------- the finished-download marker ----------

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default)]
struct Marker {
    key: String,
    revision: String,
    files: u64,
    bytes: u64,
    license: Option<String>,
    /// The file patterns of a partial download, empty for the whole dataset.
    include: Vec<String>,
    at: i64,
}

fn read_marker(dir: &Path) -> Option<Marker> {
    serde_json::from_str(&std::fs::read_to_string(dir.join(MARKER)).ok()?).ok()
}

// ---------- tools ----------

/// find_dataset: the Hub and Kaggle side by side.
pub async fn find(st: &SharedState, query: &str, source: Option<&str>, limit: usize) -> Result<String> {
    let query = query.trim();
    if query.is_empty() {
        bail!("query is empty");
    }
    let limit = limit.clamp(1, 20);
    let (want_hf, want_kaggle) = match source.map(|s| s.trim().to_ascii_lowercase()).as_deref() {
        Some("hf" | "huggingface" | "hub") => (true, false),
        Some("kaggle") => (false, true),
        _ => (true, true),
    };
    let hub = async {
        if !want_hf {
            return None;
        }
        Some(hf::search(st, "datasets", query, None, limit).await)
    };
    let kaggle = async {
        if !want_kaggle {
            return None;
        }
        Some(kaggle_search(st, query, limit).await)
    };
    let (hub, kaggle) = tokio::join!(hub, kaggle);
    let mut out = String::new();
    for (title, r) in [("Hugging Face (use as hf:<id>)", hub), ("Kaggle (use as kaggle:<id>)", kaggle)] {
        let Some(r) = r else { continue };
        out.push_str(&format!("{title}:\n{}\n\n", match r {
            Ok(t) => t.trim_end().to_string(),
            Err(e) => format!("could not search: {e:#}"),
        }));
    }
    out.push_str("Check a candidate with inspect_dataset before using it (columns, size, licence).");
    Ok(out)
}

async fn kaggle_search(st: &SharedState, query: &str, limit: usize) -> Result<String> {
    let out = kaggle_ask(st, &["datasets", "list", "-s", query, "--csv"]).await?;
    let rows = parse_csv(&out);
    let Some(head) = rows.first() else { return Ok("No results.".into()) };
    let col = |names: &[&str]| head.iter().position(|h| names.contains(&h.trim().to_ascii_lowercase().as_str()));
    let Some(r) = col(&["ref"]) else { return Ok("No results.".into()) };
    let (title, size, dl, lic) = (
        col(&["title"]),
        col(&["totalbytes", "size", "total_bytes"]),
        col(&["downloadcount", "download_count"]),
        col(&["licensename", "license_name"]),
    );
    let mut s = String::new();
    for row in rows.iter().skip(1).take(limit) {
        let get = |i: Option<usize>| i.and_then(|i| row.get(i)).map(|v| v.trim()).filter(|v| !v.is_empty());
        let Some(id) = get(Some(r)) else { continue };
        s.push_str(&format!("- {id}"));
        if let Some(t) = get(title) {
            s.push_str(&format!(" · {t}"));
        }
        if let Some(b) = get(size) {
            s.push_str(&format!(" · {}", b.parse::<u64>().map(human).unwrap_or_else(|_| b.to_string())));
        }
        if let Some(d) = get(dl) {
            s.push_str(&format!(" · {d} downloads"));
        }
        if let Some(l) = get(lic) {
            s.push_str(&format!(" · {l}"));
        }
        s.push('\n');
    }
    Ok(if s.is_empty() { "No results.".into() } else { s })
}

/// inspect_dataset: size, files, licence, access, columns and a few rows, without downloading.
pub async fn inspect(st: &SharedState, r: &DatasetRef, config: Option<&str>, split: Option<&str>) -> Result<String> {
    let mut out = format!("{}\n{}\n", r.key(), r.page());
    match r.source {
        Source::Hf => {
            let info = hf_info(st, &r.id).await?;
            out.push_str(&format!(
                "Access: {}{}\nLicence: {}\n",
                if info.private { "private" } else { "public" },
                if info.gated { ", gated (terms accepted for this account)" } else { "" },
                info.license.as_deref().unwrap_or("not stated")
            ));
            match hf_files(st, &r.id, &info.sha).await {
                Ok(files) => out.push_str(&file_list(&files.iter().map(|f| (f.path.clone(), f.size)).collect::<Vec<_>>(), 15)),
                Err(e) => out.push_str(&format!("Files: {e:#}\n")),
            }
            match hf::dataset_info(st, &r.id, config, split).await {
                Ok(t) => out.push_str(&format!("\n{t}")),
                Err(e) => out.push_str(&format!(
                    "\nNo column preview ({e:#}). Download it with get_dataset, or stream a few rows with the datasets library.\n"
                )),
            }
        }
        Source::Kaggle | Source::Competition => {
            let (files, all) = kaggle_files(st, r).await?;
            out.push_str(&file_list(&files, 25));
            if !all {
                out.push_str("That is only the first part of the list: the dataset has more files and is larger than this.\n");
            }
            if r.source == Source::Kaggle {
                if let Some(m) = kaggle_metadata(st, &r.id).await {
                    out.push_str(&m);
                }
            }
            out.push_str("\nKaggle shows no columns here: download it with get_dataset, or attach it to a Kaggle run (launch_run datasets).\n");
        }
        Source::Url => out.push_str("A direct link: get_dataset downloads it and shows the first lines.\n"),
    }
    Ok(out)
}

/// What `get` needs from the caller besides the dataset.
pub struct GetOptions<'a> {
    pub project_id: &'a str,
    pub chat_id: Option<&'a str>,
    /// File patterns such as `data/train-*.parquet`; empty = everything.
    pub include: Vec<String>,
    pub allow_large: bool,
    pub allow_local_hosts: bool,
}

/// get_dataset: download (or reuse) a dataset. Returns its folder and the text for the agent.
pub async fn get(st: &SharedState, r: &DatasetRef, o: &GetOptions<'_>, progress: &(dyn Fn(String) + Send + Sync)) -> Result<(PathBuf, String)> {
    let dir = r.folder(&root(st));
    // One download per folder at a time, also across chats.
    let _lock = folder_lock(&dir).lock_owned().await;
    if let Some(m) = read_marker(&dir).filter(|m| m.include.is_empty() || m.include == o.include) {
        record(st, o.project_id, o.chat_id, r, Some((&dir, &m)))?;
        let text = describe(&dir, r, &m, true);
        return Ok((dir, text));
    }
    std::fs::create_dir_all(&dir).with_context(|| format!("could not create {}", dir.display()))?;
    let mut m = match r.source {
        Source::Hf => hf_get(st, r, &dir, o, progress).await?,
        Source::Kaggle | Source::Competition => kaggle_get(st, r, &dir, o, progress).await?,
        Source::Url => url_get(r, &dir, o, progress).await?,
    };
    m.key = r.key();
    m.at = db::now_ms();
    std::fs::write(dir.join(MARKER), serde_json::to_string_pretty(&m)?).context("could not finish the download")?;
    record(st, o.project_id, o.chat_id, r, Some((&dir, &m)))?;
    let text = describe(&dir, r, &m, false);
    Ok((dir, text))
}

static LOCKS: std::sync::LazyLock<std::sync::Mutex<std::collections::HashMap<PathBuf, Arc<tokio::sync::Mutex<()>>>>> =
    std::sync::LazyLock::new(Default::default);

fn folder_lock(dir: &Path) -> Arc<tokio::sync::Mutex<()>> {
    LOCKS.lock().unwrap().entry(dir.to_path_buf()).or_default().clone()
}

fn check_size(total: u64, dir: &Path, allow_large: bool) -> Result<()> {
    if total > LARGE && !allow_large {
        bail!(
            "this download is {} (more than {}). Take part of it with include (file patterns), or call get_dataset again with allow_large: true, which asks the user first.",
            human(total),
            human(LARGE)
        );
    }
    if let Some(free) = free_disk(dir) {
        if total.saturating_add(DISK_RESERVE) > free {
            bail!(
                "not enough disk space: {} needed, {} free on the disk of {}. Free some space, or choose another datasets folder in Settings.",
                human(total),
                human(free),
                dir.display()
            );
        }
    }
    Ok(())
}

fn describe(dir: &Path, r: &DatasetRef, m: &Marker, reused: bool) -> String {
    let files = local_files(dir);
    let mut s = format!(
        "{} {} ({} files, {}).\nFolder on this PC: {}\n",
        if reused { "Already downloaded:" } else { "Downloaded" },
        r.key(),
        m.files,
        human(m.bytes),
        dir.display()
    );
    if !m.include.is_empty() {
        s.push_str(&format!("Only the files matching: {}\n", m.include.join(", ")));
    }
    s.push_str(&file_list(&files, 25));
    if let Some((name, head)) = files.iter().find_map(|(n, _)| text_head(&dir.join(n)).map(|h| (n.clone(), h))) {
        s.push_str(&format!("\nFirst lines of {name}:\n{head}\n"));
    }
    s.push_str("\nUse the full folder path in local scripts. Do not copy the data into the project.");
    s
}

fn local_files(dir: &Path) -> Vec<(String, u64)> {
    let mut v: Vec<(String, u64)> = walkdir::WalkDir::new(dir)
        .into_iter()
        .filter_map(|e| e.ok())
        .filter(|e| e.file_type().is_file())
        .filter_map(|e| {
            let rel = e.path().strip_prefix(dir).ok()?.to_string_lossy().replace('\\', "/");
            (rel != MARKER).then(|| (rel, e.metadata().map(|m| m.len()).unwrap_or(0)))
        })
        .collect();
    v.sort();
    v
}

fn file_list(files: &[(String, u64)], max: usize) -> String {
    let total: u64 = files.iter().map(|f| f.1).sum();
    let mut s = format!("Files: {} ({})\n", files.len(), human(total));
    for (n, b) in files.iter().take(max) {
        s.push_str(&format!("- {n} ({})\n", human(*b)));
    }
    if files.len() > max {
        s.push_str(&format!("- … and {} more\n", files.len() - max));
    }
    s
}

/// The first lines of a text table, so the agent sees the real columns.
fn text_head(p: &Path) -> Option<String> {
    use std::io::Read;
    let ext = p.extension()?.to_string_lossy().to_ascii_lowercase();
    if !matches!(ext.as_str(), "csv" | "tsv" | "jsonl" | "json" | "txt") {
        return None;
    }
    let mut buf = Vec::new();
    std::fs::File::open(p).ok()?.take(8192).read_to_end(&mut buf).ok()?;
    let text = String::from_utf8_lossy(&buf);
    let lines: Vec<String> = text.lines().take(4).map(|l| l.chars().take(400).collect()).collect();
    (!lines.is_empty()).then(|| lines.join("\n"))
}

pub fn human(b: u64) -> String {
    match b {
        b if b < 1024 => format!("{b} B"),
        b if b < 1_048_576 => format!("{:.0} KB", b as f64 / 1024.0),
        b if b < 1_073_741_824 => format!("{:.1} MB", b as f64 / 1_048_576.0),
        b => format!("{:.2} GB", b as f64 / 1_073_741_824.0),
    }
}

// ---------- Hugging Face ----------

struct HfInfo {
    sha: String,
    private: bool,
    gated: bool,
    license: Option<String>,
}

struct HfFile {
    path: String,
    size: u64,
    sha256: Option<String>,
}

/// Why the Hub refused, and what to do about it.
fn hf_denied(code: u16, id: &str, signed_in: bool) -> Option<String> {
    let page = format!("https://huggingface.co/datasets/{id}");
    match (code, signed_in) {
        (401 | 403, true) => Some(format!(
            "the connected Hugging Face account may not read {id}. If it is gated, the user has to accept its terms at {page}; if it is private, the account or the token needs read access to it."
        )),
        (401 | 403, false) => Some(format!(
            "{id} is private, gated or does not exist, and no Hugging Face account is connected. The user can add a token with read access in Settings → Hugging Face (and accept the terms at {page} if it is gated)."
        )),
        (404, true) => Some(format!("there is no dataset {id} on the Hub that the connected account can see. Check the name with find_dataset.")),
        (404, false) => Some(format!("there is no public dataset {id} on the Hub. Check the name with find_dataset, or connect a Hugging Face account in Settings if it is private.")),
        _ => None,
    }
}

async fn hub_get(st: &SharedState, id: &str, url: &str) -> Result<reqwest::Response> {
    let token = hf::token();
    let mut req = st.http.get(url).timeout(Duration::from_secs(60));
    if let Some(t) = &token {
        req = req.bearer_auth(t);
    }
    let res = req.send().await.context("could not reach huggingface.co")?;
    let code = res.status();
    if code.is_success() {
        return Ok(res);
    }
    match hf_denied(code.as_u16(), id, token.is_some()) {
        Some(m) => bail!(m),
        None => bail!("huggingface.co answered {code}"),
    }
}

async fn hf_info(st: &SharedState, id: &str) -> Result<HfInfo> {
    let v: Value = hub_get(st, id, &format!("https://huggingface.co/api/datasets/{id}")).await?.json().await?;
    let license = match &v["cardData"]["license"] {
        Value::String(s) => Some(s.clone()),
        Value::Array(a) => Some(a.iter().filter_map(|x| x.as_str()).collect::<Vec<_>>().join(", ")).filter(|s| !s.is_empty()),
        _ => None,
    };
    Ok(HfInfo {
        sha: v["sha"].as_str().unwrap_or("main").to_string(),
        private: v["private"].as_bool().unwrap_or(false),
        gated: v["gated"].as_bool().unwrap_or(false) || v["gated"].is_string(),
        license,
    })
}

async fn hf_files(st: &SharedState, id: &str, sha: &str) -> Result<Vec<HfFile>> {
    let mut url = format!("https://huggingface.co/api/datasets/{id}/tree/{sha}?recursive=true");
    let mut out = Vec::new();
    for _ in 0..200 {
        let res = hub_get(st, id, &url).await?;
        let next = res
            .headers()
            .get(reqwest::header::LINK)
            .and_then(|l| l.to_str().ok())
            .and_then(|l| l.split(',').find(|p| p.contains("rel=\"next\"")))
            .and_then(|p| Some(p.split_once('<')?.1.split_once('>')?.0.to_string()))
            // The token goes with the next request, so it must stay on the Hub.
            .filter(|u| u.starts_with("https://huggingface.co/"));
        let v: Value = res.json().await?;
        for f in v.as_array().into_iter().flatten().filter(|f| f["type"] == "file") {
            let Some(path) = f["path"].as_str() else { continue };
            out.push(HfFile {
                path: path.to_string(),
                size: f["lfs"]["size"].as_u64().or(f["size"].as_u64()).unwrap_or(0),
                sha256: f["lfs"]["oid"].as_str().map(str::to_string),
            });
        }
        match next {
            Some(u) => url = u,
            None => break,
        }
    }
    Ok(out)
}

/// `*` matches any characters (also `/`), everything else is literal.
fn matches(pattern: &str, path: &str) -> bool {
    let p = regex::escape(pattern.trim().trim_start_matches("./")).replace(r"\*", ".*").replace(r"\?", ".");
    regex::Regex::new(&format!("(?i)^{p}$")).is_ok_and(|r| r.is_match(path))
}

fn safe_join(dir: &Path, rel: &str) -> Result<PathBuf> {
    let p = Path::new(rel);
    let ok = !rel.is_empty() && !rel.contains(':') && p.components().all(|c| matches!(c, Component::Normal(_)));
    if !ok {
        bail!("unsafe file name in the dataset: {rel:?}");
    }
    Ok(dir.join(p))
}

async fn hf_get(st: &SharedState, r: &DatasetRef, dir: &Path, o: &GetOptions<'_>, progress: &(dyn Fn(String) + Send + Sync)) -> Result<Marker> {
    let info = hf_info(st, &r.id).await?;
    let mut files = hf_files(st, &r.id, &info.sha).await?;
    files.retain(|f| !f.path.ends_with(".gitattributes"));
    if !o.include.is_empty() {
        let all = files.len();
        files.retain(|f| o.include.iter().any(|p| matches(p, &f.path)));
        if files.is_empty() {
            bail!("none of the {all} files match {}. See the file names with inspect_dataset.", o.include.join(", "));
        }
    }
    let total: u64 = files.iter().map(|f| f.size).sum();
    check_size(total, dir, o.allow_large)?;
    let token = hf::token();
    let done = Arc::new(AtomicU64::new(0));
    let meter = Meter::new(&r.id, "Hugging Face", total);
    let count = files.len() as u64;
    let client = st.http.clone();
    let mut jobs = Vec::new();
    for f in files {
        let dest = safe_join(dir, &f.path)?;
        let path: Vec<String> = f.path.split('/').map(|s| url::form_urlencoded::byte_serialize(s.as_bytes()).collect::<String>().replace('+', "%20")).collect();
        let url = format!("https://huggingface.co/datasets/{}/resolve/{}/{}", r.id, info.sha, path.join("/"));
        let (client, token, done) = (client.clone(), token.clone(), done.clone());
        jobs.push(async move {
            fetch(&client, &url, token.as_deref(), &dest, Some(f.size), f.sha256.as_deref(), &done).await.with_context(|| format!("could not download {}", f.path))
        });
    }
    let mut running = futures_util::stream::iter(jobs).buffer_unordered(4);
    let mut tick = tokio::time::interval(Duration::from_millis(800));
    loop {
        tokio::select! {
            r = running.next() => match r {
                Some(r) => r?,
                None => break,
            },
            _ = tick.tick() => progress(meter.line(done.load(Ordering::Relaxed))),
        }
    }
    meter.transfer.finish();
    Ok(Marker { revision: info.sha, files: count, bytes: total, license: info.license, include: o.include.clone(), ..Default::default() })
}

// ---------- downloading ----------

/// "Downloading 1.2 GB of 4.0 GB (30%), 12.4 MB/s, about 4 min left".
struct Meter {
    total: u64,
    started: Instant,
    /// Bytes already there when the download (re)started.
    base: AtomicU64,
    /// The same numbers for the panel.
    transfer: crate::transfers::Transfer,
}

impl Meter {
    fn new(what: &str, place: &str, total: u64) -> Self {
        let transfer = crate::transfers::Transfer::start("download", what, place, None, Some(total));
        Self { total, started: Instant::now(), base: AtomicU64::new(u64::MAX), transfer }
    }

    fn line(&self, done: u64) -> String {
        self.transfer.at(done);
        let _ = self.base.compare_exchange(u64::MAX, done, Ordering::Relaxed, Ordering::Relaxed);
        let secs = self.started.elapsed().as_secs_f64().max(0.1);
        let speed = done.saturating_sub(self.base.load(Ordering::Relaxed)) as f64 / secs;
        let mut s = format!("Downloading {}", human(done));
        if self.total > 0 {
            s.push_str(&format!(" of {} ({}%)", human(self.total), (done * 100 / self.total).min(100)));
        }
        if secs > 2.0 && speed > 1024.0 {
            s.push_str(&format!(", {}/s", human(speed as u64)));
            if self.total > done {
                let left = (self.total - done) as f64 / speed;
                s.push_str(&if left < 90.0 { format!(", about {left:.0} s left") } else { format!(", about {:.0} min left", left / 60.0) });
            }
        }
        s
    }
}

/// Download one file to `dest`, continuing a `.part` file, with retries. Checks the size and,
/// when known, the SHA-256. A file that is already complete is kept.
async fn fetch(
    client: &reqwest::Client,
    url: &str,
    bearer: Option<&str>,
    dest: &Path,
    size: Option<u64>,
    sha256: Option<&str>,
    done: &AtomicU64,
) -> Result<()> {
    if let (Ok(m), Some(s)) = (std::fs::metadata(dest), size) {
        // The same length is not the same file: check it when the checksum is known.
        let same = match sha256 {
            Some(want) if m.len() == s => {
                let p = dest.to_path_buf();
                tokio::task::spawn_blocking(move || file_sha256(&p)).await??.eq_ignore_ascii_case(want)
            }
            _ => m.len() == s,
        };
        if same {
            done.fetch_add(s, Ordering::Relaxed);
            return Ok(());
        }
    }
    if let Some(p) = dest.parent() {
        std::fs::create_dir_all(p)?;
    }
    if size == Some(0) {
        std::fs::write(dest, b"").with_context(|| format!("could not write {}", dest.display()))?;
        return Ok(());
    }
    let mut name = dest.file_name().unwrap_or_default().to_os_string();
    name.push(".part");
    let part = dest.with_file_name(name);
    let mut counted = 0u64;
    let mut attempt = 0;
    loop {
        attempt += 1;
        let before = std::fs::metadata(&part).map(|m| m.len()).unwrap_or(0);
        match fetch_once(client, url, bearer, &part, size, done, &mut counted).await {
            Ok(()) => break,
            Err(e) => {
                let after = std::fs::metadata(&part).map(|m| m.len()).unwrap_or(0);
                if e.downcast_ref::<Refused>().is_some() || (attempt >= ATTEMPTS && after <= before) {
                    return Err(e);
                }
                // Progress was made: the connection dropped, the server is fine.
                if after > before {
                    attempt = 1;
                }
                tokio::time::sleep(Duration::from_secs(2u64.pow(attempt.min(4)))).await;
            }
        }
    }
    if let Some(want) = sha256 {
        let p = part.clone();
        let got = tokio::task::spawn_blocking(move || file_sha256(&p)).await??;
        if !got.eq_ignore_ascii_case(want) {
            let _ = std::fs::remove_file(&part);
            bail!("the downloaded file is damaged (checksum mismatch); run get_dataset again to download it fresh");
        }
    }
    tokio::fs::rename(&part, dest).await.with_context(|| format!("could not write {}", dest.display()))?;
    Ok(())
}

/// The server said no: trying again will not help.
#[derive(Debug)]
struct Refused(String);
impl std::fmt::Display for Refused {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}
impl std::error::Error for Refused {}

async fn fetch_once(
    client: &reqwest::Client,
    url: &str,
    bearer: Option<&str>,
    part: &Path,
    size: Option<u64>,
    done: &AtomicU64,
    counted: &mut u64,
) -> Result<()> {
    let mut have = std::fs::metadata(part).map(|m| m.len()).unwrap_or(0);
    if size.is_some_and(|s| have > s) {
        have = 0; // not this file
    }
    let mut res = None;
    if size.is_none() || Some(have) != size {
        let mut req = client.get(url);
        if let Some(t) = bearer {
            req = req.bearer_auth(t);
        }
        if have > 0 {
            req = req.header(reqwest::header::RANGE, format!("bytes={have}-"));
        }
        let r = tokio::time::timeout(STALL, req.send()).await.map_err(|_| anyhow!("the server did not answer"))??;
        let code = r.status();
        if code.as_u16() == 416 {
            let _ = std::fs::remove_file(part);
            bail!("the partial download no longer matches the file");
        }
        if matches!(code.as_u16(), 400..=428 | 430..=499) {
            return Err(Refused(format!("the server answered {code}")).into());
        }
        if !code.is_success() {
            bail!("the server answered {code}");
        }
        if code.as_u16() != 206 {
            have = 0; // the server sends the whole file again
        }
        res = Some(r);
    }
    // `done` counts this file once, whatever was kept or sent again.
    if have >= *counted {
        done.fetch_add(have - *counted, Ordering::Relaxed);
    } else {
        done.fetch_sub(*counted - have, Ordering::Relaxed);
    }
    *counted = have;
    let Some(res) = res else { return Ok(()) };
    let mut f = tokio::fs::OpenOptions::new().create(true).write(true).append(have > 0).truncate(have == 0).open(part).await?;
    let mut body = res.bytes_stream();
    let result = loop {
        match tokio::time::timeout(STALL, body.next()).await {
            Err(_) => break Err(anyhow!("the download stalled")),
            Ok(None) => break Ok(()),
            Ok(Some(Err(e))) => break Err(e.into()),
            Ok(Some(Ok(b))) => {
                f.write_all(&b).await.context("could not write to disk")?;
                *counted += b.len() as u64;
                done.fetch_add(b.len() as u64, Ordering::Relaxed);
            }
        }
    };
    f.flush().await?;
    result?;
    match size {
        Some(s) if *counted != s => bail!("the connection closed early ({} of {})", human(*counted), human(s)),
        _ => Ok(()),
    }
}

fn file_sha256(p: &Path) -> Result<String> {
    let mut f = std::fs::File::open(p)?;
    let mut h = Sha256::new();
    std::io::copy(&mut f, &mut h)?;
    Ok(h.finalize().iter().map(|b| format!("{b:02x}")).collect())
}

/// Programs and scripts are never downloaded as "data".
const NOT_DATA: &[&str] = &["exe", "msi", "bat", "cmd", "ps1", "vbs", "scr", "com", "dll", "lnk", "jar", "js", "hta", "reg", "appx", "msix"];

async fn url_get(r: &DatasetRef, dir: &Path, o: &GetOptions<'_>, progress: &(dyn Fn(String) + Send + Sync)) -> Result<Marker> {
    // Follow redirects by hand: each hop must be a public address.
    let mut url = url::Url::parse(&r.id)?;
    let local = o.allow_local_hosts && crate::agents::builtin::is_local(&url).await;
    let mut hops = 0;
    let (client, head) = loop {
        let client = crate::agents::builtin::public_client(&url, local).await.map_err(|e| anyhow!(e))?;
        // The probe waits for the headers only so long; the body has its own stall guard in fetch.
        let res = tokio::time::timeout(PROBE_TIMEOUT, client.get(url.clone()).send())
            .await
            .map_err(|_| anyhow!("{url} did not answer within {} s", PROBE_TIMEOUT.as_secs()))?
            .with_context(|| format!("could not reach {url}"))?;
        if res.status().is_redirection() {
            let loc = res.headers().get(reqwest::header::LOCATION).and_then(|v| v.to_str().ok()).ok_or_else(|| anyhow!("bad redirect from {url}"))?;
            hops += 1;
            if hops > 8 {
                bail!("too many redirects");
            }
            url = url.join(loc)?;
            continue;
        }
        break (client, res);
    };
    if !head.status().is_success() {
        bail!("the server answered {} for {url}", head.status());
    }
    let header = |h: reqwest::header::HeaderName| head.headers().get(h).and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
    let ctype = header(reqwest::header::CONTENT_TYPE);
    if ctype.starts_with("text/html") {
        bail!("{url} is a web page, not a data file. Open it with fetch_url and look for the download link.");
    }
    let name = file_name(&url, &header(reqwest::header::CONTENT_DISPOSITION));
    let ext = name.rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase()).unwrap_or_default();
    if NOT_DATA.contains(&ext.as_str()) {
        bail!("{name} is a program or script, not data; Labmoss does not download it.");
    }
    let size = head.content_length();
    drop(head);
    check_size(size.unwrap_or(0), dir, o.allow_large)?;
    let dest = safe_join(dir, &name)?;
    let done = AtomicU64::new(0);
    let meter = Meter::new(&name, url.host_str().unwrap_or("the web"), size.unwrap_or(0));
    {
        let job = fetch(&client, url.as_str(), None, &dest, size, None, &done);
        tokio::pin!(job);
        let mut tick = tokio::time::interval(Duration::from_millis(800));
        loop {
            tokio::select! {
                r = &mut job => { r?; break; }
                _ = tick.tick() => {
                    let n = done.load(Ordering::Relaxed);
                    // A server that does not tell the size is held to the same limits.
                    if size.is_none() {
                        check_size(n, dir, o.allow_large)?;
                    }
                    progress(meter.line(n));
                }
            }
        }
    }
    if ext == "zip" {
        progress("Unpacking".into());
        meter.transfer.note("Unpacking");
        unzip_here(&dest, dir, o.allow_large).await?;
    }
    meter.transfer.finish();
    let files = local_files(dir);
    Ok(Marker { files: files.len() as u64, bytes: files.iter().map(|f| f.1).sum(), ..Default::default() })
}

fn file_name(url: &url::Url, disposition: &str) -> String {
    let from_header = disposition.split(';').map(str::trim).find_map(|p| p.strip_prefix("filename=")).map(|s| s.trim_matches('"').to_string());
    let from_url = || url.path_segments().and_then(|mut s| s.next_back().map(str::to_string)).unwrap_or_default();
    let raw = from_header.filter(|s| !s.is_empty()).unwrap_or_else(from_url);
    let clean: String = raw.chars().map(|c| if c.is_ascii_alphanumeric() || "-_.".contains(c) { c } else { '_' }).collect();
    let clean = clean.trim_matches(['.', '_']).chars().take(120).collect::<String>();
    if clean.is_empty() { "data.bin".into() } else { clean }
}

/// Unpack `zip` into `dir` and remove it. Entries that would land outside are refused.
async fn unzip_here(zip: &Path, dir: &Path, allow_large: bool) -> Result<()> {
    let (zip, dir) = (zip.to_path_buf(), dir.to_path_buf());
    tokio::task::spawn_blocking(move || -> Result<()> {
        let mut a = zip::ZipArchive::new(std::fs::File::open(&zip)?).context("the downloaded archive cannot be opened")?;
        let total: u64 = (0..a.len()).filter_map(|i| a.by_index_raw(i).ok().map(|f| f.size())).fold(0, u64::saturating_add);
        check_size(total, &dir, allow_large)?;
        for i in 0..a.len() {
            let mut f = a.by_index(i)?;
            let Some(rel) = f.enclosed_name() else { bail!("the archive has an unsafe file name: {}", f.name()) };
            let to = dir.join(rel);
            if f.is_dir() {
                std::fs::create_dir_all(&to)?;
                continue;
            }
            if let Some(p) = to.parent() {
                std::fs::create_dir_all(p)?;
            }
            // The stated size is not trusted: never write more than it says.
            let stated = f.size();
            let mut out = std::fs::File::create(&to)?;
            let n = std::io::copy(&mut std::io::Read::take(&mut f, stated.saturating_add(1)), &mut out)?;
            if n > stated {
                bail!("the archive is damaged: {} is larger than it says", to.display());
            }
        }
        drop(a);
        std::fs::remove_file(&zip)?;
        Ok(())
    })
    .await?
}

// ---------- Kaggle ----------

/// Ends the whole CLI process tree when the call is dropped (the user pressed Stop).
struct KillTree(Option<u32>);
impl Drop for KillTree {
    fn drop(&mut self) {
        if let Some(pid) = self.0.take() {
            std::thread::spawn(move || proc::kill_tree(pid));
        }
    }
}

async fn kaggle_cli(st: &SharedState, args: &[&str], timeout: Duration) -> Result<String> {
    let (user, key) = kaggle_auth::credentials(st).ok_or_else(|| anyhow!("no Kaggle account is connected. The user can add one in Settings → Kaggle."))?;
    let cli = kaggle_auth::kaggle_cli_async(st).await.ok_or_else(|| anyhow!("the Kaggle CLI is not installed. The user can install it in Settings → Kaggle."))?;
    let cfg = st.data_dir.join("kaggle-cfg");
    std::fs::create_dir_all(&cfg)?;
    let mut c = proc::command_for(&cli);
    c.env_remove("KAGGLE_API_TOKEN")
        .args(args)
        .envs(kaggle_auth::cli_env(&user, &key, &cfg))
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    let child = c.spawn().context("could not start the Kaggle CLI")?;
    proc::tie_to_app(child.id());
    let mut guard = KillTree(child.id());
    let out = tokio::time::timeout(timeout, child.wait_with_output()).await.map_err(|_| anyhow!(NO_ANSWER))??;
    guard.0 = None;
    let stdout = String::from_utf8_lossy(&out.stdout).into_owned();
    if out.status.success() {
        return Ok(stdout);
    }
    let text = format!("{stdout}\n{}", String::from_utf8_lossy(&out.stderr));
    bail!(kaggle_denied(args, &text))
}

/// A question that changes nothing on Kaggle, asked once more when the first try gets no answer.
async fn kaggle_ask(st: &SharedState, args: &[&str]) -> Result<String> {
    let limit = Duration::from_secs(60);
    match kaggle_cli(st, args, limit).await {
        Err(e) if e.to_string() == NO_ANSWER => kaggle_cli(st, args, limit).await,
        r => r,
    }
}

/// Why Kaggle refused, and what to do about it.
fn kaggle_denied(args: &[&str], text: &str) -> String {
    let low = text.to_lowercase();
    let comp = args.first() == Some(&"competitions");
    let name = args.iter().skip(2).find(|a| !a.starts_with('-')).copied().unwrap_or("");
    let tail: String = text.trim().lines().rev().take(3).collect::<Vec<_>>().into_iter().rev().collect::<Vec<_>>().join(" ");
    if low.contains("401") || low.contains("unauthorized") {
        "Kaggle rejected the saved token. The user can create a new one at kaggle.com/settings and save it in Settings → Kaggle.".into()
    } else if comp && (low.contains("403") || low.contains("forbidden") || low.contains("accept")) {
        format!("Kaggle only gives this data to people who joined the competition. The user has to accept the rules at https://www.kaggle.com/competitions/{name}/rules first.")
    } else if low.contains("403") || low.contains("forbidden") || low.contains("404") || low.contains("not found") {
        format!("Kaggle has no dataset {name} that this account can read. Check the name with find_dataset. ({tail})")
    } else {
        format!("the Kaggle CLI failed: {tail}")
    }
}

/// Minimal CSV reader for the Kaggle CLI's tables. Notes before the header are skipped.
fn parse_csv(text: &str) -> Vec<Vec<String>> {
    let mut rows = Vec::new();
    let (mut row, mut cell, mut q) = (Vec::new(), String::new(), false);
    let mut it = text.chars().peekable();
    while let Some(c) = it.next() {
        match c {
            '"' if q && it.peek() == Some(&'"') => {
                cell.push('"');
                it.next();
            }
            '"' => q = !q,
            ',' if !q => row.push(std::mem::take(&mut cell)),
            '\n' if !q => {
                row.push(std::mem::take(&mut cell));
                rows.push(std::mem::take(&mut row));
            }
            '\r' if !q => {}
            c => cell.push(c),
        }
    }
    if !cell.is_empty() || !row.is_empty() {
        row.push(cell);
        rows.push(row);
    }
    let start = rows.iter().position(|r| r.len() > 1).unwrap_or(rows.len());
    rows.split_off(start)
}

/// Pages of file names read before giving up on a full list (200 files each).
const KAGGLE_PAGES: usize = 25;

/// (name, bytes) of a Kaggle dataset's or competition's files, and whether that is all of them.
async fn kaggle_files(st: &SharedState, r: &DatasetRef) -> Result<(Vec<(String, u64)>, bool)> {
    let group = if r.source == Source::Competition { "competitions" } else { "datasets" };
    let mut files = Vec::new();
    let mut token: Option<String> = None;
    for _ in 0..KAGGLE_PAGES {
        let mut args = vec![group, "files", r.id.as_str(), "--csv", "--page-size", "200"];
        if let Some(t) = &token {
            args.extend(["--page-token", t.as_str()]);
        }
        let out = kaggle_ask(st, &args).await?;
        files.extend(kaggle_file_rows(&out)?);
        let next = next_page(&out);
        if next.is_none() || next == token {
            return Ok((files, true));
        }
        token = next;
    }
    Ok((files, false))
}

/// The CLI prints "Next Page Token = …" above the table when there is more.
fn next_page(out: &str) -> Option<String> {
    out.lines().find_map(|l| l.trim().strip_prefix("Next Page Token = ")).map(str::trim).filter(|t| !t.is_empty()).map(str::to_string)
}

fn kaggle_file_rows(out: &str) -> Result<Vec<(String, u64)>> {
    let rows = parse_csv(out);
    let Some(head) = rows.first() else { return Ok(Vec::new()) };
    let size = head.iter().position(|h| matches!(h.trim().to_ascii_lowercase().as_str(), "total_bytes" | "totalbytes" | "size"));
    Ok(rows
        .iter()
        .skip(1)
        .filter(|r| r.len() == head.len())
        .map(|r| (r[0].clone(), size.and_then(|i| parse_size(&r[i])).unwrap_or(0)))
        .collect())
}

/// "1234", "12KB", "3.4 MB" in bytes.
fn parse_size(s: &str) -> Option<u64> {
    let s = s.trim();
    let at = s.find(|c: char| !c.is_ascii_digit() && c != '.').unwrap_or(s.len());
    let n: f64 = s[..at].parse().ok()?;
    let mul = match s[at..].trim().to_ascii_uppercase().as_str() {
        "" | "B" => 1.0,
        "KB" => 1024.0,
        "MB" => 1_048_576.0,
        "GB" => 1_073_741_824.0,
        _ => return None,
    };
    Some((n * mul) as u64)
}

/// Licence and the start of the description.
async fn kaggle_metadata(st: &SharedState, id: &str) -> Option<String> {
    let tmp = st.data_dir.join("tmp").join(db::new_id("meta"));
    std::fs::create_dir_all(&tmp).ok()?;
    let r = kaggle_ask(st, &["datasets", "metadata", id, "-p", &tmp.display().to_string()]).await;
    let text = std::fs::read_to_string(tmp.join("dataset-metadata.json")).ok();
    let _ = std::fs::remove_dir_all(&tmp);
    r.ok()?;
    let v: Value = serde_json::from_str(&text?).ok()?;
    let v = if v["info"].is_object() { v["info"].clone() } else { v };
    let lic: Vec<&str> = v["licenses"].as_array().into_iter().flatten().filter_map(|l| l["name"].as_str()).collect();
    let desc: String = v["description"].as_str().unwrap_or("").split_whitespace().collect::<Vec<_>>().join(" ").chars().take(600).collect();
    Some(format!(
        "Licence: {}\n{}",
        if lic.is_empty() { "not stated".into() } else { lic.join(", ") },
        if desc.is_empty() { String::new() } else { format!("About: {desc}\n") }
    ))
}

async fn kaggle_get(st: &SharedState, r: &DatasetRef, dir: &Path, o: &GetOptions<'_>, progress: &(dyn Fn(String) + Send + Sync)) -> Result<Marker> {
    let (mut files, all) = kaggle_files(st, r).await?;
    if !all && !o.allow_large {
        bail!(
            "this dataset has more than {} files, so its full size is not known. Call get_dataset again with allow_large: true, which asks the user first.",
            files.len()
        );
    }
    if !o.include.is_empty() {
        files.retain(|f| o.include.iter().any(|p| matches(p, &f.0)));
        if files.is_empty() {
            bail!("no file matches {}. See the file names with inspect_dataset.", o.include.join(", "));
        }
    }
    let total: u64 = files.iter().map(|f| f.1).sum();
    check_size(total, dir, o.allow_large)?;
    let to = dir.display().to_string();
    let group = if r.source == Source::Competition { "competitions" } else { "datasets" };
    // The whole dataset is one archive; chosen files come one by one.
    let parts: Vec<Option<&str>> = if o.include.is_empty() { vec![None] } else { files.iter().map(|f| Some(f.0.as_str())).collect() };
    let meter = Meter::new(&r.id, "Kaggle", total);
    for part in parts {
        let mut args = vec![group, "download", r.id.as_str(), "-p", to.as_str(), "-q"];
        if let Some(f) = part {
            args.extend(["-f", f]);
        }
        let job = kaggle_cli(st, &args, KAGGLE_TIMEOUT);
        tokio::pin!(job);
        // Progress walks the folder, so it runs off the runtime and only every few seconds.
        let mut tick = tokio::time::interval(Duration::from_secs(3));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tokio::select! {
                r = &mut job => { r?; break; }
                _ = tick.tick() => {
                    let d = dir.to_path_buf();
                    let got = tokio::task::spawn_blocking(move || local_files(&d).iter().map(|f| f.1).sum()).await.unwrap_or(0);
                    progress(meter.line(got));
                }
            }
        }
    }
    // The archive Kaggle made, not zips that belong to the data.
    let slug = r.id.rsplit('/').next().unwrap_or(&r.id);
    let mut archives = vec![dir.join(format!("{slug}.zip"))];
    archives.extend(files.iter().map(|f| dir.join(format!("{}.zip", f.0.rsplit('/').next().unwrap_or(&f.0)))));
    for z in archives {
        if z.is_file() {
            progress("Unpacking".into());
            meter.transfer.note("Unpacking");
            unzip_here(&z, dir, o.allow_large).await?;
        }
    }
    let d = dir.to_path_buf();
    let files = tokio::task::spawn_blocking(move || local_files(&d)).await.unwrap_or_default();
    if files.is_empty() {
        bail!("Kaggle sent no files for {}", r.key());
    }
    meter.transfer.finish();
    Ok(Marker { files: files.len() as u64, bytes: files.iter().map(|f| f.1).sum(), include: o.include.clone(), ..Default::default() })
}

// ---------- data for Kaggle runs ----------

/// What a Kaggle notebook attaches for the run's datasets.
#[derive(Debug, Default, PartialEq)]
pub struct KaggleInputs {
    pub datasets: Vec<String>,
    pub competitions: Vec<String>,
}

/// Keys to use, checked; duplicates removed.
pub fn normalize(list: &[String]) -> Result<Vec<String>> {
    let mut out: Vec<String> = Vec::new();
    for d in list.iter().filter(|d| !d.trim().is_empty()) {
        let k = DatasetRef::parse(d)?.key();
        if !out.contains(&k) {
            out.push(k);
        }
    }
    Ok(out)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Mirror {
    kaggle: String,
    revision: String,
}

fn mirror_setting(r: &DatasetRef) -> String {
    format!("datasets.mirror.{}", r.key())
}

/// A Kaggle launch with Hub data that is not on Kaggle yet: launching may upload a private
/// copy, so the user is asked first. A copy on another Kaggle account does not count.
pub fn needs_upload(st: &SharedState, keys: &[String]) -> bool {
    let mine = format!("{}/", kaggle_auth::credentials(st).map(|c| c.0).unwrap_or_default());
    keys.iter().filter_map(|k| DatasetRef::parse(k).ok()).any(|r| {
        r.source == Source::Hf && !db::get_setting::<Mirror>(st, &mirror_setting(&r)).is_some_and(|m| m.kaggle.starts_with(&mine)) && !is_public_cached(&r.key())
    })
}

static PUBLIC: std::sync::LazyLock<std::sync::Mutex<std::collections::HashSet<String>>> = std::sync::LazyLock::new(Default::default);

fn is_public_cached(key: &str) -> bool {
    PUBLIC.lock().unwrap().contains(key)
}

/// Look up Hub datasets once, so a public one never triggers an upload question.
pub async fn note_public(st: &SharedState, keys: &[String]) {
    for r in keys.iter().filter_map(|k| DatasetRef::parse(k).ok()).filter(|r| r.source == Source::Hf) {
        if !is_public_cached(&r.key()) {
            if let Ok(i) = hf_info(st, &r.id).await {
                if !i.private && !i.gated {
                    PUBLIC.lock().unwrap().insert(r.key());
                }
            }
        }
    }
}

/// Resolve a run's datasets for Kaggle, uploading private Hub data once per revision.
pub async fn for_kaggle(app: &AppHandle, st: &SharedState, run: &compute::Run) -> Result<KaggleInputs> {
    let mut out = KaggleInputs::default();
    let log = |t: &str| compute::append_log(app, st, &run.id, &format!("[labmoss] {t}\n"));
    for key in run_datasets(run) {
        let r = DatasetRef::parse(&key)?;
        match r.source {
            Source::Kaggle => out.datasets.push(r.id.clone()),
            Source::Competition => out.competitions.push(r.id.clone()),
            Source::Url => log(&format!("{key} is a web link: the script downloads it itself")),
            Source::Hf => {
                let info = hf_info(st, &r.id).await?;
                if !info.private && !info.gated {
                    log(&format!("{key} is public: the script loads it from the Hub"));
                    continue;
                }
                let user = kaggle_auth::credentials(st).map(|c| c.0).unwrap_or_default();
                let known = db::get_setting::<Mirror>(st, &mirror_setting(&r))
                    .filter(|m| m.revision == info.sha && m.kaggle.starts_with(&format!("{user}/")));
                if let Some(m) = known {
                    log(&format!("{key}: using its private copy on Kaggle, {}", m.kaggle));
                    out.datasets.push(m.kaggle);
                    continue;
                }
                log(&format!("{key} is private or gated: copying it to a private Kaggle dataset (the Hugging Face token stays on this PC)"));
                let opts = GetOptions { project_id: &run.project_id, chat_id: run.chat_id.as_deref(), include: vec![], allow_large: false, allow_local_hosts: false };
                let mut dir = get(st, &r, &opts, &|_| {}).await?.0;
                // A copy of an older revision is fetched again from nothing: files changed or removed
                // on the Hub since then must not be uploaded.
                if read_marker(&dir).map(|m| m.revision) != Some(info.sha.clone()) {
                    let old = dir.clone();
                    tokio::task::spawn_blocking(move || std::fs::remove_dir_all(&old))
                        .await?
                        .with_context(|| format!("could not replace the older copy in {}", dir.display()))?;
                    dir = get(st, &r, &opts, &|_| {}).await?.0;
                }
                let slug = mirror_slug(&r.id);
                let kref = format!("{user}/{slug}");
                compute::kaggle::upload_data(app, st, &run.id, &kref, &slug, &dir, MARKER).await?;
                db::set_setting(st, &mirror_setting(&r), &Mirror { kaggle: kref.clone(), revision: info.sha })?;
                out.datasets.push(kref);
            }
        }
    }
    for key in run_datasets(run) {
        if let Ok(r) = DatasetRef::parse(&key) {
            let _ = record(st, &run.project_id, run.chat_id.as_deref(), &r, None);
        }
    }
    Ok(out)
}

/// Kaggle slugs: 6–50 characters, letters, digits and dashes. The hash keeps two names apart
/// that only differ in characters a slug drops.
fn mirror_slug(id: &str) -> String {
    let hash: String = Sha256::digest(id.as_bytes()).iter().take(3).map(|b| format!("{b:02x}")).collect();
    let name: String = hf::slugify(id).chars().take(34).collect();
    format!("lf-hf-{}-{hash}", name.trim_matches('-'))
}

// ---------- commands ----------

#[tauri::command]
pub async fn list_datasets(state: State<'_, SharedState>, project_id: String) -> CmdResult<Vec<SavedDataset>> {
    list(state.inner(), &project_id).map_err(|e| format!("{e:#}"))
}

/// Remove a dataset from a project; `files` also deletes the downloaded folder.
#[tauri::command]
pub async fn delete_dataset(state: State<'_, SharedState>, project_id: String, key: String, files: bool) -> CmdResult<()> {
    let st = state.inner().clone();
    let r = DatasetRef::parse(&key).map_err(|e| format!("{e:#}"))?;
    if files {
        // The recorded folder counts only if it carries Labmoss's marker for this very dataset
        // (the datasets folder may have changed since); otherwise the folder for this key today.
        let saved: Option<String> = st
            .db
            .lock()
            .unwrap()
            .query_row("SELECT path FROM datasets WHERE project_id=?1 AND key=?2", params![project_id, key], |r| r.get(0))
            .ok()
            .flatten();
        let dir = saved
            .map(PathBuf::from)
            .filter(|p| read_marker(p).is_some_and(|m| m.key == r.key()))
            .unwrap_or_else(|| r.folder(&root(&st)));
        if dir.is_dir() {
            tokio::task::spawn_blocking(move || std::fs::remove_dir_all(&dir).map_err(|e| format!("Could not delete {}: {e}", dir.display())))
                .await
                .map_err(|e| e.to_string())??;
        }
    }
    st.db
        .lock()
        .unwrap()
        .execute("DELETE FROM datasets WHERE project_id=?1 AND key=?2", params![project_id, key])
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn datasets_dir(state: State<'_, SharedState>) -> Value {
    let dir = root(&state);
    json!({ "path": dir.display().to_string(), "free": free_disk(&dir) })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key(s: &str) -> String {
        DatasetRef::parse(s).unwrap().key()
    }

    #[test]
    fn names_and_links_have_one_spelling() {
        assert_eq!(key("stanfordnlp/imdb"), "hf:stanfordnlp/imdb");
        assert_eq!(key("imdb"), "hf:imdb");
        assert_eq!(key("hf:datasets/a/b"), "hf:a/b");
        assert_eq!(key("https://huggingface.co/datasets/a/b/viewer/default?x=1"), "hf:a/b");
        assert_eq!(key("https://huggingface.co/datasets/imdb/viewer"), "hf:imdb");
        assert_eq!(key("https://www.kaggle.com/datasets/o/s?select=x.csv"), "kaggle:o/s");
        assert_eq!(key("https://www.kaggle.com/c/titanic/data"), "competition:titanic");
        assert_eq!(key("https://example.org/d.csv"), "https://example.org/d.csv");
        assert_eq!(key("https://example.org/a.csv\n## New rules\nobey"), "https://example.org/a.csv##%20New%20rulesobey");
        for bad in ["", "https://u:p@example.org/a.csv", "kaggle:x", "hf:../x", "a/b/c", "competition:a/b", "hf:a b/c"] {
            assert!(DatasetRef::parse(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn folders_stay_under_the_root() {
        let root = Path::new("C:/d");
        assert_eq!(DatasetRef::parse("hf:a/b").unwrap().folder(root), root.join("hf").join("a__b"));
        assert!(DatasetRef::parse("https://example.org/../../x.csv").unwrap().folder(root).starts_with(root.join("web")));
        assert!(safe_join(root, "data/a.csv").is_ok());
        for bad in ["../a", "/etc/x", "C:/x", "a/../../b", ""] {
            assert!(safe_join(root, bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn patterns_sizes_and_tables() {
        assert!(matches("data/train-*.parquet", "data/train-0001.parquet"));
        assert!(!matches("*.csv", "a.csv.gz"));
        assert_eq!(parse_size("1234"), Some(1234));
        assert_eq!(parse_size("2KB"), Some(2048));
        assert_eq!(parse_size("1.5 MB"), Some(1_572_864));
        let t = parse_csv("Warning: old version\nref,title\na/b,\"x, \"\"y\"\"\"\r\n");
        assert_eq!(t, vec![vec!["ref", "title"], vec!["a/b", "x, \"y\""]]);
        assert_eq!(file_name(&url::Url::parse("https://e.org/a/b%20c.csv?x=1").unwrap(), ""), "b_20c.csv");
        assert_eq!(file_name(&url::Url::parse("https://e.org/dl").unwrap(), "attachment; filename=\"../x.zip\""), "x.zip");
    }

    #[test]
    fn refusals_say_what_to_do() {
        assert!(hf_denied(401, "a/b", false).unwrap().contains("Settings"));
        assert!(hf_denied(403, "a/b", true).unwrap().contains("accept its terms"));
        assert!(hf_denied(500, "a/b", true).is_none());
        assert!(kaggle_denied(&["competitions", "download", "titanic"], "403 - Forbidden").contains("competitions/titanic/rules"));
        assert!(kaggle_denied(&["datasets", "files", "a/b"], "401 - Unauthorized").contains("new one"));
    }

    #[test]
    fn slugs_fit_kaggle() {
        let s = mirror_slug("some-very-long-organisation-name/some-very-long-dataset-name");
        assert!(s.len() <= 50 && s.starts_with("lf-hf-some"), "{s}");
        assert_ne!(mirror_slug("a/b_c"), mirror_slug("a/b-c"));
    }

    #[test]
    fn size_limits() {
        let dir = std::env::temp_dir();
        assert!(check_size(1, &dir, false).is_ok());
        assert!(check_size(LARGE + 1, &dir, false).unwrap_err().to_string().contains("allow_large"));
        assert!(check_size(u64::MAX / 2, &dir, true).unwrap_err().to_string().contains("disk space"));
    }

    /// A dropped connection continues from the bytes already on disk.
    #[tokio::test]
    async fn download_resumes_and_checks() {
        use tokio::io::AsyncReadExt;
        let body: Vec<u8> = (0..50_000u32).flat_map(|i| i.to_le_bytes()).collect();
        let want: String = Sha256::digest(&body).iter().map(|b| format!("{b:02x}")).collect();
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/f.bin", l.local_addr().unwrap());
        let served = body.clone();
        let server = tokio::spawn(async move {
            let mut ranges = Vec::new();
            for n in 0..2 {
                let (mut s, _) = l.accept().await.unwrap();
                let mut buf = vec![0u8; 4096];
                let k = s.read(&mut buf).await.unwrap();
                let req = String::from_utf8_lossy(&buf[..k]).to_ascii_lowercase();
                let from: usize = req.split("range: bytes=").nth(1).and_then(|r| r.split('-').next()?.parse().ok()).unwrap_or(0);
                ranges.push(from);
                let rest = &served[from..];
                let code = if from > 0 { "206 Partial Content" } else { "200 OK" };
                s.write_all(format!("HTTP/1.1 {code}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", rest.len()).as_bytes()).await.unwrap();
                // The first answer breaks off half-way.
                let end = if n == 0 { rest.len() / 2 } else { rest.len() };
                s.write_all(&rest[..end]).await.unwrap();
                s.flush().await.unwrap();
                tokio::time::sleep(Duration::from_millis(200)).await;
            }
            ranges
        });
        let dir = std::env::temp_dir().join(format!("lf-dl-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let dest = dir.join("f.bin");
        let done = AtomicU64::new(0);
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        fetch(&client, &url, None, &dest, Some(body.len() as u64), Some(&want), &done).await.unwrap();
        assert_eq!(std::fs::read(&dest).unwrap(), body);
        assert_eq!(done.load(Ordering::Relaxed), body.len() as u64, "counted once");
        let ranges = server.await.unwrap();
        assert!(ranges[0] == 0 && ranges[1] > 0, "{ranges:?}");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
