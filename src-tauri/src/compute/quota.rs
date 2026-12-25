//! Kaggle weekly GPU quota, cached in table kaggle_quota (id=1). Sources, in order:
//!   1. "api": POST https://api.kaggle.com/v1/kernels.KernelsApiService/GetAcceleratorQuotaStatistics
//!      (the call `kaggle quota` makes), authenticated like kaggle_auth::verify
//!      (Bearer for KGAT_ tokens, basic auth for legacy keys).
//!   2. "cli": `kaggle quota --csv`.
//!   3. "estimate": Labmoss's own Kaggle GPU runs this week.
//!
//! Why the CLI path fails (CLI 2.2.5, `quota_view_cli`): the response is proto3 JSON,
//! which omits zero values, so a week with no GPU use has no `timeUsed`; the SDK leaves
//! `time_used` None and the CLI crashes on `None.total_seconds()`. The direct call
//! treats a missing duration as 0 instead.
//!
//! API response (kagglesdk ApiGetAcceleratorQuotaStatisticsResponse):
//!   {"quotaRefreshTime": "2026-11-28T00:00:00Z",
//!    "gpuQuota": {"timeUsed": "45000.5s", "timeReserved": "0s", "totalTimeAllowed": "108000s"},
//!    "tpuQuota": {...}}
//! Durations are "<seconds>[.<frac>]s" strings; numbers and {seconds,nanos} are accepted too.
//!
//! CLI 2.2.5 prints (verified from its source, `quota_view_cli`):
//!   resource,used,remaining,total,refreshAt
//!   GPU,12.35h,17.65h,30.00h,2026-11-22T00:00:00+00:00
//! Older/other builds printed raw durations and a refresh time without a UTC marker
//! (kaggle-cli #1066, #1209), so the parser accepts many column names and duration
//! spellings ("12h 30m", "0s", "45000s", "12:30:00", "1 day, 2:00:00", "PT12H", bare
//! numbers). We never pass `-v`: in CLI 2.2.2 `quota -v` skipped authentication.
//!
//! Estimate assumption: Kaggle's GPU week resets every Saturday 00:00 UTC (the
//! `quota_refresh_time` seen in #1209 and the commonly cited reset), with ~30 GPU
//! hours per week. The estimate sums, for every Kaggle run launched by Labmoss with
//! GPU on that was actually pushed to Kaggle, the part of [start, end] that falls in
//! the current week (start = first seen running, else the time it was created, so
//! queue time is over-counted rather than under-counted; end = now for live runs).
//! Notebooks run outside Labmoss are invisible to it, so the estimate is a floor.
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use tauri::State;

use crate::commands::CmdResult;
use crate::db;
use crate::kaggle_auth;
use crate::state::SharedState;

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct KaggleQuota {
    /// "api" | "cli" | "estimate" | "unavailable"
    pub source: String,
    /// GPU seconds used this week (None when unknown)
    pub used_s: Option<f64>,
    /// GPU seconds allowed this week (None when unknown)
    pub total_s: Option<f64>,
    /// When the weekly quota resets (RFC 3339, UTC) if known
    pub refresh_at: Option<String>,
    pub fetched_at: i64,
    /// Human-readable caveat, e.g. why the CLI value is unavailable
    pub detail: Option<String>,
}

/// Assumed weekly GPU allowance when Kaggle cannot be asked.
pub const ESTIMATE_TOTAL_S: f64 = 30.0 * 3600.0;
const MAX_AGE_MS: i64 = 10 * 60 * 1000;
const REFRESH_EVERY: Duration = Duration::from_secs(10 * 60);
const CLI_TIMEOUT: Duration = Duration::from_secs(60);
const API_TIMEOUT: Duration = Duration::from_secs(30);
/// Same base as kaggle_auth (private there): Kaggle's current API, which CLI 2.x uses.
const API_BASE: &str = "https://api.kaggle.com/v1";
/// A Kaggle (API or CLI) value this recent is kept (marked stale) when a later check fails.
const KEEP_CLI_MS: i64 = 60 * 60 * 1000;
const WEEK_MS: i64 = 7 * 86_400_000;

static REFRESHING: AtomicBool = AtomicBool::new(false);

#[tauri::command]
pub async fn get_kaggle_quota(state: State<'_, SharedState>) -> CmdResult<KaggleQuota> {
    let st = state.inner().clone();
    match cached(&st) {
        Some(q) => {
            if db::now_ms() - q.fetched_at > MAX_AGE_MS {
                refresh_in_background(&st);
            }
            Ok(q)
        }
        None => Ok(refresh(&st).await),
    }
}

#[tauri::command]
pub async fn refresh_kaggle_quota(state: State<'_, SharedState>) -> CmdResult<KaggleQuota> {
    Ok(refresh(state.inner()).await)
}

/// Refresh now and then every 10 minutes while Kaggle credentials exist (call once).
pub fn spawn_refresher(st: SharedState) {
    tauri::async_runtime::spawn(async move {
        loop {
            if kaggle_auth::credentials(&st).is_some() || cached(&st).is_none() {
                refresh(&st).await;
            }
            tokio::time::sleep(REFRESH_EVERY).await;
        }
    });
}

/// Fire-and-forget refresh (e.g. after a Kaggle run finished). Coalesces with one in flight.
pub fn refresh_in_background(st: &SharedState) {
    let st = st.clone();
    tauri::async_runtime::spawn(async move {
        refresh(&st).await;
    });
}

