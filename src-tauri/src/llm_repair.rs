//! Fixes for what models and servers get slightly wrong, so a slip does not cost another request:
//! tool arguments of the wrong type or name, and "the conversation is too long" refusals.

use crate::llm::ToolCall;
use regex::Regex;
use serde_json::{json, Value};
use std::sync::LazyLock;

// ---------------------------------------------------------------------------
// Tool arguments
// ---------------------------------------------------------------------------

/// How edit_file is called, for a model that left something out.
pub const EDIT_FORM: &str = "edit_file needs path and edits, a list with old_text and new_text in every entry, for example: \
{\"path\": \"src/train.py\", \"edits\": [{\"old_text\": \"lr = 1e-3\", \"new_text\": \"lr = 3e-4\"}]}. \
old_text is copied from the file exactly as read_file shows it, without the line numbers. To write a whole file, use write_file";

/// Names other agents use for the same tool.
const TOOL_ALIASES: &[(&str, &str)] = &[
    ("bash", "run_shell"),
    ("shell", "run_shell"),
    ("terminal", "run_shell"),
    ("run_command", "run_shell"),
    ("execute_command", "run_shell"),
    ("grep", "search_files"),
    ("ls", "list_files"),
    ("read", "read_file"),
    ("cat", "read_file"),
    ("view", "read_file"),
    ("write", "write_file"),
    ("create_file", "write_file"),
    ("edit", "edit_file"),
    ("str_replace", "edit_file"),
    ("web_fetch", "fetch_url"),
    ("webfetch", "fetch_url"),
    ("websearch", "web_search"),
];

/// Names other agents use for the same argument. Used only when the tool has the second name, does
/// not have the first, and the call left the second out.
const KEY_ALIASES: &[(&str, &str)] = &[
    ("file_path", "path"),
    ("filepath", "path"),
    ("filename", "path"),
    ("file", "path"),
    ("directory", "path"),
    ("dir", "path"),
    ("cmd", "command"),
    ("contents", "content"),
    ("file_text", "content"),
    ("regex", "pattern"),
    ("link", "url"),
];

const EDIT_ALIASES: &[(&str, &str)] = &[
    ("old_string", "old_text"),
    ("new_string", "new_text"),
    ("old_str", "old_text"),
    ("new_str", "new_text"),
    ("oldText", "old_text"),
    ("newText", "new_text"),
    ("replaceAll", "replace_all"),
];

fn spec<'a>(tools: &'a [Value], name: &str) -> Option<&'a Value> {
    tools.iter().map(|t| &t["function"]).find(|f| f["name"].as_str() == Some(name))
}

/// Put a call right where its meaning is clear. A missing value is never invented and cut-off JSON
/// is never completed. Returns what was changed; the approval and the tool see the repaired call.
pub fn repair_call(call: &mut ToolCall, tools: &[Value]) -> Vec<String> {
    let mut notes = Vec::new();
    if spec(tools, &call.name).is_none() {
        let asked = call.name.trim().to_ascii_lowercase();
        let known = tools.iter().filter_map(|t| t["function"]["name"].as_str()).find(|n| *n == asked);
        let alias = TOOL_ALIASES.iter().find(|(a, _)| *a == asked).map(|(_, t)| *t).filter(|t| spec(tools, t).is_some());
        let Some(name) = known.or(alias) else { return notes };
        notes.push(format!("{} → {name}", call.name));
        call.name = name.to_string();
    }
    let schema = spec(tools, &call.name).map(|f| f["parameters"].clone()).unwrap_or(Value::Null);
    let Ok(mut args) = serde_json::from_str::<Value>(call.arguments.trim()) else { return notes };
    // The whole object sent as text.
    if let Some(inner) = args.as_str().and_then(|s| serde_json::from_str::<Value>(s).ok()).filter(Value::is_object) {
        args = inner;
        notes.push("arguments".into());
    }
    if !args.is_object() {
        return notes;
    }
    rename(&mut args, &schema, KEY_ALIASES, &mut notes);
    if call.name == "edit_file" {
        edits_shape(&mut args, &mut notes);
    }
    fix_object(&mut args, &schema, "", &mut notes, 0);
    if !notes.is_empty() {
        call.arguments = args.to_string();
    }
    notes
}

