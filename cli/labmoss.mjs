#!/usr/bin/env node
// node cli/labmoss.mjs <name>: installs skills, agents and plugins into the Labmoss app. No dependencies.
import { existsSync, realpathSync } from "node:fs";
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, posix, relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";

const LIBRARY = { owner: "codewithdark-git", repo: "Labmoss", path: "library" };
const MAX_FILES = 60;
const MAX_BYTES = 1024 * 1024;
/** Names the app's own agents have (checked against the app in its tests). */
export const BUILTIN_AGENTS = [
  "researcher", "explorer", "reviewer", "analyst", "critic", "paper-search", "web-search", "writer", "command-runner", "coder", "context-manager",
];
const TOOLS = {
  read: "read_file", grep: "search_files", glob: "list_files", ls: "list_files", edit: "edit_file", multiedit: "edit_file", write: "write_file",
  bash: "run_shell", powershell: "run_shell", websearch: "web_search", webfetch: "fetch_url",
};
const KNOWN_TOOLS = new Set([
  "list_files", "read_file", "search_files", "search_papers", "get_paper", "web_search", "fetch_url", "hf_search", "find_dataset", "inspect_dataset",
  "use_skill", "run_status", "research_state", "write_file", "edit_file", "run_shell",
]);

class Problem extends Error {}
const fail = (m) => { throw new Problem(m); };

/** Text from a download, safe to print: no control characters that could rewrite the terminal. */
export const clean = (s, n = 200) => String(s ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]+/g, " ").trim().slice(0, n);
export const validName = (n) => /^[a-z0-9][a-z0-9-]{0,63}$/.test(n);

/** The same rules as the app: only plain names below the folder. */
export function safePath(p) {
  return !!p && !/[\\:\u0000-\u001f]/.test(p) && p.split("/").every((x) => x && x !== "." && x !== ".." && !/[. ]$/.test(x));
}