/// Ask the CLI (falling back to the estimate), persist and return the result.
/// Concurrent callers do not start a second CLI process; they get the cached row.
pub async fn refresh(st: &SharedState) -> KaggleQuota {
    if REFRESHING.swap(true, Ordering::SeqCst) {
        // Another refresh is running; wait briefly for it, then serve what it stored.
        for _ in 0..(CLI_TIMEOUT.as_millis() / 250 + 8) {
            tokio::time::sleep(Duration::from_millis(250)).await;
            if !REFRESHING.load(Ordering::SeqCst) {
                break;
            }
        }
        return cached(st).unwrap_or_else(|| estimate(st, None));
    }
    struct Release;
    impl Drop for Release {
        fn drop(&mut self) {
            REFRESHING.store(false, Ordering::SeqCst);
        }
    }
    let _release = Release;
    let (q, csv, fresh) = compute_quota(st).await;
    store(st, &q, csv.as_deref(), fresh);
    q
}

/// (quota, redacted CLI output, whether the numbers are a fresh CLI reading)
async fn compute_quota(st: &SharedState) -> (KaggleQuota, Option<String>, bool) {
    let now = db::now_ms();
    let Some((user, key)) = kaggle_auth::credentials(st) else {
        if kaggle_run_count(st) == 0 {
            return (
                KaggleQuota {
                    source: "unavailable".into(),
                    fetched_at: now,
                    detail: Some("Add your Kaggle API token in Settings → Compute to see your weekly GPU quota.".into()),
                    ..Default::default()
                },
                None,
                false,
            );
        }
        return (estimate(st, Some("Kaggle credentials are not set (Settings → Compute)".into())), None, false);
    };
    let api_err = match fetch_api(st, &user, &key).await {
        // The contract (`KaggleQuota.source` in api.ts) only knows "cli" | "estimate" |
        // "unavailable"; a direct API reading is the same Kaggle-reported number, so it is
        // reported as "cli" until the contract gains an "api" value.
        Ok(p) => return (from_parsed("cli", p, now, None), None, true),
        Err(e) => redact(&e, &key),
    };
    let Some(cli) = kaggle_auth::kaggle_cli_async(st).await else {
        return (fallback(st, format!("{api_err}; the Kaggle CLI is not installed (Settings → Compute)")), None, false);
    };
    let cfg = st.data_dir.join("kaggle").join("quota_cfg");
    if let Err(e) = std::fs::create_dir_all(&cfg) {
        return (fallback(st, format!("{api_err}; could not create {} ({e})", cfg.display())), None, false);
    }
    let env = kaggle_auth::cli_env(&user, &key, &cfg);
    let out = match super::kaggle::run_cli(&cli, &["quota", "--csv"], &env, CLI_TIMEOUT).await {
        Ok(o) => o,
        Err(e) => return (fallback(st, format!("{api_err}; {}", redact(&format!("{e:#}"), &key))), None, false),
    };
    let text = redact(&out.text, &key);
    if !out.ok {
        return (fallback(st, format!("{api_err}; {}", cli_failure(&text))), Some(text), false);
    }
    match parse_quota_csv(&text) {
        Ok(p) => {
            let detail = (p.resource.is_none()).then(|| "Kaggle did not name the accelerator; assuming GPU".to_string());
            (from_parsed("cli", p, now, detail), Some(text), true)
        }
        Err(e) => (fallback(st, format!("{api_err}; could not read `kaggle quota --csv` output ({e})")), Some(text), false),
    }
}

fn from_parsed(source: &str, p: ParsedQuota, now: i64, detail: Option<String>) -> KaggleQuota {
    let detail = detail.or_else(|| {
        (p.total_s <= 0.0).then(|| "Kaggle reports a GPU allowance of 0 h for this account this week".to_string())
    });
    KaggleQuota {
        source: source.into(),
        used_s: Some(p.used_s),
        total_s: Some(p.total_s),
        refresh_at: p.refresh_at.or_else(|| Some(ms_to_rfc3339(week_start_ms(now) + WEEK_MS))),
        fetched_at: now,
        detail,
    }
}

// ---------- direct API ----------

fn is_access_token(key: &str) -> bool {
    key.starts_with("KGAT_")
}

/// GetAcceleratorQuotaStatistics over HTTPS. Errors are short, user-facing, and may
/// contain response text (the caller redacts).
async fn fetch_api(st: &SharedState, user: &str, key: &str) -> Result<ParsedQuota, String> {
    let url = format!("{API_BASE}/kernels.KernelsApiService/GetAcceleratorQuotaStatistics");
    let req = st.http.post(&url).json(&serde_json::json!({})).timeout(API_TIMEOUT);
    let req = if is_access_token(key) { req.bearer_auth(key) } else { req.basic_auth(user, Some(key)) };
    let resp = req.send().await.map_err(|e| {
        if e.is_timeout() {
            "Kaggle's quota API did not answer within 30 s".to_string()
        } else {
            format!("could not reach Kaggle's quota API ({e})")
        }
    })?;
    let code = resp.status();
    let text = resp.text().await.unwrap_or_default();
    if code.as_u16() == 401 || code.as_u16() == 403 {
        return Err("Kaggle rejected the stored credentials; create a new API token at kaggle.com/settings and save it in Settings → Compute".into());
    }
    if !code.is_success() {
        let body: String = text.chars().take(200).collect();
        return Err(format!("Kaggle's quota API returned HTTP {} {}", code.as_u16(), body.trim()));
    }
    parse_quota_json(&text).map_err(|e| format!("could not read Kaggle's quota answer ({e})"))
}

fn field<'a>(v: &'a serde_json::Value, camel: &str, snake: &str) -> Option<&'a serde_json::Value> {
    v.get(camel).or_else(|| v.get(snake)).filter(|x| !x.is_null())
}

/// A proto3 JSON duration: "45000.5s", 45000, "45000", or {"seconds": .., "nanos": ..}.
fn json_duration_s(v: &serde_json::Value) -> Option<f64> {
    let ok = |f: f64| (f.is_finite() && f >= 0.0).then_some(f);
    match v {
        serde_json::Value::Number(n) => ok(n.as_f64()?),
        serde_json::Value::String(s) => parse_duration_s(s, 1.0),
        serde_json::Value::Object(o) => {
            let num = |k: &str| o.get(k).and_then(|x| x.as_f64().or_else(|| x.as_str().and_then(|s| s.parse().ok())));
            let secs = num("seconds").unwrap_or(0.0);
            let nanos = num("nanos").unwrap_or(0.0);
            (o.contains_key("seconds") || o.contains_key("nanos")).then_some(())?;
            ok(secs + nanos / 1e9)
        }
        _ => None,
    }
}

