//! Chat turn engine. Agents stream normalized parts into a `TurnSink`, which
//! persists the whole assistant message on a throttle and broadcasts it to the UI
//! (event "chat://update", payload = Message). The UI replaces, never merges.
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{AppHandle, Emitter};
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

use crate::db::{self, Chat, Message, Part, Project};
use crate::state::{SharedState, TurnHandle};

pub const MAX_TOOL_OUTPUT: usize = 24_000;

/// What the UI shows for a chat. Broadcast as "chat://status".
/// state: "idle" | "thinking" | "running_tools" | "waiting_approval" | "waiting_run" | "paused" | "error"
/// "paused": the last turn was cut off or held back; nothing happens until the user writes.
#[derive(Debug, Clone, Serialize, serde::Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ChatStatus {
    pub chat_id: String,
    pub state: String,
    pub message: String,
    pub updated_at: i64,
}

/// Record + broadcast a chat's status.
pub fn emit_status(app: &AppHandle, state: &SharedState, chat_id: &str, st: &str, message: &str) {
    let s = ChatStatus { chat_id: chat_id.to_string(), state: st.to_string(), message: message.to_string(), updated_at: db::now_ms() };
    state.chat_status.lock().unwrap().insert(chat_id.to_string(), s.clone());
    let _ = app.emit("chat://status", &s);
}

/// Record a status without broadcasting it (startup, before the page listens).
pub fn set_status_quiet(state: &SharedState, chat_id: &str, st: &str, message: &str) {
    let s = ChatStatus { chat_id: chat_id.to_string(), state: st.to_string(), message: message.to_string(), updated_at: db::now_ms() };
    state.chat_status.lock().unwrap().insert(chat_id.to_string(), s);
}

/// Chats the user has written in since the app started. Only these may take turns on their
/// own when background work finishes; after a restart nothing continues until the user asks.
static ARMED: std::sync::LazyLock<std::sync::Mutex<std::collections::HashSet<String>>> =
    std::sync::LazyLock::new(Default::default);

pub fn is_armed(chat_id: &str) -> bool {
    ARMED.lock().unwrap().contains(chat_id)
}

/// Show background events in a chat without starting a turn: the cards are saved, the
/// notices count as delivered, and the chat is paused until the user writes.
pub fn post_notices(
    app: &AppHandle,
    state: &SharedState,
    chat_id: &str,
    parts: Vec<Part>,
    notice_ids: &[String],
    reason: &str,
) -> anyhow::Result<()> {
    let id = db::new_id("turn");
    db::mark_notices_delivered(state, notice_ids, &id)?;
    let msg = Message {
        id: db::new_id("msg"),
        chat_id: chat_id.to_string(),
        role: "user".into(),
        parts,
        created_at: db::now_ms(),
        hidden: true,
    };
    db::save_message(state, &msg)?;
    // An interrupted turn stays the reason the chat is paused.
    let keep = state.chat_status.lock().unwrap().get(chat_id).filter(|s| s.state == "paused").map(|s| s.message.clone());
    let reason = keep.as_deref().unwrap_or(reason);
    db::log_turn_start(state, &id, chat_id, "notice");
    db::log_turn_end(state, &id, "paused", Some(reason));
    let _ = app.emit("chat://update", &msg);
    emit_status(app, state, chat_id, "paused", reason);
    Ok(())
}

/// Why a turn started.
#[derive(Debug, Clone, PartialEq)]
pub enum TurnOrigin {
    /// The user sent a message.
    User,
    /// Labmoss delivered background notices (run finished, …). The ids are marked
    /// delivered with this turn's id before the agent runs, so each is delivered once.
    Notice { notice_ids: Vec<String> },
}

impl TurnOrigin {
    pub fn label(&self) -> &'static str {
        match self {
            TurnOrigin::User => "user",
            TurnOrigin::Notice { .. } => "notice",
        }
    }
}

/// Keep head and tail of long tool output.
pub fn cap_output(s: &str) -> String {
    cap_to(s, MAX_TOOL_OUTPUT)
}

