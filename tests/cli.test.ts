import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
// @ts-expect-error plain JavaScript, published on its own
import { clean, discover, frontMatter, mapTools, parseSource, safePath } from "../cli/labmoss.mjs";

const CLI = resolve("cli/labmoss.mjs");
const tmp = () => mkdtempSync(join(tmpdir(), "labmoss-cli-"));

test("sources", () => {
  assert.deepEqual(parseSource("debug-training"), { kind: "library", name: "debug-training" });
  assert.deepEqual(parseSource("a/b/c/d"), { kind: "github", owner: "a", repo: "b", path: "c/d", ref: "HEAD" });
  assert.deepEqual(parseSource("https://github.com/a/b/blob/main/x/SKILL.md"), { kind: "github", owner: "a", repo: "b", path: "x", ref: "main" });
  for (const bad of ["https://evil.example/a/b", "http://github.com/a/b", "a/b/../../c", "a/b?x", "Not A Name"]) assert.throws(() => parseSource(bad), bad);
});

test("paths that leave the folder are refused", () => {
  assert.ok(safePath("scripts/run.py"));
  for (const bad of ["../x", "a/../b", "/x", "c:/x", "a\\b", "a//b", "", "a/b.", "x:stream"]) assert.ok(!safePath(bad), bad);
});

test("what a repository offers", () => {
  const files = ["README.md", "agents/a.md", "agents/README.md", "skills/s/SKILL.md", "skills/s/agents/inner.md", "skills/s/x/y.py", "tests/t/SKILL.md", "docs/z.md"];
  assert.deepEqual(discover(files).map((i: { kind: string; main: string; files: string[] }) => [i.kind, i.main, i.files.length]), [["skill", "skills/s/SKILL.md", 3], ["agent", "agents/a.md", 1]]);
  assert.equal(discover(files, "skills").length, 1);
});

test("front matter, tools and terminal text", () => {
  const f = frontMatter("---\nname: \"x\"\ndescription: >\n  two\n  lines\n---\nBody");
  assert.deepEqual([f.meta.name, f.meta.description, f.body], ["x", "two lines", "Body"]);
  assert.deepEqual(mapTools("Read, Grep, Bash(git:*), Task, read_file"), ["read_file", "search_files", "run_shell"]);
  assert.equal(clean("a\u001b[2Jb\nc"), "a [2Jb c");
});

test("installs a plugin, lists it and removes it", () => {
  const data = tmp();
  const env = { ...process.env, LABMOSS_DATA: data, LABMOSS_LIBRARY: resolve("library") };
  const run = (...a: string[]) => execFileSync(process.execPath, [CLI, ...a], { env, encoding: "utf8" });
  try {
    assert.match(run("reproduce-paper", "--yes"), /Installed reproduce-paper, paper-checker/);
    assert.ok(existsSync(join(data, "skills", "reproduce-paper", "SKILL.md")));
    assert.match(readFileSync(join(data, "agents", "paper-checker.md"), "utf8"), /^---\nname: paper-checker\n/);
    assert.match(run("reproduce-paper", "--yes"), /replaces the installed one/);
    assert.match(run("list"), /skill {2}reproduce-paper[\s\S]*agent {2}paper-checker/);
    run("remove", "paper-checker", "--yes");
    assert.ok(!existsSync(join(data, "agents", "paper-checker.md")));
    for (const n of ["debug-training", "dataset-audit", "fit-gpu-memory", "statistician"]) run(n, "--yes");
  } finally { rmSync(data, { recursive: true, force: true }); }
});

test("asks first, and refuses unknown or taken names", () => {
  const [data, src] = [tmp(), tmp()];
  const env = { ...process.env, LABMOSS_DATA: data, LABMOSS_LIBRARY: resolve("library") };
  const run = (...a: string[]) => spawnSync(process.execPath, [CLI, ...a], { env, encoding: "utf8", input: "" });
  try {
    assert.match(run("debug-training").stderr, /Add --yes/);
    assert.ok(!existsSync(join(data, "skills")));
    assert.match(run("nothing-here", "--yes").stderr, /It has: dataset-audit, debug-training/);
    mkdirSync(join(src, "agents"));
    writeFileSync(join(src, "agents", "coder.md"), "---\nname: coder\ndescription: d\n---\nx");
    const r = run(src, "--yes");
    assert.equal(r.status, 1);
    assert.match(r.stderr, /already has its own agent called "coder"/);
  } finally { for (const d of [data, src]) rmSync(d, { recursive: true, force: true }); }
});