/// Parse a GetAcceleratorQuotaStatistics response. Missing durations are zero (proto3
/// omits defaults); a missing `gpuQuota` or an unreadable duration is an error.
pub fn parse_quota_json(text: &str) -> Result<ParsedQuota, String> {
    let v: serde_json::Value = serde_json::from_str(text.trim()).map_err(|_| "not JSON".to_string())?;
    if !v.is_object() {
        return Err("not a JSON object".into());
    }
    let gpu = field(&v, "gpuQuota", "gpu_quota").ok_or_else(|| "Kaggle returned no GPU quota".to_string())?;
    if !gpu.is_object() {
        return Err("gpuQuota is not an object".into());
    }
    let dur = |camel: &str, snake: &str| -> Result<f64, String> {
        match field(gpu, camel, snake) {
            None => Ok(0.0),
            Some(x) => json_duration_s(x).ok_or_else(|| format!("unreadable {camel}: {x}")),
        }
    };
    let used_s = dur("timeUsed", "time_used")?;
    let total_s = dur("totalTimeAllowed", "total_time_allowed")?;
    let refresh_at = field(&v, "quotaRefreshTime", "quota_refresh_time").and_then(|x| x.as_str()).and_then(normalize_time);
    Ok(ParsedQuota { resource: Some("GPU".into()), used_s, total_s, refresh_at })
}

/// CLI failed: keep a recent CLI value from the same quota week, else estimate.
fn fallback(st: &SharedState, why: String) -> KaggleQuota {
    let now = db::now_ms();
    if let Some(prev) = cached(st).filter(|q| q.source == "cli" || q.source == "api") {
        let cli_at = cli_fetched_at(st).unwrap_or(prev.fetched_at);
        let same_week = prev.refresh_at.as_deref().and_then(parse_time_ms).map(|r| r > now).unwrap_or(false);
        if same_week && now - cli_at < KEEP_CLI_MS {
            let mins = ((now - cli_at) / 60_000).max(1);
            return KaggleQuota {
                fetched_at: now,
                detail: Some(format!("Value from Kaggle {mins} min ago; the latest check failed: {why}")),
                ..prev
            };
        }
    }
    estimate(st, Some(why))
}

fn cli_failure(text: &str) -> String {
    let lower = text.to_lowercase();
    if lower.contains("invalid choice") && lower.contains("quota") {
        return "this Kaggle CLI is too old for `kaggle quota`; update it with `pip install -U kaggle`".into();
    }
    if lower.contains("401") || lower.contains("403") || lower.contains("unauthorized") || lower.contains("unauthenticated") {
        return "Kaggle rejected the stored credentials; create a new API token at kaggle.com/settings and save it in Settings → Compute".into();
    }
    if lower.contains("total_seconds") && lower.contains("nonetype") {
        return "this Kaggle CLI crashes on `kaggle quota` when no GPU time has been used this week (a missing duration)".into();
    }
    if lower.contains("valueerror") && lower.contains("unpack") {
        return "this Kaggle CLI has a known `kaggle quota` bug with whole-second durations; update it with `pip install -U kaggle`".into();
    }
    let last = text.lines().map(str::trim).filter(|l| !l.is_empty()).last().unwrap_or("no output from the Kaggle CLI");
    format!("`kaggle quota` failed: {}", last.chars().take(300).collect::<String>())
}

/// Never let a credential reach the UI or the database.
fn redact(text: &str, key: &str) -> String {
    let mut s = if key.len() >= 4 { text.replace(key, "***") } else { text.to_string() };
    if let Ok(re) = regex::Regex::new(r"KGAT_[A-Za-z0-9_\-]+") {
        s = re.replace_all(&s, "KGAT_***").into_owned();
    }
    s
}

// ---------- estimate ----------

fn kaggle_run_count(st: &SharedState) -> i64 {
    let db = st.db.lock().unwrap();
    db.query_row("SELECT COUNT(*) FROM runs WHERE backend='kaggle'", [], |r| r.get(0)).unwrap_or(0)
}

fn estimate(st: &SharedState, why: Option<String>) -> KaggleQuota {
    let now = db::now_ms();
    let start = week_start_ms(now);
    let spans: Vec<RunSpan> = {
        let db = st.db.lock().unwrap();
        let mut out = Vec::new();
        if let Ok(mut stmt) = db.prepare(
            "SELECT created_at, started_at, ended_at, handle_json FROM runs
             WHERE backend='kaggle' AND gpu=1 AND (ended_at IS NULL OR ended_at >= ?1)",
        ) {
            if let Ok(rows) = stmt.query_map([start], |r| {
                Ok(RunSpan {
                    created_at: r.get::<_, Option<i64>>(0)?.unwrap_or(0),
                    started_at: r.get(1)?,
                    ended_at: r.get(2)?,
                    pushed: r
                        .get::<_, Option<String>>(3)?
                        .and_then(|h| serde_json::from_str::<serde_json::Value>(&h).ok())
                        .map(|h| h.get("slug").and_then(|s| s.as_str()).is_some())
                        .unwrap_or(false),
                })
            }) {
                out.extend(rows.flatten());
            }
        }
        out
    };
    let used_s = estimate_used_s(&spans, start, now);
    let mut detail = "Estimated from Labmoss's own Kaggle GPU runs this week (Kaggle resets Saturday 00:00 UTC; \
                      30 h/week assumed; notebooks run outside Labmoss are not counted)"
        .to_string();
    if let Some(w) = why {
        detail = format!("{detail}. Kaggle's own number is unavailable: {w}");
    }
    KaggleQuota {
        source: "estimate".into(),
        used_s: Some(used_s),
        total_s: Some(ESTIMATE_TOTAL_S),
        refresh_at: Some(ms_to_rfc3339(start + WEEK_MS)),
        fetched_at: now,
        detail: Some(detail),
    }
}

