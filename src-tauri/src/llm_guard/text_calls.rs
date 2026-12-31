//! Tool calls that a model writes as text instead of sending them as calls: `<tool_call>`, `<function=x>`,
//! `[TOOL_CALLS]`, Kimi tokens, `functions.x(...)` or bare JSON. [`CallFilter`] sits between the stream and
//! the chat: it holds such text back, so nobody sees it, and turns it into calls when the reply is over.
//! Text inside code (a fence or backticks) is the model's answer and is left alone.
use std::collections::{HashMap, HashSet};

use regex::Regex;
use serde_json::{Map, Value};

use super::{args_string, clean_name, functions_style, json_span, value_to_calls};
use crate::llm::ToolCall;

macro_rules! re {
    ($s:expr) => {{
        static R: std::sync::LazyLock<Regex> = std::sync::LazyLock::new(|| Regex::new($s).unwrap());
        &*R
    }};
}

const OPEN: &[&str] = &["<tool_call>", "<tool_calls>", "<function_call>", "<toolcall>"];
const CLOSE: &[&str] = &["</tool_call>", "</tool_calls>", "</function_call>", "</toolcall>"];
/// Tokens that only frame a call: never shown, and nothing by themselves.
const FRAME: &[&str] = &[
    "</function>", "</parameter>", "</arg_key>", "</arg_value>", "<|python_tag|>", "<|tool_calls_section_begin|>", "<|tool_calls_section_end|>",
    "<|tool_call_end|>", "<|eom_id|>", "<|eot_id|>", "<|im_end|>",
];
const FUNCTION: &str = "<function=";
const PARAMETER: &str = "<parameter=";
const KIMI: &str = "<|tool_call_begin|>";
const MISTRAL: &str = "[TOOL_CALLS]";
/// A JSON object whose first key is one of these may be a call.
const KEYS: &[&str] = &["name", "tool", "tool_name", "tool_calls", "function", "type", "id", "arguments", "parameters"];

type Call = (String, String);

#[derive(PartialEq, Debug)]
enum Seen {
    No,
    /// The text ends before it can be told.
    Maybe,
    Tag,
    Json,
}

#[derive(Default)]
pub struct CallFilter {
    /// Known tools with, for each parameter, whether it is a string.
    tools: HashMap<String, HashMap<String, bool>>,
    known: HashSet<String>,
    buf: String,
    /// What was let through.
    shown: String,
    /// `buf` is decided up to here.
    pos: usize,
    in_fence: bool,
    in_tick: bool,
    /// A call may start at `pos`: everything from there waits.
    held: Option<Seen>,
}

#[derive(Default)]
pub struct Finished {
    /// The held text that turned out to be part of the answer. Show it.
    pub tail: String,
    pub calls: Vec<ToolCall>,
    /// Call markup that could not be read was taken out.
    pub dropped: bool,
}

impl CallFilter {
    pub fn new(tools: &[Value]) -> Self {
        let mut map = HashMap::new();
        for f in tools.iter().map(|t| t.get("function").unwrap_or(t)) {
            let Some(name) = f["name"].as_str() else { continue };
            let strings = f["parameters"]["properties"].as_object().into_iter().flatten();
            map.insert(name.to_string(), strings.map(|(k, v)| (k.clone(), v["type"] == "string")).collect());
        }
        CallFilter { known: map.keys().cloned().collect(), tools: map, ..Default::default() }
    }

    /// The answer starts over.
    pub fn reset(&mut self) {
        *self = CallFilter { tools: std::mem::take(&mut self.tools), known: std::mem::take(&mut self.known), ..Default::default() };
    }

    /// Everything that was shown: the text of the answer.
    pub fn shown(&self) -> &str {
        &self.shown
    }

    /// More text arrived. Returns what of it can be shown now.
    pub fn push(&mut self, delta: &str) -> String {
        self.buf.push_str(delta);
        match self.held {
            Some(Seen::Json) if delta.contains(['}', ']']) => {
                // Complete and no call: it is data in the answer.
                let Some(end) = json_span(&self.buf, self.pos) else { return String::new() };
                if self.json_calls(&self.buf[self.pos..end], false).is_some() {
                    self.held = Some(Seen::Tag);
                    return String::new();
                }
                self.held = None;
                let mut out = self.buf[self.pos..end].to_string();
                self.pos = end;
                self.shown.push_str(&out);
                out.push_str(&self.scan());
                out
            }
            Some(_) => String::new(),
            None => self.scan(),
        }
    }

