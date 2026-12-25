//! Looking through skills and agents before installing them: the Labmoss library, which comes with the
//! app, and any public GitHub repository. The rules are those of `npx labmoss` (cli/labmoss.mjs):
//! one commit for the list and every file, limits on size and number, and only what was shown is
//! written, under front matter made from it.
use std::collections::BTreeMap;
use std::path::Path;
use std::time::Duration;

use anyhow::{anyhow, bail, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::State;

use super::skills::{self, front_matter, valid_name};
use crate::commands::CmdResult;
use crate::db;
use crate::state::{AppState, SharedState};

const MAX_FILES: usize = 60;
const MAX_BYTES: usize = 1024 * 1024;

const LIBRARY: &[(&str, &str)] = &[
    ("skills/debug-training/SKILL.md", include_str!("../../../library/skills/debug-training/SKILL.md")),
    ("skills/dataset-audit/SKILL.md", include_str!("../../../library/skills/dataset-audit/SKILL.md")),
    ("skills/fit-gpu-memory/SKILL.md", include_str!("../../../library/skills/fit-gpu-memory/SKILL.md")),
    ("agents/statistician.md", include_str!("../../../library/agents/statistician.md")),
    ("plugins/reproduce-paper/skills/reproduce-paper/SKILL.md", include_str!("../../../library/plugins/reproduce-paper/skills/reproduce-paper/SKILL.md")),
    ("plugins/reproduce-paper/agents/paper-checker.md", include_str!("../../../library/plugins/reproduce-paper/agents/paper-checker.md")),
];

/// Where a shelf comes from; `commit` is fixed, so what is installed is what was shown.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum Source {
    Library,
    Github { owner: String, repo: String, commit: String },
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Item {
    /// "skill" | "agent"
    pub kind: &'static str,
    /// The file that describes it.
    pub main: String,
    /// The name its folder or file has; its own name is known once it is opened.
    pub label: String,
    pub files: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Shelf {
    pub source: Source,
    pub title: String,
    pub items: Vec<Item>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Preview {
    pub kind: &'static str,
    pub name: String,
    pub description: String,
    /// For an agent: what it may use.
    pub tools: Vec<String>,
    /// Its instructions, without the front matter.
    pub text: String,
    pub files: Vec<String>,
    /// Something of this kind and name is installed for every project.
    pub installed: bool,
}

/// (owner, repo, ref, path) of "owner/repo[/path]" or a github.com link.
fn parse_place(s: &str) -> Result<(String, String, String, String)> {
    let s = s.trim();
    let (path, link) = if s.contains("://") {
        let u = url::Url::parse(s).context("That is not a link.")?;
        if u.scheme() != "https" || u.host_str() != Some("github.com") {
            bail!("Use a link to github.com, or owner/repo.");
        }
        (urlencoding(u.path()), true)
    } else {
        (s.trim_start_matches("github.com/").to_string(), s.starts_with("github.com/"))
    };
    let p: Vec<&str> = path.split('/').filter(|x| !x.is_empty()).collect();
    if p.len() < 2 {
        bail!("Write owner/repo, or paste a link to a GitHub repository or folder.");
    }
    let (r, rest) = match p.get(2) {
        Some(m) if link && (*m == "tree" || *m == "blob") => (p.get(3).copied().unwrap_or("HEAD"), p[p.len().min(4)..].join("/")),
        _ => ("HEAD", p[2..].join("/")),
    };
    let ok = |s: &str| !s.is_empty() && s != "." && s != ".." && s.chars().all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c));
    let repo = p[1].trim_end_matches(".git");
    if !ok(p[0]) || !ok(repo) || !ok(r) || rest.split('/').any(|x| x == ".." || x == ".") {
        bail!("That is not a GitHub repository.");
    }
    Ok((p[0].into(), repo.into(), r.into(), rest.trim_end_matches("SKILL.md").trim_end_matches('/').into()))
}

fn urlencoding(path: &str) -> String {
    url::form_urlencoded::parse(format!("p={}", path.replace('+', "%2B")).as_bytes()).next().map(|(_, v)| v.into_owned()).unwrap_or_default()
}

/// What a file is, for the preview and the installation alike.
fn kind_of(main: &str) -> &'static str {
    if main.rsplit('/').next() == Some("SKILL.md") { "skill" } else { "agent" }
}

