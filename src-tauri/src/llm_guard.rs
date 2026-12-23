//! Open-model robustness for the LLM client (G0, G2, G5):
//! - repair tool calls that leaked into `content` (JSON, `<tool_call>`, fenced, `functions.x(...)`, Kimi / GLM / Qwen XML),
//! - validate tool-call arguments against the tool's JSON schema,
//! - normalize tool-call ids (in a completion and in history),
//! - per-endpoint counters and the `diagnostics/llm.jsonl` log,
//! - the request limiter (one token bucket per provider) and the retry timing,
//! - the known-model context/output table.
//!
//! Everything here is synchronous or cancellable; no std Mutex is held across an `.await`.
use std::collections::{HashMap, HashSet};
use std::io::Write;
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

use regex::Regex;
use serde::Serialize;
use serde_json::{json, Value};
use tokio_util::sync::CancellationToken;

use crate::llm::ToolCall;
use crate::state::AppState;

// ---------------------------------------------------------------------------
// Tool-call ids
// ---------------------------------------------------------------------------

pub fn new_call_id() -> String {
    format!("call_{}", &uuid::Uuid::new_v4().simple().to_string()[..12])
}

fn id_ok(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.' | ':'))
}

/// Make every id non-empty, well-formed and unique against `used` (which is updated).
pub fn normalize_ids(calls: &mut [ToolCall], used: &mut HashSet<String>) {
    for c in calls.iter_mut() {
        let trimmed = c.id.trim().to_string();
        if id_ok(&trimmed) && !used.contains(&trimmed) {
            c.id = trimmed;
        } else {
            let mut id = new_call_id();
            while used.contains(&id) {
                id = new_call_id();
            }
            c.id = id;
        }
        used.insert(c.id.clone());
    }
}

/// Tool-call ids already present in an OpenAI-format history.
pub fn history_call_ids(msgs: &[Value]) -> HashSet<String> {
    let mut out = HashSet::new();
    for m in msgs {
        if let Some(calls) = m.get("tool_calls").and_then(|t| t.as_array()) {
            for c in calls {
                if let Some(id) = c.get("id").and_then(|i| i.as_str()) {
                    out.insert(id.to_string());
                }
            }
        }
    }
    out
}

/// Repair history so strict providers accept it: every assistant tool call has a
/// unique non-empty id, `type: function` and string arguments, and tool results
/// with a missing id (or one pointing at a renamed duplicate) follow their call.
pub fn normalize_history(msgs: &mut [Value]) {
    let mut seen: HashSet<String> = HashSet::new();
    // ids of the latest assistant message, in order, not yet answered by a tool message
    let mut queue: Vec<String> = Vec::new();
    let mut renamed: HashMap<String, String> = HashMap::new();
    for m in msgs.iter_mut() {
        let role = m.get("role").and_then(|r| r.as_str()).unwrap_or("").to_string();
        if role == "assistant" {
            queue.clear();
            renamed.clear();
            let Some(calls) = m.get_mut("tool_calls").and_then(|t| t.as_array_mut()) else { continue };
            for c in calls.iter_mut() {
                if !c.is_object() {
                    continue;
                }
                let old = c.get("id").and_then(|i| i.as_str()).unwrap_or("").trim().to_string();
                let id = if id_ok(&old) && !seen.contains(&old) {
                    old.clone()
                } else {
                    let mut id = new_call_id();
                    while seen.contains(&id) {
                        id = new_call_id();
                    }
                    if !old.is_empty() {
                        renamed.insert(old.clone(), id.clone());
                    }
                    id
                };
                seen.insert(id.clone());
                queue.push(id.clone());
                c["id"] = json!(id);
                if c.get("type").and_then(|t| t.as_str()).is_none() {
                    c["type"] = json!("function");
                }
                if let Some(f) = c.get_mut("function").filter(|f| f.is_object()) {
                    let args = match f.get("arguments") {
                        Some(Value::String(s)) if !s.trim().is_empty() => s.clone(),
                        Some(Value::String(_)) | None | Some(Value::Null) => "{}".to_string(),
                        Some(v) => v.to_string(),
                    };
                    f["arguments"] = json!(args);
                }
            }
        } else if role == "tool" {
            let cur = m.get("tool_call_id").and_then(|i| i.as_str()).unwrap_or("").trim().to_string();
            let fixed = if cur.is_empty() {
                if queue.is_empty() { None } else { Some(queue.remove(0)) }
            } else if let Some(n) = renamed.remove(&cur) {
                queue.retain(|q| q != &n);
                Some(n)
            } else {
                queue.retain(|q| q != &cur);
                None
            };
            if let Some(id) = fixed {
                m["tool_call_id"] = json!(id);
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Leaked tool-call repair
// ---------------------------------------------------------------------------

/// Names of the tools in an OpenAI `tools` array.
pub fn tool_names(tools: &[Value]) -> HashSet<String> {
    tools.iter().filter_map(|t| tool_name(t).map(|s| s.to_string())).collect()
}

fn tool_name(t: &Value) -> Option<&str> {
    t.get("function").and_then(|f| f.get("name")).or_else(|| t.get("name")).and_then(|n| n.as_str())
}

fn tool_schema<'a>(tools: &'a [Value], name: &str) -> Option<&'a Value> {
    let t = tools.iter().find(|t| tool_name(t) == Some(name))?;
    Some(t.get("function").and_then(|f| f.get("parameters")).or_else(|| t.get("parameters")).unwrap_or(&Value::Null))
}

/// End (exclusive byte index) of the balanced JSON object/array starting at `start`.
fn json_span(s: &str, start: usize) -> Option<usize> {
    let b = s.as_bytes();
    if !matches!(b.get(start), Some(b'{') | Some(b'[')) {
        return None;
    }
    let mut depth = 0i32;
    let mut in_str = false;
    let mut esc = false;
    for (i, &c) in b.iter().enumerate().skip(start) {
        if in_str {
            if esc {
                esc = false;
            } else if c == b'\\' {
                esc = true;
            } else if c == b'"' {
                in_str = false;
            }
            continue;
        }
        match c {
            b'"' => in_str = true,
            b'{' | b'[' => depth += 1,
            b'}' | b']' => {
                depth -= 1;
                if depth == 0 {
                    return Some(i + 1);
                }
                if depth < 0 {
                    return None;
                }
            }
            _ => {}
        }
    }
    None
}

fn clean_name(n: &str) -> String {
    let n = n.trim();
    n.strip_prefix("functions.").unwrap_or(n).to_string()
}

fn args_string(v: Option<&Value>) -> String {
    match v {
        None | Some(Value::Null) => "{}".into(),
        Some(Value::String(s)) => {
            let t = s.trim();
            if t.is_empty() { "{}".into() } else { t.to_string() }
        }
        Some(v) => v.to_string(),
    }
}

/// Interpret one JSON value as tool call(s), if it is shaped like one and names known tools.
fn value_to_calls(v: &Value, known: &HashSet<String>) -> Option<Vec<(String, String)>> {
    match v {
        Value::Array(a) if !a.is_empty() => {
            let mut out = Vec::new();
            for e in a {
                out.extend(value_to_calls(e, known)?);
            }
            Some(out)
        }
        Value::Object(o) => {
            if let Some(tc) = o.get("tool_calls").and_then(|t| t.as_array()) {
                return value_to_calls(&Value::Array(tc.clone()), known);
            }
            if let Some(f) = o.get("function").filter(|f| f.is_object()) {
                return value_to_calls(f, known);
            }
            let name = o.get("name").or_else(|| o.get("tool")).or_else(|| o.get("tool_name")).and_then(|n| n.as_str())?;
            let name = clean_name(name);
            if !known.contains(&name) {
                return None;
            }
            let args = ["arguments", "parameters", "args", "input"].iter().find_map(|k| o.get(*k));
            let only_name = o.len() == 1;
            if args.is_none() && !only_name {
                return None;
            }
            Some(vec![(name, args_string(args))])
        }
        _ => None,
    }
}

/// `s` consists only of whitespace, separators and JSON tool calls → those calls.
fn whole_text_calls(s: &str, known: &HashSet<String>) -> Option<Vec<(String, String)>> {
    let mut out = Vec::new();
    let mut i = 0;
    let b = s.as_bytes();
    while i < b.len() {
        let c = b[i];
        if c.is_ascii_whitespace() || c == b',' || c == b';' {
            i += 1;
            continue;
        }
        let end = json_span(s, i)?;
        let v: Value = serde_json::from_str(&s[i..end]).ok()?;
        out.extend(value_to_calls(&v, known)?);
        i = end;
    }
    if out.is_empty() { None } else { Some(out) }
}

/// Parse a python-style kwargs list: `path="a", n=3, flag=true`.
fn parse_kwargs(s: &str) -> Option<Value> {
    let mut parts = Vec::new();
    let (mut depth, mut quote, mut esc, mut cur) = (0i32, None::<char>, false, String::new());
    for ch in s.chars() {
        if let Some(q) = quote {
            cur.push(ch);
            if esc {
                esc = false;
            } else if ch == '\\' {
                esc = true;
            } else if ch == q {
                quote = None;
            }
            continue;
        }
        match ch {
            '"' | '\'' => {
                quote = Some(ch);
                cur.push(ch);
            }
            '{' | '[' | '(' => {
                depth += 1;
                cur.push(ch);
            }
            '}' | ']' | ')' => {
                depth -= 1;
                cur.push(ch);
            }
            ',' if depth == 0 => parts.push(std::mem::take(&mut cur)),
            _ => cur.push(ch),
        }
    }
    if !cur.trim().is_empty() {
        parts.push(cur);
    }
    let mut obj = serde_json::Map::new();
    for p in parts {
        let (k, v) = p.split_once('=')?;
        let k = k.trim();
        if k.is_empty() || !k.chars().all(|c| c.is_alphanumeric() || c == '_') {
            return None;
        }
        let v = v.trim();
        let val = if let Ok(j) = serde_json::from_str::<Value>(v) {
            j
        } else if v.len() >= 2 && v.starts_with('\'') && v.ends_with('\'') {
            Value::String(v[1..v.len() - 1].replace("\\'", "'"))
        } else {
            match v {
                "True" => Value::Bool(true),
                "False" => Value::Bool(false),
                "None" => Value::Null,
                _ => Value::String(v.to_string()),
            }
        };
        obj.insert(k.to_string(), val);
    }
    Some(Value::Object(obj))
}

fn arg_value(raw: &str) -> Value {
    let t = raw.trim();
    serde_json::from_str::<Value>(t).ok().filter(|v| !v.is_string() || t.starts_with('"')).unwrap_or_else(|| Value::String(t.to_string()))
}

static RE_TAG: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?s)<(tool_call|tool_calls|function_call|toolcall)>(.*?)(?:</(?:tool_call|tool_calls|function_call|toolcall)>|\z)").unwrap()
});
static RE_FENCE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?s)```[ \t]*[A-Za-z_\-]*[ \t]*\r?\n?(.*?)```").unwrap());
static RE_KIMI: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?s)<\|tool_call_begin\|>\s*(?:functions\.)?([\w.\-]+?)(?::\d+)?\s*<\|tool_call_argument_begin\|>(.*?)<\|tool_call_end\|>").unwrap()
});
static RE_XML_FN: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?s)<function=([\w.\-]+)>(.*?)</function>").unwrap());
static RE_XML_PARAM: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?s)<parameter=([\w\-]+)>(.*?)</parameter>").unwrap());
static RE_ARG_KV: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?s)<arg_key>(.*?)</arg_key>\s*<arg_value>(.*?)</arg_value>").unwrap());
static RE_FUNCTIONS: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"functions\.([A-Za-z_][\w\-]*)(?::\d+)?\s*([({])").unwrap());
static RE_BLANKS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\n[ \t]*\n(?:[ \t]*\n)+").unwrap());