    fn scan(&mut self) -> String {
        let from = self.pos;
        while self.pos < self.buf.len() {
            match self.look(self.pos, &self.buf) {
                Seen::No => self.step(),
                Seen::Maybe => break,
                seen => {
                    self.held = Some(seen);
                    break;
                }
            }
        }
        let out = self.buf[from..self.pos].to_string();
        self.shown.push_str(&out);
        out
    }

    /// Over one character of ordinary text, or one fence.
    fn step(&mut self) {
        let rest = &self.buf[self.pos..];
        if rest.starts_with("```") {
            (self.in_fence, self.in_tick) = (!self.in_fence, false);
            self.pos += 3;
            return;
        }
        let c = rest.chars().next().unwrap_or(' ');
        match c {
            '`' if !self.in_fence => self.in_tick = !self.in_tick,
            // A stray backtick counts for its line only.
            '\n' => self.in_tick = false,
            _ => {}
        }
        self.pos += c.len_utf8();
    }

    /// Whether a call may start at `at`.
    fn look(&self, at: usize, buf: &str) -> Seen {
        let rest = &buf[at..];
        if rest == "`" || rest == "``" {
            return Seen::Maybe;
        }
        if self.in_fence || self.in_tick {
            return Seen::No;
        }
        match rest.as_bytes()[0] {
            b'<' => {
                let tags = OPEN.iter().chain(CLOSE).chain(FRAME).copied().chain([FUNCTION, PARAMETER, KIMI, "<arg_key>", "<arg_value>"]);
                starts(rest, tags)
            }
            b'[' => match starts(rest, [MISTRAL].into_iter()) {
                Seen::No => json_start(rest),
                seen => seen,
            },
            b'{' => json_start(rest),
            b'f' if !buf[..at].ends_with(|c: char| c.is_alphanumeric() || c == '_' || c == '.') => self.functions_start(rest),
            _ => Seen::No,
        }
    }

    /// `functions.read_file(`, `functions.read_file:0 {`.
    fn functions_start(&self, rest: &str) -> Seen {
        const WORD: &str = "functions.";
        let Some(after) = rest.strip_prefix(WORD) else {
            return if WORD.starts_with(rest) { Seen::Maybe } else { Seen::No };
        };
        let name: String = after.chars().take_while(|c| c.is_alphanumeric() || matches!(c, '_' | '-')).collect();
        if name.len() == after.len() {
            return if self.known.iter().any(|k| k.starts_with(&name)) { Seen::Maybe } else { Seen::No };
        }
        if !self.known.contains(&name) {
            return Seen::No;
        }
        let next = after[name.len()..].trim_start_matches(|c: char| c == ':' || c.is_ascii_digit()).trim_start();
        match next.chars().next() {
            None => Seen::Maybe,
            Some('(' | '{') => Seen::Tag,
            _ => Seen::No,
        }
    }

    /// The reply is over. `cut`: it ended at the output limit, so its last call may be only half there.
    pub fn finish(&mut self, cut: bool) -> Finished {
        let mut out = Finished::default();
        let mut found: Vec<Call> = Vec::new();
        while self.pos < self.buf.len() {
            let seen = self.look(self.pos, &self.buf);
            let rest = self.buf[self.pos..].to_string();
            let len = match seen {
                Seen::Tag => {
                    let (calls, len, read) = self.tagged(&rest, cut);
                    out.dropped |= !read;
                    found.extend(calls);
                    len.max(1)
                }
                Seen::Json => match json_span(&rest, 0) {
                    Some(end) => match self.json_calls(&rest[..end], false) {
                        Some(calls) => {
                            found.extend(calls);
                            end
                        }
                        None => {
                            out.tail.push_str(&rest[..end]);
                            end
                        }
                    },
                    None if self.half_call(&rest) => {
                        out.dropped = true;
                        rest.len()
                    }
                    None => 0,
                },
                _ => 0,
            };
            if len > 0 {
                self.pos += len;
                while !self.buf.is_char_boundary(self.pos) {
                    self.pos += 1;
                }
            } else {
                let from = self.pos;
                self.step();
                out.tail.push_str(&self.buf[from..self.pos]);
            }
        }
        self.held = None;
        if !found.is_empty() || out.dropped {
            // Only the blank lines around the call are left of it.
            out.tail = re!(r"\n[ \t]*\n(?:[ \t]*\n)+").replace_all(&out.tail, "\n\n").trim_end().to_string();
            if self.shown.is_empty() || self.shown.ends_with(char::is_whitespace) {
                out.tail = out.tail.trim_start().to_string();
            }
        }
        self.shown.push_str(&out.tail);
        out.calls = found.into_iter().map(|(name, arguments)| ToolCall { id: String::new(), name, arguments }).collect();
        out
    }

