import assert from "node:assert/strict";
import { test } from "node:test";
import type { Message, Part, ResearchOverview } from "../src/lib/api.ts";
import { budgetOf, lastRunOf, midPath, syntaxErrorOf, waitedRun, waitsForAnswer } from "../src/lib/chatFacts.ts";

const overview = (chatRuns: Record<string, number> | undefined, recorded = 0) =>
  ({ experiments: Array.from({ length: recorded }, () => ({ chatId: "c" })), lessons: [], targetReached: false, chatRuns }) as unknown as ResearchOverview;
const goal = { objective: "", metric: "acc", direction: "max" as const, maxRuns: 3, allowGpu: false };

test("the budget counts finished runs, not only described ones", () => {
  assert.deepEqual(budgetOf("c", goal, overview({ c: 2 }, 1)), { used: 2, budget: 3, spent: false });
  assert.equal(budgetOf("c", goal, overview({ c: 3 })).spent, true);
  assert.deepEqual(budgetOf("c", null, overview(undefined, 1)), { used: 1, budget: 20, spent: false });
  assert.deepEqual(budgetOf("c", goal, null), { used: 0, budget: 3, spent: false });
});

test("the status names the run and the open question", () => {
  assert.equal(waitedRun({ state: "waiting_run", message: "Waiting for run run_ab1 (local)" }), "run_ab1");
  assert.equal(waitedRun({ state: "idle", message: "run_ab1" }), null);
  assert.equal(waitsForAnswer({ state: "paused", message: "Waiting for your answer: run git push" }), true);
  assert.equal(waitsForAnswer({ state: "paused", message: "Labmoss was closed" }), false);
});

test("the last run is the one the last answer is about", () => {
  const m = (role: "user" | "assistant", parts: Part[], hidden = false): Message => ({ id: "m", chatId: "c", role, parts, createdAt: 0, hidden });
  const notice = m("user", [{ type: "notice", kind: "terminal", runId: "run_1", title: "", detail: "" }], true);
  const reply = m("assistant", [{ type: "text", text: "It finished." }]);
  assert.equal(lastRunOf([notice, reply]), "run_1");
  assert.equal(lastRunOf([notice, reply, m("user", [{ type: "text", text: "hi" }]), reply]), null);
  assert.equal(lastRunOf([m("assistant", [{ type: "tool", id: "t", name: "launch_run", input: "{}", status: "done", output: "Launched run run_2." }])]), "run_2");
  assert.equal(lastRunOf([]), null);
});

test("a syntax error is read from the edit's answer", () => {
  const t = (output: string, status: "done" | "error" = "done") => ({ type: "tool" as const, id: "t", name: "edit_file", input: "{}", status, output });
  assert.equal(syntaxErrorOf(t("Saved, but the file has a syntax error: line 3: invalid syntax\nEdited a.py")), "Saved, but the file has a syntax error: line 3: invalid syntax");
  assert.equal(syntaxErrorOf(t("Edited a.py in 1 place.")), null);
});

test("long paths give way in the middle", () => {
  assert.equal(midPath("src/a.py"), "src/a.py");
  const p = midPath("D:\\work\\projects\\some-very-long-folder-name\\another-long-one\\models\\train.py", 48);
  assert.ok(p.length <= 48 && p.startsWith("D:\\work\\…\\") && p.endsWith("\\train.py"), p);
  assert.equal(midPath(`src/${"x".repeat(80)}.py`, 40), `…/${"x".repeat(80)}.py`);
});
