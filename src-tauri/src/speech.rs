//! Speech written down on this PC, by TinyASR (vendor/tinyasr). The recording never leaves the PC.
//!
//! The model files come once from Hugging Face, when the user asks for a language: about 35 MB for a pack of related
//! languages. Each is checked against the hash below before it is used. While somebody speaks, the audio comes in
//! small pieces; each sentence is written down when it ends, so little is left to do when the person stops.
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{Receiver, Sender};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use base64::Engine as _;
use futures_util::StreamExt;
use serde::Serialize;
use sha2::{Digest, Sha256};
use tauri::ipc::Channel;
use tauri::State;
use tinyasr::{lid, Files, Models, Transcription, Word, DEFAULT_BEAM};

use crate::commands::CmdResult;
use crate::dictation::{fail, DictationError};
use crate::state::SharedState;

/// One fixed revision: the hashes belong to it.
const FROM: &str = "https://huggingface.co/TelegramMessenger/TinyASR/resolve/0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239/models";
const RATE: usize = tinyasr::SAMPLE_RATE as usize;
/// The page stops at five minutes; anything after this is not kept.
const MAX_SAMPLES: usize = 6 * 60 * RATE;
/// With several languages to choose from, this much is heard before one is chosen.
const HEAR_FIRST: usize = 5 * RATE;
/// The model takes about 100 MB of memory: it goes when nobody has dictated for a while.
const KEEP: Duration = Duration::from_secs(5 * 60);
/// No file is larger than this unpacked.
const MAX_UNPACKED: u64 = 120 * 1024 * 1024;

/// A file as it is kept, unpacked. Hugging Face has it as `name`.gz: `bytes` and `sha256` are of that.
struct File { name: &'static str, bytes: u64, sha256: &'static str }
struct Pack { file: File, langs: &'static [&'static str] }