/// Skills (a folder with SKILL.md) and agents (agents/*.md) among `paths`, below `base`.
fn discover(paths: &[String], base: &str) -> Vec<Item> {
    let inside: Vec<&String> = paths
        .iter()
        .filter(|p| base.is_empty() || *p == base || p.starts_with(&format!("{base}/")))
        .filter(|p| !p.split('/').any(|x| matches!(x, "node_modules" | ".git" | "test" | "tests" | "fixtures")))
        .collect();
    let split = |p: &str| p.rsplit_once('/').map(|(d, f)| (d.to_string(), f.to_string())).unwrap_or((String::new(), p.to_string()));
    let last = |p: &str| split(p).1;
    let mut items: Vec<Item> = Vec::new();
    let mut dirs: Vec<String> = Vec::new();
    for p in &inside {
        let dir = split(p).0;
        if kind_of(p) == "skill" {
            let files = inside.iter().filter(|f| dir.is_empty() || f.starts_with(&format!("{dir}/"))).map(|f| f.to_string()).collect();
            items.push(Item { kind: "skill", main: p.to_string(), label: if dir.is_empty() { "skill".into() } else { last(&dir) }, files });
            dirs.push(format!("{dir}/"));
        }
    }
    for p in &inside {
        let (dir, file) = split(p);
        let agent = *p == base || last(&dir) == "agents";
        if file.ends_with(".md") && agent && !file.eq_ignore_ascii_case("readme.md") && !dirs.iter().any(|d| p.starts_with(d.as_str())) {
            items.push(Item { kind: "agent", main: p.to_string(), label: file.trim_end_matches(".md").into(), files: vec![p.to_string()] });
        }
    }
    items.sort_by(|a, b| b.kind.cmp(a.kind).then_with(|| a.label.cmp(&b.label)));
    items
}

/// The body of a GitHub address, given up as soon as it is larger than allowed.
async fn get(st: &AppState, url: &str, accept: &str, max: usize, what: &str) -> Result<Vec<u8>> {
    let mut r = st.http.get(url).header("Accept", accept).timeout(Duration::from_secs(30)).send().await.map_err(|_| anyhow!("Could not reach GitHub. Check the connection and try again."))?;
    match r.status().as_u16() {
        200..=299 => {}
        404 => bail!("{what} was not found on GitHub. Private repositories cannot be read."),
        403 | 429 => bail!("GitHub allows only a few requests per hour without an account. Try again later."),
        s => bail!("GitHub answered {s} for {what}."),
    }
    let mut out = Vec::new();
    while let Some(c) = r.chunk().await? {
        if out.len() + c.len() > max {
            bail!("{what} is too large.");
        }
        out.extend_from_slice(&c);
    }
    Ok(out)
}

async fn github_paths(st: &AppState, owner: &str, repo: &str, commit: &str) -> Result<Vec<String>> {
    let what = format!("{owner}/{repo}");
    let b = get(st, &format!("https://api.github.com/repos/{what}/git/trees/{commit}?recursive=1"), "application/vnd.github+json", 20 * MAX_BYTES, &what).await?;
    let v: Value = serde_json::from_slice(&b).context("unexpected GitHub answer")?;
    let files = v["tree"].as_array().into_iter().flatten().filter(|f| f["type"] == "blob" && f["mode"] != "120000");
    Ok(files.filter_map(|f| f["path"].as_str().map(str::to_string)).collect())
}

async fn read(st: &AppState, source: &Source, path: &str) -> Result<Vec<u8>> {
    match source {
        Source::Library => LIBRARY.iter().find(|(p, _)| *p == path).map(|(_, t)| t.as_bytes().to_vec()).ok_or_else(|| anyhow!("{path} is not in the library.")),
        Source::Github { owner, repo, commit } => {
            let p: Vec<String> = path.split('/').map(|s| url::form_urlencoded::byte_serialize(s.as_bytes()).collect::<String>().replace('+', "%20")).collect();
            get(st, &format!("https://raw.githubusercontent.com/{owner}/{repo}/{commit}/{}", p.join("/")), "*/*", MAX_BYTES, path).await
        }
    }
}