pub fn cap_to(s: &str, max: usize) -> String {
    if s.len() <= max {
        return s.to_string();
    }
    let half = max / 2;
    let mut head_end = half;
    while !s.is_char_boundary(head_end) {
        head_end -= 1;
    }
    let mut tail_start = s.len() - half;
    while !s.is_char_boundary(tail_start) {
        tail_start += 1;
    }
    format!(
        "{}\n\n… [{} bytes omitted] …\n\n{}",
        &s[..head_end],
        tail_start - head_end,
        &s[tail_start..]
    )
}

pub struct TurnSink {
    app: AppHandle,
    state: SharedState,
    pub msg: Message,
    last_flush: Instant,
    last_save: Instant,
    /// A question of this turn got no answer in time.
    unanswered: bool,
    /// Set for work inside a turn (a sub-agent on a CLI): updates go here instead of the chat.
    watch: Option<Box<dyn Fn(&Message) + Send + Sync>>,
}

impl TurnSink {
    pub fn new(app: AppHandle, state: SharedState, msg: Message) -> Self {
        Self { app, state, msg, last_flush: Instant::now() - Duration::from_secs(1), last_save: Instant::now() - Duration::from_secs(5), unanswered: false, watch: None }
    }

    /// A sink that is never saved or shown as a message; `watch` sees every update.
    pub fn detached(app: AppHandle, state: SharedState, watch: impl Fn(&Message) + Send + Sync + 'static) -> Self {
        let msg = Message { role: "assistant".into(), ..Default::default() };
        Self { watch: Some(Box::new(watch)), ..Self::new(app, state, msg) }
    }

    /// Where the message stands now, for [`TurnSink::rollback`].
    pub fn mark(&self) -> (usize, usize) {
        let tail = match self.msg.parts.last() {
            Some(Part::Text { text } | Part::Reasoning { text }) => text.len(),
            _ => 0,
        };
        (self.msg.parts.len(), tail)
    }

    /// Drop the text streamed since `mark` (an answer that was cut off and starts over).
    pub fn rollback(&mut self, (parts, tail): (usize, usize)) {
        self.msg.parts.truncate(parts);
        if let Some(Part::Text { text } | Part::Reasoning { text }) = self.msg.parts.last_mut() {
            text.truncate(tail);
        }
        self.flush(true);
    }

    pub fn text_delta(&mut self, s: &str) {
        if s.is_empty() {
            return;
        }
        if let Some(Part::Text { text }) = self.msg.parts.last_mut() {
            text.push_str(s);
        } else {
            self.msg.parts.push(Part::Text { text: s.to_string() });
        }
        self.flush(false);
    }

    /// Take back the last `bytes` of the answer so far.
    pub fn take_back(&mut self, mut bytes: usize) {
        while let Some(Part::Text { text }) = self.msg.parts.last_mut().filter(|_| bytes > 0) {
            if text.len() > bytes {
                let mut keep = text.len() - bytes;
                while !text.is_char_boundary(keep) {
                    keep -= 1;
                }
                text.truncate(keep);
                break;
            }
            bytes -= text.len();
            self.msg.parts.pop();
        }
        self.flush(true);
    }

    pub fn reasoning_delta(&mut self, s: &str) {
        if s.is_empty() {
            return;
        }
        if let Some(Part::Reasoning { text }) = self.msg.parts.last_mut() {
            text.push_str(s);
        } else {
            self.msg.parts.push(Part::Reasoning { text: s.to_string() });
        }
        self.flush(false);
    }

    /// Add a tool call (status "running"), or update name/input if the id exists.
    pub fn tool_start(&mut self, id: &str, name: &str, input: &str) {
        for p in self.msg.parts.iter_mut() {
            if let Part::Tool { id: pid, name: pname, input: pinput, .. } = p {
                if pid == id {
                    *pname = name.to_string();
                    *pinput = input.to_string();
                    self.flush(false);
                    return;
                }
            }
        }
        self.msg.parts.push(Part::Tool {
            id: id.to_string(),
            name: name.to_string(),
            input: input.to_string(),
            output: None,
            status: "running".into(),
            started_at: Some(crate::db::now_ms()),
            ended_at: None,
            waited_ms: None,
        });
        self.flush(true);
    }