/// Finds speech in the sound.
const VAD: File = File { name: "silero_vad.onnx", bytes: 1_936_861, sha256: "4f4fd094f7d05a852d037c5c190c91fd2c0b87047f4f788da63ad7322e7fbc13" };
/// Tells which language is spoken.
const LID: File = File { name: "tinylid.bin", bytes: 3_877_996, sha256: "40237963d6012b31ac8a62a3efe887f0a1a1a07ed6dd99bf0b3e48b739029876" };
const PACKS: &[Pack] = &[
    Pack { file: File { name: "en-es-it-pt.tzf", bytes: 32_201_841, sha256: "7f2dcfcf16abd076769291aff538afa48ae08697c1ec69b90c7b9896f28b2e20" }, langs: &["en", "es", "it", "pt"] },
    Pack { file: File { name: "hi-mr-ur.tzf", bytes: 31_845_582, sha256: "e3e961db0dfb0fc7508b70015280a1e7aae97d5a458840ca08b7d475e59a94ed" }, langs: &["hi", "mr", "ur"] },
    Pack { file: File { name: "ar.tzf", bytes: 31_288_180, sha256: "ab77dcb6a17fd2b4b0d0ecf1534f6b1147ab28dbabcd6e5a4c4340bdd5eeb4e3" }, langs: &["ar"] },
    Pack { file: File { name: "fa.tzf", bytes: 35_815_690, sha256: "88dce8f9af55e337f325834222808017fe5764a35e5a8ac52375b4779808e71f" }, langs: &["fa"] },
    Pack { file: File { name: "bn.tzf", bytes: 35_834_382, sha256: "acf676cdf33b97072f83224a5af7af105f1a4d86d7e448b6a4afc5d387cba791" }, langs: &["bn"] },
    Pack { file: File { name: "zh.tzf", bytes: 37_248_428, sha256: "533cd1ccf30fc6f4e0308dfa81f80f0323bacc51a927c1850a24e7a8e176bb59" }, langs: &["zh"] },
    Pack { file: File { name: "yue.tzf", bytes: 39_728_127, sha256: "8e7cce5aed5c546930259bb7f0eb5073b72194c2a403775b5b30e00c32fec29e" }, langs: &["yue"] },
    Pack { file: File { name: "fr-de.tzf", bytes: 32_274_593, sha256: "bad824503ae2250abab9004e36e863746e540209e01200a2294314e185a6b226" }, langs: &["fr", "de"] },
    Pack { file: File { name: "id-ms.tzf", bytes: 31_307_736, sha256: "5f4dc3a9a59b4ffbac3dfcef3cbd487c1859cb3967f38c1400e7a85230ae7eac" }, langs: &["id", "ms"] },
    Pack { file: File { name: "ja.tzf", bytes: 38_764_152, sha256: "a45ae9ceefd835f445129186d305162ee40a2c7603b2c8bd762e4a51cbb303d7" }, langs: &["ja"] },
    Pack { file: File { name: "ko.tzf", bytes: 37_771_646, sha256: "90628502ceb88b0d06f7d47a0d01f2a2c5be7ff5df940050c8a58837396a24f0" }, langs: &["ko"] },
    Pack { file: File { name: "en-ru-uk.tzf", bytes: 33_400_935, sha256: "5215d4e6c90b9c119f1267862d83833ba5b6ea9c28c5df4ebefe4265e26f2f53" }, langs: &["ru", "uk"] },
    Pack { file: File { name: "tr-az.tzf", bytes: 31_313_496, sha256: "8c24de3262e4615cb0734a32be7ebf9e48eaddf60d9a9bfd4f95d16bb0691a78" }, langs: &["tr", "az"] },
    Pack { file: File { name: "am.tzf", bytes: 36_730_123, sha256: "51a75b6df8bdc1b1d220015c5a9849499dfe63b8e1c59b7e9d4fa5777f6bb827" }, langs: &["am"] },
    Pack { file: File { name: "be.tzf", bytes: 36_771_925, sha256: "550c75a2e67f7d9a8f9a294a30d174ea3d4e6823035ce7905581f034c406f744" }, langs: &["be"] },
    Pack { file: File { name: "bg-sr-hr-bs-sl-mk.tzf", bytes: 36_792_910, sha256: "5a0818f88129b4ca15a6e5684901329a056661d9b8b8025d69ac8bb242d9d189" }, langs: &["bg", "sr", "hr", "bs", "sl", "mk"] },
    Pack { file: File { name: "el.tzf", bytes: 35_845_004, sha256: "d3f8672c1908d2bcc34c92ee33b32ea89deea0c0e94559b923d5b4a7f3cc2361" }, langs: &["el"] },
    Pack { file: File { name: "en-km.tzf", bytes: 30_127_841, sha256: "3c967ecf85208ef859f8610084df306b844f01a82f072aeda1413f960774d590" }, langs: &["km"] },
    Pack { file: File { name: "gu-bn-pa-si-or-as.tzf", bytes: 38_290_793, sha256: "5199fb8981ed019731d7baa1b078043607814b9c10ee76f0ef741a4583d9c83d" }, langs: &["gu", "pa", "si", "or", "as"] },
    Pack { file: File { name: "he.tzf", bytes: 37_799_563, sha256: "dcda824d137c690816796803af6dfccaab82beb3a1d9387e446803b12aa2d365" }, langs: &["he"] },
    Pack { file: File { name: "hu-fi-et.tzf", bytes: 37_774_766, sha256: "1a9748a89206e1dd0d34111d36e9c26e6ce81118da9258287601adcaaebca353" }, langs: &["hu", "fi", "et"] },
    Pack { file: File { name: "ka-hy.tzf", bytes: 36_813_389, sha256: "28977ea8f4dae34968e1bc8f717dc8c34773fdbad97e5991c4fa369e22e5d73b" }, langs: &["ka", "hy"] },
    Pack { file: File { name: "kk-ky.tzf", bytes: 37_766_858, sha256: "9af0bc3bb49824d7c5e02a9f81118b19d5d8984af75479a8ab18e8e0ccc7bd12" }, langs: &["kk", "ky"] },
    Pack { file: File { name: "ku.tzf", bytes: 36_787_158, sha256: "142e1985f19571e75761fecd7d40d27d67f6c21090e4245cdebbb28205b08ae8" }, langs: &["ku"] },
    Pack { file: File { name: "lt-lv.tzf", bytes: 36_807_639, sha256: "908d833e27a77289c20ff114b9567e45836d33eb7b79af037df649906b7d6991" }, langs: &["lt", "lv"] },
    Pack { file: File { name: "mn.tzf", bytes: 36_715_471, sha256: "4ad0c074a4996f2e7de27a96504b5967fb53dc218b1c701c7c7b34d87f50f295" }, langs: &["mn"] },
    Pack { file: File { name: "my.tzf", bytes: 35_838_550, sha256: "d0deec7b8c745e5f66424c3b98e745d300b0c5f881372a040216dfcbdffda7ce" }, langs: &["my"] },
    Pack { file: File { name: "nl-sv-no-da-is-af.tzf", bytes: 38_278_216, sha256: "f3953e13b986071c11fc333ae6d9ca973fc0a67e9364fb5203e4ac7082e8d234" }, langs: &["nl", "sv", "no", "da", "is", "af"] },
    Pack { file: File { name: "pl-cs-sk.tzf", bytes: 31_813_763, sha256: "66ecf9a7b787e9dc77e8b1eb56357e38f309101ea8c531825b34961f8da891fd" }, langs: &["pl", "cs", "sk"] },
    Pack { file: File { name: "ro-sq.tzf", bytes: 36_809_390, sha256: "3ded1e7a2330cf38ebabbf1521d90f91ab6f3c32fbf01be009910fc190546d91" }, langs: &["ro", "sq"] },
    Pack { file: File { name: "ta-te-kn-ml.tzf", bytes: 38_749_394, sha256: "650a602c38c3472f0edc7aed79419fa059dc1b8887dc2e49e2333503add04853" }, langs: &["ta", "te", "kn", "ml"] },
    Pack { file: File { name: "tg.tzf", bytes: 36_742_394, sha256: "362f72d70df36b7c7dfeb78b440165d2c3035468dcb39eed0997aa371ebe2f69" }, langs: &["tg"] },
    Pack { file: File { name: "th-lo.tzf", bytes: 36_804_870, sha256: "0293cfe94a3a344c308365e348570427d6436f7bcc737da961d69eedc4c2b7d8" }, langs: &["th", "lo"] },
    Pack { file: File { name: "tk.tzf", bytes: 36_778_359, sha256: "17c8a03f92f6a80f3d20536fea81b685b8fe801f7b2226c767cf0f27fb27c967" }, langs: &["tk"] },
    Pack { file: File { name: "tt-ba.tzf", bytes: 37_754_681, sha256: "3417ec872ce7cd9fff0935534a01d788d05b66d5c3e1b6c84f2b46d020442052" }, langs: &["tt", "ba"] },
    Pack { file: File { name: "uz.tzf", bytes: 34_192_838, sha256: "28593eb4d94907077162a508c3953913e25ee1ae7e1c49888812e86e4a955546" }, langs: &["uz"] },
    Pack { file: File { name: "vi.tzf", bytes: 36_794_068, sha256: "57435cb0ccc03aabd571b15fe550dcb5474f7abc75d4e7f541aaa7d5cf6d25fe" }, langs: &["vi"] },
];