const SPECIAL_TOKENS: &[&str] = &[
    "[TOOL_CALLS]",
    "<|python_tag|>",
    "<|tool_calls_section_begin|>",
    "<|tool_calls_section_end|>",
    "<|eom_id|>",
    "<|eot_id|>",
    "<|im_end|>",
];

/// Calls in a tag/fence body: JSON, GLM arg_key/arg_value, Qwen `<function=…>`, or `functions.x(...)`.
fn inner_calls(inner: &str, known: &HashSet<String>) -> Option<Vec<(String, String)>> {
    let t = inner.trim();
    if let Some(c) = whole_text_calls(t, known) {
        return Some(c);
    }
    // GLM: name\n<arg_key>k</arg_key><arg_value>v</arg_value>…
    if let Some(first) = t.find("<arg_key>") {
        let name = clean_name(&t[..first]);
        if known.contains(&name) {
            let mut obj = serde_json::Map::new();
            for cap in RE_ARG_KV.captures_iter(t) {
                obj.insert(cap[1].trim().to_string(), arg_value(&cap[2]));
            }
            return Some(vec![(name, Value::Object(obj).to_string())]);
        }
    }
    // Bare name with no arguments (GLM) inside an explicit tool-call tag.
    let bare = clean_name(t);
    if known.contains(&bare) {
        return Some(vec![(bare, "{}".into())]);
    }
    let (calls, rest) = functions_style(t, known);
    if !calls.is_empty() && rest.trim().is_empty() {
        return Some(calls);
    }
    let (calls, rest) = xml_function_style(t, known);
    if !calls.is_empty() && rest.trim().is_empty() {
        return Some(calls);
    }
    None
}

fn remove_spans(s: &str, spans: &[(usize, usize)]) -> String {
    let mut out = String::with_capacity(s.len());
    let mut last = 0;
    for &(a, b) in spans {
        if a >= last {
            out.push_str(&s[last..a]);
            last = b;
        }
    }
    out.push_str(&s[last..]);
    out
}

fn xml_function_style(s: &str, known: &HashSet<String>) -> (Vec<(String, String)>, String) {
    let mut calls = Vec::new();
    let mut spans = Vec::new();
    for cap in RE_XML_FN.captures_iter(s) {
        let name = clean_name(&cap[1]);
        if !known.contains(&name) {
            continue;
        }
        let mut obj = serde_json::Map::new();
        for p in RE_XML_PARAM.captures_iter(&cap[2]) {
            obj.insert(p[1].to_string(), arg_value(&p[2]));
        }
        let m = cap.get(0).unwrap();
        spans.push((m.start(), m.end()));
        calls.push((name, Value::Object(obj).to_string()));
    }
    (calls, remove_spans(s, &spans))
}

