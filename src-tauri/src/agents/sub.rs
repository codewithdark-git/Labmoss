//! Sub-agents: a nested tool loop with its own context, tools and model, used by the `delegate` tool.
//! The parent only sees the final answer, which keeps its context small (research and code exploration
//! are the token-heavy parts of a turn). Lookups are streamed as lines into the parent's tool card;
//! a call that writes or runs something is its own step in the chat, under the chat's approval rules.
//! An agent set to run on an installed CLI (Pi, Codex, …) is handed over to [`super::external`].
use serde_json::{json, Value};
use tokio_util::sync::CancellationToken;

use super::builtin::{guarded, tool_schemas, Gate, Tools, GATED};
use super::skills::{Access, AgentDef};
use crate::chats::TurnSink;
use crate::llm::{self, Provider};

/// Tool steps one sub-agent may take at the chat's effort level.
fn sub_max_steps(effort: &str) -> usize {
    match effort {
        "low" => 8,
        "high" => 20,
        "xhigh" => 28,
        "ultra" => 40,
        _ => 14,
    }
}
/// Characters of one tool result the sub-agent sees.
const SUB_RESULT_CAP: usize = 12_000;
/// Characters of the answer returned to the parent.
const ANSWER_CAP: usize = 8_000;

fn cap(s: &str, n: usize) -> String {
    if s.chars().count() <= n {
        return s.to_string();
    }
    format!("{}\n[... truncated]", s.chars().take(n).collect::<String>())
}

fn one_line(args: &Value) -> String {
    for k in ["query", "path", "url", "command", "paper", "dataset", "name", "run_id"] {
        if let Some(v) = args.get(k).and_then(Value::as_str) {
            return v.chars().take(80).collect();
        }
    }
    String::new()
}

/// Sub-agents that work at the same time.
pub(crate) const TOGETHER: usize = 4;

/// Whether this sub-agent can work next to others: it only reads, so two of them cannot get in each
/// other's way. One on an installed agent must also be allowed to start without asking (`Gate::external`).
pub(crate) fn can_share(def: &AgentDef) -> bool {
    def.access() == Access::Read
}

/// Where a sub-agent shows its steps: in the turn itself, or, when several work at once, through a
/// channel to the one task that writes the turn.
pub(crate) enum Report<'a> {
    Turn(&'a mut TurnSink),
    Shared(tokio::sync::mpsc::UnboundedSender<(String, String)>),
}

impl Report<'_> {
    fn log(&mut self, call_id: &str, text: &str) {
        match self {
            Report::Turn(s) => s.tool_update(call_id, "running", Some(text)),
            Report::Shared(tx) => {
                let _ = tx.send((call_id.to_string(), text.to_string()));
            }
        }
    }
}