fn pack_of(lang: &str) -> Option<&'static Pack> { PACKS.iter().find(|p| p.langs.contains(&lang)) }

/// The languages of a setting ("ur,en"), or None when one of them is not among the packs (Pashto).
fn chosen(language: &str) -> Option<Vec<(&'static str, &'static Pack)>> {
    language.split(',').map(str::trim).filter(|l| !l.is_empty())
        .map(|l| { let p = pack_of(l)?; Some((*p.langs.iter().find(|x| **x == l)?, p)) })
        .collect()
}

fn dir(state: &SharedState) -> PathBuf { state.data_dir.join("speech") }
fn here(dir: &Path, f: &File) -> bool { dir.join(f.name).is_file() }
fn ready(dir: &Path, p: &Pack) -> bool { here(dir, &p.file) && here(dir, &VAD) && here(dir, &LID) }

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> { m.lock().unwrap_or_else(|e| e.into_inner()) }

// ---------- the files ----------

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpeechLanguage {
    pub id: &'static str,
    /// Its files are on this PC.
    pub here: bool,
    /// What its own files would take to download now, and those that all languages share.
    pub bytes: u64,
    pub shared: u64,
    /// The languages that come and go together with it.
    pub with: Vec<&'static str>,
}

/// Every language this PC can write down by itself.
#[tauri::command]
pub fn speech_languages(state: State<'_, SharedState>) -> Vec<SpeechLanguage> {
    let dir = dir(&state);
    let shared: u64 = [&VAD, &LID].iter().filter(|f| !here(&dir, f)).map(|f| f.bytes).sum();
    PACKS.iter()
        .flat_map(|p| {
            let (is, own) = (ready(&dir, p), if here(&dir, &p.file) { 0 } else { p.file.bytes });
            p.langs.iter().map(move |l| SpeechLanguage { id: l, here: is, bytes: own, shared, with: p.langs.iter().copied().filter(|x| x != l).collect() })
        })
        .collect()
}

