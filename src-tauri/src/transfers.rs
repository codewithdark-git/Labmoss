//! Every download and upload Labmoss does, in one list: how much is done of how much, how fast and
//! how long is left. The right panel and the run cards show it; `transfer://update` carries changes.

use std::collections::BTreeMap;
use std::process::ExitStatus;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{LazyLock, Mutex, OnceLock};
use std::time::{Duration, Instant};

use regex::Regex;
use serde::Serialize;
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncRead, AsyncReadExt};

const EMIT_EVERY: Duration = Duration::from_millis(400);

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Info {
    pub id: u64,
    /// "download" | "upload"
    pub kind: &'static str,
    pub what: String,
    /// "Kaggle", "Hugging Face" or a host name.
    pub place: String,
    pub run_id: Option<String>,
    pub done: u64,
    /// Unknown for some Kaggle downloads.
    pub total: Option<u64>,
    /// Bytes per second.
    pub speed: Option<u64>,
    pub left_s: Option<u64>,
    /// What happens around the transfer itself, like "Unpacking".
    pub note: Option<String>,
    /// "active" | "done" | "stopped"
    pub state: &'static str,
    pub started_at: i64,
}

/// Sends a change to the page. A callback, not the app handle itself: a global handle would link the
/// window code into the unit tests, which then cannot start.
static SEND: OnceLock<Box<dyn Fn(&Info) + Send + Sync>> = OnceLock::new();
static ACTIVE: LazyLock<Mutex<BTreeMap<u64, Info>>> = LazyLock::new(Default::default);
static NEXT: AtomicU64 = AtomicU64::new(1);

pub fn init(app: AppHandle) {
    let _ = SEND.set(Box::new(move |i| {
        let _ = app.emit("transfer://update", i);
    }));
}

fn emit(i: &Info) {
    if let Some(send) = SEND.get() {
        send(i);
    }
}

/// One transfer. Dropped without [`Transfer::finish`] it counts as stopped.
pub struct Transfer {
    id: u64,
    started: Instant,
    /// Bytes that were there already when it (re)started: they say nothing about the speed.
    base: AtomicU64,
    ok: AtomicBool,
    sent: Mutex<Option<Instant>>,
    bars: Mutex<Bars>,
}

impl Transfer {
    pub fn start(kind: &'static str, what: &str, place: &str, run_id: Option<&str>, total: Option<u64>) -> Self {
        let id = NEXT.fetch_add(1, Ordering::Relaxed);
        let info = Info {
            id,
            kind,
            what: what.to_string(),
            place: place.to_string(),
            run_id: run_id.map(str::to_string),
            done: 0,
            total: total.filter(|t| *t > 0),
            speed: None,
            left_s: None,
            note: None,
            state: "active",
            started_at: crate::db::now_ms(),
        };
        emit(&info);
        ACTIVE.lock().unwrap_or_else(|e| e.into_inner()).insert(id, info);
        Self {
            id,
            started: Instant::now(),
            base: AtomicU64::new(u64::MAX),
            ok: AtomicBool::new(false),
            sent: Mutex::new(None),
            bars: Mutex::new(Bars::default()),
        }
    }

    fn change(&self, now: bool, f: impl FnOnce(&mut Info)) {
        let mut all = ACTIVE.lock().unwrap_or_else(|e| e.into_inner());
        let Some(i) = all.get_mut(&self.id) else { return };
        f(i);
        let copy = i.clone();
        drop(all);
        let mut sent = self.sent.lock().unwrap_or_else(|e| e.into_inner());
        if now || sent.is_none_or(|t| t.elapsed() >= EMIT_EVERY) {
            *sent = Some(Instant::now());
            emit(&copy);
        }
    }

    pub fn at(&self, done: u64) {
        let _ = self.base.compare_exchange(u64::MAX, done, Ordering::Relaxed, Ordering::Relaxed);
        let base = self.base.load(Ordering::Relaxed);
        let secs = self.started.elapsed().as_secs_f64();
        self.change(false, |i| {
            i.done = i.total.map_or(done, |t| done.min(t));
            (i.speed, i.left_s) = pace(i.done, i.total, base, secs);
        });
    }