/// `functions.name({...})`, `functions.name(k=v, …)`, `functions.name:0 {...}`.
fn functions_style(s: &str, known: &HashSet<String>) -> (Vec<(String, String)>, String) {
    let mut calls = Vec::new();
    let mut spans = Vec::new();
    for cap in RE_FUNCTIONS.captures_iter(s) {
        let name = cap[1].to_string();
        let whole = cap.get(0).unwrap();
        if !known.contains(&name) || spans.last().is_some_and(|&(_, e)| whole.start() < e) {
            continue;
        }
        let opener = cap.get(2).unwrap();
        if opener.as_str() == "{" {
            let Some(end) = json_span(s, opener.start()) else { continue };
            if serde_json::from_str::<Value>(&s[opener.start()..end]).is_err() {
                continue;
            }
            spans.push((whole.start(), end));
            calls.push((name, s[opener.start()..end].to_string()));
            continue;
        }
        // "(" — find the matching ")" outside strings.
        let body_start = opener.end();
        let mut depth = 1i32;
        let mut quote: Option<char> = None;
        let mut esc = false;
        let mut close = None;
        for (off, ch) in s[body_start..].char_indices() {
            if let Some(q) = quote {
                if esc {
                    esc = false;
                } else if ch == '\\' {
                    esc = true;
                } else if ch == q {
                    quote = None;
                }
                continue;
            }
            match ch {
                '"' | '\'' => quote = Some(ch),
                '(' | '{' | '[' => depth += 1,
                ')' | '}' | ']' => {
                    depth -= 1;
                    if depth == 0 {
                        close = Some(body_start + off);
                        break;
                    }
                }
                _ => {}
            }
        }
        let Some(close) = close else { continue };
        let body = s[body_start..close].trim();
        let args = if body.is_empty() {
            Some("{}".to_string())
        } else if body.starts_with('{') {
            serde_json::from_str::<Value>(body).ok().filter(|v| v.is_object()).map(|v| v.to_string())
        } else {
            parse_kwargs(body).map(|v| v.to_string())
        };
        let Some(args) = args else { continue };
        spans.push((whole.start(), close + 1));
        calls.push((name, args));
    }
    (calls, remove_spans(s, &spans))
}

/// Find tool calls written into `content` by models whose server-side parser
/// missed them. Returns the calls and the content with the markup removed, or
/// None when nothing call-shaped naming a known tool was found.
pub fn extract_leaked_calls(content: &str, known: &HashSet<String>) -> Option<(Vec<ToolCall>, String)> {
    if known.is_empty() || content.trim().is_empty() || content.len() > 512 * 1024 {
        return None;
    }
    let mut found: Vec<(String, String)> = Vec::new();
    let mut text = content.to_string();

    // 1. Kimi special-token sections.
    {
        let mut spans = Vec::new();
        for cap in RE_KIMI.captures_iter(&text) {
            let name = clean_name(&cap[1]);
            if known.contains(&name) {
                let m = cap.get(0).unwrap();
                spans.push((m.start(), m.end()));
                found.push((name, args_string(Some(&Value::String(cap[2].to_string())))));
            }
        }
        text = remove_spans(&text, &spans);
    }
    // 2. <tool_call> … </tool_call> (Hermes / Qwen / GLM).
    {
        let mut spans = Vec::new();
        for cap in RE_TAG.captures_iter(&text) {
            if let Some(c) = inner_calls(&cap[2], known) {
                let m = cap.get(0).unwrap();
                spans.push((m.start(), m.end()));
                found.extend(c);
            }
        }
        text = remove_spans(&text, &spans);
    }
    // 3. Fenced code blocks whose whole body is a call.
    {
        let mut spans = Vec::new();
        for cap in RE_FENCE.captures_iter(&text) {
            if let Some(c) = inner_calls(&cap[1], known) {
                let m = cap.get(0).unwrap();
                spans.push((m.start(), m.end()));
                found.extend(c);
            }
        }
        text = remove_spans(&text, &spans);
    }
    // 4. Qwen-coder XML outside tags, then functions.<name>( … ).
    {
        let (c, rest) = xml_function_style(&text, known);
        found.extend(c);
        text = rest;
        let (c, rest) = functions_style(&text, known);
        found.extend(c);
        text = rest;
    }
    // 5. Bare JSON objects / arrays anywhere.
    {
        let mut spans = Vec::new();
        let b = text.as_bytes();
        let mut i = 0;
        while i < b.len() {
            if b[i] == b'{' || b[i] == b'[' {
                if let Some(end) = json_span(&text, i) {
                    if let Ok(v) = serde_json::from_str::<Value>(&text[i..end]) {
                        if let Some(c) = value_to_calls(&v, known) {
                            spans.push((i, end));
                            found.extend(c);
                            i = end;
                            continue;
                        }
                    }
                }
            }
            i += 1;
        }
        text = remove_spans(&text, &spans);
    }
    if found.is_empty() {
        return None;
    }
    for t in SPECIAL_TOKENS {
        text = text.replace(t, "");
    }
    let text = RE_BLANKS.replace_all(&text, "\n\n").trim().to_string();
    let calls = found.into_iter().map(|(name, arguments)| ToolCall { id: String::new(), name, arguments }).collect();
    Some((calls, text))
}

// ---------------------------------------------------------------------------
// Schema validation
// ---------------------------------------------------------------------------

fn type_name(v: &Value) -> &'static str {
    match v {
        Value::Null => "null",
        Value::Bool(_) => "boolean",
        Value::Number(n) if n.is_i64() || n.is_u64() => "integer",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
    }
}

fn type_matches(v: &Value, ty: &str) -> bool {
    match ty {
        "string" => v.is_string(),
        "boolean" => v.is_boolean(),
        "null" => v.is_null(),
        "array" => v.is_array(),
        "object" => v.is_object(),
        "number" => v.is_number(),
        "integer" => v.is_i64() || v.is_u64() || v.as_f64().is_some_and(|f| f.fract() == 0.0 && f.is_finite()),
        _ => true,
    }
}

fn check_value(v: &Value, schema: &Value, path: &str, errs: &mut Vec<String>, depth: usize) {
    if depth > 8 || !schema.is_object() {
        return;
    }
    let types: Vec<&str> = match schema.get("type") {
        Some(Value::String(s)) => vec![s.as_str()],
        Some(Value::Array(a)) => a.iter().filter_map(|t| t.as_str()).collect(),
        _ => vec![],
    };
    if !types.is_empty() && !types.iter().any(|t| type_matches(v, t)) {
        errs.push(format!("`{path}` must be {}, got {}", types.join(" or "), type_name(v)));
        return;
    }
    if let Some(en) = schema.get("enum").and_then(|e| e.as_array()) {
        if !en.is_empty() && !en.contains(v) {
            let opts: Vec<String> = en.iter().map(|e| e.to_string()).collect();
            errs.push(format!("`{path}` must be one of {}", opts.join(", ")));
        }
    }
    match v {
        Value::Object(o) => {
            if let Some(req) = schema.get("required").and_then(|r| r.as_array()) {
                for k in req.iter().filter_map(|k| k.as_str()) {
                    if !o.contains_key(k) {
                        let p = if path.is_empty() { k.to_string() } else { format!("{path}.{k}") };
                        errs.push(format!("missing required key `{p}`"));
                    }
                }
            }
            let props = schema.get("properties").and_then(|p| p.as_object());
            let no_extra = schema.get("additionalProperties") == Some(&Value::Bool(false));
            for (k, val) in o {
                let p = if path.is_empty() { k.clone() } else { format!("{path}.{k}") };
                match props.and_then(|ps| ps.get(k)) {
                    Some(sub) => check_value(val, sub, &p, errs, depth + 1),
                    None if no_extra => errs.push(format!("unknown key `{p}`")),
                    None => {}
                }
            }
        }
        Value::Array(a) => {
            if let Some(items) = schema.get("items") {
                for (i, e) in a.iter().enumerate() {
                    check_value(e, items, &format!("{path}[{i}]"), errs, depth + 1);
                }
            }
        }
        _ => {}
    }
}