#[derive(Serialize, Clone, Copy)]
pub struct Progress { pub done: u64, pub total: u64 }

static STOP: tokio::sync::Notify = tokio::sync::Notify::const_new();
static ONE_DOWNLOAD: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Ends a download that is on its way. What came so far is thrown away.
#[tauri::command]
pub fn speech_download_stop() { STOP.notify_waiters(); }

/// Gets what `language` needs. Ends with "stopped" when the user stopped it.
#[tauri::command]
pub async fn speech_download(state: State<'_, SharedState>, language: String, on_progress: Channel<Progress>) -> CmdResult<()> {
    let Ok(_one) = ONE_DOWNLOAD.try_lock() else { return Err("Another language is being downloaded. Wait until it is done.".into()) };
    let langs = chosen(&language).filter(|l| !l.is_empty()).ok_or("This language cannot be written down on this PC.")?;
    let dir = dir(&state);
    std::fs::create_dir_all(&dir).map_err(|e| format!("Could not make a folder for the speech files: {e}"))?;
    let mut files: Vec<&'static File> = vec![&VAD, &LID];
    for (_, p) in langs {
        if !files.iter().any(|f| f.name == p.file.name) {
            files.push(&p.file);
        }
    }
    files.retain(|f| !here(&dir, f));
    let total = files.iter().map(|f| f.bytes).sum();
    let mut before = 0;
    for f in files {
        // Stop works at once, also while nothing arrives.
        tokio::select! {
            got = get(FROM, f, &dir, |done| { let _ = on_progress.send(Progress { done: before + done, total }); }) => got?,
            _ = STOP.notified() => return Err("stopped".into()),
        }
        before += f.bytes;
    }
    Ok(())
}

fn client(https_only: bool) -> reqwest::Result<reqwest::Client> {
    reqwest::Client::builder()
        .user_agent(concat!("Labmoss/", env!("CARGO_PKG_VERSION")))
        .https_only(https_only)
        .connect_timeout(Duration::from_secs(20))
        .read_timeout(Duration::from_secs(30))
        .redirect(reqwest::redirect::Policy::limited(5))
        .build()
}

/// One file: into memory (at most 40 MB), checked, unpacked beside its place and moved there. A file that is there is whole.
async fn get(from: &str, f: &'static File, dir: &Path, mut on: impl FnMut(u64)) -> Result<(), String> {
    const LOST: &str = "The connection to Hugging Face was lost. Check your internet, then try again.";
    let res = client(from.starts_with("https:")).map_err(|e| e.to_string())?.get(format!("{from}/{}.gz", f.name)).send().await.map_err(|_| LOST.to_string())?;
    if !res.status().is_success() {
        return Err(format!("Hugging Face did not give the speech files (error {}). Try again later.", res.status().as_u16()));
    }
    let mut packed = Vec::with_capacity(f.bytes as usize);
    let mut body = res.bytes_stream();
    let mut told = Instant::now();
    on(0);
    while let Some(part) = body.next().await {
        packed.extend_from_slice(&part.map_err(|_| LOST.to_string())?);
        if packed.len() as u64 > f.bytes {
            break;
        }
        if told.elapsed() > Duration::from_millis(120) {
            told = Instant::now();
            on(packed.len() as u64);
        }
    }
    on((packed.len() as u64).min(f.bytes));
    let to = dir.join(f.name);
    tokio::task::spawn_blocking(move || unpack(f, &packed, &to)).await.map_err(|e| e.to_string())?
}