    /// status: "running" | "done" | "error" | "denied" | "pending_approval"
    pub fn tool_update(&mut self, id: &str, status: &str, output: Option<&str>) {
        let mut forced = true;
        for p in self.msg.parts.iter_mut() {
            if let Part::Tool { id: pid, status: pst, output: pout, started_at, ended_at, waited_ms, .. } = p {
                if pid == id {
                    let now = crate::db::now_ms();
                    if pst == "pending_approval" && status != "pending_approval" {
                        *waited_ms = started_at.map(|s| (now - s).max(0));
                    }
                    match status {
                        // Approval wait is not work time: the clock starts when the call runs.
                        "running" if pst == "pending_approval" => *started_at = Some(now),
                        // Nothing ran: no time was spent on it.
                        "denied" => (*started_at, *ended_at) = (Some(now), Some(now)),
                        "done" | "error" => *ended_at = Some(now),
                        _ => {}
                    }
                    // More output of a running step is progress, like text.
                    forced = !(status == "running" && pst == "running");
                    *pst = status.to_string();
                    if let Some(o) = output {
                        *pout = Some(cap_output(o));
                    }
                }
            }
        }
        self.flush(forced);
    }

    pub fn error(&mut self, text: &str) {
        self.msg.parts.push(Part::Error { text: text.to_string() });
        self.flush(true);
    }

    /// Persist + broadcast. Throttled to ~12/s unless forced.
    pub fn flush(&mut self, force: bool) {
        if !force && self.last_flush.elapsed() < Duration::from_millis(80) {
            return;
        }
        self.last_flush = Instant::now();
        if let Some(w) = &self.watch {
            w(&self.msg);
            return;
        }
        // Drawn at once, stored less often: writing a long answer to the database again for every few
        // words holds up everything else that uses it. Every step's start and end is stored right away.
        if force || self.last_save.elapsed() >= Duration::from_secs(1) {
            self.last_save = Instant::now();
            let _ = db::save_message(&self.state, &self.msg);
        }
        let _ = self.app.emit("chat://update", &self.msg);
    }

    /// Ask the user to approve tool call `call_id`; No on deny or cancel. `alone` when nobody may be at the
    /// PC (AutoResearch): no answer in time is a no as well, so one question does not hold up the loop until
    /// the morning. Once nobody answered, later questions of the turn wait only briefly.
    pub async fn ask(&mut self, call_id: &str, cancel: &CancellationToken, alone: bool) -> Answer {
        self.tool_update(call_id, "pending_approval", None);
        emit_status(&self.app, &self.state, &self.msg.chat_id, "waiting_approval", "Waiting for your approval");
        let (tx, rx) = oneshot::channel();
        {
            let mut turns = self.state.turns.lock().unwrap();
            if let Some(t) = turns.get_mut(&self.msg.chat_id) {
                t.approvals.insert(call_id.to_string(), tx);
            } else {
                return Answer::No;
            }
        }
        let wait = if self.unanswered { ASK_AGAIN } else { ASK_ALONE };
        let answer = tokio::select! {
            r = rx => if r.unwrap_or(false) { Answer::Yes } else { Answer::No },
            _ = cancel.cancelled() => Answer::No,
            _ = tokio::time::sleep(wait), if alone => Answer::Nobody,
        };
        if answer == Answer::Nobody {
            self.unanswered = true;
            if let Some(t) = self.state.turns.lock().unwrap().get_mut(&self.msg.chat_id) {
                t.approvals.remove(call_id);
            }
        }
        match answer {
            Answer::Yes => self.tool_update(call_id, "running", None),
            Answer::No => self.tool_update(call_id, "denied", Some("Denied by user")),
            Answer::Nobody => self.tool_update(call_id, "denied", Some("Not run: nobody answered, so the loop went on without it.")),
        }
        emit_status(&self.app, &self.state, &self.msg.chat_id, "running_tools", "Working");
        answer
    }
}

/// How long an AutoResearch loop waits for an answer, and after one that did not come.
const ASK_ALONE: Duration = Duration::from_secs(120);
const ASK_AGAIN: Duration = Duration::from_secs(20);

/// What came of asking for approval.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Answer {
    Yes,
    No,
    /// Nobody answered in time.
    Nobody,
}