/// Validate one call's arguments (JSON object, required keys, primitive types, enums).
pub fn validate_call(call: &ToolCall, tools: &[Value]) -> Result<(), String> {
    let Some(schema) = tool_schema(tools, &call.name) else {
        let mut names: Vec<String> = tool_names(tools).into_iter().collect();
        names.sort();
        return Err(format!("unknown tool `{}`; available tools: {}", call.name, names.join(", ")));
    };
    let raw = if call.arguments.trim().is_empty() { "{}" } else { call.arguments.trim() };
    let v: Value = serde_json::from_str(raw).map_err(|e| format!("arguments are not valid JSON ({e})"))?;
    if !v.is_object() {
        return Err(format!("arguments must be a JSON object, got {}", type_name(&v)));
    }
    let mut errs = Vec::new();
    let schema = if schema.is_object() { schema.clone() } else { json!({"type": "object"}) };
    check_value(&v, &schema, "", &mut errs, 0);
    if errs.is_empty() { Ok(()) } else { Err(errs.join("; ")) }
}

// ---------------------------------------------------------------------------
// Per-endpoint counters and the diagnostics log
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EndpointStats {
    pub endpoint: String,
    pub model: String,
    pub requests: u64,
    pub empty_stops: u64,
    pub leaked_calls_repaired: u64,
    pub schema_reasks: u64,
    pub http_429: u64,
    pub last_finish_reason: Option<String>,
    pub last_at: i64,
}

#[derive(Clone, Copy)]
pub enum Counter {
    Request,
    EmptyStop,
    LeakedRepaired,
    SchemaReask,
    Http429,
}

static STATS: LazyLock<Mutex<HashMap<String, EndpointStats>>> = LazyLock::new(Default::default);

pub fn bump(endpoint: &str, model: &str, c: Counter) {
    let mut m = STATS.lock().unwrap_or_else(|e| e.into_inner());
    let s = m.entry(format!("{endpoint}|{model}")).or_insert_with(|| EndpointStats {
        endpoint: endpoint.to_string(),
        model: model.to_string(),
        ..Default::default()
    });
    s.last_at = crate::db::now_ms();
    match c {
        Counter::Request => s.requests += 1,
        Counter::EmptyStop => s.empty_stops += 1,
        Counter::LeakedRepaired => s.leaked_calls_repaired += 1,
        Counter::SchemaReask => s.schema_reasks += 1,
        Counter::Http429 => s.http_429 += 1,
    }
}

pub fn set_finish(endpoint: &str, model: &str, fr: Option<&str>) {
    let mut m = STATS.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(s) = m.get_mut(&format!("{endpoint}|{model}")) {
        s.last_finish_reason = fr.map(|f| f.to_string());
    }
}

pub fn snapshot() -> Vec<EndpointStats> {
    let m = STATS.lock().unwrap_or_else(|e| e.into_inner());
    let mut v: Vec<EndpointStats> = m.values().cloned().collect();
    v.sort_by(|a, b| (&a.endpoint, &a.model).cmp(&(&b.endpoint, &b.model)));
    v
}

pub const DIAG_CAP_BYTES: u64 = 5 * 1024 * 1024;

/// Append one line to `path`, first rotating it to `<stem>.1.jsonl` when it is over `cap` bytes.
pub fn append_jsonl(path: &Path, line: &str, cap: u64) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    if std::fs::metadata(path).map(|m| m.len() + line.len() as u64 > cap).unwrap_or(false) {
        let rotated = path.with_extension("1.jsonl");
        let _ = std::fs::remove_file(&rotated);
        std::fs::rename(path, &rotated)?;
    }
    let mut f = std::fs::OpenOptions::new().create(true).append(true).open(path)?;
    writeln!(f, "{}", line.replace('\n', " "))
}

/// G0 diagnostic line per completion (no message content is logged).
pub fn log_completion(st: &AppState, endpoint: &str, model: &str, finish_reason: Option<&str>, tool_calls: usize, repairs: &[&str]) {
    let line = json!({
        "ts": crate::db::now_ms(),
        "endpoint": endpoint,
        "model": model,
        "finish_reason": finish_reason,
        "tool_calls": tool_calls,
        "repaired": !repairs.is_empty(),
        "repairs": repairs,
    })
    .to_string();
    let path = st.data_dir.join("diagnostics").join("llm.jsonl");
    if let Err(e) = append_jsonl(&path, &line, DIAG_CAP_BYTES) {
        eprintln!("[llm] could not write {}: {e}", path.display());
    }
}

// ---------------------------------------------------------------------------
// Request limiter (one token bucket per provider) and retry timing
// ---------------------------------------------------------------------------

/// Under NVIDIA's free limit of 40 a minute, with room for other programs on the same key.
pub const DEFAULT_RPM: u32 = 36;

pub fn clamp_rpm(v: Option<f64>) -> u32 {
    match v {
        Some(x) if x.is_finite() => x.round().clamp(1.0, 600.0) as u32,
        _ => DEFAULT_RPM,
    }
}

/// Setting "llm.rpm" (number or numeric string), clamped to 1..=600, default [`DEFAULT_RPM`].
pub fn rpm_setting(st: &AppState) -> u32 {
    let v = crate::db::get_setting::<Value>(st, "llm.rpm");
    clamp_rpm(match v {
        Some(Value::Number(n)) => n.as_f64(),
        Some(Value::String(s)) => s.trim().parse::<f64>().ok(),
        _ => None,
    })
}

/// Burst size: a tenth of a minute's budget, at least 1 (30 RPM → 3).
pub fn bucket_capacity(rpm: u32) -> f64 {
    (rpm as f64 / 10.0).floor().max(1.0)
}

/// Refill per minute. The burst comes out of the budget, so no 60-second window ever holds
/// more than `rpm` requests.
pub fn refill_rate(rpm: u32) -> u32 {
    rpm.saturating_sub(bucket_capacity(rpm) as u32).max(1)
}

/// Tokens after `elapsed` seconds of refill at `rpm`.
pub fn refill(tokens: f64, elapsed_secs: f64, rpm: u32, cap: f64) -> f64 {
    (tokens + elapsed_secs.max(0.0) * rpm as f64 / 60.0).min(cap)
}