    /// Markup at the start of `s`: the calls in it, its length, and whether it could be read.
    fn tagged(&self, s: &str, cut: bool) -> (Vec<Call>, usize, bool) {
        if let Some(open) = OPEN.iter().find(|t| starts_ci(s, t)) {
            let start = open.len();
            let close = CLOSE.iter().filter_map(|t| s.find(t).map(|p| (p, p + t.len()))).min();
            let (mut calls, len) = self.items(&s[start..], cut);
            if !calls.is_empty() {
                return (calls, start + len, true);
            }
            let next = OPEN.iter().filter_map(|t| s[start..].find(t).map(|p| start + p)).min().unwrap_or(s.len());
            let (body, end) = match close {
                Some((p, e)) if p <= next => (&s[start..p], e),
                _ => (&s[start..next], next),
            };
            calls.extend(self.named(body));
            let read = !calls.is_empty();
            return (calls, end, read);
        }
        if let Some(t) = CLOSE.iter().chain(FRAME).find(|t| starts_ci(s, t)) {
            return (Vec::new(), t.len(), true);
        }
        let (calls, len) = self.items(s, cut);
        if !calls.is_empty() {
            return (calls, len, true);
        }
        let end = if s.starts_with(MISTRAL) || starts_ci(s, FUNCTION) || s.starts_with(KIMI) {
            // Half a call: what follows belongs to it.
            ["</function>", "<|tool_call_end|>"].iter().filter_map(|t| s.find(t).map(|p| p + t.len())).min().unwrap_or(s.len())
        } else if starts_ci(s, PARAMETER) {
            s.find("</parameter>").map_or(s.len(), |p| p + "</parameter>".len())
        } else if s.starts_with("<arg_") {
            s.rfind("</arg_value>").map_or(s.len(), |p| p + "</arg_value>".len())
        } else {
            // `functions.x(` that does not parse is text.
            0
        };
        if end == 0 {
            // One character on, so that the scan passes it. It is still shown through the tail.
            return (Vec::new(), 0, true);
        }
        (Vec::new(), end, false)
    }

    /// The calls that follow each other from the start of `s`, and where the last one ends.
    fn items(&self, s: &str, cut: bool) -> (Vec<Call>, usize) {
        let (mut calls, mut end, mut i) = (Vec::new(), 0, 0);
        loop {
            i += s[i..].len() - s[i..].trim_start_matches(|c: char| c.is_whitespace() || c == ',' || c == ';').len();
            let rest = &s[i..];
            if let Some(t) = CLOSE.iter().chain(FRAME).chain(OPEN).chain(&[MISTRAL]).find(|t| starts_ci(rest, t)) {
                i += t.len();
                // The closing tag belongs to the call before it.
                if !calls.is_empty() && !OPEN.contains(t) {
                    end = i;
                }
                continue;
            }
            let Some((c, len)) = self.item(rest, cut) else { return (calls, end) };
            calls.extend(c);
            i += len;
            end = i;
        }
    }