fn rename(args: &mut Value, schema: &Value, aliases: &[(&str, &str)], notes: &mut Vec<String>) {
    let Some(o) = args.as_object_mut() else { return };
    let props = &schema["properties"];
    for (from, to) in aliases {
        if props.get(to).is_some() && props.get(from).is_none() && !o.contains_key(*to) {
            if let Some(v) = o.remove(*from) {
                o.insert(to.to_string(), v);
                notes.push(format!("{from} → {to}"));
            }
        }
    }
}

/// `edit_file` takes a list of edits. One edit written at the top level becomes a list of one.
fn edits_shape(args: &mut Value, notes: &mut Vec<String>) {
    let item = json!({"properties": {"old_text": {}, "new_text": {}, "replace_all": {}}});
    if let Some(list) = args["edits"].as_str().and_then(|s| serde_json::from_str::<Value>(s).ok()) {
        args["edits"] = list;
        notes.push("edits".into());
    }
    if args["edits"].is_object() {
        args["edits"] = json!([args["edits"].take()]);
        notes.push("edits".into());
    }
    if let Some(list) = args["edits"].as_array_mut() {
        for e in list {
            rename(e, &item, EDIT_ALIASES, notes);
        }
        return;
    }
    rename(args, &item, EDIT_ALIASES, notes);
    let Some(o) = args.as_object_mut() else { return };
    // Indexing above may have added an empty `edits`.
    o.remove("edits");
    if o.contains_key("old_text") && o.contains_key("new_text") {
        let mut e = serde_json::Map::new();
        for k in ["old_text", "new_text", "replace_all"] {
            if let Some(v) = o.remove(k) {
                e.insert(k.into(), v);
            }
        }
        o.insert("edits".into(), json!([e]));
        notes.push("edits".into());
    }
}

fn types(schema: &Value) -> Vec<&str> {
    match &schema["type"] {
        Value::String(s) => vec![s.as_str()],
        Value::Array(a) => a.iter().filter_map(Value::as_str).collect(),
        _ => Vec::new(),
    }
}

fn fix_object(v: &mut Value, schema: &Value, path: &str, notes: &mut Vec<String>, depth: usize) {
    let Some(o) = v.as_object_mut().filter(|_| depth < 6) else { return };
    let required: Vec<&str> = schema["required"].as_array().map(|r| r.iter().filter_map(Value::as_str).collect()).unwrap_or_default();
    let closed = schema["additionalProperties"] == Value::Bool(false);
    let keys: Vec<String> = o.keys().cloned().collect();
    for k in keys {
        let sub = schema["properties"].get(&k);
        let at = if path.is_empty() { k.clone() } else { format!("{path}.{k}") };
        let null_extra = o[&k].is_null() && !required.contains(&k.as_str()) && sub.is_some_and(|s| !types(s).contains(&"null"));
        if null_extra || (closed && sub.is_none()) {
            o.remove(&k);
            notes.push(format!("dropped {at}"));
            continue;
        }
        if let (Some(sub), Some(val)) = (sub, o.get_mut(&k)) {
            fix_value(val, sub, &at, notes, depth);
        }
    }
}