/// Time until one whole token is available.
pub fn time_until_token(tokens: f64, rpm: u32) -> Duration {
    if tokens >= 1.0 {
        Duration::ZERO
    } else {
        Duration::from_secs_f64((1.0 - tokens) * 60.0 / rpm.max(1) as f64)
    }
}

struct Bucket {
    tokens: f64,
    last: Instant,
    /// The provider said slow down: nothing is sent before this.
    hold_until: Option<Instant>,
}

/// Provider base URL -> its bucket.
static BUCKETS: LazyLock<Mutex<HashMap<String, Bucket>>> = LazyLock::new(Default::default);
static WAITERS: AtomicUsize = AtomicUsize::new(0);

/// True while any LLM request is waiting on the limiter or a retry.
pub fn limiter_waiting() -> bool {
    WAITERS.load(Ordering::Relaxed) > 0
}

struct WaitGuard;
impl WaitGuard {
    fn new() -> Self {
        WAITERS.fetch_add(1, Ordering::Relaxed);
        WaitGuard
    }
}
impl Drop for WaitGuard {
    fn drop(&mut self) {
        WAITERS.fetch_sub(1, Ordering::Relaxed);
    }
}

/// Tokens background work leaves untouched, so a chat never queues behind it.
const RESERVED: f64 = 1.0;

/// Try to take a token at `now`; Err(wait) when none is available.
fn try_take_at(endpoint: &str, rpm: u32, background: bool, now: Instant) -> Result<(), Duration> {
    let cap = bucket_capacity(rpm);
    let rate = refill_rate(rpm);
    let mut g = BUCKETS.lock().unwrap_or_else(|e| e.into_inner());
    let b = g.entry(endpoint.to_string()).or_insert(Bucket { tokens: cap, last: now, hold_until: None });
    b.tokens = refill(b.tokens, now.saturating_duration_since(b.last).as_secs_f64(), rate, cap);
    b.last = now;
    if let Some(t) = b.hold_until {
        if t > now {
            return Err(t - now);
        }
        b.hold_until = None;
    }
    let keep = if background && cap > RESERVED { RESERVED } else { 0.0 };
    // A hair of tolerance: waiting exactly the computed time must be enough.
    if b.tokens - keep >= 1.0 - 1e-6 {
        b.tokens -= 1.0;
        Ok(())
    } else {
        Err(time_until_token(b.tokens - keep, rate))
    }
}

/// The provider answered 429: every request to it waits `d`, then starts without a burst.
pub fn hold(endpoint: &str, d: Duration) {
    let now = Instant::now();
    let mut g = BUCKETS.lock().unwrap_or_else(|e| e.into_inner());
    let b = g.entry(endpoint.to_string()).or_insert(Bucket { tokens: 0.0, last: now, hold_until: None });
    b.tokens = 0.0;
    b.last = now;
    b.hold_until = Some(b.hold_until.map_or(now + d, |t| t.max(now + d)));
}

/// Wait for a request slot at `endpoint`. Re-reads "llm.rpm" on every attempt. Cancellable.
/// `on_wait` is told once when the wait is long enough to mention.
pub async fn acquire(
    st: &AppState,
    endpoint: &str,
    background: bool,
    cancel: &CancellationToken,
    mut on_wait: impl FnMut(Duration),
) -> anyhow::Result<()> {
    let started = Instant::now();
    let mut guard: Option<WaitGuard> = None;
    let mut logged = false;
    loop {
        let rpm = rpm_setting(st);
        let wait = match try_take_at(endpoint, rpm, background, Instant::now()) {
            Ok(()) => return Ok(()),
            Err(w) => w,
        };
        if guard.is_none() {
            guard = Some(WaitGuard::new());
            if wait > Duration::from_secs(2) {
                on_wait(wait);
            }
        }
        // Re-check at least every second so a changed setting takes effect.
        let step = wait.min(Duration::from_secs(1)).max(Duration::from_millis(20));
        tokio::select! {
            _ = cancel.cancelled() => anyhow::bail!("cancelled"),
            _ = tokio::time::sleep(step) => {}
        }
        if !logged && started.elapsed() > Duration::from_secs(1) {
            logged = true;
            eprintln!("[llm] request limiter: waiting for a slot ({rpm} requests/min, setting llm.rpm)");
        }
    }
}

pub const MAX_RETRIES: u32 = 8;
pub const MAX_TOTAL_WAIT: Duration = Duration::from_secs(180);

/// Waits before each reconnect after a dropped connection: ten tries over two and a half minutes.
const RECONNECT_SECS: [u64; 10] = [1, 2, 4, 8, 15, 20, 20, 25, 25, 30];
pub const RECONNECT_TRIES: u32 = RECONNECT_SECS.len() as u32;

/// Wait before reconnect number `attempt` (0-based), or None to give up. A server on this PC
/// that refuses connections is not running: two quick tries are enough.
pub fn reconnect_delay(attempt: u32, on_this_pc: bool) -> Option<Duration> {
    let tries = if on_this_pc { 2 } else { RECONNECT_TRIES };
    (attempt < tries).then(|| Duration::from_secs(RECONNECT_SECS[attempt as usize]))
}

/// Delay before retry number `attempt` (0-based) after a 429 or a server error, or None to give up.
/// Honors Retry-After; otherwise 2·2^attempt s scaled by `jitter` (0.5–1.5), capped at 30 s.
/// The sum of all waits never exceeds [`MAX_TOTAL_WAIT`].
pub fn backoff_delay(attempt: u32, retry_after: Option<Duration>, waited: Duration, jitter: f64) -> Option<Duration> {
    if attempt >= MAX_RETRIES || waited >= MAX_TOTAL_WAIT {
        return None;
    }
    let remaining = MAX_TOTAL_WAIT - waited;
    match retry_after {
        Some(ra) if ra > remaining => None,
        Some(ra) => Some(ra.max(Duration::from_millis(100))),
        None => {
            let base = (2.0 * 2f64.powi(attempt as i32)).min(30.0) * jitter.clamp(0.5, 1.5);
            Some(Duration::from_secs_f64(base).min(remaining))
        }
    }
}

/// Parse a Retry-After header given in seconds.
pub fn parse_retry_after(h: Option<&str>) -> Option<Duration> {
    let s = h?.trim();
    let secs = s.parse::<f64>().ok().filter(|x| x.is_finite() && *x >= 0.0)?;
    Some(Duration::from_secs_f64(secs.min(3600.0)))
}

pub fn jitter() -> f64 {
    use rand::Rng;
    rand::thread_rng().gen_range(0.5..1.5)
}

/// Cancellable sleep that counts as "rate-limited" for `limiter_waiting`.
pub async fn backoff_sleep(d: Duration, cancel: &CancellationToken) -> anyhow::Result<()> {
    let _g = WaitGuard::new();
    tokio::select! {
        _ = cancel.cancelled() => anyhow::bail!("cancelled"),
        _ = tokio::time::sleep(d) => Ok(()),
    }
}

// ---------------------------------------------------------------------------
// Known-model table
// ---------------------------------------------------------------------------

