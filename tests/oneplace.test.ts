import { test } from "node:test";
import assert from "node:assert/strict";
import { cardedRuns, chatGroups, chatGoal, footLine, headerText, hiddenWork, panelResults, panelRuns } from "../src/lib/oneplace.ts";

const st = (state: string, message = "") => ({ chatId: "c", state, message, updatedAt: 1 }) as never;
const job = (id: string, state: string, projectId = "p") => ({ chat: { id, projectId, title: id }, state }) as never;
const run = (id: string, projectId = "p") => ({ id, projectId }) as never;
const name = (id: string) => (id === "run_1" ? "warm-up" : null);

test("the job header does not repeat the word of its state", () => {
  assert.equal(headerText(st("running_tools", "Running edit_file"), "working", "Editing train.py", [], name), "Editing train.py");
  assert.equal(headerText(st("running_tools", "2 sub-agents working"), "working", "Asking researcher", [], name), "2 sub-agents working");
  assert.equal(headerText(st("thinking", "Thinking"), "working", null, [], name), "Thinking");
  assert.equal(headerText(st("waiting_run", "Waiting for run run_1 (local)"), "waiting", null, [], name), "warm-up");
  assert.equal(headerText(st("waiting_run", "Waiting for run run_9 (local)"), "waiting", null, [], name), "");
  assert.equal(headerText(st("waiting_approval", "Waiting for your approval"), "needs", null, [], name), "Answer below and I go on");
  assert.equal(headerText(st("paused", "Waiting for your answer: edit a.py"), "needs", null, [], name), "wants to edit a.py");
  assert.equal(headerText(st("waiting_approval", "Waiting for your answer: launch_run"), "needs", null, [], name), "wants to start a run");
  assert.equal(headerText(st("paused", "Labmoss was closed"), "paused", null, ["2 runs", "1 file changed"], name), "2 runs · 1 file changed");
});

test("the goal is in full in the header or in the panel, never in both", () => {
  const r = { goal: { metric: "acc", direction: "max", target: 0.95 }, target: null, experiments: [{ id: "e", chatId: "c", metric: 0.9, status: "keep", createdAt: 1 }] } as never;
  assert.equal(chatGoal({ id: "c" }, r)?.best, 0.9);
  assert.equal(chatGoal({ id: "other" }, r), null);
  assert.equal(chatGoal({ id: "c", autoresearch: true }, { goal: { metric: "acc", direction: "max" }, experiments: [] } as never), null);
  assert.deepEqual([panelResults("chat", true), panelResults("chat", false), panelResults("runs", true), panelResults("research", false)], ["chart", "all", "all", "none"]);
});

test("the panel lists only the runs that the page beside it does not show", () => {
  const carded = cardedRuns([{ parts: [{ type: "text", text: "" }, { type: "tool", name: "launch_run", status: "done", output: "Launched run_a on this PC" }, { type: "tool", name: "launch_run", status: "error", output: "run_b" }] }] as never);
  const runs = [run("run_a"), run("run_b"), run("run_c", "q")];
  const ids = (view: string) => panelRuns(runs, { view, projectId: "p", carded }).map((r: { id: string }) => r.id);
  assert.deepEqual(ids("chat"), ["run_b", "run_c"]);
  assert.deepEqual(ids("runs"), ["run_c"]);
  assert.deepEqual(ids("dashboard"), []);
  assert.deepEqual(ids("research"), ["run_a", "run_b", "run_c"]);
});

test("the foot of the sidebar has only the work that nothing in view shows", () => {
  const jobs = [job("ask", "needs", "q"), job("open", "working"), job("seen", "waiting"), job("away", "working"), job("old", "idle", "q")];
  const at = { view: "chat", projectId: "p", chatId: "open", rows: new Set(["open", "seen"]) };
  const h = hiddenWork(jobs, [run("r1"), run("r2", "q")], at);
  assert.deepEqual([h.jobs.map((j: { chat: { id: string } }) => j.chat.id), h.lone.map((r: { id: string }) => r.id)], [["ask", "away"], ["r2"]]);
  // While the list loads, its own chats are not called hidden.
  assert.deepEqual(hiddenWork(jobs, [], { ...at, rows: null }).jobs.map((j: { chat: { id: string } }) => j.chat.id), ["ask"]);
  // The open chat has its header, also when its row is scrolled away.
  assert.deepEqual(hiddenWork([job("open", "working")], [], { ...at, rows: new Set() }).jobs, []);
  // Home says it all itself; the other pages of the app list projects.
  assert.deepEqual(hiddenWork(jobs, [run("r1")], { view: "dashboard", projectId: null, chatId: null, rows: new Set() }), { jobs: [], lone: [] });
  assert.equal(hiddenWork(jobs, [], { view: "settings", projectId: null, chatId: null, rows: new Set(["p"]) }).jobs.length, 1);
});

test("one hidden job is named, more are counted, and a question comes first", () => {
  const p = (id: string) => (id === "q" ? "Speech" : undefined);
  assert.equal(footLine({ jobs: [], lone: [] }, p), null);
  assert.deepEqual(footLine({ jobs: [job("Fix the loss", "working", "q")], lone: [] }, p), { state: "working", text: "Fix the loss", detail: "Working · Speech", chatId: "Fix the loss", runId: null });
  const more = footLine({ jobs: [job("a", "needs"), job("b", "working")], lone: [] }, p)!;
  assert.deepEqual([more.state, more.text, more.detail], ["needs", "1 job needs you", "Working on 1 job"]);
  assert.deepEqual(footLine({ jobs: [], lone: [run("r", "q")] }, p), { state: "waiting", text: "1 run going", detail: "Speech", chatId: null, runId: "r" });
});

test("the sidebar groups chats by what they ask of the person, then by time", () => {
  const now = new Date(2026, 5, 10, 15).getTime(), h = 3_600_000;
  const j = (id: string, state: string, ago: number) => ({ chat: { id, updatedAt: now - ago }, state }) as never;
  const g = chatGroups([j("ask", "needs", 40 * h), j("run", "waiting", 30 * h), j("new", "done", 5 * h), j("a", "idle", h), j("old", "idle", 20 * h)], now);
  assert.deepEqual(g.map((x) => [x.label, x.jobs.map((y: { chat: { id: string } }) => y.chat.id)]), [["Needs you", ["ask"]], ["Working", ["run"]], ["Today", ["a", "new"]], ["Earlier", ["old"]]]);
  assert.deepEqual(chatGroups([], now), []);
});