fn fix_value(v: &mut Value, schema: &Value, at: &str, notes: &mut Vec<String>, depth: usize) {
    let want = types(schema);
    let fits = |v: &Value| {
        want.iter().any(|t| match *t {
            "string" => v.is_string(),
            "boolean" => v.is_boolean(),
            "integer" => v.as_f64().is_some_and(|f| f.fract() == 0.0),
            "number" => v.is_number(),
            "array" => v.is_array(),
            "object" => v.is_object(),
            "null" => v.is_null(),
            _ => true,
        })
    };
    if !want.is_empty() && !fits(v) {
        let text = v.as_str().map(|s| s.trim().to_string());
        let mut fixed: Option<Value> = None;
        for t in &want {
            fixed = match (*t, &text) {
                ("integer", Some(s)) => s.replace('_', "").parse::<i64>().ok().map(|n| json!(n)),
                ("number", Some(s)) => s.parse::<f64>().ok().filter(|f| f.is_finite()).map(|n| json!(n)),
                ("boolean", Some(s)) => match s.to_ascii_lowercase().as_str() {
                    "true" | "yes" => Some(json!(true)),
                    "false" | "no" => Some(json!(false)),
                    _ => None,
                },
                ("array", Some(s)) if s.starts_with('[') => serde_json::from_str(s).ok(),
                ("object", Some(s)) if s.starts_with('{') => serde_json::from_str(s).ok(),
                ("string", None) if v.is_number() || v.is_boolean() => Some(json!(v.to_string())),
                // A JSON file's content sent as an object.
                ("string", None) if v.is_object() || v.is_array() => serde_json::to_string_pretty(v).ok().map(Value::String),
                _ => None,
            };
            if fixed.is_some() {
                break;
            }
        }
        // One item where a list is wanted.
        if fixed.is_none() && want.contains(&"array") && !v.is_null() {
            let item = types(&schema["items"]);
            let ok = item.is_empty() || (item.contains(&"string") && v.is_string()) || (item.contains(&"object") && v.is_object());
            if ok {
                fixed = Some(json!([v.clone()]));
            }
        }
        if let Some(f) = fixed {
            *v = f;
            notes.push(at.to_string());
        }
    }
    // "Local" for "local".
    if let (Some(s), Some(opts)) = (v.as_str(), schema["enum"].as_array()) {
        if !opts.iter().any(|o| o.as_str() == Some(s)) {
            let same: Vec<&str> = opts.iter().filter_map(Value::as_str).filter(|o| o.eq_ignore_ascii_case(s.trim())).collect();
            if let [one] = same[..] {
                *v = json!(one);
                notes.push(at.to_string());
            }
        }
    }
    if let Some(list) = v.as_array_mut() {
        for (i, x) in list.iter_mut().enumerate() {
            fix_value(x, &schema["items"], &format!("{at}[{i}]"), notes, depth + 1);
        }
    } else if v.is_object() {
        fix_object(v, schema, at, notes, depth + 1);
    }
}

// ---------------------------------------------------------------------------
// Conversation too long
// ---------------------------------------------------------------------------

/// A refusal because the request does not fit the model's context window.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Overflow {
    /// The model's whole window, when the server names it.
    pub limit: Option<usize>,
    /// Tokens in the prompt, when the server names them.
    pub prompt: Option<usize>,
}

impl Overflow {
    /// The prompt itself fits: how much room is left for the answer.
    pub fn room(&self) -> Option<usize> {
        let left = self.limit?.checked_sub(self.prompt?)?.checked_sub(64)?;
        (left >= 512).then_some(left)
    }
}