#[derive(Debug, Clone)]
struct RunSpan {
    created_at: i64,
    started_at: Option<i64>,
    ended_at: Option<i64>,
    /// false = launch failed before Kaggle got the notebook (no GPU time spent)
    pushed: bool,
}

fn estimate_used_s(spans: &[RunSpan], week_start: i64, now: i64) -> f64 {
    let mut ms: i64 = 0;
    for s in spans.iter().filter(|s| s.pushed) {
        // A run that ended without ever starting (stopped in Kaggle's queue) used no GPU time.
        if s.started_at.is_none() && s.ended_at.is_some() {
            continue;
        }
        let a = s.started_at.unwrap_or(s.created_at).max(week_start);
        let b = s.ended_at.unwrap_or(now).min(now);
        if b > a {
            ms += b - a;
        }
    }
    ms as f64 / 1000.0
}

/// Start (ms) of the Kaggle quota week containing `now_ms`: the latest Saturday 00:00 UTC.
pub fn week_start_ms(now_ms: i64) -> i64 {
    let day = now_ms.div_euclid(86_400_000);
    // 1970-01-01 was a Thursday; (day + 4) % 7 == 0 is a Sunday, 6 a Saturday.
    let since_sat = ((day + 4).rem_euclid(7) + 1) % 7;
    (day - since_sat) * 86_400_000
}

// ---------- persistence ----------

fn cached(st: &SharedState) -> Option<KaggleQuota> {
    let db = st.db.lock().unwrap();
    db.query_row(
        "SELECT fetched_at, used_s, total_s, refresh_at, source, raw FROM kaggle_quota WHERE id=1",
        [],
        |r| {
            let raw: Option<String> = r.get(5)?;
            let detail = raw
                .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
                .and_then(|v| v.get("detail").and_then(|d| d.as_str()).map(str::to_string));
            Ok(KaggleQuota {
                fetched_at: r.get::<_, Option<i64>>(0)?.unwrap_or(0),
                used_s: r.get(1)?,
                total_s: r.get(2)?,
                refresh_at: r.get(3)?,
                // Rows written by an earlier build may say "api"; keep the contract's values.
                source: match r.get::<_, Option<String>>(4)?.as_deref() {
                    Some("api") => "cli".into(),
                    Some(s) => s.to_string(),
                    None => "unavailable".into(),
                },
                detail,
            })
        },
    )
    .optional()
    .ok()
    .flatten()
}

fn cli_fetched_at(st: &SharedState) -> Option<i64> {
    let db = st.db.lock().unwrap();
    let raw: Option<String> = db.query_row("SELECT raw FROM kaggle_quota WHERE id=1", [], |r| r.get(0)).optional().ok()??;
    serde_json::from_str::<serde_json::Value>(&raw?).ok()?.get("cliFetchedAt")?.as_i64()
}

/// `raw` holds JSON: {detail, csv (CLI output, redacted), cliFetchedAt (last fresh API/CLI reading)}.
fn store(st: &SharedState, q: &KaggleQuota, csv: Option<&str>, fresh_cli: bool) {
    let cli_at = if fresh_cli {
        Some(q.fetched_at)
    } else if q.source == "cli" || q.source == "api" {
        cli_fetched_at(st)
    } else {
        None
    };
    let raw = serde_json::json!({
        "detail": q.detail,
        "csv": csv.map(|c| c.chars().take(4000).collect::<String>()),
        "cliFetchedAt": cli_at,
    });
    let db = st.db.lock().unwrap();
    let _ = db.execute(
        "INSERT INTO kaggle_quota(id, fetched_at, used_s, total_s, refresh_at, source, raw) VALUES(1,?1,?2,?3,?4,?5,?6)
         ON CONFLICT(id) DO UPDATE SET fetched_at=?1, used_s=?2, total_s=?3, refresh_at=?4, source=?5, raw=?6",
        params![q.fetched_at, q.used_s, q.total_s, q.refresh_at, q.source, raw.to_string()],
    );
}

// ---------- CSV parsing ----------

#[derive(Debug, Clone, PartialEq)]
pub struct ParsedQuota {
    pub resource: Option<String>,
    pub used_s: f64,
    pub total_s: f64,
    pub refresh_at: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Col {
    Resource,
    Used,
    Total,
    Remaining,
    Refresh,
}

fn classify(header: &str) -> Option<Col> {
    let h: String = header.chars().filter(|c| c.is_ascii_alphanumeric()).collect::<String>().to_lowercase();
    let h = h.as_str();
    if h.is_empty() {
        return None;
    }
    if matches!(h, "resource" | "type" | "accelerator" | "acceleratortype" | "name" | "quotatype" | "kind" | "device") {
        return Some(Col::Resource);
    }
    if h.contains("refresh") || h.contains("reset") || h.contains("renew") {
        return Some(Col::Refresh);
    }
    if h.contains("remain") || h.contains("left") || h.contains("available") {
        return Some(Col::Remaining);
    }
    if h.contains("total") || h.contains("limit") || h.contains("allowed") || h.contains("allowance") || h == "quota" || h == "max" {
        return Some(Col::Total);
    }
    if h.contains("used") || h.contains("usage") || h == "use" || h.contains("consumed") || h.contains("spent") {
        return Some(Col::Used);
    }
    None
}

/// Unit for bare numbers, from a header such as "used_hours" or "time_used_seconds".
fn header_unit(header: &str) -> Option<f64> {
    let h = header.to_lowercase();
    if h.contains("hour") || h.ends_with("_h") || h.ends_with("(h)") {
        Some(3600.0)
    } else if h.contains("min") {
        Some(60.0)
    } else if h.contains("sec") || h.ends_with("_s") || h.ends_with("(s)") {
        Some(1.0)
    } else {
        None
    }
}

/// Split one CSV line (RFC 4180 quoting).
fn split_csv(line: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut quoted = false;
    let mut chars = line.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '"' if quoted && chars.peek() == Some(&'"') => {
                cur.push('"');
                chars.next();
            }
            '"' => quoted = !quoted,
            ',' if !quoted => out.push(std::mem::take(&mut cur).trim().to_string()),
            _ => cur.push(c),
        }
    }
    out.push(cur.trim().to_string());
    out
}