    fn item(&self, s: &str, cut: bool) -> Option<(Vec<Call>, usize)> {
        if s.starts_with(['{', '[']) {
            let end = json_span(s, 0)?;
            return Some((self.json_calls(&s[..end], true)?, end));
        }
        if starts_ci(s, FUNCTION) {
            return self.xml(s, cut).map(|(c, len)| (vec![c], len));
        }
        if s.starts_with(KIMI) {
            let c = re!(r"(?s)^<\|tool_call_begin\|>\s*(?:functions\.)?([\w.\-]+?)(?::\d+)?\s*<\|tool_call_argument_begin\|>(.*?)<\|tool_call_end\|>").captures(s)?;
            return Some((vec![(clean_name(&c[1]), args_string(Some(&Value::String(c[2].to_string()))))], c[0].len()));
        }
        if s.starts_with("functions.") {
            // Only the call that starts here.
            let (calls, rest) = functions_style(s, &self.known);
            let first = calls.into_iter().next()?;
            let whole = (s.len() - rest.len()).min(s.len());
            let end = call_end(s).unwrap_or(whole);
            return Some((vec![first], end));
        }
        // Mistral: `name{...}` or `name[ARGS]{...}`.
        let c = re!(r"^([A-Za-z_][\w.\-]*)(?:\[CALL_ID\]\w+)?(?:\[ARGS\])?\s*\{").captures(s)?;
        let open = c[0].len() - 1;
        let end = json_span(s, open)?;
        let name = clean_name(&c[1]);
        serde_json::from_str::<Value>(&s[open..end]).ok().filter(|_| self.known.is_empty() || self.known.contains(&name))?;
        Some((vec![(name, s[open..end].to_string())], end))
    }

    /// `<function=name> <parameter=key>value</parameter> </function>`, also when closing tags are missing.
    fn xml(&self, s: &str, cut: bool) -> Option<(Call, usize)> {
        let head = re!(r"(?i)^<function=\s*([\w.\-]+)\s*>").captures(s)?;
        let name = clean_name(&head[1]);
        let mut i = head[0].len();
        let mut args = Map::new();
        let mut json = None;
        loop {
            i += s[i..].len() - s[i..].trim_start().len();
            let rest = &s[i..];
            if let Some(p) = re!(r"(?i)^<parameter=\s*([\w\-]+)\s*>").captures(rest) {
                let from = i + p[0].len();
                let (to, next) = value_end(&s[from..])?;
                args.insert(p[1].to_string(), self.value(&name, &p[1], &s[from..from + to]));
                i = from + next;
            } else if rest.starts_with('{') && args.is_empty() && json.is_none() {
                let end = json_span(rest, 0)?;
                json = Some(serde_json::from_str::<Value>(&rest[..end]).ok()?);
                i += end;
            } else {
                break;
            }
        }
        let rest = &s[i..];
        let closed = starts_ci(rest, "</function>");
        if closed {
            i += "</function>".len();
        } else if cut || !(rest.is_empty() || CLOSE.iter().any(|t| starts_ci(rest, t)) || !args.is_empty() || json.is_some()) {
            return None;
        }
        Some(((name, json.unwrap_or(Value::Object(args)).to_string()), i))
    }

    fn value(&self, tool: &str, key: &str, raw: &str) -> Value {
        // The tags stand on their own lines: one line break on each side is not part of the value.
        let v = raw.strip_prefix("\r\n").or_else(|| raw.strip_prefix('\n')).unwrap_or(raw);
        let v = v.strip_suffix("\r\n").or_else(|| v.strip_suffix('\n')).unwrap_or(v);
        let one_line = !v.contains('\n');
        if self.tools.get(tool).and_then(|t| t.get(key)) == Some(&true) {
            return Value::String(if one_line { v.trim() } else { v }.to_string());
        }
        match serde_json::from_str::<Value>(v.trim()) {
            Ok(j) if !j.is_string() || v.trim().starts_with('"') => j,
            _ => match v.trim() {
                "True" => Value::Bool(true),
                "False" => Value::Bool(false),
                t if one_line => Value::String(t.to_string()),
                _ => Value::String(v.to_string()),
            },
        }
    }

    /// The body of a tag that names its tool first (GLM), or only names it.
    fn named(&self, body: &str) -> Option<Call> {
        let t = body.trim();
        let name = clean_name(t.split("<arg_key>").next().unwrap_or(""));
        if name.is_empty() || !(self.known.is_empty() || self.known.contains(&name)) {
            return None;
        }
        let mut args = Map::new();
        for c in re!(r"(?s)<arg_key>(.*?)</arg_key>\s*<arg_value>(.*?)</arg_value>").captures_iter(t) {
            args.insert(c[1].trim().to_string(), self.value(&name, c[1].trim(), &c[2]));
        }
        Some((name, Value::Object(args).to_string()))
    }