/// (context window, max output tokens).
const KNOWN: &[(&str, usize, u32)] = &[
    ("nvidia/nemotron-3.5-super-vl-120b-a12b", 262_144, 16_384),
    ("nvidia/nemotron-3.5-lightning-30b-a3b", 131_072, 16_384),
    ("nvidia/nemotron-3-ultra-550b-a55b", 262_144, 16_384),
    ("moonshotai/kimi-k3.1-pro", 262_144, 16_384),
    ("z-ai/glm-5.3-flash", 200_000, 16_384),
    ("mistralai/mistral-large-4-1t-a52b", 262_144, 16_384),
    ("minimaxai/minimax-m3.1-flash", 196_608, 16_384),
    ("google/gemma-4-31b-it", 131_072, 8_192),
    ("stepfun-ai/step-5-preview", 131_072, 16_384),
    ("meta/muse-glimmer-30b", 131_072, 8_192),
    ("poolside/laguna-xs-2.1", 131_072, 8_192),
];

/// Family rules on the model's last path segment: (prefix, context, max output). First match wins.
const FAMILIES: &[(&str, usize, u32)] = &[
    ("llama-3.", 131_072, 8_192),
    ("llama3.", 131_072, 8_192),
    ("meta-llama-3.", 131_072, 8_192),
    ("llama-4", 131_072, 8_192),
    ("llama-3", 8_192, 4_096),
    ("llama3", 8_192, 4_096),
    ("qwen3-coder", 262_144, 16_384),
    ("qwen3", 131_072, 16_384),
    ("qwq", 131_072, 16_384),
    ("qwen2.5-coder", 32_768, 8_192),
    ("qwen2.5", 32_768, 8_192),
    ("qwen", 32_768, 8_192),
    ("deepseek-r1", 131_072, 16_384),
    ("deepseek-v3", 131_072, 16_384),
    ("deepseek-v4", 131_072, 16_384),
    ("deepseek-chat", 65_536, 8_192),
    ("deepseek-reasoner", 65_536, 16_384),
    ("deepseek", 65_536, 8_192),
    ("gpt-oss", 131_072, 16_384),
    ("gemma-4", 131_072, 8_192),
    ("gemma-3n", 32_768, 8_192),
    ("gemma-3-1b", 32_768, 8_192),
    ("gemma-3", 131_072, 8_192),
    ("gemma3", 131_072, 8_192),
    ("gemma-2", 8_192, 4_096),
    ("gemma2", 8_192, 4_096),
    ("gemma", 8_192, 4_096),
    ("kimi-k2", 131_072, 16_384),
    ("kimi", 131_072, 16_384),
    ("nemotron", 131_072, 16_384),
    ("glm-4", 131_072, 16_384),
    ("glm", 131_072, 16_384),
    ("minimax", 196_608, 16_384),
    ("mistral-large", 131_072, 16_384),
    ("mistral", 32_768, 8_192),
];

pub const DEFAULT_LIMITS: (usize, u32) = (32_768, 4_096);
/// Unknown model on a local (Ollama / LM Studio) endpoint: their default windows are small.
pub const LOCAL_DEFAULT_LIMITS: (usize, u32) = (8_192, 2_048);

/// Table lookup: exact id, then exact last segment, then family prefix. None when unknown.
pub fn lookup_limits(model: &str) -> Option<(usize, u32)> {
    let m = model.trim().to_lowercase();
    // Drop routing suffixes (":free", ":latest") but keep Ollama size tags for prefix matching.
    let base = m.split(':').next().unwrap_or(&m);
    if let Some(&(_, c, o)) = KNOWN.iter().find(|(id, _, _)| *id == base) {
        return Some((c, o));
    }
    let last = base.rsplit('/').next().unwrap_or(base);
    if let Some(&(_, c, o)) = KNOWN.iter().find(|(id, _, _)| id.rsplit('/').next() == Some(last)) {
        return Some((c, o));
    }
    let last_full = m.rsplit('/').next().unwrap_or(&m);
    FAMILIES
        .iter()
        .find(|(p, _, _)| last.starts_with(p) || last_full.starts_with(p))
        .map(|&(_, c, o)| (c, o))
}