/// Parse `kaggle quota --csv` output. Warnings or banners around the table are skipped.
/// The GPU row is used; a table without a resource column must have one data row.
pub fn parse_quota_csv(text: &str) -> Result<ParsedQuota, String> {
    let lines: Vec<&str> = text.lines().map(|l| l.trim().trim_start_matches('\u{feff}')).filter(|l| !l.is_empty()).collect();
    if lines.iter().any(|l| l.to_lowercase().contains("no quota information")) {
        return Err("Kaggle returned no quota information".into());
    }
    let (hidx, cols, headers) = lines
        .iter()
        .enumerate()
        .find_map(|(i, l)| {
            let headers = split_csv(l);
            let cols: Vec<Option<Col>> = headers.iter().map(|h| classify(h)).collect();
            let known = |c: Col| cols.contains(&Some(c));
            let amounts = [Col::Used, Col::Total, Col::Remaining].iter().filter(|c| known(**c)).count();
            (amounts >= 2).then_some((i, cols, headers))
        })
        .ok_or_else(|| "no quota table with used/total columns found".to_string())?;

    let rows: Vec<Vec<String>> = lines[hidx + 1..]
        .iter()
        .map(|l| split_csv(l))
        .filter(|r| r.len() >= 2 && r.len() <= headers.len() + 1)
        .collect();
    let res_col = cols.iter().position(|c| *c == Some(Col::Resource));
    let row = match res_col {
        Some(rc) => rows
            .iter()
            .find(|r| r.get(rc).map(|v| v.to_lowercase().contains("gpu")).unwrap_or(false))
            .or_else(|| {
                // A lone row whose resource cell is blank is taken as the GPU row.
                (rows.len() == 1 && rows[0].get(rc).map(|v| v.is_empty()).unwrap_or(true)).then(|| &rows[0])
            })
            .ok_or_else(|| "no GPU row in the quota table".to_string())?,
        None => {
            if rows.len() != 1 {
                return Err(format!("expected one quota row without a resource column, found {}", rows.len()));
            }
            &rows[0]
        }
    };
    let cell = |c: Col| cols.iter().position(|x| *x == Some(c)).and_then(|i| row.get(i).map(|v| (v.as_str(), headers[i].as_str())));

    // Unit for bare numbers: header hint, else hours unless the total is clearly in seconds.
    let total_raw = cell(Col::Total);
    let guess = total_raw
        .and_then(|(v, h)| header_unit(h).or_else(|| v.trim().parse::<f64>().ok().map(|n| if n > 1000.0 { 1.0 } else { 3600.0 })))
        .unwrap_or(3600.0);
    let dur = |c: Col| -> Option<f64> {
        let (v, h) = cell(c)?;
        parse_duration_s(v, header_unit(h).unwrap_or(guess))
    };
    let (used, total, remaining) = (dur(Col::Used), dur(Col::Total), dur(Col::Remaining));
    let (used_s, total_s) = match (used, total, remaining) {
        (Some(u), Some(t), _) => (u, t),
        (Some(u), None, Some(r)) => (u, u + r),
        (None, Some(t), Some(r)) => ((t - r).max(0.0), t),
        _ => return Err("the quota row lacks readable used/total values".into()),
    };
    let refresh_at = cell(Col::Refresh).and_then(|(v, _)| normalize_time(v));
    let resource = res_col.and_then(|rc| row.get(rc)).map(|s| s.to_string()).filter(|s| !s.is_empty());
    Ok(ParsedQuota { resource, used_s, total_s, refresh_at })
}

// ---------- durations ----------

/// Parse a duration into seconds. `bare_unit` (seconds per unit) applies to a plain number.
/// Accepts "0s", "12.35h", "12h 30m", "1d 2h", "45000s", "45000.5s", "12:30:00",
/// "1 day, 2:03:04.5", "PT12H30M", "12 hours", "90 min". None when unreadable or negative.
pub fn parse_duration_s(text: &str, bare_unit: f64) -> Option<f64> {
    let s = text.trim().trim_matches('"').trim().to_lowercase();
    if s.is_empty() || s == "-" || s == "n/a" || s == "none" || s == "null" {
        return None;
    }
    let ok = |v: f64| (v.is_finite() && v >= 0.0).then_some(v);
    if let Ok(n) = s.parse::<f64>() {
        return ok(n * bare_unit);
    }
    // Python timedelta str: "[N day[s], ]H:MM:SS[.ffffff]"
    if s.contains(':') {
        let (days, clock) = match s.split_once(',') {
            Some((d, c)) => (d.trim(), c.trim()),
            None => ("", s.as_str()),
        };
        let mut total = 0.0;
        if !days.is_empty() {
            let n = days.trim_end_matches("days").trim_end_matches("day").trim();
            total += n.parse::<f64>().ok()? * 86_400.0;
        }
        let parts: Vec<&str> = clock.split(':').collect();
        if parts.len() < 2 || parts.len() > 3 {
            return None;
        }
        let mut mult = 1.0;
        for p in parts.iter().rev() {
            let v: f64 = p.trim().parse().ok()?;
            if v < 0.0 {
                return None;
            }
            total += v * mult;
            mult *= 60.0;
        }
        return ok(total);
    }
    // ISO 8601 "PT12H30M" / "P1DT2H".
    let s = if s.starts_with('p') && s.len() > 1 && s[1..].starts_with(|c: char| c.is_ascii_digit() || c == 't') {
        s[1..].replace('t', " ")
    } else {
        s
    };
    let re = regex::Regex::new(r"^(\d+(?:\.\d+)?|\.\d+)\s*(days?|d|hours?|hrs?|h|ms|minutes?|mins?|m|seconds?|secs?|s)").ok()?;
    let mut rest = s.trim();
    let mut total = 0.0;
    let mut any = false;
    while !rest.is_empty() {
        let caps = re.captures(rest)?;
        let n: f64 = caps[1].parse().ok()?;
        let unit = match &caps[2] {
            "ms" => 0.001,
            u if u.starts_with('d') => 86_400.0,
            u if u.starts_with('h') => 3600.0,
            u if u.starts_with('m') => 60.0,
            _ => 1.0,
        };
        total += n * unit;
        any = true;
        rest = rest[caps[0].len()..].trim_start_matches(|c: char| c.is_whitespace() || c == ',').trim_start();
        if let Some(r) = rest.strip_prefix("and ") {
            rest = r.trim_start();
        }
    }
    if any { ok(total) } else { None }
}