/// Read a refusal. Must be asked before any other guess about a 400: these texts often contain the
/// words "max_tokens", "tools" or "functions" too.
pub fn overflow(code: u16, body: &str) -> Option<Overflow> {
    static WINDOW: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?:context (?:length|size|window)|n_ctx|maximum model length|max_model_len)[^0-9]{0,40}([0-9][0-9,]*)").expect("regex")
    });
    static PROMPT: LazyLock<Vec<Regex>> = LazyLock::new(|| {
        [
            r"([0-9][0-9,]*) (?:tokens )?(?:in|from) the (?:messages|input|prompt)",
            r"([0-9][0-9,]*) (?:input|prompt) tokens",
            r#"n_prompt_tokens"?\s*[:=]\s*([0-9][0-9,]*)"#,
            r"request \(([0-9][0-9,]*) tokens\)",
            r"(?:prompt|input)[^0-9]{0,40}?([0-9][0-9,]*) tokens",
            r"messages resulted in ([0-9][0-9,]*) tokens",
        ]
        .iter()
        .map(|p| Regex::new(p).expect("regex"))
        .collect()
    });
    const SAYS: &[&str] = &[
        "context length",
        "context_length_exceeded",
        "context window",
        "context size",
        "exceed_context_size",
        "maximum model length",
        "max_model_len",
        "prompt is too long",
        "prompt too long",
        "input is too long",
        "input length",
        "too many input tokens",
        "reduce the length of the messages",
        "n_ctx",
    ];
    if !matches!(code, 400 | 413 | 422 | 500) {
        return None;
    }
    let t = body.to_lowercase();
    if ["per minute", "rate limit", "rate_limit", "quota", "tpm"].iter().any(|w| t.contains(w)) {
        return None;
    }
    if !SAYS.iter().any(|s| t.contains(s)) {
        return None;
    }
    let num = |r: &Regex| r.captures(&t).and_then(|c| c[1].replace(',', "").parse::<usize>().ok());
    Some(Overflow { limit: num(&WINDOW).filter(|n| *n >= 512), prompt: PROMPT.iter().find_map(num) })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tools() -> Vec<Value> {
        let f = |n: &str, p: Value| json!({"type": "function", "function": {"name": n, "parameters": p}});
        vec![
            f("read_file", json!({"type": "object", "properties": {"path": {"type": "string"}, "offset": {"type": "integer"}, "pages": {"type": "string"}}, "required": ["path"]})),
            f("write_file", json!({"type": "object", "properties": {"path": {"type": "string"}, "content": {"type": "string"}}, "required": ["path", "content"]})),
            f("run_shell", json!({"type": "object", "properties": {"command": {"type": "string"}, "shell": {"type": "string", "enum": ["cmd", "powershell"]}}, "required": ["command"], "additionalProperties": false})),
            f("save_paper", json!({"type": "object", "properties": {"title": {"type": "string"}, "authors": {"type": "array", "items": {"type": "string"}}, "open": {"type": "boolean"}}})),
            f("edit_file", json!({"type": "object", "properties": {"path": {"type": "string"}, "edits": {"type": "array", "items": {"type": "object", "properties": {"old_text": {"type": "string"}, "new_text": {"type": "string"}, "replace_all": {"type": "boolean"}}, "required": ["old_text", "new_text"]}}}, "required": ["path", "edits"]})),
        ]
    }

    fn fix(name: &str, args: &str) -> (String, Value, usize) {
        let mut c = ToolCall { id: "1".into(), name: name.into(), arguments: args.into() };
        let n = repair_call(&mut c, &tools()).len();
        (c.name, serde_json::from_str(&c.arguments).unwrap_or(Value::String(c.arguments)), n)
    }

    #[test]
    fn wrong_types_and_names_are_put_right() {
        for (name, args, want_name, want) in [
            ("read_file", r#"{"path":"a.py","offset":"20"}"#, "read_file", json!({"path": "a.py", "offset": 20})),
            ("read_file", r#"{"path":"a.pdf","pages":3,"offset":null}"#, "read_file", json!({"path": "a.pdf", "pages": "3"})),
            ("read", r#"{"file_path":"a.py"}"#, "read_file", json!({"path": "a.py"})),
            ("bash", r#"{"cmd":"dir","shell":"CMD","why":"look"}"#, "run_shell", json!({"command": "dir", "shell": "cmd"})),
            ("save_paper", r#"{"title":"T","authors":"A","open":"true"}"#, "save_paper", json!({"title": "T", "authors": ["A"], "open": true})),
            ("save_paper", r#"{"title":"T","authors":"[\"A\",\"B\"]"}"#, "save_paper", json!({"title": "T", "authors": ["A", "B"]})),
            ("read_file", r#""{\"path\":\"a.py\"}""#, "read_file", json!({"path": "a.py"})),
        ] {
            let (n, v, count) = fix(name, args);
            assert_eq!((n.as_str(), &v), (want_name, &want), "{args}");
            assert!(count > 0);
        }
    }

    #[test]
    fn good_calls_and_text_are_left_alone() {
        for (name, args) in [
            ("write_file", r#"{"path":"a.json","content":"{\"a\": 1}"}"#),
            ("write_file", r#"{"path":"n.txt","content":"42"}"#),
            ("read_file", r#"{"path":"a.py","offset":3}"#),
            // A missing value is not made up, and cut-off JSON is not completed.
            ("read_file", r#"{"offset":3}"#),
            ("write_file", r#"{"path":"a.py","content":"impo"#),
            ("no_such_tool", r#"{"path":"a.py"}"#),
        ] {
            let mut c = ToolCall { id: "1".into(), name: name.into(), arguments: args.into() };
            assert!(repair_call(&mut c, &tools()).is_empty(), "{args}");
            assert_eq!((c.name.as_str(), c.arguments.as_str()), (name, args));
        }
    }

    #[test]
    fn every_way_to_write_an_edit() {
        let want = json!({"path": "a.py", "edits": [{"old_text": "a", "new_text": "b"}]});
        for args in [
            r#"{"path":"a.py","old_text":"a","new_text":"b"}"#,
            r#"{"file_path":"a.py","old_string":"a","new_string":"b"}"#,
            r#"{"path":"a.py","edits":{"old_text":"a","new_text":"b"}}"#,
            r#"{"path":"a.py","edits":"[{\"old_text\":\"a\",\"new_text\":\"b\"}]"}"#,
            r#"{"path":"a.py","edits":[{"oldText":"a","newText":"b"}]}"#,
        ] {
            assert_eq!(fix("edit_file", args).1, want, "{args}");
        }
        let ok = r#"{"path":"a.py","edits":[{"old_text":"a","new_text":"b"}]}"#;
        assert_eq!(fix("edit_file", ok), ("edit_file".into(), want, 0));
        // Half an edit stays incomplete, so the model is told.
        assert!(fix("edit_file", r#"{"path":"a.py","old_text":"a"}"#).1.get("edits").is_none());
    }

    #[test]
    fn too_long_is_recognised() {
        let some = |limit, prompt| Some(Overflow { limit, prompt });
        for (body, want) in [
            ("This model's maximum context length is 32768 tokens. However, you requested 40000 tokens (35904 in the messages, 4096 in the completion). Please reduce the length of the messages or completion.", some(Some(32768), Some(35904))),
            ("'max_tokens' or 'max_completion_tokens' is too large: 8192. This model's maximum context length is 32768 tokens and your request has 30000 input tokens (8192 > 32768 - 30000).", some(Some(32768), Some(30000))),
            ("This model's maximum context length is 128000 tokens. However, your messages resulted in 130000 tokens (120000 in the messages, 10000 in the functions). Please reduce the length of the messages or functions.", some(Some(128000), Some(120000))),
            (r#"{"error":{"code":400,"message":"the request exceeds the available context size, try increasing it","type":"exceed_context_size_error","n_prompt_tokens":5000,"n_ctx":4096}}"#, some(Some(4096), Some(5000))),
            ("prompt is too long", some(None, None)),
        ] {
            assert_eq!(overflow(400, body), want, "{body}");
        }
        assert_eq!(overflow(400, "maximum context length is 32768 tokens and your request has 30000 input tokens").unwrap().room(), Some(2704));
        assert_eq!(overflow(400, "maximum context length is 32768 tokens and your request has 40000 input tokens").unwrap().room(), None);
    }

    #[test]
    fn other_refusals_are_not_too_long() {
        assert_eq!(overflow(400, "This model does not support tools"), None);
        assert_eq!(overflow(400, "max_tokens is not supported, use max_completion_tokens"), None);
        assert_eq!(overflow(400, "Rate limit: context length tokens per minute exceeded"), None);
        assert_eq!(overflow(429, "maximum context length is 10 tokens"), None);
    }
}