    pub fn note(&self, note: &str) {
        self.change(true, |i| {
            i.note = Some(note.to_string());
            i.speed = None;
            i.left_s = None;
        });
    }

    /// Feed one line of a program's output. True when it was a progress bar.
    fn line(&self, line: &str) -> bool {
        let total = ACTIVE.lock().unwrap_or_else(|e| e.into_inner()).get(&self.id).and_then(|i| i.total);
        let done = {
            let mut b = self.bars.lock().unwrap_or_else(|e| e.into_inner());
            match b.feed(line, total) {
                Some(d) => d,
                None => return line.contains("%|"),
            }
        };
        self.at(done);
        true
    }

    pub fn finish(&self) {
        self.ok.store(true, Ordering::Relaxed);
    }
}

impl Drop for Transfer {
    fn drop(&mut self) {
        let Some(mut i) = ACTIVE.lock().unwrap_or_else(|e| e.into_inner()).remove(&self.id) else { return };
        let ok = self.ok.load(Ordering::Relaxed);
        i.state = if ok { "done" } else { "stopped" };
        i.speed = None;
        i.left_s = None;
        if ok {
            i.done = i.total.unwrap_or(i.done);
        }
        emit(&i);
    }
}

/// (bytes per second, seconds left), once there is enough to go by.
fn pace(done: u64, total: Option<u64>, base: u64, secs: f64) -> (Option<u64>, Option<u64>) {
    let moved = done.saturating_sub(base) as f64;
    if secs < 2.0 || moved < 1024.0 {
        return (None, None);
    }
    let speed = moved / secs;
    let left = total.filter(|t| *t > done).map(|t| ((t - done) as f64 / speed).round() as u64);
    (Some(speed as u64), left)
}

/// The tqdm bars the Kaggle CLI and huggingface_hub print, added up over their files.
#[derive(Default)]
struct Bars {
    /// (label, done, total)
    files: Vec<(String, f64, f64)>,
}

impl Bars {
    /// Bytes done over all files so far, when the line is a bar that counts bytes.
    fn feed(&mut self, line: &str, total: Option<u64>) -> Option<u64> {
        static BAR: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(r"^(.*?)\s*\d{1,3}%\|[^|]*\|\s*([\d.]+)\s*([kKMGT]?)i?B?\s*/\s*([\d.]+)\s*([kKMGT]?)").expect("regex")
        });
        let c = BAR.captures(line.trim())?;
        let n = |v: &str, unit: &str| {
            let k = match unit { "k" | "K" => 1, "M" => 2, "G" => 3, "T" => 4, _ => 0 };
            v.parse::<f64>().ok().map(|x| x * 1024f64.powi(k))
        };
        let (done, size) = (n(&c[2], &c[3])?, n(&c[4], &c[5]).filter(|s| *s > 0.0)?);
        let label = c[1].trim().trim_end_matches(':').to_string();
        // Newer Hugging Face versions print one bar for everything, next to bars per file.
        if label.starts_with("Processing Files") {
            return Some(match total {
                Some(t) => (t as f64 * (done / size).min(1.0)) as u64,
                None => done as u64,
            });
        }
        if label.starts_with("New Data Upload") {
            return None;
        }
        match self.files.iter_mut().rev().find(|f| f.0 == label) {
            // The same name with another size, or starting over, is the next file.
            Some(f) if f.2 == size && done >= f.1 => f.1 = done,
            _ => self.files.push((label, done, size)),
        }
        // Everything before the newest file of a name is finished.
        let sum = self.files.iter().enumerate().map(|(i, f)| if self.files[i + 1..].iter().any(|g| g.0 == f.0) { f.2 } else { f.1 }).sum::<f64>();
        Some(total.map_or(sum as u64, |t| (sum as u64).min(t)))
    }
}