// ---------- time helpers (no chrono in this crate) ----------

/// Days since 1970-01-01 for a proleptic Gregorian date (H. Hinnant's algorithm).
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn civil_from_days(z: i64) -> (i64, i64, i64) {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (if m <= 2 { yoe + era * 400 + 1 } else { yoe + era * 400 }, m, d)
}

pub fn ms_to_rfc3339(ms: i64) -> String {
    let secs = ms.div_euclid(1000);
    let (y, mo, d) = civil_from_days(secs.div_euclid(86_400));
    let t = secs.rem_euclid(86_400);
    format!("{y:04}-{mo:02}-{d:02}T{:02}:{:02}:{:02}Z", t / 3600, t % 3600 / 60, t % 60)
}

/// Parse "2026-11-22T00:00:00[.fff][Z|+hh:mm]" or "2026-11-22 00:00:00" (no marker = UTC).
pub fn parse_time_ms(text: &str) -> Option<i64> {
    let re = regex::Regex::new(
        r"^(\d{4})-(\d{2})-(\d{2})(?:[t ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?)?\s*(z|utc|[+-]\d{2}:?\d{2})?$",
    )
    .ok()?;
    let s = text.trim().trim_matches('"').trim().to_lowercase();
    let c = re.captures(&s)?;
    let num = |i: usize| c.get(i).map(|m| m.as_str().parse::<i64>().unwrap_or(0)).unwrap_or(0);
    let (y, mo, d) = (num(1), num(2), num(3));
    if !(1..=12).contains(&mo) || !(1..=31).contains(&d) {
        return None;
    }
    let (h, mi, se) = (num(4), num(5), num(6));
    if h > 23 || mi > 59 || se > 60 {
        return None;
    }
    let frac_ms = c
        .get(7)
        .map(|m| {
            let f: String = m.as_str().chars().chain("000".chars()).take(3).collect();
            f.parse::<i64>().unwrap_or(0)
        })
        .unwrap_or(0);
    let offset_s = match c.get(8).map(|m| m.as_str()) {
        Some(o) if o.starts_with('+') || o.starts_with('-') => {
            let digits: String = o[1..].chars().filter(|c| c.is_ascii_digit()).collect();
            let hh: i64 = digits.get(0..2)?.parse().ok()?;
            let mm: i64 = digits.get(2..4)?.parse().ok()?;
            let v = hh * 3600 + mm * 60;
            if o.starts_with('-') { -v } else { v }
        }
        _ => 0,
    };
    let secs = days_from_civil(y, mo, d) * 86_400 + h * 3600 + mi * 60 + se - offset_s;
    Some(secs * 1000 + frac_ms)
}

/// Normalize a refresh time to RFC 3339 UTC; timestamps without a zone are UTC (#1209).
fn normalize_time(text: &str) -> Option<String> {
    parse_time_ms(text).map(ms_to_rfc3339)
}

#[cfg(test)]
mod tests {
    use super::*;

    const H: f64 = 3600.0;

    fn approx(a: f64, b: f64) -> bool {
        (a - b).abs() < 1e-6
    }

    #[test]
    fn durations_units() {
        assert_eq!(parse_duration_s("0s", H), Some(0.0));
        assert_eq!(parse_duration_s("0", H), Some(0.0));
        assert_eq!(parse_duration_s("0h", H), Some(0.0));
        assert_eq!(parse_duration_s("12.35h", H), Some(12.35 * H));
        assert_eq!(parse_duration_s("12h 30m", H), Some(12.5 * H));
        assert_eq!(parse_duration_s("12h30m15s", H), Some(12.0 * H + 30.0 * 60.0 + 15.0));
        assert_eq!(parse_duration_s("1d 2h", H), Some(26.0 * H));
        assert_eq!(parse_duration_s("45000s", H), Some(45000.0));
        assert_eq!(parse_duration_s("45000.5s", H), Some(45000.5));
        assert_eq!(parse_duration_s("90 min", H), Some(5400.0));
        assert_eq!(parse_duration_s("2 hours, 5 minutes and 3 seconds", H), Some(2.0 * H + 303.0));
        assert_eq!(parse_duration_s("1500ms", H), Some(1.5));
        assert_eq!(parse_duration_s("\"30.00h\"", H), Some(30.0 * H));
        assert_eq!(parse_duration_s(" 30H ", H), Some(30.0 * H));
    }

    #[test]
    fn durations_clock_and_iso() {
        assert_eq!(parse_duration_s("12:30:00", H), Some(12.5 * H));
        assert_eq!(parse_duration_s("0:00:00", H), Some(0.0));
        assert_eq!(parse_duration_s("30:00", H), Some(1800.0));
        assert_eq!(parse_duration_s("1 day, 2:00:00", H), Some(26.0 * H));
        assert_eq!(parse_duration_s("2 days, 0:00:00.500000", H), Some(48.0 * H + 0.5));
        assert_eq!(parse_duration_s("PT12H30M", H), Some(12.5 * H));
        assert_eq!(parse_duration_s("PT0S", H), Some(0.0));
        assert_eq!(parse_duration_s("P1DT2H", H), Some(26.0 * H));
    }