fn unpack(f: &File, packed: &[u8], to: &Path) -> Result<(), String> {
    if packed.len() as u64 != f.bytes || format!("{:x}", Sha256::digest(packed)) != f.sha256 {
        return Err("The speech files did not arrive whole. Try again.".into());
    }
    let part = to.with_extension("part");
    let write = || -> std::io::Result<()> {
        let mut out = std::fs::File::create(&part)?;
        std::io::copy(&mut flate2::read::GzDecoder::new(packed).take(MAX_UNPACKED), &mut out)?;
        out.flush()?;
        out.sync_all()?;
        drop(out);
        std::fs::rename(&part, to)
    };
    write().map_err(|e| {
        let _ = std::fs::remove_file(&part);
        format!("Could not save the speech files: {e}")
    })
}

/// Deletes the files of a language (and of those that share them).
#[tauri::command]
pub async fn speech_remove(state: State<'_, SharedState>, language: String) -> CmdResult<()> {
    let dir = dir(&state);
    lock(&LOADED).take();
    for (_, p) in chosen(&language).unwrap_or_default() {
        let f = dir.join(p.file.name);
        if f.is_file() {
            std::fs::remove_file(f).map_err(|e| format!("Could not remove the speech files: {e}"))?;
        }
    }
    Ok(())
}

// ---------- listening ----------