fn check_source(s: &Source) -> Result<()> {
    if let Source::Github { owner, repo, commit } = s {
        parse_place(&format!("{owner}/{repo}"))?;
        if !(40..=64).contains(&commit.len()) || !commit.chars().all(|c| c.is_ascii_hexdigit()) {
            bail!("That is not a commit.");
        }
    }
    Ok(())
}

/// One line, without characters that could disguise what it says.
fn clean(s: &str, max: usize) -> String {
    let t: String = s.chars().map(|c| if c.is_control() || matches!(c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}') { ' ' } else { c }).collect();
    t.trim().chars().take(max).collect()
}

/// Tool names of the app for those a file asks for; other agents call them differently.
fn map_tools(list: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for raw in list.split(|c: char| c.is_whitespace() || ",[]\"'".contains(c)).filter(|s| !s.is_empty()) {
        let t = if skills::SUB_TOOLS.contains(&raw) {
            raw
        } else {
            match raw.split('(').next().unwrap_or("").to_lowercase().as_str() {
                "read" => "read_file",
                "grep" => "search_files",
                "glob" | "ls" => "list_files",
                "edit" | "multiedit" => "edit_file",
                "write" => "write_file",
                "bash" | "powershell" => "run_shell",
                "websearch" => "web_search",
                "webfetch" => "fetch_url",
                _ => continue,
            }
        };
        if !out.iter().any(|x| x == t) {
            out.push(t.into());
        }
    }
    out
}

struct Opened {
    name: String,
    description: String,
    tools: Vec<String>,
    body: String,
}

fn open(kind: &str, label: &str, bytes: &[u8]) -> Result<Opened> {
    let (fm, body): (BTreeMap<String, String>, String) = front_matter(&String::from_utf8_lossy(bytes).replace("\r\n", "\n"));
    let name = clean(fm.get("name").filter(|n| !n.trim().is_empty()).map(String::as_str).unwrap_or(label), 80).to_lowercase().replace([' ', '_'], "-");
    if !valid_name(&name) {
        bail!("\"{name}\" is not a valid name (lowercase letters, digits and dashes).");
    }
    let description = clean(fm.get("description").map(String::as_str).unwrap_or(""), 1000);
    if description.is_empty() {
        bail!("It has no description, so the agent would not know when to use it.");
    }
    if body.trim().is_empty() {
        bail!("It has no instructions.");
    }
    let tools = if kind == "agent" { map_tools(fm.get("tools").map(String::as_str).unwrap_or("")) } else { Vec::new() };
    Ok(Opened { name, description, tools, body: body.trim().to_string() })
}

/// What is there to install. An empty place is the library.
#[tauri::command]
pub async fn browse_library(state: State<'_, SharedState>, place: String) -> CmdResult<Shelf> {
    let st = state.inner().clone();
    browse(&st, &place).await.map_err(|e| format!("{e:#}"))
}

async fn browse(st: &AppState, place: &str) -> Result<Shelf> {
    if place.trim().is_empty() {
        let paths: Vec<String> = LIBRARY.iter().map(|(p, _)| p.to_string()).collect();
        return Ok(Shelf { source: Source::Library, title: "Labmoss library".into(), items: discover(&paths, "") });
    }
    let (owner, repo, r, base) = parse_place(place)?;
    let what = format!("{owner}/{repo}");
    let sha = get(st, &format!("https://api.github.com/repos/{what}/commits/{r}"), "application/vnd.github.sha", MAX_BYTES, &what).await?;
    let commit = String::from_utf8_lossy(&sha).trim().to_string();
    let source = Source::Github { owner: owner.clone(), repo: repo.clone(), commit: commit.clone() };
    check_source(&source)?;
    let mut items = discover(&github_paths(st, &owner, &repo, &commit).await?, &base);
    for i in items.iter_mut().filter(|i| i.main == "SKILL.md") {
        i.label = repo.to_lowercase();
    }
    if items.is_empty() {
        bail!("{what} has no skill (a folder with SKILL.md) or agent (agents/*.md){}.", if base.is_empty() { String::new() } else { format!(" in {base}") });
    }
    Ok(Shelf { source, title: format!("{what} at {}", &commit[..7]), items })
}

#[tauri::command]
pub async fn preview_library_item(state: State<'_, SharedState>, source: Source, main: String, label: String) -> CmdResult<Preview> {
    let st = state.inner().clone();
    let f = async {
        check_source(&source)?;
        let kind = kind_of(&main);
        let o = open(kind, &label, &read(&st, &source, &main).await?)?;
        let installed = if kind == "skill" { skills::global_dir(&st).join(&o.name).is_dir() } else { skills::agents_dir(&st).join(format!("{}.md", o.name)).is_file() };
        Ok::<_, anyhow::Error>(Preview { kind, name: o.name, description: o.description, tools: o.tools, text: o.body, files: Vec::new(), installed })
    };
    f.await.map_err(|e| format!("{e:#}"))
}

/// Install one item, read again from the same commit. Returns its name.
#[tauri::command]
pub async fn install_library_item(
    state: State<'_, SharedState>,
    source: Source,
    main: String,
    label: String,
    scope: String,
    project_id: Option<String>,
) -> CmdResult<String> {
    let st = state.inner().clone();
    install(&st, &source, &main, &label, &scope, project_id.as_deref()).await.map_err(|e| format!("{e:#}"))
}

async fn install(st: &AppState, source: &Source, main: &str, label: &str, scope: &str, project_id: Option<&str>) -> Result<String> {
    check_source(source)?;
    let paths = match source {
        Source::Library => LIBRARY.iter().map(|(p, _)| p.to_string()).collect(),
        Source::Github { owner, repo, commit } => github_paths(st, owner, repo, commit).await?,
    };
    // The list decides what belongs to it, not the caller.
    let base = main.strip_suffix("/SKILL.md").unwrap_or(if main == "SKILL.md" { "" } else { main });
    let item = discover(&paths, base).into_iter().find(|i| i.main == main).ok_or_else(|| anyhow!("{main} is not there any more."))?;
    let o = open(item.kind, label, &read(st, source, main).await?)?;
    let project = project_id.filter(|s| !s.is_empty()).map(|id| db::get_project(st, id)).transpose()?;
    if item.kind == "agent" {
        if skills::builtin_agents().iter().any(|a| a.name == o.name) {
            bail!("Labmoss already has its own agent called \"{}\".", o.name);
        }
        skills::check_name(st, None, &o.name, true).map_err(|e| anyhow!(e))?;
        let tools = if o.tools.is_empty() { String::new() } else { format!("tools: {}\n", o.tools.join(", ")) };
        let dir = skills::agents_dir(st);
        std::fs::create_dir_all(&dir)?;
        std::fs::write(dir.join(format!("{}.md", o.name)), format!("---\nname: {}\ndescription: {}\n{tools}---\n\n{}\n", o.name, o.description, o.body))?;
        return Ok(o.name);
    }
    skills::check_name(st, project.as_ref(), &o.name, false).map_err(|e| anyhow!(e))?;
    if item.files.len() > MAX_FILES {
        bail!("{} has more than {MAX_FILES} files.", o.name);
    }
    let mut files: Vec<(String, Vec<u8>)> = Vec::new();
    for f in &item.files {
        let rel = if base.is_empty() { f.as_str() } else { f.strip_prefix(base).unwrap_or(f).trim_start_matches('/') };
        if !skills::safe_rel_path(rel) {
            bail!("{} has a file with a name that is not allowed: {}", o.name, clean(rel, 120));
        }
        // Windows would write both to one file.
        if files.iter().any(|(p, _)| p.to_lowercase() == rel.to_lowercase()) {
            bail!("{} has two files called {}.", o.name, clean(rel, 120));
        }
        let bytes = if f == main {
            format!("---\nname: {}\ndescription: {}\n---\n\n{}\n", o.name, o.description, o.body).into_bytes()
        } else {
            read(st, source, f).await?
        };
        files.push((rel.to_string(), bytes));
    }
    // The text that was shown is written last, so no other file can take its place.
    let shown = main.rsplit('/').next().unwrap_or(main).to_string();
    files.sort_by_key(|(p, _)| *p == shown);
    let dir = skills::target_dir(st, scope, project.as_ref())?;
    swap_in(&dir, &o.name, &files)?;
    Ok(o.name)
}

/// Write next to the target, then swap, so a failure leaves the installed version in place.
fn swap_in(dir: &Path, name: &str, files: &[(String, Vec<u8>)]) -> Result<()> {
    std::fs::create_dir_all(dir)?;
    let (target, new, old) = (dir.join(name), dir.join(format!(".{name}.new")), dir.join(format!(".{name}.old")));
    skills::write_skill_files(&new, files)?;
    let _ = std::fs::remove_dir_all(&old);
    if target.exists() {
        std::fs::rename(&target, &old)?;
    }
    std::fs::rename(&new, &target)?;
    let _ = std::fs::remove_dir_all(&old);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_app_carries_the_whole_library() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../library");
        let mut on_disk: Vec<String> = walkdir::WalkDir::new(&root)
            .into_iter()
            .flatten()
            .filter(|e| e.file_type().is_file())
            .map(|e| e.path().strip_prefix(&root).unwrap().to_string_lossy().replace('\\', "/"))
            .filter(|p| p != "README.md")
            .collect();
        let mut here: Vec<String> = LIBRARY.iter().map(|(p, _)| p.to_string()).collect();
        on_disk.sort();
        here.sort();
        assert_eq!(on_disk, here);
        let items = discover(&here, "");
        assert_eq!(items.len(), 6);
        for i in items {
            let text = LIBRARY.iter().find(|(p, _)| *p == i.main).unwrap().1;
            assert_eq!(open(i.kind, "x", text.as_bytes()).unwrap().name, i.label);
        }
    }

    #[test]
    fn places() {
        let p = |s: &str| parse_place(s).map(|(a, b, c, d)| format!("{a} {b} {c} {d}")).ok();
        assert_eq!(p("anthropics/skills").as_deref(), Some("anthropics skills HEAD "));
        assert_eq!(p("a/b/skills/x").as_deref(), Some("a b HEAD skills/x"));
        assert_eq!(p("https://github.com/a/b/tree/main/skills/pdf").as_deref(), Some("a b main skills/pdf"));
        assert_eq!(p("https://github.com/a/b/blob/main/skills/pdf/SKILL.md").as_deref(), Some("a b main skills/pdf"));
        assert_eq!(p("https://github.com/a/b.git").as_deref(), Some("a b HEAD "));
        for bad in ["a", "http://github.com/a/b", "https://evil.com/a/b", "a/b/../../c", "https://github.com/../b", "a/b c"] {
            assert_eq!(p(bad), None, "{bad}");
        }
    }

    #[tokio::test]
    async fn installs_what_was_shown() {
        // A name that only ends like a skill's is shown as the agent it would be installed as.
        let odd = "agents/xSKILL.md".to_string();
        assert_eq!((kind_of(&odd), discover(&[odd.clone()], "")[0].kind), ("agent", "agent"));
        assert_eq!((kind_of("SKILL.md"), kind_of("a/SKILL.md")), ("skill", "skill"));
        let st = crate::llm::tests::test_state();
        let shelf = browse(&st, "").await.unwrap();
        let skill = shelf.items.iter().find(|i| i.label == "debug-training").unwrap();
        for _ in 0..2 {
            assert_eq!(install(&st, &shelf.source, &skill.main, &skill.label, "global", None).await.unwrap(), "debug-training");
        }
        let md = std::fs::read_to_string(skills::global_dir(&st).join("debug-training/SKILL.md")).unwrap();
        assert!(md.starts_with("---\nname: debug-training\ndescription: "));
        let agent = shelf.items.iter().find(|i| i.label == "statistician").unwrap();
        install(&st, &shelf.source, &agent.main, &agent.label, "global", None).await.unwrap();
        assert!(skills::agent_defs(&st).iter().any(|a| a.name == "statistician"));
        assert!(install(&st, &shelf.source, "skills/none/SKILL.md", "none", "global", None).await.is_err());
        // Its own agents cannot be replaced, and an agent gets only tools that exist.
        assert_eq!(map_tools("Read, Bash(git:*), mcp__x, read_file"), ["read_file", "run_shell"]);
        assert!(open("skill", "x", b"---\nname: ../x\ndescription: d\n---\nbody").is_err());
    }
}