    #[test]
    fn durations_bare_and_bad() {
        assert_eq!(parse_duration_s("30", H), Some(30.0 * H));
        assert_eq!(parse_duration_s("108000", 1.0), Some(108000.0));
        assert_eq!(parse_duration_s("", H), None);
        assert_eq!(parse_duration_s("n/a", H), None);
        assert_eq!(parse_duration_s("-3h", H), None);
        assert_eq!(parse_duration_s("-5", H), None);
        assert_eq!(parse_duration_s("soon", H), None);
        assert_eq!(parse_duration_s("12h garbage", H), None);
        assert_eq!(parse_duration_s("1:2:3:4", H), None);
        assert_eq!(parse_duration_s("NaN", H), None);
        assert_eq!(parse_duration_s("inf", H), None);
    }

    #[test]
    fn csv_cli_225_format() {
        let t = "resource,used,remaining,total,refreshAt\nGPU,12.35h,17.65h,30.00h,2026-11-22T00:00:00+00:00\nTPU,0.00h,20.00h,20.00h,2026-11-22T00:00:00+00:00\n";
        let p = parse_quota_csv(t).unwrap();
        assert_eq!(p.resource.as_deref(), Some("GPU"));
        assert!(approx(p.used_s, 12.35 * H));
        assert!(approx(p.total_s, 30.0 * H));
        assert_eq!(p.refresh_at.as_deref(), Some("2026-11-22T00:00:00Z"));
    }

    #[test]
    fn csv_zero_and_tpu_first_and_noise() {
        let t = "Warning: Looks like you're using an outdated API Version\r\nresource,used,remaining,total,refreshAt\r\nTPU,1.00h,19.00h,20.00h,\r\nGPU,0s,30h,30h,2026-11-22T00:00:00.123456+00:00\r\n";
        let p = parse_quota_csv(t).unwrap();
        assert_eq!(p.used_s, 0.0);
        assert!(approx(p.total_s, 30.0 * H));
        assert_eq!(p.refresh_at.as_deref(), Some("2026-11-22T00:00:00Z"));
    }

    #[test]
    fn csv_alternative_columns() {
        // Field names from the SDK (time_used, total_time_allowed, quota_refresh_time), raw seconds.
        let t = "type,time_used,total_time_allowed,quota_refresh_time\ngpu,45000s,108000s,2026-11-22 00:00:00\n";
        let p = parse_quota_csv(t).unwrap();
        assert_eq!(p.used_s, 45000.0);
        assert_eq!(p.total_s, 108000.0);
        assert_eq!(p.refresh_at.as_deref(), Some("2026-11-22T00:00:00Z"));

        // Bare numbers with an hours hint, total derived from used + remaining.
        let t = "Accelerator,Used Hours,Remaining Hours,Reset\nGPU P100,\"10.5\",\"19.5\",2026-11-21T19:00:00-05:00\n";
        let p = parse_quota_csv(t).unwrap();
        assert!(approx(p.used_s, 10.5 * H));
        assert!(approx(p.total_s, 30.0 * H));
        assert_eq!(p.refresh_at.as_deref(), Some("2026-11-22T00:00:00Z"));

        // Bare seconds detected from magnitude; used derived from total - remaining.
        let t = "limit,remaining\n108000,72000\n";
        let p = parse_quota_csv(t).unwrap();
        assert_eq!(p.used_s, 36000.0);
        assert_eq!(p.total_s, 108000.0);
        assert!(p.resource.is_none());
        assert!(p.refresh_at.is_none());

        // Python timedelta strings.
        let t = "resource,time_used,total_time_allowed\nGPU,\"1 day, 2:00:00\",\"1 day, 6:00:00\"\n";
        let p = parse_quota_csv(t).unwrap();
        assert!(approx(p.used_s, 26.0 * H));
        assert!(approx(p.total_s, 30.0 * H));
    }

    #[test]
    fn csv_failures() {
        assert!(parse_quota_csv("").is_err());
        assert!(parse_quota_csv("No quota information available\n").is_err());
        assert!(parse_quota_csv("401 - Unauthorized\n").is_err());
        assert!(parse_quota_csv("resource,used,total\nTPU,1h,20h\nCPU,0h,0h\n").is_err());
        assert!(parse_quota_csv("resource,used,total\nGPU,soon,later\n").is_err());
        assert!(parse_quota_csv("used,total\n1h,2h\n3h,4h\n").is_err());
        // Garbage must never panic.
        for t in ["\"", ",,,", "resource,used,total\n\"GPU", "used,total\n,,,,,,,,,,", "\u{feff}used,total\n1h,2h"] {
            let _ = parse_quota_csv(t);
        }
        assert!(parse_quota_csv("\u{feff}used,total\n1h,2h").is_ok());
    }