export function frontMatter(text) {
  const m = /^\ufeff?---\r?\n([\s\S]*?)\r?\n---[^\n]*\r?\n?([\s\S]*)$/.exec(text);
  if (!m) return { meta: {}, body: text };
  const meta = {};
  let last = null;
  for (const line of m[1].split(/\r?\n/)) {
    if (/^\s+\S/.test(line) && last) { meta[last] = `${meta[last]} ${line.trim().replace(/^- /, "")}`.trim(); continue; }
    const kv = /^([\w-]+):\s*(.*)$/.exec(line);
    if (!kv) continue;
    last = kv[1];
    meta[last] = /^[>|]-?$/.test(kv[2].trim()) ? "" : kv[2].trim().replace(/^(["'])(.*)\1$/, "$2");
  }
  return { meta, body: m[2] };
}

export function mapTools(list) {
  const out = [];
  for (const raw of String(list ?? "").replace(/[[\]"']/g, "").split(/[\s,]+/).filter(Boolean)) {
    const t = KNOWN_TOOLS.has(raw) ? raw : TOOLS[raw.replace(/\(.*$/, "").toLowerCase()];
    if (t && !out.includes(t)) out.push(t);
  }
  return out;
}

/** What to look at: a library name, a GitHub place or a folder here. */
export function parseSource(arg, exists = existsSync) {
  if (/^(\.{1,2}([\\/]|$)|[\\/]|[A-Za-z]:[\\/])/.test(arg)) return { kind: "folder", path: resolve(arg) };
  if (/^https?:/i.test(arg)) {
    const u = new URL(arg);
    if (u.protocol !== "https:" || u.hostname !== "github.com") fail("Use a link to github.com, or owner/repo.");
    const [owner, repo, mode, ref, ...rest] = u.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    if (!owner || !repo) fail("The link needs an owner and a repository.");
    if (mode && mode !== "tree" && mode !== "blob") fail("Use a link to a repository, a folder or a file.");
    return github(owner, repo.replace(/\.git$/, ""), rest.join("/"), ref);
  }
  const parts = arg.split("/").filter(Boolean);
  if (parts.length >= 2) return github(parts[0], parts[1], parts.slice(2).join("/"));
  if (validName(arg)) return { kind: "library", name: arg };
  if (exists(arg)) return { kind: "folder", path: resolve(arg) };
  fail(`"${clean(arg)}" is not a name, owner/repo, GitHub link or folder.`);
}

function github(owner, repo, path = "", ref = "HEAD") {
  if (![owner, repo].every((x) => /^[\w.-]+$/.test(x)) || !/^[\w./-]+$/.test(ref)) fail("That is not a GitHub repository.");
  path = path.replace(/\/?SKILL\.md$/, "");
  if (path && !safePath(path)) fail("That path is not valid.");
  return { kind: "github", owner, repo, path, ref };
}

/** Skills and agents in a list of file paths, relative to where the user pointed. */
export function discover(paths, base = "") {
  const inside = paths.filter((p) => !base || p === base || p.startsWith(`${base}/`)).filter((p) => !/(^|\/)(node_modules|\.git|tests?|fixtures)\//.test(p));
  const items = [];
  for (const p of inside) {
    if (posix.basename(p) === "SKILL.md") {
      const dir = posix.dirname(p) === "." ? "" : posix.dirname(p);
      items.push({ kind: "skill", main: p, dir, files: inside.filter((f) => !dir || f.startsWith(`${dir}/`)) });
    }
  }
  const inSkill = (p) => items.some((i) => i.dir && p.startsWith(`${i.dir}/`));
  for (const p of inside) {
    if (p.endsWith(".md") && !inSkill(p) && (p === base || posix.basename(posix.dirname(p)) === "agents") && !/^readme\.md$/i.test(posix.basename(p))) {
      items.push({ kind: "agent", main: p, dir: posix.dirname(p), files: [p] });
    }
  }
  return items;
}

async function download(url, what, accept) {
  what = clean(what);
  let r;
  try {
    r = await fetch(url, { headers: { "User-Agent": "labmoss-cli", ...(accept && { Accept: accept }) }, signal: AbortSignal.timeout(30_000) });
  } catch (e) {
    fail(`Could not reach ${new URL(url).host} (${e.cause?.code ?? e.name}). Check the connection and try again.`);
  }
  if (r.status === 404) fail(`${what} was not found on GitHub.`);
  if (r.status === 403 || r.status === 429) fail("GitHub allows only a few requests per hour without an account. Try again later, or download the folder and install it from disk.");
  if (!r.ok) fail(`GitHub answered ${r.status} for ${what}.`);
  return r;
}

/** The body, given up as soon as it is larger than allowed, whatever size was announced. */
async function body(r, max, what) {
  const parts = [];
  let n = 0;
  for await (const chunk of r.body ?? []) {
    n += chunk.length;
    if (n > max) fail(`${clean(what)} is larger than ${max / MAX_BYTES} MB.`);
    parts.push(chunk);
  }
  return Buffer.concat(parts);
}

async function openGithub(s) {
  const where = `${s.owner}/${s.repo}`;
  // One commit for the list and every file, so nothing can change in between.
  const sha = (await body(await download(`https://api.github.com/repos/${where}/commits/${encodeURIComponent(s.ref)}`, where, "application/vnd.github.sha"), MAX_BYTES, where)).toString().trim();
  if (!/^[0-9a-f]{40,64}$/.test(sha)) fail(`GitHub gave no commit for ${where}.`);
  const tree = JSON.parse((await body(await download(`https://api.github.com/repos/${where}/git/trees/${sha}?recursive=1`, where), 20 * MAX_BYTES, where)).toString());
  const files = new Map((tree.tree ?? []).filter((f) => f.type === "blob" && f.mode !== "120000").map((f) => [f.path, f.size ?? 0]));
  const url = (p) => `https://raw.githubusercontent.com/${where}/${sha}/${p.split("/").map(encodeURIComponent).join("/")}`;
  return {
    from: `github.com/${where}${s.path ? `/${s.path}` : ""} (commit ${sha.slice(0, 7)})`, folder: (s.path || s.repo).split("/").pop(),
    paths: [...files.keys()], base: s.path, size: (p) => files.get(p) ?? 0,
    read: async (p) => body(await download(url(p), p), MAX_BYTES, p),
  };
}

async function openFolder(root) {
  const info = await stat(root).catch(() => fail(`${root} does not exist.`));
  if (info.isFile()) return { from: root, paths: [basename(root)], base: basename(root), size: () => info.size, read: () => readFile(root) };
  const sizes = new Map();
  const walk = async (dir) => {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      if (e.name === "node_modules" || e.name === ".git") continue;
      const p = join(dir, e.name);
      if (e.isDirectory()) await walk(p);
      else if (e.isFile()) sizes.set(relative(root, p).split(sep).join("/"), (await stat(p)).size);
      if (sizes.size > 5000) fail("That folder has too many files. Point to the skill's own folder.");
    }
  };
  await walk(root);
  return { from: root, folder: basename(root), paths: [...sizes.keys()], base: "", size: (p) => sizes.get(p) ?? 0, read: (p) => readFile(join(root, ...p.split("/"))) };
}

/** Load an item completely, checked, before anything is written. */
async function load(src, item) {
  const big = item.files.find((f) => src.size(f) > MAX_BYTES);
  if (big) fail(`${clean(big)} is larger than 1 MB.`);
  const text = (await src.read(item.main)).toString("utf8");
  const { meta, body } = frontMatter(text);
  const name = clean(meta.name || posix.basename(item.kind === "skill" ? item.dir || src.folder || "" : item.main, ".md"), 80).toLowerCase().replace(/[\s_]+/g, "-");
  if (!validName(name)) fail(`"${clean(name)}" is not a valid name (lowercase letters, digits and dashes).`);
  if (!clean(meta.description)) fail(`${clean(item.main)} has no description, so the agent would not know when to use it.`);
  if (item.kind === "agent") {
    if (BUILTIN_AGENTS.includes(name)) fail(`Labmoss already has its own agent called "${name}".`);
    const tools = mapTools(meta.tools);
    const head = [`name: ${name}`, `description: ${clean(meta.description, 1000)}`, ...(tools.length ? [`tools: ${tools.join(", ")}`] : [])];
    return { ...item, name, description: meta.description, tools, content: [[`${name}.md`, Buffer.from(`---\n${head.join("\n")}\n---\n\n${body.trim()}\n`)]] };
  }
  if (item.files.length > MAX_FILES) fail(`The skill ${name} has more than ${MAX_FILES} files.`);
  const content = [];
  for (const f of item.files) {
    const rel = item.dir ? f.slice(item.dir.length + 1) : f;
    if (!safePath(rel)) fail(`The skill ${name} has a file with a name that is not allowed: ${clean(rel)}`);
    // Windows would write both to one file.
    if (content.some(([other]) => other.toLowerCase() === rel.toLowerCase())) fail(`The skill ${name} has two files called ${clean(rel)}.`);
    // Written anew from what was checked and shown, so the app cannot read another name or description from it.
    const head = `---\nname: ${name}\ndescription: ${clean(meta.description, 1000)}\n---\n\n`;
    content.push([rel, f === item.main ? Buffer.from(`${head}${body.trim()}\n`) : await src.read(f)]);
  }
  if (!body.trim()) fail(`The skill ${name} has no instructions.`);
  return { ...item, name, description: meta.description, content };
}

export function dataDir(env = process.env, platform = process.platform) {
  if (env.LABMOSS_DATA) return env.LABMOSS_DATA;
  // The app kept the folder name it had before it was called Labmoss.
  if (platform === "win32") return join(env.APPDATA ?? join(homedir(), "AppData", "Roaming"), "dev.labforge.app");
  if (platform === "darwin") return join(homedir(), "Library", "Application Support", "dev.labforge.app");
  return join(env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"), "dev.labforge.app");
}

function folders(project) {
  const data = dataDir();
  if (!existsSync(data)) fail("Labmoss has not been started on this PC yet. Install and open it once: https://github.com/codewithdark-git/Labmoss/releases");
  const old = join(process.cwd(), ".labforge", "skills");
  const own = join(process.cwd(), ".labmoss", "skills");
  return { skill: project ? (existsSync(old) && !existsSync(own) ? old : own) : join(data, "skills"), agent: join(data, "agents"), allSkills: join(data, "skills") };
}

/** Write next to the target first, then swap, so a failure leaves the old version in place. */
async function write(item, dirs) {
  if (item.kind === "agent") {
    await mkdir(dirs.agent, { recursive: true });
    const tmp = join(dirs.agent, `.${item.name}.new`);
    await writeFile(tmp, item.content[0][1]);
    await rename(tmp, join(dirs.agent, `${item.name}.md`));
    return;
  }
  await mkdir(dirs.skill, { recursive: true });
  const [target, tmp, old] = [join(dirs.skill, item.name), join(dirs.skill, `.${item.name}.new`), join(dirs.skill, `.${item.name}.old`)];
  await rm(tmp, { recursive: true, force: true });
  await rm(old, { recursive: true, force: true });
  for (const [rel, bytes] of item.content) {
    const p = join(tmp, ...rel.split("/"));
    await mkdir(dirname(p), { recursive: true });
    await writeFile(p, bytes);
  }
  if (existsSync(target)) await rename(target, old);
  await rename(tmp, target);
  await rm(old, { recursive: true, force: true });
}

/** What the file asks for. The app gives a new agent no more than this: choices made for another one do not carry over. */
const access = (tools) => (tools.includes("run_shell") ? "can run commands" : tools.some((t) => /^(write|edit)_file$/.test(t)) ? "can edit files" : "read-only");

async function ask(question) {
  if (!process.stdin.isTTY) fail("There is no terminal to ask in. Add --yes to install without asking.");
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try { return (await rl.question(question)).trim().toLowerCase(); } finally { rl.close(); }
}

async function libraryPlaces(name) {
  const src = process.env.LABMOSS_LIBRARY ? await openFolder(resolve(process.env.LABMOSS_LIBRARY)) : await openGithub({ kind: "github", ref: "HEAD", ...LIBRARY });
  const root = src.base ? `${src.base}/` : "";
  const hit = [`plugins/${name}`, `skills/${name}`, `agents/${name}.md`].map((p) => root + p).find((p) => src.paths.some((f) => f === p || f.startsWith(`${p}/`)));
  if (!hit) {
    const names = [...new Set(src.paths.filter((p) => p.startsWith(root)).map((p) => /^(?:plugins|skills|agents)\/([^/]+?)(?:\.md)?(?:\/|$)/.exec(p.slice(root.length))?.[1]).filter(Boolean))].sort();
    fail(`"${name}" is not in the Labmoss library. It has: ${clean(names.join(", "), 2000) || "nothing yet"}.\nFor something on GitHub use owner/repo.`);
  }
  return { ...src, base: hit, from: `the Labmoss library (${hit})` };
}

async function install(arg, opt) {
  const dirs = folders(opt.project);
  const s = parseSource(arg);
  const src = s.kind === "library" ? await libraryPlaces(s.name) : s.kind === "github" ? await openGithub(s) : await openFolder(s.path);
  let items = discover(src.paths, src.base);
  if (!items.length) fail(`No skill (a folder with SKILL.md) or agent (agents/*.md) in ${src.from}.`);
  // A plugin is meant as a whole; a repository is a shelf to choose from.
  if (items.length > 1 && s.kind !== "library" && !opt.all) {
    console.log(`\n${clean(src.from)} has ${items.length} items:\n`);
    items.forEach((i, n) => console.log(`  ${String(n + 1).padStart(2)}  ${i.kind.padEnd(5)}  ${clean(i.kind === "skill" ? i.dir || "." : i.main)}`));
    if (opt.yes) fail("Name one of them, or add --all.");
    const a = await ask("\nWhich ones? (numbers, or all) ");
    if (a !== "all") {
      const pick = new Set(a.split(/[\s,]+/).map(Number));
      items = items.filter((_, n) => pick.has(n + 1));
      if (!items.length) return console.log("Nothing installed.");
    }
  }
  const ready = [];
  for (const i of items) ready.push(await load(src, i));
  for (const i of ready) {
    const twin = ready.find((x) => x !== i && x.name === i.name);
    const other = i.kind === "skill" ? join(dirs.agent, `${i.name}.md`) : join(dirs.allSkills, i.name);
    if (twin || existsSync(other)) fail(`"${i.name}" would be the name of both a skill and an agent, and Labmoss lists them in one menu.`);
  }
  console.log(`\nFrom ${clean(src.from)}:\n`);
  for (const i of ready) {
    const target = i.kind === "skill" ? join(dirs.skill, i.name) : join(dirs.agent, `${i.name}.md`);
    const note = i.kind === "skill" ? `${i.content.length} ${i.content.length === 1 ? "file" : "files"}` : access(i.tools);
    console.log(`  ${i.kind} ${i.name} (${note})${existsSync(target) ? ", replaces the installed one" : ""}\n    ${clean(i.description)}\n    ${target}`);
  }
  console.log("\nThe agent follows what these files say. Install them only if you trust where they come from.");
  if (!opt.yes && !["y", "yes"].includes(await ask("Install? (y/N) "))) return console.log("Nothing installed.");
  for (const i of ready) await write(i, dirs);
  console.log(`\nInstalled ${ready.map((i) => i.name).join(", ")}. Type / in a Labmoss chat to use ${ready.length === 1 ? "it" : "them"}.`);
}

async function installed(opt) {
  const dirs = folders(opt.project);
  const out = [];
  for (const e of await readdir(dirs.skill, { withFileTypes: true }).catch(() => [])) {
    const md = join(dirs.skill, e.name, "SKILL.md");
    if (e.isDirectory() && !e.name.startsWith(".") && existsSync(md)) out.push({ kind: "skill", name: e.name, path: join(dirs.skill, e.name), text: await readFile(md, "utf8") });
  }
  if (!opt.project) {
    for (const e of await readdir(dirs.agent, { withFileTypes: true }).catch(() => [])) {
      if (e.isFile() && e.name.endsWith(".md") && !e.name.startsWith(".")) out.push({ kind: "agent", name: e.name.slice(0, -3), path: join(dirs.agent, e.name), text: await readFile(join(dirs.agent, e.name), "utf8") });
    }
  }
  return out;
}

async function remove(name, opt) {
  if (!validName(name ?? "")) fail("Which one? node cli/labmoss.mjs remove <name>");
  const hit = (await installed(opt)).find((i) => i.name === name) ?? fail(`"${name}" is not installed. See node cli/labmoss.mjs list.`);
  console.log(`${hit.kind} ${hit.name}\n  ${hit.path}`);
  if (!opt.yes && !["y", "yes"].includes(await ask("Delete it? (y/N) "))) return console.log("Nothing deleted.");
  await rm(hit.path, { recursive: true });
  console.log(`Deleted ${hit.name}.`);
}

const HELP = `Skills, agents and plugins for Labmoss.

  node cli/labmoss.mjs <name>              from the Labmoss library
  node cli/labmoss.mjs owner/repo[/path]   from GitHub
  node cli/labmoss.mjs ./folder            from this PC
  node cli/labmoss.mjs list
  node cli/labmoss.mjs remove <name>

  --project   only for the project in this folder (skills)
  --all       everything a repository has
  --yes       do not ask`;

export async function main(argv) {
  const flags = new Set(argv.filter((a) => a.startsWith("-")));
  const words = argv.filter((a) => !a.startsWith("-"));
  const known = ["--project", "--all", "--yes", "-y", "--help", "-h"];
  const odd = [...flags].find((f) => !known.includes(f));
  if (odd) fail(`Unknown option ${clean(odd)}.\n\n${HELP}`);
  const opt = { project: flags.has("--project"), all: flags.has("--all"), yes: flags.has("--yes") || flags.has("-y") };
  if (!words.length || flags.has("--help") || flags.has("-h")) return console.log(HELP);
  if (["add", "install"].includes(words[0]) && words[1]) words.shift();
  if (words[0] === "list") {
    const all = await installed(opt);
    if (!all.length) return console.log("Nothing installed.");
    for (const i of all) console.log(`${i.kind.padEnd(5)}  ${i.name}\n       ${clean(frontMatter(i.text).meta.description, 110)}`);
    return;
  }
  if (["remove", "uninstall"].includes(words[0])) return remove(words[1], opt);
  if (words.length > 1) fail(`One at a time, please.\n\n${HELP}`);
  await install(words[0], opt);
}

const direct = process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
if (direct) {
  main(process.argv.slice(2)).catch((e) => {
    const text = e instanceof Problem ? e.message : `Something went wrong: ${e.message}`;
    console.error(text.split("\n").map((l) => (/^ *$/.test(l) ? "" : l.match(/^ */)[0] + clean(l, 3000))).join("\n"));
    process.exitCode = 1;
  });
}