    /// The calls in one JSON text. Inside a tag any name counts: a wrong one is answered with the right ones.
    fn json_calls(&self, s: &str, tagged: bool) -> Option<Vec<Call>> {
        let v: Value = serde_json::from_str(s).ok()?;
        if tagged {
            return value_to_calls(&v, None);
        }
        if !self.known.is_empty() {
            return value_to_calls(&v, Some(&self.known));
        }
        // No tools were offered, so there is no list of names: it must look like one of ours.
        value_to_calls(&v, None).filter(|c| c.iter().all(|(n, a)| re!(r"^[a-z]+(_[a-z]+)+$").is_match(n) && a.starts_with('{') && a != "{}"))
    }

    /// JSON that broke off, but names a tool and its arguments.
    fn half_call(&self, s: &str) -> bool {
        re!(r#""(?:name|tool|tool_name)"\s*:\s*"(?:functions\.)?([\w\-]+)""#).captures(s).is_some_and(|c| self.known.contains(&c[1]))
            && re!(r#""(?:arguments|parameters|args|input)"\s*:"#).is_match(s)
    }
}

fn starts_ci(s: &str, tag: &str) -> bool {
    s.as_bytes().get(..tag.len()).is_some_and(|h| h.eq_ignore_ascii_case(tag.as_bytes()))
}

fn starts<'a>(rest: &str, mut tags: impl Iterator<Item = &'a str> + Clone) -> Seen {
    if tags.clone().any(|t| starts_ci(rest, t)) {
        Seen::Tag
    } else if tags.any(|t| rest.len() < t.len() && starts_ci(t, rest)) {
        Seen::Maybe
    } else {
        Seen::No
    }
}

/// `{"name":`, `[{"name":` and the like.
fn json_start(rest: &str) -> Seen {
    let mut t = rest;
    if let Some(a) = t.strip_prefix('[') {
        t = a.trim_start();
        if t.is_empty() {
            return Seen::Maybe;
        }
    }
    let Some(o) = t.strip_prefix('{') else { return Seen::No };
    let o = o.trim_start();
    let Some(key) = o.strip_prefix('"') else { return if o.is_empty() { Seen::Maybe } else { Seen::No } };
    let Some((key, after)) = key.split_once('"') else {
        return if KEYS.iter().any(|k| k.starts_with(key)) { Seen::Maybe } else { Seen::No };
    };
    if !KEYS.contains(&key) {
        return Seen::No;
    }
    match after.trim_start().chars().next() {
        None => Seen::Maybe,
        Some(':') => Seen::Json,
        _ => Seen::No,
    }
}

/// Where a parameter's value ends and what comes after it starts. The value may itself contain the tag.
fn value_end(s: &str) -> Option<(usize, usize)> {
    const END: &str = "</parameter>";
    let mut first = None;
    for (p, _) in s.match_indices(END) {
        let after = s[p + END.len()..].trim_start();
        let last = after.is_empty() || starts_ci(after, PARAMETER) || starts_ci(after, "</function>") || CLOSE.iter().any(|t| starts_ci(after, t));
        if last {
            return Some((p, p + END.len()));
        }
        first.get_or_insert((p, p + END.len()));
    }
    // Not closed, but the call is.
    first.or_else(|| s.find("</function>").map(|p| (p, p)))
}

/// End of `functions.name(...)` or `functions.name {...}`, outside quotes.
fn call_end(s: &str) -> Option<usize> {
    let open = s.find(['(', '{'])?;
    let (mut depth, mut quote, mut esc) = (0, None, false);
    for (i, c) in s[open..].char_indices() {
        match (quote, c) {
            _ if esc => esc = false,
            (Some(_), '\\') => esc = true,
            (Some(q), c) if c == q => quote = None,
            (Some(_), _) => {}
            (None, '"' | '\'') => quote = Some(c),
            (None, '(' | '{' | '[') => depth += 1,
            (None, ')' | '}' | ']') => {
                depth -= 1;
                if depth == 0 {
                    return Some(open + i + c.len_utf8());
                }
            }
            _ => {}
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn tools() -> Vec<Value> {
        let t = |name: &str, props: Value| json!({"type":"function","function":{"name":name,"parameters":{"type":"object","properties":props}}});
        vec![
            t("read_file", json!({"path":{"type":"string"},"limit":{"type":"integer"}})),
            t("write_file", json!({"path":{"type":"string"},"content":{"type":"string"}})),
            t("list_files", json!({})),
            t("wait_for_run", json!({"run_id":{"type":"string"}})),
        ]
    }

    /// Streams `text` in pieces of every size; what is shown and called must not depend on it.
    fn run_with(tools: &[Value], text: &str, cut: bool) -> (String, Vec<(String, Value)>, bool) {
        let mut results = Vec::new();
        for size in [1, 2, 3, 7, 1000] {
            let mut f = CallFilter::new(tools);
            let mut seen = String::new();
            let chars: Vec<char> = text.chars().collect();
            for piece in chars.chunks(size) {
                seen.push_str(&f.push(&piece.iter().collect::<String>()));
                assert!(!seen.contains("<tool_call") && !seen.contains("<func") || text.contains('`'), "shown while streaming: {seen}");
            }
            let done = f.finish(cut);
            seen.push_str(&done.tail);
            assert_eq!(seen, f.shown());
            let calls = done.calls.into_iter().map(|c| (c.name, serde_json::from_str(&c.arguments).unwrap())).collect::<Vec<_>>();
            results.push((seen, calls, done.dropped));
        }
        assert!(results.windows(2).all(|w| w[0].1 == w[1].1 && w[0].0.trim() == w[1].0.trim()), "{results:#?}");
        results.pop().unwrap()
    }
    fn run(text: &str) -> (String, Vec<(String, Value)>, bool) {
        run_with(&tools(), text, false)
    }
    fn call(name: &str, args: Value) -> Vec<(String, Value)> {
        vec![(name.to_string(), args)]
    }

    #[test]
    fn the_seen_call_runs_and_is_never_shown() {
        for t in [
            "The run started.\n\n<tool_call>\n<function=wait_for_run>\n<parameter=run_id>\nrun_ab12\n</parameter>\n</function>\n</tool_call>",
            // Closing tags left out.
            "The run started.\n<tool_call> <function=wait_for_run> <parameter=run_id>run_ab12</parameter> </tool_call>",
            "The run started.\n<function=wait_for_run>\n<parameter=run_id>\nrun_ab12\n</parameter>",
            "The run started. <function=wait_for_run>{\"run_id\": \"run_ab12\"}</function>",
        ] {
            let (seen, calls, dropped) = run(t);
            assert_eq!((seen.trim(), calls, dropped), ("The run started.", call("wait_for_run", json!({"run_id": "run_ab12"})), false), "{t}");
        }
        assert_eq!(run("<tool_call> <function=list_files>").1, call("list_files", json!({})));
    }

    #[test]
    fn json_and_other_styles() {
        let (seen, calls, _) = run("Let me look. {\"name\": \"read_file\", \"arguments\": {\"path\": \"a.py\"}}");
        assert_eq!((seen.trim(), calls), ("Let me look.", call("read_file", json!({"path": "a.py"}))));
        assert_eq!(run("[TOOL_CALLS][{\"name\":\"list_files\",\"arguments\":{}},{\"name\":\"read_file\",\"arguments\":{\"path\":\"b\"}}]").1.len(), 2);
        assert_eq!(run("[TOOL_CALLS]read_file{\"path\": \"b\"}").1, call("read_file", json!({"path": "b"})));
        assert_eq!(run("[TOOL_CALLS]read_file[ARGS]{\"path\": \"b\"}").1, call("read_file", json!({"path": "b"})));
        assert_eq!(run("<tool_call>read_file\n<arg_key>path</arg_key>\n<arg_value>z.py</arg_value>\n<arg_key>limit</arg_key>\n<arg_value>20</arg_value>\n</tool_call>").1, call("read_file", json!({"path": "z.py", "limit": 20})));
        assert_eq!(run("ok <|tool_calls_section_begin|><|tool_call_begin|>functions.read_file:0<|tool_call_argument_begin|>{\"path\":\"k.py\"}<|tool_call_end|><|tool_calls_section_end|>").1, call("read_file", json!({"path": "k.py"})));
        let (seen, calls, _) = run("I'll call functions.read_file({\"path\": \"a.py\"}) now.");
        assert_eq!((seen.as_str(), calls), ("I'll call now.", call("read_file", json!({"path": "a.py"}))));
        // Two in a row, and text after a call that was never closed.
        assert_eq!(run("<tool_call>{\"name\":\"list_files\",\"arguments\":{}}</tool_call>\n<tool_call>{\"name\":\"list_files\",\"arguments\":{}}</tool_call>").1.len(), 2);
        assert_eq!(run("<tool_call>{\"name\":\"list_files\",\"arguments\":{}}\nI wait now.").0.trim(), "I wait now.");
    }

    #[test]
    fn a_file_keeps_its_lines() {
        let (_, calls, _) = run("<function=write_file>\n<parameter=path>\na.json\n</parameter>\n<parameter=content>\n    {\"a\": 1}\n\n</parameter>\n</function>");
        assert_eq!(calls, call("write_file", json!({"path": "a.json", "content": "    {\"a\": 1}\n"})));
        // The value itself contains the tag.
        let (_, calls, _) = run("<function=write_file><parameter=path>a.md</parameter><parameter=content>use </parameter> here</parameter></function>");
        assert_eq!(calls[0].1["content"], "use </parameter> here");
    }

    #[test]
    fn code_is_left_alone() {
        for t in [
            "Models write:\n```\n<tool_call>\n<function=list_files>\n</function>\n</tool_call>\n```\nand that is a call.",
            "```json\n{\"name\": \"read_file\", \"arguments\": {\"path\": \"y\"}}\n```\nthen more",
            "The `<tool_call>` tag and `functions.read_file(x)` are markup.",
            "Result: {\"name\": \"resnet\", \"loss\": 0.3} is best. [1] a < b, <b>bold</b> {x}",
            "It uses functions. Then functions.unknown(x=1).",
            "{\"name\":\"read_file\",\"description\":\"reads\"}",
            "{\"name\": \"cut off",
            "a list [",
        ] {
            assert_eq!(run(t), (t.to_string(), vec![], false));
        }
    }

    #[test]
    fn half_a_call_is_neither_shown_nor_run() {
        for (t, cut) in [
            ("Writing.\n<function=write_file>\n<parameter=path>\na.py\n</parameter>\n<parameter=content>\nimport o", true),
            ("Writing.\n<function=write_file>\n<parameter=path>\na.py\n</parameter>\n<parameter=content>\nimport o", false),
            ("Writing.\n<function=write_file>\n<parameter=path>\na.py\n</parameter>\n", true),
            ("Writing.\n<tool_call>{\"name\":\"write_file\",\"arguments\":{\"path\":\"a", false),
            ("Writing.\n{\"name\":\"write_file\",\"arguments\":{\"path\":\"a", false),
        ] {
            let (seen, calls, dropped) = run_with(&tools(), t, cut);
            assert_eq!((seen.trim(), calls.len(), dropped), ("Writing.", 0, true), "{t}");
        }
    }

    #[test]
    fn without_tools_the_markup_still_goes() {
        let (seen, _, _) = run_with(&[], "I wait for the run.\n<tool_call> <function=wait_for_run>\n<parameter=run_id>\nrun_1\n</parameter>\n</function></tool_call>", false);
        assert_eq!(seen.trim(), "I wait for the run.");
        assert_eq!(run_with(&[], "Done. {\"name\": \"wait_for_run\", \"arguments\": {\"run_id\": \"r\"}}", false).0.trim(), "Done.");
        let data = "Best: {\"name\": \"resnet\", \"parameters\": {\"lr\": 1}}";
        assert_eq!(run_with(&[], data, false).0, data);
    }

    #[test]
    fn an_unknown_tool_in_a_tag_is_passed_on() {
        assert_eq!(run("<tool_call>{\"name\":\"open_file\",\"arguments\":{\"path\":\"a\"}}</tool_call>").1[0].0, "open_file");
    }
}