/// Run one sub-agent to completion; `call_id` is the delegate step in `sink` that shows its progress.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn run(
    tools: &Tools,
    gate: &Gate,
    provider: &Provider,
    model: &str,
    effort: &str,
    def: &AgentDef,
    task: &str,
    cancel: &CancellationToken,
    mut report: Report<'_>,
    call_id: &str,
) -> Result<String, String> {
    let st = tools.state();
    if let Some(cli) = &def.runs_on {
        let (tx, mut rx) = tokio::sync::watch::channel(String::new());
        let run = super::external::run_task(tools.app(), st, cli, tools.project(), def, task, cancel, move |log| {
            let _ = tx.send(log);
        });
        tokio::pin!(run);
        return loop {
            tokio::select! {
                r = &mut run => break r.map(|a| cap(&a, ANSWER_CAP)),
                Ok(()) = rx.changed() => {
                    let log = rx.borrow_and_update().clone();
                    report.log(call_id, &log);
                }
            }
        };
    }
    // The agent's own provider and model, else the chat's.
    let own = def.provider_id.as_deref().map(|id| llm::get_provider(st, id)).transpose().map_err(|e| e.to_string())?;
    let model = match (&def.model, &own) {
        (Some(m), _) => m.clone(),
        (None, Some(p)) if p.id != provider.id => {
            crate::model_check::default_of(st, p).filter(|m| !m.is_empty()).ok_or_else(|| format!("The {} agent uses {}, which has no default model. Pick a model for the agent.", def.name, p.name))?
        }
        _ => model.to_string(),
    };
    let provider = own.as_ref().unwrap_or(provider);
    let mut model = model;
    let mut tried: Vec<String> = Vec::new();
    let mut asked_again = false;
    let max_steps = sub_max_steps(effort);
    let schemas: Vec<Value> =
        tool_schemas().into_iter().filter(|t| def.tools.iter().any(|n| t["function"]["name"] == n.as_str())).collect();
    // What every chat of the project starts with: the user's rules and what was learned before.
    let project = tools.project();
    let mut brief = String::new();
    let rules = project.settings.instructions.trim();
    if !rules.is_empty() {
        brief.push_str(&format!("\n\n## The user's instructions for this project\n{}", cap(rules, 2000)));
    }
    brief.push_str(&crate::memory::prompt_block(&crate::memory::list(st, &project.id).unwrap_or_default()));
    let system = format!(
        "{}\n\nYou are the \"{}\" sub-agent inside Labmoss, working for the main research agent on project \"{}\" \
         (folder {}). {} Work efficiently (at most {max_steps} tool steps), \
         then reply with your final answer only: it is returned verbatim to the main agent, so make it self-contained \
         and cite sources (arXiv ids, Hub repo ids, file paths with line numbers). Ask for independent reads and \
         searches in one reply: they run together. State what you checked and what you could not find; never guess.{brief}",
        def.prompt,
        def.name,
        tools.project_name(),
        tools.project_path(),
        match def.access() {
            Access::Read => "You cannot change files or launch runs.",
            Access::Write => "You can edit project files but not run anything.",
            Access::Run => "Commands run on this Windows PC; the user may have to approve them.",
        }
    );
    let mut messages = vec![json!({"role": "system", "content": system}), json!({"role": "user", "content": task})];
    let mut log = String::new();
    let mut circles = super::guard::LoopGuard::default();
    let mut closing = false;
    // What it found so far, for a report when it cannot finish.
    let mut notes: Vec<String> = Vec::new();
    let partial = |why: String, log: &str, notes: &[String]| -> Result<String, String> {
        if notes.is_empty() {
            return Err(why);
        }
        let tail: Vec<&str> = notes.iter().rev().take(3).rev().map(String::as_str).collect();
        Ok(cap(&format!("The sub-agent did not finish ({why}). Its steps:\n{log}\nIts last results, unchecked:\n{}", tail.join("\n---\n")), ANSWER_CAP))
    };
    // One more round than steps, for an answer that has to be asked for again.
    for step in 0..=max_steps + 1 {
        if cancel.is_cancelled() {
            return Err("Cancelled".into());
        }
        let tool_slice: &[Value] = if step < max_steps && !closing && !asked_again { &schemas } else { &[] };
        if step == max_steps {
            messages.push(json!({"role": "user", "content": "Step limit reached. Write your final answer now from what you found."}));
        }
        let c = match llm::stream_chat_guarded_effort(st, provider, &model, &messages, tool_slice, Some(effort), cancel, |_| {}).await {
            Ok(c) => c,
            Err(_) if cancel.is_cancelled() => return Err("Cancelled".into()),
            Err(e) if tried.is_empty() && e.is::<llm::ModelDown>() => {
                tried.push(model.clone());
                match e.downcast_ref::<llm::ModelDown>().and_then(|d| crate::model_check::replace(st, provider, &model, &tried, d)) {
                    Some(swap) => {
                        log.push_str(&format!("{}\n", swap.title()));
                        report.log(call_id, &log);
                        model = swap.to;
                        continue;
                    }
                    None => return partial(format!("{e:#}"), &log, &notes),
                }
            }
            Err(e) => return partial(format!("{e:#}"), &log, &notes),
        };
        if c.tool_calls.is_empty() || tool_slice.is_empty() {
            let answer = c.content.trim();
            if answer.is_empty() {
                // Once more, with the reason said. The last round has no tools, so it must be an answer.
                if !asked_again {
                    asked_again = true;
                    messages.push(json!({"role": "user", "content": EMPTY_AGAIN}));
                    log.push_str("The answer was empty; asked again\n");
                    report.log(call_id, &log);
                    continue;
                }
                return partial(empty_why(&model, c.finish_reason.as_deref(), !c.reasoning.trim().is_empty()), &log, &notes);
            }
            return Ok(cap(answer, ANSWER_CAP));
        }
        let calls: Vec<Value> = c
            .tool_calls
            .iter()
            .map(|t| json!({"id": t.id, "type": "function", "function": {"name": t.name, "arguments": if serde_json::from_str::<Value>(&t.arguments).map(|v| v.is_object()).unwrap_or(false) { t.arguments.clone() } else { "{}".to_string() }}}))
            .collect();
        let content = if c.content.trim().is_empty() { Value::Null } else { Value::String(c.content.clone()) };
        messages.push(json!({"role": "assistant", "content": content, "tool_calls": calls}));
        // Reads asked for together run together.
        let together: Vec<(&str, &str, Value)> = c
            .tool_calls
            .iter()
            // Only the reads before the first call that changes something: a read after a write must see the write.
            .take_while(|t| super::guard::READ_ONLY.contains(&t.name.as_str()))
            .filter(|t| !GATED.contains(&t.name.as_str()) && def.tools.iter().any(|n| n == &t.name))
            .filter_map(|t| serde_json::from_str::<Value>(&t.arguments).ok().filter(Value::is_object).map(|a| (t.id.as_str(), t.name.as_str(), a)))
            .collect();
        let mut ready: std::collections::HashMap<String, Result<String, String>> = Default::default();
        if together.len() > 1 {
            let all = futures_util::future::join_all(together.iter().map(|(_, n, a)| tools.execute(n, a, cancel)));
            tokio::select! {
                results = all => ready.extend(together.iter().map(|(id, _, _)| id.to_string()).zip(results)),
                _ = cancel.cancelled() => return Err("Cancelled".into()),
            }
        }
        let mut warn: Option<String> = None;
        for t in &c.tool_calls {
            let args: Value = serde_json::from_str(&t.arguments).ok().filter(Value::is_object).unwrap_or_else(|| json!({}));
            let allowed = def.tools.iter().any(|n| n == &t.name);
            // Anything that changes something is a step of its own, with the main agent's rules.
            if allowed && GATED.contains(&t.name.as_str()) {
                let id = format!("{call_id}-{step}-{}", t.id);
                let Report::Turn(sink) = &mut report else {
                    messages.push(json!({"role": "tool", "tool_call_id": t.id, "name": t.name, "content": "Error: not allowed while several sub-agents work at once."}));
                    continue;
                };
                sink.tool_start(&id, &t.name, &serde_json::to_string_pretty(&args).unwrap_or_default());
                let Some(text) = guarded(sink, tools, gate, &id, &t.name, &args, cancel).await else { return Err("Cancelled".into()) };
                log.push_str(&format!("{} {} {}\n", if text.starts_with("Error") || crate::agents::guard::refused(&text) { "✗" } else { "✓" }, t.name, one_line(&args)));
                sink.tool_update(call_id, "running", Some(&log));
                messages.push(json!({"role": "tool", "tool_call_id": t.id, "name": t.name, "content": cap(&text, SUB_RESULT_CAP)}));
                continue;
            }
            let result = if let Some(r) = ready.remove(&t.id) {
                r
            } else if allowed {
                tokio::select! {
                    r = tools.execute(&t.name, &args, cancel) => r,
                    _ = cancel.cancelled() => Err("Cancelled".into()),
                }
            } else {
                Err(format!("The {} sub-agent cannot use {}.", def.name, t.name))
            };
            let (mark, text) = match result {
                Ok(o) => ("✓", o),
                Err(e) => ("✗", format!("Error: {e}")),
            };
            log.push_str(&format!("{mark} {} {}\n", t.name, one_line(&args)));
            report.log(call_id, &log);
            if mark == "✓" {
                notes.push(format!("{} {}: {}", t.name, one_line(&args), cap(&text, 1500)));
            }
            if let Some(w) = circles.note(&t.name, &args.to_string(), &text) {
                warn = Some(w);
            }
            messages.push(json!({"role": "tool", "tool_call_id": t.id, "name": t.name, "content": cap(&text, SUB_RESULT_CAP)}));
        }
        if let Some(w) = warn {
            closing = circles.warnings >= super::guard::GIVE_UP;
            messages.push(json!({"role": "user", "content": w}));
        }
    }
    partial("it used all its steps".into(), &log, &notes)
}

const EMPTY_AGAIN: &str =
    "Your answer was empty. Write your final answer now, in plain text, from what you found. If you found nothing, say what you looked for and where. No tools can be called now.";

/// Why there is no answer, for the main agent and the user.
fn empty_why(model: &str, finish: Option<&str>, thought: bool) -> String {
    let why = match finish {
        Some("length") if thought => "it used its whole output limit for thinking",
        Some("length") => "it reached its output limit before the answer",
        Some("content_filter") => "the provider's content filter held it back",
        _ if thought => "it only thought and never wrote an answer",
        _ => "the model sent no text",
    };
    format!("{model} returned an empty answer twice: {why}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn step_limit_grows_with_effort() {
        let steps: Vec<usize> = ["low", "medium", "high", "xhigh", "ultra"].iter().map(|e| sub_max_steps(e)).collect();
        assert_eq!(steps, [8, 14, 20, 28, 40]);
        assert_eq!(sub_max_steps(""), 14);
    }

    #[test]
    fn an_empty_answer_names_its_reason() {
        assert_eq!(empty_why("a/m", Some("length"), true), "a/m returned an empty answer twice: it used its whole output limit for thinking");
        assert!(empty_why("a/m", Some("stop"), false).ends_with("the model sent no text"));
    }
}
