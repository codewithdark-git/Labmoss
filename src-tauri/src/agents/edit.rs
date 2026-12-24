//! The matching behind `edit_file`: several edits per call, applied all together or not at all.
//!
//! A model often copies text back slightly wrong (straight quotes for curly ones, lost trailing
//! spaces, another indentation). Each looser level is tried only when the stricter ones found
//! nothing, and counts only when it fits exactly one place. Untouched text stays byte for byte.

use std::ops::Range;

pub struct Edit {
    pub old: String,
    pub new: String,
    pub all: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Level {
    Exact,
    /// Quotes, dashes, special spaces and line endings.
    Characters,
    TrailingSpace,
    Indent,
}

#[derive(Debug)]
pub struct Applied {
    pub text: String,
    /// The loosest level any edit needed.
    pub level: Level,
    pub places: usize,
    pub diff: String,
}

const DIFF_LINES: usize = 60;
const HINT_LINES: usize = 20;

pub fn apply(source: &str, edits: &[Edit]) -> Result<Applied, String> {
    if edits.is_empty() {
        return Err("No edits given.".into());
    }
    let crlf = source.contains("\r\n");
    let many = edits.len() > 1;
    let mut found: Vec<(Range<usize>, String, usize)> = Vec::new();
    let mut level = Level::Exact;
    for (i, e) in edits.iter().enumerate() {
        let (l, spans) = locate(source, e).map_err(|m| {
            if many {
                format!("Edit {} of {}: {m} Nothing was changed.", i + 1, edits.len())
            } else {
                m
            }
        })?;
        level = level.max(l);
        for (span, new) in spans {
            let new = if crlf { new.replace("\r\n", "\n").replace('\n', "\r\n") } else { new };
            found.push((span, new, i + 1));
        }
    }
    found.sort_by_key(|(s, _, _)| (s.start, s.end));
    if let Some(w) = found.windows(2).find(|w| w[1].0.start < w[0].0.end) {
        return Err(format!(
            "Edits {} and {} change the same text (line {}). Join them into one edit. Nothing was changed.",
            w[0].2.min(w[1].2),
            w[0].2.max(w[1].2),
            line_of(source, w[1].0.start)
        ));
    }
    let changes: Vec<(Range<usize>, String)> = found.into_iter().map(|(s, n, _)| (s, n)).collect();
    let text = splice(source, 0..source.len(), &changes);
    if text == source {
        return Err("The edit changes nothing: the new text is the same as what is in the file.".into());
    }
    Ok(Applied { diff: diff(source, &changes), places: changes.len(), text, level })
}

type Spans = Vec<(Range<usize>, String)>;

fn locate(source: &str, e: &Edit) -> Result<(Level, Spans), String> {
    if e.old.is_empty() {
        return Err("old_text is empty. Use write_file to create a file.".into());
    }
    if e.old == e.new {
        return Err("old_text and new_text are the same.".into());
    }
    let same = |spans: Vec<Range<usize>>| -> Spans { spans.into_iter().map(|s| (s, e.new.clone())).collect() };
    let exact: Vec<Range<usize>> = source.match_indices(&e.old).map(|(i, m)| i..i + m.len()).collect();
    // A bare line feed in a file with Windows line endings would match half of one.
    let half = source.contains("\r\n") && e.old.contains('\n') && !e.old.contains("\r\n");
    if !exact.is_empty() && !half {
        return pick(source, exact, e.all).map(|s| (Level::Exact, same(s)));
    }
    let chars = by_characters(source, &e.old);
    if !chars.is_empty() {
        return pick(source, chars, e.all).map(|s| (Level::Characters, same(s)));
    }
    if !e.old.trim().is_empty() {
        let lines = lines_of(source);
        let trailing = by_lines(source, &lines, &e.old, |s| s.trim_end().to_string());
        if !trailing.is_empty() {
            return pick(source, trailing.into_iter().map(|(s, _)| s).collect(), false)
                .map(|s| (Level::TrailingSpace, fit_newline(source, s, &e.new)));
        }
        let indent = by_lines(source, &lines, &e.old, |s| s.trim().to_string());
        if indent.len() > 1 {
            pick(source, indent.iter().map(|(s, _)| s.clone()).collect(), false)?;
        }
        if let Some((span, first)) = indent.into_iter().next() {
            if let Some(new) = reindent(source, &lines[first..], &e.old, &e.new) {
                return Ok((Level::Indent, fit_newline(source, vec![span], &new)));
            }
        }
    }
    Err(miss(source, e))
}

fn pick(source: &str, spans: Vec<Range<usize>>, all: bool) -> Result<Vec<Range<usize>>, String> {
    if spans.len() == 1 || all {
        return Ok(spans);
    }
    let at: Vec<String> = spans.iter().take(8).map(|s| line_of(source, s.start).to_string()).collect();
    Err(format!(
        "old_text matches {} places (lines {}{}). Include more surrounding lines so it is unique, or set replace_all to change them all.",
        spans.len(),
        at.join(", "),
        if spans.len() > 8 { ", …" } else { "" }
    ))
}

/// Characters models swap without noticing. One character in, one out, so offsets stay simple.
fn plain(c: char) -> char {
    match c {
        '\u{2018}' | '\u{2019}' | '\u{201A}' | '\u{201B}' => '\'',
        '\u{201C}' | '\u{201D}' | '\u{201E}' | '\u{201F}' => '"',
        '\u{2010}'..='\u{2015}' | '\u{2212}' => '-',
        '\u{00A0}' | '\u{2002}'..='\u{200A}' | '\u{202F}' | '\u{205F}' | '\u{3000}' => ' ',
        c => c,
    }
}

fn plain_str(s: &str) -> String {
    s.replace("\r\n", "\n").chars().map(plain).collect()
}

fn by_characters(source: &str, old: &str) -> Vec<Range<usize>> {
    let needle = plain_str(old);
    let mut hay = String::with_capacity(source.len());
    // For every byte of `hay`: where its character starts in `source`.
    let mut at: Vec<usize> = Vec::with_capacity(source.len() + 1);
    let mut it = source.char_indices().peekable();
    while let Some((i, c)) = it.next() {
        if c == '\r' && it.peek().is_some_and(|(_, n)| *n == '\n') {
            continue;
        }
        let p = plain(c);
        hay.push(p);
        at.resize(hay.len(), i);
    }
    at.push(source.len());
    hay.match_indices(&needle)
        .map(|(i, m)| {
            let mut end = at[i + m.len()];
            // The next character is a line feed whose carriage return was skipped: leave both.
            if !m.ends_with('\n') && end > 0 && source[..end].ends_with('\r') && source[end..].starts_with('\n') {
                end -= 1;
            }
            let mut start = at[i];
            if m.starts_with('\n') && source[..start].ends_with('\r') {
                start -= 1;
            }
            start..end
        })
        .collect()
}

struct Line {
    start: usize,
    /// End of the text, before the line ending.
    end: usize,
    next: usize,
}

fn lines_of(source: &str) -> Vec<Line> {
    let mut out = Vec::new();
    let mut start = 0;
    for part in source.split_inclusive('\n') {
        let next = start + part.len();
        let text = part.strip_suffix('\n').unwrap_or(part);
        let text = text.strip_suffix('\r').unwrap_or(text);
        out.push(Line { start, end: start + text.len(), next });
        start = next;
    }
    out
}

/// Whole-line matches of `old` after `norm`, with the index of the first line.
fn by_lines(source: &str, lines: &[Line], old: &str, norm: impl Fn(&str) -> String) -> Vec<(Range<usize>, usize)> {
    let want: Vec<String> = plain_str(old).lines().map(&norm).collect();
    if want.is_empty() || want.len() > lines.len() {
        return Vec::new();
    }
    let have: Vec<String> = lines.iter().map(|l| norm(&plain_str(&source[l.start..l.end]))).collect();
    let ends = old.ends_with('\n');
    let mut out = Vec::new();
    let mut i = 0;
    while i + want.len() <= have.len() {
        if have[i..i + want.len()] == want[..] {
            let last = &lines[i + want.len() - 1];
            out.push((lines[i].start..if ends { last.next } else { last.end }, i));
            i += want.len();
        } else {
            i += 1;
        }
    }
    out
}

/// `old` ended in a line break but the file's last line has none: do not add one.
fn fit_newline(source: &str, spans: Vec<Range<usize>>, new: &str) -> Spans {
    spans
        .into_iter()
        .map(|s| {
            let bare = s.end == source.len() && !source.ends_with('\n');
            let new = if bare { new.strip_suffix('\n').unwrap_or(new) } else { new };
            (s, new.to_string())
        })
        .collect()
}

fn indent(s: &str) -> &str {
    &s[..s.len() - s.trim_start().len()]
}

/// Shift `new` by the same indentation the file has over `old`. None when the difference is not
/// the same on every line: a guess there could change what Python code means.
fn reindent(source: &str, at: &[Line], old: &str, new: &str) -> Option<String> {
    enum Shift {
        Add(String),
        Remove(String),
    }
    let mut shift: Option<Shift> = None;
    for (o, l) in old.lines().zip(at) {
        if o.trim().is_empty() {
            continue;
        }
        let (want, have) = (indent(o), indent(&source[l.start..l.end]));
        let this = if let Some(p) = have.strip_suffix(want) {
            Shift::Add(p.to_string())
        } else {
            Shift::Remove(want.strip_suffix(have)?.to_string())
        };
        match (&shift, &this) {
            (None, _) => shift = Some(this),
            (Some(Shift::Add(a)), Shift::Add(b)) | (Some(Shift::Remove(a)), Shift::Remove(b)) if a == b => {}
            _ => return None,
        }
    }
    let shift = shift?;
    let mut out = String::with_capacity(new.len());
    for part in new.split_inclusive('\n') {
        if part.trim().is_empty() {
            out.push_str(part);
            continue;
        }
        match &shift {
            Shift::Add(p) => {
                out.push_str(p);
                out.push_str(part);
            }
            Shift::Remove(p) => out.push_str(part.strip_prefix(p.as_str())?),
        }
    }
    Some(out)
}

/// What to tell the model when nothing matched: the closest lines, so it need not read the file again.
fn miss(source: &str, e: &Edit) -> String {
    let new = plain_str(&e.new);
    if new.trim().len() >= 8 && plain_str(source).contains(new.trim_end_matches('\n')) {
        return "old_text was not found, but new_text is already in the file: this edit may already be applied. Check before trying again.".into();
    }
    let lines = lines_of(source);
    let have: Vec<&str> = lines.iter().map(|l| source[l.start..l.end].trim()).collect();
    let want: Vec<&str> = e.old.lines().map(str::trim).skip_while(|l| l.is_empty()).take(40).collect();
    let mut best = (0.0f64, 0usize);
    for i in 0..have.len() {
        let mut score = 0.0;
        let mut weight = 0.0;
        for (k, w) in want.iter().enumerate().filter(|(_, w)| !w.is_empty()) {
            weight += 1.0;
            score += have.get(i + k).map_or(0.0, |h| alike(w, h));
        }
        if weight > 0.0 && score / weight > best.0 {
            best = (score / weight, i);
        }
    }
    if best.0 < 0.5 {
        return "old_text was not found, and nothing in the file looks close to it. Read the file again and copy the text from there.".into();
    }
    let (from, to) = (best.1, (best.1 + want.len()).min(have.len()));
    let shown = to.min(from + HINT_LINES);
    let mut out = format!("old_text was not found. The closest lines are {}-{to}:\n", from + 1);
    for (n, l) in lines[from..shown].iter().enumerate() {
        let text: String = source[l.start..l.end].chars().take(300).collect();
        out.push_str(&format!("{:>6}\t{text}\n", from + n + 1));
    }
    if shown < to {
        out.push_str(&format!("[{} more lines]\n", to - shown));
    }
    out.push_str("Copy old_text from these lines (without the line numbers) and send the edit again.");
    out
}

/// How much two lines share at their start and end, from 0 to 1. Cheap enough for every line.
fn alike(a: &str, b: &str) -> f64 {
    if a == b {
        return 1.0;
    }
    let (la, lb) = (a.chars().count(), b.chars().count());
    let short = la.min(lb);
    let head = a.chars().zip(b.chars()).take_while(|(x, y)| x == y).count();
    let tail = a.chars().rev().zip(b.chars().rev()).take(short - head).take_while(|(x, y)| x == y).count();
    (head + tail) as f64 / la.max(lb).max(1) as f64
}

fn line_of(source: &str, at: usize) -> usize {
    source.as_bytes()[..at].iter().filter(|b| **b == b'\n').count() + 1
}

fn splice(source: &str, within: Range<usize>, changes: &[(Range<usize>, String)]) -> String {
    let mut out = String::new();
    let mut at = within.start;
    for (s, new) in changes {
        out.push_str(&source[at..s.start]);
        out.push_str(new);
        at = s.end;
    }
    out.push_str(&source[at..within.end]);
    out
}

/// A short diff of the changed lines, with one line of context on each side.
fn diff(source: &str, changes: &[(Range<usize>, String)]) -> String {
    let lines = lines_of(source);
    let index = |at: usize| lines.partition_point(|l| l.next <= at).min(lines.len().saturating_sub(1));
    // Changes that touch the same line are shown together.
    let mut groups: Vec<(usize, usize, usize, usize)> = Vec::new();
    for (i, (s, _)) in changes.iter().enumerate() {
        let first = index(s.start);
        let last = index(if s.end > s.start { s.end - 1 } else { s.end }).max(first);
        match groups.last_mut() {
            Some(g) if first <= g.1 => {
                g.1 = g.1.max(last);
                g.3 = i + 1;
            }
            _ => groups.push((first, last, i, i + 1)),
        }
    }
    let mut out: Vec<String> = Vec::new();
    let text = |l: &Line| source[l.start..l.end].to_string();
    for (first, last, a, b) in groups {
        let range = lines[first].start..lines[last].next;
        let after = splice(source, range.clone(), &changes[a..b]);
        let mut old: Vec<&str> = source[range].lines().collect();
        let mut new: Vec<&str> = after.lines().collect();
        let mut at = first;
        while !old.is_empty() && !new.is_empty() && old[0] == new[0] {
            old.remove(0);
            new.remove(0);
            at += 1;
        }
        while !old.is_empty() && !new.is_empty() && old.last() == new.last() {
            old.pop();
            new.pop();
        }
        out.push(format!("@@ line {} @@", at + 1));
        if at > 0 {
            out.push(format!(" {}", text(&lines[at - 1])));
        }
        out.extend(old.iter().map(|l| format!("-{l}")));
        out.extend(new.iter().map(|l| format!("+{l}")));
        if let Some(l) = lines.get(at + old.len()) {
            out.push(format!(" {}", text(l)));
        }
    }
    let total = out.len();
    if total > DIFF_LINES {
        out.truncate(DIFF_LINES);
        out.push(format!("[{} more lines]", total - DIFF_LINES));
    }
    out.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn e(old: &str, new: &str) -> Edit {
        Edit { old: old.into(), new: new.into(), all: false }
    }
    fn one(src: &str, old: &str, new: &str) -> Result<Applied, String> {
        apply(src, &[e(old, new)])
    }

    #[test]
    fn exact_and_several_at_once() {
        let a = apply("a = 1\nb = 2\nc = 3\n", &[e("c = 3", "c = 4"), e("a = 1", "a = 0")]).unwrap();
        assert_eq!(a.text, "a = 0\nb = 2\nc = 4\n");
        assert_eq!((a.level, a.places), (Level::Exact, 2));
        assert_eq!(a.diff, "@@ line 1 @@\n-a = 1\n+a = 0\n b = 2\n@@ line 3 @@\n b = 2\n-c = 3\n+c = 4");
    }

    #[test]
    fn one_bad_edit_changes_nothing() {
        let err = apply("a = 1\nb = 2\n", &[e("a = 1", "a = 0"), e("zzz", "y")]).unwrap_err();
        assert!(err.contains("Edit 2 of 2") && err.contains("Nothing was changed"), "{err}");
    }

    #[test]
    fn overlap_is_refused() {
        let err = apply("abc def\n", &[e("abc d", "x"), e("def", "y")]).unwrap_err();
        assert!(err.contains("Edits 1 and 2"), "{err}");
    }

    #[test]
    fn repeated_text_needs_replace_all() {
        let err = one("x\ny\nx\n", "x", "z").unwrap_err();
        assert!(err.contains("2 places (lines 1, 3)"), "{err}");
        let all = apply("x\ny\nx\n", &[Edit { old: "x".into(), new: "z".into(), all: true }]).unwrap();
        assert_eq!(all.text, "z\ny\nz\n");
    }

    #[test]
    fn windows_line_endings_are_kept() {
        let a = one("a\r\nb\r\nc\r\n", "a\nb", "a\nB\nb2").unwrap();
        assert_eq!(a.text, "a\r\nB\r\nb2\r\nc\r\n");
        let a = one("a\r\nb\r\nc\r\n", "b\n", "").unwrap();
        assert_eq!(a.text, "a\r\nc\r\n");
        let a = one("a\r\nb\r\nc\r\n", "\nb", "").unwrap();
        assert_eq!(a.text, "a\r\nc\r\n");
    }

    #[test]
    fn curly_quotes_and_dashes() {
        let a = one("é print(“hi”) – ok\n", "print(\"hi\") - ok", "print('x')").unwrap();
        assert_eq!((a.text.as_str(), a.level), ("é print('x')\n", Level::Characters));
    }

    #[test]
    fn trailing_spaces() {
        let a = one("def f():   \n    return 1\nz\n", "def f():\n    return 1\n", "def f():\n    return 2\n").unwrap();
        assert_eq!((a.text.as_str(), a.level), ("def f():\n    return 2\nz\n", Level::TrailingSpace));
    }

    #[test]
    fn indentation_moves_with_the_file() {
        let src = "class A:\n    def f(self):\n        return 1\n";
        let a = one(src, "def f(self):\n    return 1", "def f(self):\n    x = 2\n\n    return x").unwrap();
        assert_eq!(a.text, "class A:\n    def f(self):\n        x = 2\n\n        return x\n");
        assert_eq!(a.level, Level::Indent);
        let a = one("def f():\n    return 1", "    def f():\n        return 1\n", "    def f():\n        return 2\n").unwrap();
        assert_eq!(a.text, "def f():\n    return 2");
    }

    #[test]
    fn uneven_indentation_is_not_guessed() {
        let src = "if a:\n        b()\n        c()\n";
        assert!(one(src, "if a:\n    b()\n    c()", "if a:\n    d()").unwrap_err().contains("closest lines are 1-3"));
        assert!(one("\tb()\n\tc()\n", "    b()\n    c()", "    d()").is_err());
    }

    #[test]
    fn loose_match_must_be_unique() {
        let src = "  a()\n  b()\nx\n    a()\n    b()\n";
        assert!(one(src, "a()\nb()", "c()").unwrap_err().contains("2 places"));
    }

    #[test]
    fn a_miss_shows_the_closest_lines() {
        let src = "import os\nlr = 0.001\nsteps = 2000\nprint(lr)\n";
        let err = one(src, "lr = 0.01\nsteps = 2000", "lr = 0.1\nsteps = 10").unwrap_err();
        assert!(err.contains("closest lines are 2-3") && err.contains("     2\tlr = 0.001"), "{err}");
        assert!(one(src, "completely different thing", "y").unwrap_err().contains("nothing in the file looks close"));
        assert!(one(src, "steps = 1000", "steps = 2000").unwrap_err().contains("already"));
    }

    #[test]
    fn no_change_and_empty() {
        assert!(one("a\n", "a", "a").is_err());
        assert!(one("a\n", "", "b").unwrap_err().contains("write_file"));
        assert_eq!(one("a\n", "a\n", "").unwrap().text, "");
    }
}