    #[test]
    fn csv_split_quotes() {
        assert_eq!(split_csv(r#"a,"b,c","d""e",  f "#), vec!["a", "b,c", "d\"e", "f"]);
    }

    #[test]
    fn week_start_is_saturday_utc() {
        // 2026-11-21 is a Saturday.
        let sat = days_from_civil(2026, 11, 21) * 86_400_000;
        assert_eq!(week_start_ms(sat), sat);
        assert_eq!(week_start_ms(sat + 86_399_999), sat);
        assert_eq!(week_start_ms(sat - 1), sat - WEEK_MS);
        // Friday 2026-11-27 23:59 belongs to the week of the 21st.
        assert_eq!(week_start_ms(days_from_civil(2026, 11, 27) * 86_400_000 + 86_340_000), sat);
        assert_eq!(ms_to_rfc3339(sat + WEEK_MS), "2026-11-28T00:00:00Z");
        // 1970-01-03 was the first Saturday after the epoch.
        assert_eq!(week_start_ms(3 * 86_400_000), 2 * 86_400_000);
        assert_eq!(week_start_ms(0), -5 * 86_400_000);
    }

    #[test]
    fn time_round_trip() {
        for (y, m, d) in [(1970, 1, 1), (2000, 2, 29), (2026, 11, 22), (2100, 3, 1)] {
            let days = days_from_civil(y, m, d);
            assert_eq!(civil_from_days(days), (y, m, d));
        }
        assert_eq!(parse_time_ms("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(parse_time_ms("1970-01-01T01:00:00+01:00"), Some(0));
        assert_eq!(parse_time_ms("1970-01-01T00:00:01.5"), Some(1500));
        assert_eq!(parse_time_ms("2026-13-01T00:00:00Z"), None);
        assert_eq!(parse_time_ms("tomorrow"), None);
        assert_eq!(normalize_time("2026-11-22T00:00:00").as_deref(), Some("2026-11-22T00:00:00Z"));
    }

    #[test]
    fn estimate_spans() {
        let ws = 1_000_000_000;
        let now = ws + 10 * 3_600_000;
        let spans = vec![
            // 2 h inside the week
            RunSpan { created_at: ws + 1000, started_at: Some(ws + 3_600_000), ended_at: Some(ws + 3 * 3_600_000), pushed: true },
            // started last week, ended 1 h into this week: only 1 h counts
            RunSpan { created_at: ws - 5_000_000, started_at: Some(ws - 3_600_000), ended_at: Some(ws + 3_600_000), pushed: true },
            // still running since 9 h in: 1 h so far; never seen running -> created_at
            RunSpan { created_at: ws + 9 * 3_600_000, started_at: None, ended_at: None, pushed: true },
            // launch failed before the push: no GPU time
            RunSpan { created_at: ws, started_at: None, ended_at: Some(ws + 5 * 3_600_000), pushed: false },
        ];
        assert!(approx(estimate_used_s(&spans, ws, now), 4.0 * H));
        assert_eq!(estimate_used_s(&[], ws, now), 0.0);
    }

    #[test]
    fn api_json_full() {
        let t = r#"{"quotaRefreshTime":"2026-11-28T00:00:00Z","gpuQuota":{"timeUsed":"45000.500s","timeReserved":"0s","totalTimeAllowed":"108000s","hasEverRun":true},"tpuQuota":{"totalTimeAllowed":"72000s"}}"#;
        let p = parse_quota_json(t).unwrap();
        assert!(approx(p.used_s, 45000.5));
        assert_eq!(p.total_s, 108000.0);
        assert_eq!(p.refresh_at.as_deref(), Some("2026-11-28T00:00:00Z"));
        assert_eq!(p.resource.as_deref(), Some("GPU"));
    }

    #[test]
    fn api_json_zero_use_is_omitted() {
        // proto3 omits zero values: this is the response the CLI 2.2.5 crashes on.
        let t = r#"{"quotaRefreshTime":"2026-11-28T00:00:00.123456789Z","gpuQuota":{"totalTimeAllowed":"108000s"}}"#;
        let p = parse_quota_json(t).unwrap();
        assert_eq!(p.used_s, 0.0);
        assert_eq!(p.total_s, 108000.0);
        assert_eq!(p.refresh_at.as_deref(), Some("2026-11-28T00:00:00Z"));
    }

    #[test]
    fn api_json_other_spellings() {
        let t = r#"{"quota_refresh_time":"2026-11-28 00:00:00","gpu_quota":{"time_used":3600,"total_time_allowed":{"seconds":"108000","nanos":500000000}}}"#;
        let p = parse_quota_json(t).unwrap();
        assert_eq!(p.used_s, 3600.0);
        assert!(approx(p.total_s, 108000.5));
        assert_eq!(p.refresh_at.as_deref(), Some("2026-11-28T00:00:00Z"));
        // No refresh time, empty GPU object -> zero allowance.
        let p = parse_quota_json(r#"{"gpuQuota":{}}"#).unwrap();
        assert_eq!((p.used_s, p.total_s, p.refresh_at.clone()), (0.0, 0.0, None));
        let q = from_parsed("api", p, 0, None);
        assert_eq!(q.source, "api");
        assert!(q.detail.unwrap().contains("0 h"));
    }

    #[test]
    fn api_json_failures() {
        assert!(parse_quota_json("").is_err());
        assert!(parse_quota_json("<html>").is_err());
        assert!(parse_quota_json("[]").is_err());
        assert!(parse_quota_json("{}").is_err());
        assert!(parse_quota_json(r#"{"gpuQuota":null}"#).is_err());
        assert!(parse_quota_json(r#"{"gpuQuota":"x"}"#).is_err());
        assert!(parse_quota_json(r#"{"gpuQuota":{"timeUsed":"soon"}}"#).is_err());
        assert!(parse_quota_json(r#"{"gpuQuota":{"timeUsed":-5}}"#).is_err());
        assert!(parse_quota_json(r#"{"gpuQuota":{"timeUsed":{"x":1}}}"#).is_err());
    }

    #[test]
    fn failures_are_actionable_and_redacted() {
        assert!(cli_failure("AttributeError: 'NoneType' object has no attribute 'total_seconds'").contains("no GPU time"));
        assert!(cli_failure("kaggle: error: argument command: invalid choice: 'quota'").contains("pip install -U kaggle"));
        assert!(cli_failure("401 Client Error: Unauthorized").contains("Settings → Compute"));
        assert!(cli_failure("ValueError: not enough values to unpack (expected 2, got 1)").contains("update"));
        let r = redact("token KGAT_abc123 and secretkey99 leaked", "secretkey99");
        assert!(!r.contains("abc123") && !r.contains("secretkey99"));
    }
}