/// Apply a "llm.context.<model>" override: output is capped at half the window.
pub fn apply_context_override(limits: (usize, u32), override_ctx: Option<f64>) -> (usize, u32) {
    match override_ctx {
        Some(x) if x.is_finite() && x >= 1.0 => {
            let ctx = (x.round() as usize).clamp(1_024, 10_000_000);
            let out = limits.1.min((ctx / 2) as u32).max(256);
            (ctx, out)
        }
        _ => limits,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tools() -> Vec<Value> {
        vec![
            json!({"type":"function","function":{"name":"read_file","parameters":{"type":"object","properties":{"path":{"type":"string"},"limit":{"type":"integer"}},"required":["path"]}}}),
            json!({"type":"function","function":{"name":"list_files","parameters":{"type":"object","properties":{}}}}),
            json!({"type":"function","function":{"name":"launch_run","parameters":{"type":"object","properties":{"target":{"type":"string","enum":["local","kaggle"]},"args":{"type":"array","items":{"type":"string"}},"gpu":{"type":"boolean"}},"required":["target"],"additionalProperties":false}}}),
        ]
    }
    fn known() -> HashSet<String> {
        tool_names(&tools())
    }
    fn one(content: &str) -> (Vec<ToolCall>, String) {
        extract_leaked_calls(content, &known()).expect("expected a leaked call")
    }
    fn args(c: &ToolCall) -> Value {
        serde_json::from_str(&c.arguments).unwrap()
    }

    #[test]
    fn leaked_bare_json() {
        let (c, rest) = one(r#"Let me look. {"name": "read_file", "arguments": {"path": "train.py"}}"#);
        assert_eq!(c.len(), 1);
        assert_eq!(c[0].name, "read_file");
        assert_eq!(args(&c[0])["path"], "train.py");
        assert_eq!(rest, "Let me look.");
        // "parameters" alias, string-encoded arguments, functions. prefix in name
        let (c, _) = one(r#"{"name":"functions.read_file","parameters":"{\"path\":\"a\"}"}"#);
        assert_eq!(c[0].name, "read_file");
        assert_eq!(args(&c[0])["path"], "a");
        // Mistral [TOOL_CALLS] array
        let (c, rest) = one(r#"[TOOL_CALLS][{"name":"list_files","arguments":{}},{"name":"read_file","arguments":{"path":"b"}}]"#);
        assert_eq!(c.len(), 2);
        assert_eq!(rest, "");
        // OpenAI shape in content
        let (c, _) = one(r#"{"tool_calls":[{"type":"function","function":{"name":"list_files","arguments":"{}"}}]}"#);
        assert_eq!(c[0].name, "list_files");
    }

    #[test]
    fn leaked_tags_and_fences() {
        let (c, rest) = one("Reading.\n<tool_call>\n{\"name\": \"read_file\", \"arguments\": {\"path\": \"x.py\"}}\n</tool_call>");
        assert_eq!(c[0].name, "read_file");
        assert_eq!(rest, "Reading.");
        // unterminated tag at the end
        let (c, _) = one("<tool_call>{\"name\":\"list_files\",\"arguments\":{}}");
        assert_eq!(c[0].name, "list_files");
        let (c, rest) = one("Plan:\n```json\n{\"name\": \"read_file\", \"arguments\": {\"path\": \"y\"}}\n```\nthen more");
        assert_eq!(args(&c[0])["path"], "y");
        assert_eq!(rest, "Plan:\n\nthen more");
        // GLM arg_key/arg_value
        let (c, _) = one("<tool_call>read_file\n<arg_key>path</arg_key>\n<arg_value>z.py</arg_value>\n<arg_key>limit</arg_key>\n<arg_value>20</arg_value>\n</tool_call>");
        assert_eq!(args(&c[0]), json!({"path":"z.py","limit":20}));
        // Qwen-coder XML
        let (c, _) = one("<tool_call>\n<function=read_file>\n<parameter=path>\nq.py\n</parameter>\n</function>\n</tool_call>");
        assert_eq!(args(&c[0])["path"], "q.py");
    }

    #[test]
    fn leaked_functions_styles() {
        let (c, rest) = one(r#"I'll call functions.read_file({"path": "a.py"}) now."#);
        assert_eq!(args(&c[0])["path"], "a.py");
        assert_eq!(rest, "I'll call  now.");
        let (c, _) = one(r#"functions.read_file(path="b.py", limit=5)"#);
        assert_eq!(args(&c[0]), json!({"path":"b.py","limit":5}));
        let (c, _) = one("functions.read_file(path='c.py')");
        assert_eq!(args(&c[0])["path"], "c.py");
        let (c, _) = one("functions.list_files()");
        assert_eq!(c[0].arguments, "{}");
        let (c, _) = one(r#"functions.read_file:0 {"path":"d.py"}"#);
        assert_eq!(args(&c[0])["path"], "d.py");
        // Kimi special tokens
        let (c, rest) = one("ok <|tool_calls_section_begin|><|tool_call_begin|>functions.read_file:0<|tool_call_argument_begin|>{\"path\":\"k.py\"}<|tool_call_end|><|tool_calls_section_end|>");
        assert_eq!(args(&c[0])["path"], "k.py");
        assert_eq!(rest, "ok");
    }

    #[test]
    fn leaked_ignores_non_calls() {
        let k = known();
        assert!(extract_leaked_calls("The answer is {\"loss\": 0.3}.", &k).is_none());
        assert!(extract_leaked_calls(r#"{"name":"delete_everything","arguments":{}}"#, &k).is_none());
        assert!(extract_leaked_calls("call functions.unknown_tool(x=1)", &k).is_none());
        assert!(extract_leaked_calls("```python\nprint('hi')\n```", &k).is_none());
        assert!(extract_leaked_calls("anything", &HashSet::new()).is_none());
        // {"name": ...} with other keys but no arguments is data, not a call
        assert!(extract_leaked_calls(r#"{"name":"read_file","description":"reads"}"#, &k).is_none());
    }

    #[test]
    fn schema_validation() {
        let t = tools();
        let call = |n: &str, a: &str| ToolCall { id: "x".into(), name: n.into(), arguments: a.into() };
        assert!(validate_call(&call("read_file", r#"{"path":"a"}"#), &t).is_ok());
        assert!(validate_call(&call("read_file", r#"{"path":"a","limit":3.0}"#), &t).is_ok());
        assert!(validate_call(&call("list_files", ""), &t).is_ok());
        let e = validate_call(&call("read_file", "{}"), &t).unwrap_err();
        assert!(e.contains("missing required key `path`"), "{e}");
        let e = validate_call(&call("read_file", r#"{"path":"a","limit":"5"}"#), &t).unwrap_err();
        assert!(e.contains("`limit` must be integer, got string"), "{e}");
        let e = validate_call(&call("read_file", r#"{"path":"a""#), &t).unwrap_err();
        assert!(e.contains("not valid JSON"), "{e}");
        assert!(validate_call(&call("read_file", r#"["a"]"#), &t).unwrap_err().contains("JSON object"));
        assert!(validate_call(&call("nope", "{}"), &t).unwrap_err().contains("unknown tool `nope`"));
        let e = validate_call(&call("launch_run", r#"{"target":"colab","args":["a",1],"extra":1}"#), &t).unwrap_err();
        assert!(e.contains("`target` must be one of"), "{e}");
        assert!(e.contains("`args[1]` must be string"), "{e}");
        assert!(e.contains("unknown key `extra`"), "{e}");
        assert!(validate_call(&call("launch_run", r#"{"target":"kaggle","gpu":true}"#), &t).is_ok());
    }

    #[test]
    fn id_normalization() {
        let mut used: HashSet<String> = ["call_a".to_string()].into_iter().collect();
        let mut calls = vec![
            ToolCall { id: "".into(), name: "a".into(), arguments: "{}".into() },
            ToolCall { id: "call_a".into(), name: "a".into(), arguments: "{}".into() },
            ToolCall { id: "good-1".into(), name: "a".into(), arguments: "{}".into() },
            ToolCall { id: "good-1".into(), name: "a".into(), arguments: "{}".into() },
            ToolCall { id: "has space".into(), name: "a".into(), arguments: "{}".into() },
        ];
        normalize_ids(&mut calls, &mut used);
        let ids: HashSet<&str> = calls.iter().map(|c| c.id.as_str()).collect();
        assert_eq!(ids.len(), 5);
        assert_eq!(calls[2].id, "good-1");
        assert!(calls.iter().all(|c| id_ok(&c.id) && c.id != "call_a"));
    }

    #[test]
    fn history_normalization() {
        let mut h = vec![
            json!({"role":"user","content":"hi"}),
            json!({"role":"assistant","content":null,"tool_calls":[
                {"id":"","function":{"name":"a","arguments":{"x":1}}},
                {"id":"dup","type":"function","function":{"name":"b","arguments":""}}]}),
            json!({"role":"tool","content":"r1"}),
            json!({"role":"tool","tool_call_id":"dup","content":"r2"}),
            json!({"role":"assistant","tool_calls":[{"id":"dup","type":"function","function":{"name":"c","arguments":"{}"}}]}),
            json!({"role":"tool","tool_call_id":"dup","content":"r3"}),
        ];
        normalize_history(&mut h);
        let id0 = h[1]["tool_calls"][0]["id"].as_str().unwrap().to_string();
        assert!(!id0.is_empty());
        assert_eq!(h[1]["tool_calls"][0]["type"], "function");
        assert_eq!(h[1]["tool_calls"][0]["function"]["arguments"], "{\"x\":1}");
        assert_eq!(h[1]["tool_calls"][1]["function"]["arguments"], "{}");
        assert_eq!(h[2]["tool_call_id"], id0.as_str());
        assert_eq!(h[3]["tool_call_id"], "dup");
        let id2 = h[4]["tool_calls"][0]["id"].as_str().unwrap();
        assert_ne!(id2, "dup");
        assert_eq!(h[5]["tool_call_id"], id2);
    }

    #[test]
    fn limiter_math() {
        assert_eq!(bucket_capacity(30), 3.0);
        assert_eq!(bucket_capacity(1), 1.0);
        assert_eq!(bucket_capacity(600), 60.0);
        // 30 rpm = 0.5 token/s
        assert!((refill(0.0, 2.0, 30, 3.0) - 1.0).abs() < 1e-9);
        assert_eq!(refill(2.5, 100.0, 30, 3.0), 3.0);
        assert_eq!(refill(1.0, -5.0, 30, 3.0), 1.0);
        assert_eq!(time_until_token(1.0, 30), Duration::ZERO);
        assert!((time_until_token(0.0, 30).as_secs_f64() - 2.0).abs() < 1e-9);
        assert!((time_until_token(0.5, 60).as_secs_f64() - 0.5).abs() < 1e-9);
        assert_eq!(clamp_rpm(None), DEFAULT_RPM);
        assert_eq!(clamp_rpm(Some(0.0)), 1);
        assert_eq!(clamp_rpm(Some(10_000.0)), 600);
        assert_eq!(clamp_rpm(Some(f64::NAN)), DEFAULT_RPM);
    }

    /// Greedy callers for ten minutes: no 60-second window goes over the limit.
    #[test]
    fn no_minute_goes_over_the_limit() {
        for rpm in [1u32, 2, 7, 30, 36, 40, 600] {
            let ep = format!("test-window-{rpm}");
            let start = Instant::now();
            let mut now = Duration::ZERO;
            let mut sent: Vec<Duration> = Vec::new();
            while now < Duration::from_secs(600) {
                match try_take_at(&ep, rpm, false, start + now) {
                    Ok(()) => sent.push(now),
                    Err(w) => now += w.max(Duration::from_millis(1)),
                }
            }
            for (i, t) in sent.iter().enumerate() {
                let n = sent[i..].iter().take_while(|x| **x < *t + Duration::from_millis(59_900)).count();
                assert!(n <= rpm as usize, "{rpm} rpm: {n} requests in a minute");
            }
            assert!(sent.len() as f64 >= rpm as f64 * 10.0 * 0.45, "{rpm} rpm: only {} sent", sent.len());
        }
    }

    #[test]
    fn providers_are_separate_and_background_leaves_room() {
        let now = Instant::now();
        // 30 rpm: a burst of 3, of which background work may use 2.
        assert!(try_take_at("test-a", 30, true, now).is_ok());
        assert!(try_take_at("test-a", 30, true, now).is_ok());
        assert!(try_take_at("test-a", 30, true, now).is_err());
        assert!(try_take_at("test-a", 30, false, now).is_ok());
        assert!(try_take_at("test-a", 30, false, now).is_err());
        assert!(try_take_at("test-b", 30, false, now).is_ok(), "another provider has its own budget");
        hold("test-b", Duration::from_secs(20));
        let w = try_take_at("test-b", 30, false, Instant::now()).unwrap_err();
        assert!(w > Duration::from_secs(18) && w <= Duration::from_secs(20));
    }

    #[test]
    fn reconnects_for_two_to_three_minutes() {
        let total: Duration = (0..).map_while(|i| reconnect_delay(i, false)).sum();
        assert_eq!(RECONNECT_TRIES, 10);
        assert!((120..=180).contains(&total.as_secs()), "{total:?}");
        assert!(reconnect_delay(1, true).is_some() && reconnect_delay(2, true).is_none());
    }

    #[test]
    fn backoff_math() {
        assert_eq!(backoff_delay(0, None, Duration::ZERO, 1.0), Some(Duration::from_secs(2)));
        assert_eq!(backoff_delay(2, None, Duration::ZERO, 1.0), Some(Duration::from_secs(8)));
        assert_eq!(backoff_delay(1, None, Duration::ZERO, 0.5), Some(Duration::from_secs(2)));
        assert_eq!(backoff_delay(4, None, Duration::ZERO, 1.0), Some(Duration::from_secs(30)));
        assert_eq!(backoff_delay(MAX_RETRIES, None, Duration::ZERO, 1.0), None);
        assert_eq!(backoff_delay(0, Some(Duration::from_secs(7)), Duration::ZERO, 1.0), Some(Duration::from_secs(7)));
        assert_eq!(backoff_delay(1, Some(Duration::from_secs(60)), Duration::from_secs(150), 1.0), None);
        assert_eq!(backoff_delay(3, None, Duration::from_secs(175), 1.5), Some(Duration::from_secs(5)));
        assert_eq!(backoff_delay(1, None, MAX_TOTAL_WAIT, 1.0), None);
        assert_eq!(parse_retry_after(Some(" 12 ")), Some(Duration::from_secs(12)));
        assert_eq!(parse_retry_after(Some("Wed, 21 Oct 2026 07:28:00 GMT")), None);
        assert_eq!(parse_retry_after(None), None);
    }

    #[test]
    fn model_table() {
        assert_eq!(lookup_limits("nvidia/nemotron-3.5-super-vl-120b-a12b"), Some((262_144, 16_384)));
        assert_eq!(lookup_limits("MoonshotAI/Kimi-K3.1-Pro"), Some((262_144, 16_384)));
        assert_eq!(lookup_limits("kimi-k3.1-pro"), Some((262_144, 16_384)));
        assert_eq!(lookup_limits("poolside/laguna-xs-2.1"), Some((131_072, 8_192)));
        assert_eq!(lookup_limits("meta/llama-3.3-70b-instruct"), Some((131_072, 8_192)));
        assert_eq!(lookup_limits("llama3.1:8b"), Some((131_072, 8_192)));
        assert_eq!(lookup_limits("qwen/qwen2.5-coder-32b-instruct"), Some((32_768, 8_192)));
        assert_eq!(lookup_limits("qwen/qwen3-235b-a22b"), Some((131_072, 16_384)));
        assert_eq!(lookup_limits("deepseek-ai/deepseek-r1"), Some((131_072, 16_384)));
        assert_eq!(lookup_limits("openai/gpt-oss-120b"), Some((131_072, 16_384)));
        assert_eq!(lookup_limits("google/gemma-2-9b-it"), Some((8_192, 4_096)));
        assert_eq!(lookup_limits("google/gemma-3-27b-it"), Some((131_072, 8_192)));
        assert_eq!(lookup_limits("deepseek/deepseek-chat-v3:free"), Some((65_536, 8_192)));
        assert_eq!(lookup_limits("acme/unknown-model"), None);
        assert_eq!(apply_context_override((131_072, 16_384), Some(16_000.0)), (16_000, 8_000));
        assert_eq!(apply_context_override((32_768, 4_096), Some(200_000.0)), (200_000, 4_096));
        assert_eq!(apply_context_override((32_768, 4_096), None), (32_768, 4_096));
    }

    #[test]
    fn jsonl_rotation() {
        let dir = std::env::temp_dir().join(format!("lf-llm-diag-{}", uuid::Uuid::new_v4().simple()));
        let p = dir.join("llm.jsonl");
        for _ in 0..5 {
            append_jsonl(&p, &"x".repeat(30), 100).unwrap();
        }
        let main = std::fs::metadata(&p).unwrap().len();
        let rot = std::fs::metadata(dir.join("llm.1.jsonl")).unwrap().len();
        assert!(main <= 100 && rot <= 100 && main + rot == 5 * 31);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn counters() {
        bump("https://t.example/v1", "m1", Counter::Request);
        bump("https://t.example/v1", "m1", Counter::Http429);
        bump("https://t.example/v1", "m1", Counter::EmptyStop);
        set_finish("https://t.example/v1", "m1", Some("stop"));
        let s = snapshot().into_iter().find(|s| s.model == "m1" && s.endpoint == "https://t.example/v1").unwrap();
        assert_eq!((s.requests, s.http_429, s.empty_stops), (1, 1, 1));
        assert_eq!(s.last_finish_reason.as_deref(), Some("stop"));
    }
}