struct Loaded { pack: &'static str, models: Arc<Models>, used: Instant }
static LOADED: Mutex<Option<Loaded>> = Mutex::new(None);

fn damaged(dir: &Path, pack: &Pack) -> DictationError {
    // Then the page offers the download again. Which of the two it was is not known, and the second one is small.
    let _ = std::fs::remove_file(dir.join(pack.file.name));
    let _ = std::fs::remove_file(dir.join(VAD.name));
    fail("model", "The speech files on this PC were damaged. Download them again.")
}

fn load(dir: &Path, pack: &'static Pack) -> Result<Arc<Models>, DictationError> {
    let mut at = lock(&LOADED);
    if let Some(l) = at.as_mut().filter(|l| l.pack == pack.file.name) {
        l.used = Instant::now();
        return Ok(l.models.clone());
    }
    *at = None; // never two in memory
    let read = |f: &File| std::fs::read(dir.join(f.name)).map_err(|_| fail("model", "The speech files are not on this PC. Download them first."));
    let (asr, vad) = (read(&pack.file)?, read(&VAD)?);
    let mut models = Models::load(Files { asr: &asr, vad: &vad }).map_err(|_| damaged(dir, pack))?;
    // Half the processor: a training run may need the rest.
    models.set_threads((std::thread::available_parallelism().map_or(2, |n| n.get()) / 2).clamp(1, 4));
    let models = Arc::new(models);
    *at = Some(Loaded { pack: pack.file.name, models: models.clone(), used: Instant::now() });
    Ok(models)
}

/// Lets go of the model when nobody dictated for a while.
fn unload_later() {
    if let Some(l) = lock(&LOADED).as_mut() {
        l.used = Instant::now();
    }
    std::thread::spawn(|| {
        std::thread::sleep(KEEP + Duration::from_secs(1));
        let mut at = lock(&LOADED);
        if at.as_ref().is_some_and(|l| l.used.elapsed() >= KEEP) {
            *at = None;
        }
    });
}

/// Which of the languages is spoken.
fn tell(dir: &Path, among: &[(&'static str, &'static Pack)], audio: &[f32]) -> (&'static str, &'static Pack) {
    let codes: Vec<&str> = among.iter().map(|(l, _)| *l).collect();
    let find = || -> Option<String> {
        let mut m = lid::Model::from_file(dir.join(LID.name)).map_err(|_| std::fs::remove_file(dir.join(LID.name))).ok()?;
        m.set_vad(&std::fs::read(dir.join(VAD.name)).ok()?).ok()?;
        m.detect(audio, &codes).map(|(l, _)| l)
    };
    let found = find();
    among.iter().copied().find(|(l, _)| Some(*l) == found.as_deref()).unwrap_or(among[0])
}

fn append(text: &mut String, words: &[Word]) {
    for w in words {
        if !w.join && !text.is_empty() && !text.ends_with(char::is_whitespace) {
            text.push(' ');
        }
        text.push_str(&w.text);
    }
}

type Answer = Result<String, DictationError>;
enum Msg { Audio(Vec<f32>), Finish(tokio::sync::oneshot::Sender<Answer>) }
struct Live { id: u64, to: Sender<Msg>, text: Arc<Mutex<String>> }
/// One person speaks at a time: a new dictation ends the one before.
static LIVE: Mutex<Option<Live>> = Mutex::new(None);
static NEXT: AtomicU64 = AtomicU64::new(1);
/// The dictation that somebody still waits for. Another number, and its thread ends before the next sentence.
static WANTED: AtomicU64 = AtomicU64::new(0);

/// The work of one dictation, on its own thread. It ends when the sender is dropped (cancelled).
fn listen(id: u64, dir: &Path, among: &[(&'static str, &'static Pack)], terms: &[String], rx: &Receiver<Msg>, so_far: &Mutex<String>) -> Option<(tokio::sync::oneshot::Sender<Answer>, Answer)> {
    let mut heard: Vec<f32> = Vec::new();
    let mut done = None;
    let mut failed = None;
    // With one language its model loads while the person begins to speak.
    if among.len() > 1 {
        while heard.len() < HEAR_FIRST && done.is_none() {
            match rx.recv().ok()? { Msg::Audio(a) => heard.extend(a), Msg::Finish(tx) => done = Some(tx) }
        }
    }
    let (lang, pack) = if among.len() > 1 { tell(dir, among, &heard) } else { among[0] };
    let models = load(dir, pack).map_err(|e| failed = Some(e)).ok();
    let mut writer = models.as_ref().and_then(|m| Transcription::new(m, lang, DEFAULT_BEAM).map_err(|_| failed = Some(damaged(dir, pack))).ok());
    if let Some(w) = writer.as_mut() {
        // The project's words are rare in ordinary speech.
        let terms: Vec<&str> = terms.iter().map(String::as_str).collect();
        w.set_context_phrases(&terms, tinyasr::DEFAULT_CONTEXT_SCORE);
        w.push(&heard);
    }
    let mut count = heard.len();
    drop(heard);
    let mut text = String::new();
    loop {
        if WANTED.load(Ordering::SeqCst) != id {
            return None;
        }
        // All that waits, before the next piece of work.
        while done.is_none() {
            let msg = match rx.try_recv() { Ok(m) => m, Err(std::sync::mpsc::TryRecvError::Empty) => break, Err(_) => return None };
            take(msg, &mut writer, &mut count, &mut done);
        }
        if let (Some(w), true) = (writer.as_mut(), done.is_some()) {
            w.finish();
        }
        match writer.as_mut().and_then(|w| w.next()) {
            Some(words) => {
                append(&mut text, &words);
                so_far.lock().unwrap_or_else(|e| e.into_inner()).clone_from(&text);
            }
            None if done.is_some() => break,
            None => take(rx.recv().ok()?, &mut writer, &mut count, &mut done),
        }
    }
    let answer = match failed {
        Some(e) => Err(e),
        None if text.trim().is_empty() => Err(fail("silent", "Nothing was heard in the recording. Check the microphone, then try again.")),
        None => Ok(text.trim().to_string()),
    };
    done.map(|tx| (tx, answer))
}

fn take(msg: Msg, writer: &mut Option<Transcription<'_>>, count: &mut usize, done: &mut Option<tokio::sync::oneshot::Sender<Answer>>) {
    match msg {
        Msg::Audio(a) if *count < MAX_SAMPLES => {
            *count += a.len();
            if let Some(w) = writer { w.push(&a); }
        }
        Msg::Audio(_) => {}
        Msg::Finish(tx) => *done = Some(tx),
    }
}

fn start(dir: PathBuf, language: &str, terms: Vec<String>) -> Result<u64, DictationError> {
    let mut among = chosen(language).ok_or_else(|| fail("model", "This language cannot be written down on this PC. Choose another one in Settings."))?;
    if among.is_empty() {
        among = PACKS.iter().flat_map(|p| p.langs.iter().map(move |l| (*l, p))).collect();
        among.retain(|(_, p)| ready(&dir, p));
    }
    if among.is_empty() || among.iter().any(|(_, p)| !ready(&dir, p)) {
        return Err(fail("model", "The speech files are not on this PC. Download them first."));
    }
    let id = NEXT.fetch_add(1, Ordering::SeqCst);
    WANTED.store(id, Ordering::SeqCst);
    let (to, rx) = std::sync::mpsc::channel();
    let text = Arc::new(Mutex::new(String::new()));
    let so_far = text.clone();
    std::thread::Builder::new()
        .name("dictation".into())
        .spawn(move || {
            // A panic drops the answer's sender, and the page is told.
            if let Some((tx, answer)) = listen(id, &dir, &among, &terms, &rx, &so_far) {
                let _ = tx.send(answer);
            }
            unload_later();
        })
        .map_err(|_| fail("other", "Dictation did not start. Try again."))?;
    *lock(&LIVE) = Some(Live { id, to, text });
    Ok(id)
}

const OVER: &str = "This dictation has ended. Start a new one.";

/// Begins to listen. `language`: one code, several with commas, or empty for any that is on this PC.
#[tauri::command]
pub fn speech_start(state: State<'_, SharedState>, language: String, terms: Vec<String>) -> Result<u64, DictationError> {
    start(dir(&state), &language, terms)
}

/// The next piece of sound (16 kHz, one channel, 16-bit), in base64. Gives back what is written down so far.
#[tauri::command]
pub fn speech_push(id: u64, pcm: String) -> Result<String, DictationError> {
    let bytes = base64::engine::general_purpose::STANDARD.decode(pcm).map_err(|_| fail("other", "The recording could not be read. Record it again."))?;
    let audio = bytes.chunks_exact(2).map(|b| i16::from_le_bytes([b[0], b[1]]) as f32 / 32768.0).collect();
    let at = lock(&LIVE);
    let live = at.as_ref().filter(|l| l.id == id).ok_or_else(|| fail("other", OVER))?;
    let _ = live.to.send(Msg::Audio(audio)); // a thread that broke off is told about at the end
    let text = lock(&live.text).clone();
    Ok(text)
}

/// The person stopped speaking: the whole text.
#[tauri::command]
pub async fn speech_finish(id: u64) -> Result<String, DictationError> {
    let live = lock(&LIVE).take_if(|l| l.id == id).ok_or_else(|| fail("other", OVER))?;
    let (tx, rx) = tokio::sync::oneshot::channel();
    let _ = live.to.send(Msg::Finish(tx));
    rx.await.unwrap_or_else(|_| Err(fail("other", "This could not be written down. Try again.")))
}

/// Ends it; what was heard is dropped.
#[tauri::command]
pub fn speech_cancel(id: u64) {
    let _ = WANTED.compare_exchange(id, 0, Ordering::SeqCst, Ordering::SeqCst);
    lock(&LIVE).take_if(|l| l.id == id);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn speech_languages_are_listed_once_with_real_hashes() {
        let mut all: Vec<&str> = PACKS.iter().flat_map(|p| p.langs.iter().copied()).collect();
        let n = all.len();
        all.sort();
        all.dedup();
        assert_eq!(all.len(), n);
        for f in PACKS.iter().map(|p| &p.file).chain([&VAD, &LID]) {
            assert!(f.sha256.len() == 64 && f.bytes > 1_000_000 && f.bytes < 41_000_000, "{}", f.name);
        }
        assert_eq!(chosen("ur, en").unwrap().iter().map(|(l, p)| (*l, p.file.name)).collect::<Vec<_>>(), [("ur", "hi-mr-ur.tzf"), ("en", "en-es-it-pt.tzf")]);
        assert!(chosen("ps,en").is_none(), "Pashto is not among them");
        assert!(chosen("").unwrap().is_empty());
    }

    fn gz(data: &[u8]) -> Vec<u8> {
        let mut e = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
        e.write_all(data).unwrap();
        e.finish().unwrap()
    }

    #[test]
    fn speech_files_that_are_not_whole_are_not_kept() {
        let tmp = std::env::temp_dir().join(format!("lf-speech-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&tmp).unwrap();
        let packed = gz(b"model");
        let sha: &'static str = Box::leak(format!("{:x}", Sha256::digest(&packed)).into_boxed_str());
        let f = File { name: "x.tzf", bytes: packed.len() as u64, sha256: sha };
        let to = tmp.join(f.name);
        let mut bad = packed.clone();
        bad[12] ^= 1;
        assert!(unpack(&f, &bad, &to).is_err() && unpack(&f, &packed[..9], &to).is_err());
        assert!(!to.exists());
        unpack(&f, &packed, &to).unwrap();
        assert_eq!(std::fs::read(&to).unwrap(), b"model");
        assert_eq!(std::fs::read_dir(&tmp).unwrap().count(), 1, "nothing half done is left");
        std::fs::remove_dir_all(&tmp).unwrap();
    }

    #[test]
    fn speech_needs_its_files() {
        let none = std::env::temp_dir().join("lf-speech-none");
        for l in ["", "en", "ps"] {
            assert_eq!(start(none.clone(), l, vec![]).unwrap_err().kind, "model");
        }
    }

    #[test]
    fn speech_words_join_as_written() {
        let w = |t: &str, join| Word { text: t.into(), start: 0.0, end: 0.0, join };
        let mut s = String::new();
        append(&mut s, &[w("Train", false), w("it.", false)]);
        append(&mut s, &[w("Then", false)]);
        assert_eq!(s, "Train it. Then");
        let mut s = String::new();
        append(&mut s, &[w("你", true), w("好", true)]);
        assert_eq!(s, "你好");
    }

    /// With the real files: LABMOSS_SPEECH_DIR holds the unpacked models and en.pcm, ur.pcm (16 kHz, 16-bit).
    #[tokio::test]
    #[ignore]
    async fn speech_real_recordings() {
        let dir = PathBuf::from(std::env::var("LABMOSS_SPEECH_DIR").unwrap());
        for (file, language, word) in [("en.pcm", "en", "satellite"), ("en.pcm", "ur,en", "satellite"), ("ur.pcm", "", "\u{0628}\u{0686}\u{06D2}")] {
            let t = Instant::now();
            let id = start(dir.clone(), language, vec!["CIFAR".into()]).unwrap();
            for part in std::fs::read(dir.join(file)).unwrap().chunks(8000) {
                speech_push(id, base64::engine::general_purpose::STANDARD.encode(part)).unwrap();
            }
            let text = speech_finish(id).await.unwrap();
            println!("{file} {language:?} {:?}: {text}", t.elapsed());
            assert!(text.contains(word), "{text}");
        }
        // Silence is not made into words.
        let id = start(dir.clone(), "en", vec![]).unwrap();
        speech_push(id, base64::engine::general_purpose::STANDARD.encode(vec![0u8; 64_000])).unwrap();
        assert_eq!(speech_finish(id).await.unwrap_err().kind, "silent");
        let id = start(dir, "en", vec![]).unwrap();
        speech_cancel(id);
        assert!(speech_push(id, String::new()).is_err());
    }
}
