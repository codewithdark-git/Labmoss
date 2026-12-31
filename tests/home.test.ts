import { test } from "node:test";
import assert from "node:assert/strict";
import { blankAt, dayOf, finishedLately, jobsOf, loneRuns, presence, runsOfJob, starterPrompt, weekText, yesterday } from "../src/components/home/facts.ts";
import { stepText } from "../src/lib/oneplace.ts";

const chat = (id: string, updatedAt = 1) => ({ id, projectId: "p", title: id, updatedAt }) as never;
const st = (chatId: string, state: string, message = "") => ({ chatId, state, message, updatedAt: 5 }) as never;
const run = (id: string, more = {}) => ({ id, projectId: "p", status: "running", createdAt: 1, metrics: {}, ...more }) as never;
const live = {
  chats: { old: chat("old", 1), new: chat("new", 9), w: chat("w", 2), n: chat("n", 1), r: chat("r", 3) },
  byChat: { w: st("w", "running_tools", "Running run_shell"), n: st("n", "waiting_approval"), r: st("r", "waiting_run", "Waiting for run run_1 (local)") },
  unseen: { old: true as const }, running: new Set<string>(),
};

test("what needs the person comes first, then what is worked on, then the newest", () => {
  assert.deepEqual(jobsOf(live).map((j) => [j.chat.id, j.state]), [["n", "needs"], ["w", "working"], ["r", "waiting"], ["new", "idle"], ["old", "done"]]);
});

test("the presence line names the most urgent job, and runs that no job owns", () => {
  const p = presence(jobsOf(live), []);
  assert.deepEqual([p.state, p.text, p.detail, p.chatId], ["needs", "1 job needs you", "Working on 2 jobs", "n"]);
  assert.equal(presence([], [run("a")]).text, "1 run going");
  assert.equal(presence([], []).state, "idle");
});

test("a run belongs to the job that started it or waits for it; the others stand alone", () => {
  const runs = { run_1: run("run_1"), b: run("b", { chatId: "w" }), c: run("c", { chatId: "new" }) };
  assert.deepEqual(runsOfJob("r", live.byChat.r, runs).map((r) => r.id), ["run_1"]);
  assert.deepEqual(loneRuns(jobsOf(live), live.byChat, runs).map((r) => r.id), ["c"]);
});

test("steps are said without tool names and run ids", () => {
  assert.equal(stepText(live.byChat.w, "working", () => null), "Running a command");
  assert.equal(stepText(st("x", "running_tools", "Running search_papers"), "working", () => null), "Using search papers");
  assert.equal(stepText(live.byChat.r, "waiting", () => "ladder_G"), "Waiting for ladder_G");
  assert.equal(stepText(live.byChat.r, "waiting", () => null), "Waiting for a run to finish");
  assert.equal(stepText(undefined, "working", () => null), "Thinking");
});

test("finished lately: newest first, the goal's metric, nothing that Needs you lists", () => {
  const items = finishedLately({
    jobs: jobsOf(live), byChat: live.byChat, live: {}, notices: [{ id: "x", chatId: "w", kind: "shell_done", payload: { command: "make" }, createdAt: 60 }] as never, skip: new Set(["bad"]), since: 50,
    runs: [run("ok", { status: "succeeded", endedAt: 90, metrics: { loss: 1, acc: 0.9 } }), run("bad", { status: "failed", endedAt: 95 }), run("early", { status: "succeeded", endedAt: 10 }), run("x", { status: "failed", endedAt: 70 })],
    goals: { p: { goal: { metric: "acc" }, bestId: "e", experiments: [{ id: "e", runId: "ok" }] } } as never,
    nameOf: (r) => r.id,
  });
  assert.deepEqual(items.map((i) => i.id), ["run:ok", "run:x", "notice:x", "chat:old"]);
  assert.deepEqual([items[0].metric, items[0].best, items[1].note], [["acc", 0.9], true, "Failed"]);
});

test("the week in words, and the start of yesterday", () => {
  const now = new Date(2026, 5, 2, 9).getTime();
  assert.equal(weekText([run("a", { status: "succeeded", endedAt: now }), run("b", { status: "lost", endedAt: now })], now), "1 run finished, 1 failed this week");
  assert.equal(weekText([], now), null);
  assert.equal(yesterday(now), new Date(2026, 5, 1).getTime());
  // By the calendar: 38 hours ago can be the day before yesterday.
  const wed = new Date(2026, 5, 10, 10).getTime();
  assert.deepEqual([new Date(2026, 5, 10, 0, 1), new Date(2026, 5, 9, 0, 1), new Date(2026, 5, 8, 20)].map((d) => dayOf(d.getTime(), wed)), ["today", "yesterday", "earlier"]);
});

test("starters use the project's goal and mark what is left to fill in", () => {
  assert.match(starterPrompt("improve", { metric: "val_acc", target: 0.95 } as never, null), /^Improve val_acc to 0\.95\./);
  const t = starterPrompt("dataset", null, null);
  assert.equal(t.slice(...blankAt(t)), "[task]");
  assert.deepEqual(blankAt("abc"), [3, 3]);
});