/// Everything an agent adapter needs for one turn.
pub struct TurnCtx {
    pub app: AppHandle,
    pub state: SharedState,
    pub chat: Chat,
    pub project: Project,
    /// Prior messages, NOT including the new user message.
    pub history: Vec<Message>,
    /// Text of the new user message (for notice turns: the hidden notice text).
    pub user_text: String,
    pub cancel: CancellationToken,
    pub sink: TurnSink,
    /// Why this turn started. Notice turns should report only what is new.
    pub origin: TurnOrigin,
    /// The previous turn was cut off, or results arrived while the chat was paused.
    pub resuming: bool,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct TurnDone {
    chat_id: String,
    turn_id: String,
    error: Option<String>,
}

/// Start a turn from a user message. Returns the turn id immediately; output streams via events.
pub fn start_turn(app: AppHandle, state: SharedState, chat_id: &str, text: String) -> anyhow::Result<String> {
    start_turn_with(app, state, chat_id, vec![Part::Text { text }], false, TurnOrigin::User)
}

/// Start a turn whose new user message has the given parts. `hidden` messages (notice
/// deliveries) are shown compactly in the UI. The agent sees the message's text parts.
pub fn start_turn_with(
    app: AppHandle,
    state: SharedState,
    chat_id: &str,
    parts: Vec<Part>,
    hidden: bool,
    origin: TurnOrigin,
) -> anyhow::Result<String> {
    let text: String = parts
        .iter()
        .filter_map(|p| match p {
            Part::Text { text } => Some(text.as_str()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("
");
    if crate::lifecycle::quitting() {
        anyhow::bail!("Labmoss is closing");
    }
    let mut chat = db::get_chat(&state, chat_id)?;
    let project = db::get_project(&state, &chat.project_id)?;
    // Reserve the chat's turn slot atomically: a user send and a notice delivery that
    // race must not both start. Released below on any setup error.
    let turn_id = db::new_id("turn");
    let cancel = CancellationToken::new();
    {
        let mut turns = state.turns.lock().unwrap();
        if turns.contains_key(chat_id) {
            anyhow::bail!("A turn is already running in this chat");
        }
        turns.insert(
            chat_id.to_string(),
            TurnHandle { turn_id: turn_id.clone(), cancel: cancel.clone(), approvals: Default::default(), inbox: vec![] },
        );
    }
    let setup = (|| -> anyhow::Result<_> {
        let history = db::list_messages(&state, chat_id)?;
        if let TurnOrigin::Notice { notice_ids } = &origin {
            db::mark_notices_delivered(&state, notice_ids, &turn_id)?;
        }
        Ok(history)
    })();
    let resuming = crate::lifecycle::is_paused(&state, chat_id);
    if origin == TurnOrigin::User {
        ARMED.lock().unwrap().insert(chat_id.to_string());
    }
    let history = match setup {
        Ok(h) => h,
        Err(e) => {
            state.turns.lock().unwrap().remove(chat_id);
            return Err(e);
        }
    };
    let now = db::now_ms();
    let user = Message {
        id: db::new_id("msg"),
        chat_id: chat_id.to_string(),
        role: "user".into(),
        parts,
        created_at: now,
        hidden,
    };
    if let Err(e) = db::save_message(&state, &user) {
        state.turns.lock().unwrap().remove(chat_id);
        return Err(e.into());
    }
    let _ = app.emit("chat://update", &user);
    if origin == TurnOrigin::User && (chat.title.trim().is_empty() || chat.title == "New chat") {
        chat.title = text.lines().next().unwrap_or("").chars().take(60).collect();
        chat.updated_at = now;
        let _ = db::upsert_chat(&state, &chat); // title only; never block the turn
    }
    let assistant = Message {
        id: db::new_id("msg"),
        chat_id: chat_id.to_string(),
        role: "assistant".into(),
        parts: vec![],
        created_at: now + 1,
        hidden: false,
    };
    db::log_turn_start(&state, &turn_id, chat_id, origin.label());
    emit_status(
        &app,
        &state,
        chat_id,
        "thinking",
        if matches!(origin, TurnOrigin::Notice { .. }) { "Reviewing new results" } else { "Thinking" },
    );
    let mut sink = TurnSink::new(app.clone(), state.clone(), assistant);
    sink.flush(true);
    let ctx = TurnCtx {
        app: app.clone(),
        state: state.clone(),
        chat: chat.clone(),
        project,
        history,
        user_text: text,
        cancel: cancel.clone(),
        sink,
        origin,
        resuming,
    };
    let tid = turn_id.clone();
    let cid = chat_id.to_string();
    tauri::async_runtime::spawn(async move {
        let agent = ctx.chat.agent.clone();
        let result = if crate::agents::is_builtin(&agent) {
            crate::agents::builtin::run_turn(ctx).await
        } else {
            crate::agents::external::run_turn(ctx).await
        };
        // The connection never came back: the chat waits for the user, like after a restart.
        let lost = matches!(&result, Err(e) if e.is::<crate::llm::ConnectionLost>());
        let error = match result {
            Ok(outcome) => {
                if let Some(sid) = outcome.native_session_id {
                    if let Ok(mut c) = db::get_chat(&state, &cid) {
                        c.native_session_id = Some(sid);
                        c.updated_at = db::now_ms();
                        let _ = db::upsert_chat(&state, &c);
                    }
                }
                None
            }
            Err(e) => Some(format!("{e:#}")),
        };
        // Quitting: lifecycle has already recorded the turn as interrupted.
        if crate::lifecycle::quitting() {
            return;
        }
        let left = state.turns.lock().unwrap().remove(&cid).map(|t| t.inbox).unwrap_or_default();
        db::log_turn_end(&state, &tid, if lost { "paused" } else if error.is_some() { "failed" } else { "done" }, error.as_deref());
        // The agent may have parked itself on a run (wait_for_run sets "waiting_run"); keep that.
        let waiting = state
            .chat_status
            .lock()
            .unwrap()
            .get(&cid)
            .map(|s| s.state == "waiting_run")
            .unwrap_or(false);
        if lost {
            emit_status(&app, &state, &cid, "paused", "The connection was lost while the agent was working");
        } else if error.is_some() {
            emit_status(&app, &state, &cid, "error", error.as_deref().unwrap_or("Failed"));
        } else if !waiting {
            emit_status(&app, &state, &cid, "idle", "");
        }
        let ended_well = error.is_none() && !cancel.is_cancelled();
        let _ = app.emit("chat://done", TurnDone { chat_id: cid.clone(), turn_id: tid, error });
        // Written too late for this turn: it starts the next one, or goes back to the message box.
        if !left.is_empty() {
            let text = left.into_iter().map(|(_, t)| t).collect::<Vec<_>>().join("\n\n");
            if !ended_well || start_turn(app.clone(), state.clone(), &cid, text.clone()).is_err() {
                let _ = app.emit("chat://unsent", serde_json::json!({ "chatId": cid, "text": text }));
            }
        }
        // Deliver any notices that arrived while this turn was running.
        crate::outbox::kick(&app, &state);
    });
    Ok(turn_id)
}

/// What an adapter reports at the end of a turn. On error, adapters should
/// also call `sink.error(..)` so the failure is visible in the transcript.
#[derive(Default)]
pub struct TurnOutcome {
    pub native_session_id: Option<String>,
}

/// Leave a message for the running turn. Returns its id, or None when nothing is running.
pub fn say(state: &SharedState, chat_id: &str, text: String) -> Option<String> {
    let mut turns = state.turns.lock().unwrap();
    let t = turns.get_mut(chat_id)?;
    let id = db::new_id("say");
    t.inbox.push((id.clone(), text));
    Some(id)
}

/// Take what the user wrote since the last step.
pub fn heard(state: &SharedState, chat_id: &str) -> Vec<(String, String)> {
    state.turns.lock().unwrap().get_mut(chat_id).map(|t| std::mem::take(&mut t.inbox)).unwrap_or_default()
}

pub fn stop_turn(state: &SharedState, chat_id: &str) {
    if let Some(t) = state.turns.lock().unwrap().get(chat_id) {
        t.cancel.cancel();
    }
}

pub fn approve(state: &SharedState, chat_id: &str, call_id: &str, ok: bool) -> bool {
    let mut turns = state.turns.lock().unwrap();
    if let Some(t) = turns.get_mut(chat_id) {
        if let Some(tx) = t.approvals.remove(call_id) {
            return tx.send(ok).is_ok();
        }
    }
    false
}