/// Wait for a program and collect what it prints. With a transfer, its progress bars feed the
/// transfer and stay out of the text.
pub async fn output(mut child: tokio::process::Child, t: Option<&Transfer>) -> std::io::Result<(ExitStatus, String, String)> {
    let (out, err) = (child.stdout.take(), child.stderr.take());
    let (a, b, s) = tokio::join!(collect(out, t), collect(err, t), child.wait());
    Ok((s?, a?, b?))
}

async fn collect<R: AsyncRead + Unpin>(r: Option<R>, t: Option<&Transfer>) -> std::io::Result<String> {
    let Some(mut r) = r else { return Ok(String::new()) };
    let mut buf = Vec::new();
    let Some(t) = t else {
        r.read_to_end(&mut buf).await?;
        return Ok(String::from_utf8_lossy(&buf).into_owned());
    };
    let mut text = String::new();
    let mut chunk = [0u8; 4096];
    let mut take = |line: &[u8]| {
        let line = String::from_utf8_lossy(line);
        if !line.trim().is_empty() && !t.line(&line) {
            text.push_str(&line);
            text.push('\n');
        }
    };
    loop {
        let n = r.read(&mut chunk).await?;
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&chunk[..n]);
        while let Some(p) = buf.iter().position(|b| matches!(b, b'\n' | b'\r')) {
            let line: Vec<u8> = buf.drain(..=p).collect();
            take(&line[..p]);
        }
    }
    take(&buf);
    Ok(text)
}

#[tauri::command]
pub fn list_transfers() -> Vec<Info> {
    ACTIVE.lock().unwrap_or_else(|e| e.into_inner()).values().cloned().collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    const MB: u64 = 1024 * 1024;

    #[test]
    fn pace_ignores_what_was_there_before() {
        assert_eq!(pace(60 * MB, Some(100 * MB), 50 * MB, 10.0), (Some(MB), Some(40)));
        assert_eq!(pace(60 * MB, None, 50 * MB, 10.0), (Some(MB), None));
        assert_eq!(pace(60 * MB, Some(100 * MB), 50 * MB, 1.0), (None, None));
        assert_eq!(pace(50 * MB, Some(100 * MB), 50 * MB, 10.0), (None, None));
    }

    #[test]
    fn kaggle_bars_add_up_over_files() {
        let mut b = Bars::default();
        assert_eq!(b.feed("  0%|          | 0.00/10.0M [00:00<?, ?B/s]", Some(14 * MB)), Some(0));
        assert_eq!(b.feed(" 50%|#####     | 5.00M/10.0M [00:01<00:01, 5.0MB/s]", Some(14 * MB)), Some(5 * MB));
        assert_eq!(b.feed("100%|##########| 10.0M/10.0M [00:02<00:00, 5.0MB/s]", Some(14 * MB)), Some(10 * MB));
        assert_eq!(b.feed(" 50%|#####     | 2.00M/4.00M [00:00<00:00, 5.0MB/s]", Some(14 * MB)), Some(12 * MB));
        assert_eq!(b.feed("Starting upload for file a.csv", None), None);
    }

    #[test]
    fn hub_bars() {
        let mut b = Bars::default();
        assert_eq!(b.feed("Processing Files (0 / 2)      :  25%|██▌       | 25.0MB / 100MB, 9.1MB/s", Some(200 * MB)), Some(50 * MB));
        assert_eq!(b.feed("New Data Upload               :  25%|██▌       | 25.0MB / 100MB, 9.1MB/s", Some(200 * MB)), None);
        let mut b = Bars::default();
        b.feed("a.bin:  50%|█████     | 5.00M/10.0M [00:01<00:01]", None);
        assert_eq!(b.feed("b.bin:  50%|█████     | 1.00M/2.00M [00:01<00:01]", None), Some(6 * MB));
    }

    #[test]
    fn a_transfer_is_listed_until_it_ends() {
        let t = Transfer::start("download", "test-only", "Kaggle", None, Some(100));
        t.at(500);
        let find = || list_transfers().into_iter().find(|i| i.what == "test-only");
        assert_eq!(find().map(|i| (i.done, i.state)), Some((100, "active")));
        t.finish();
        drop(t);
        assert_eq!(find(), None);
    }
}
