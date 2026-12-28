// Run with: npm test (Node runs TypeScript directly; no test library needed).
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Part } from "../src/lib/api.ts";
import { deniedSteps, editPairs, failedSteps, groupLabel, outputTail, segments, workSpan } from "../src/lib/steps.ts";

const text = (t: string): Part => ({ type: "text", text: t });
const tool = (name: string, input: object = {}, extra: Partial<Extract<Part, { type: "tool" }>> = {}): Part =>
  ({ type: "tool", id: `${name}-${JSON.stringify(input)}`, name, input: JSON.stringify(input), status: "done", ...extra });

test("keeps the order: steps, text, steps, text", () => {
  const s = segments([
    text("I will look first."), tool("read_file", { path: "a.py" }), tool("run_shell", { command: "dir" }),
    text("Found it."), tool("edit_file", { path: "a.py" }), text("Fixed."),
  ]);
  assert.deepEqual(s.map((x) => x.type), ["text", "group", "text", "group", "text"]);
  assert.equal(s[1].type === "group" && s[1].parts.length, 2);
});

test("blank text and thinking do not split a group", () => {
  const s = segments([tool("run_shell"), text("  \n"), { type: "reasoning", text: "" }, { type: "reasoning", text: "hm" }, tool("read_file")]);
  assert.deepEqual(s.map((x) => x.type), ["group"]);
});

test("the plan shows once; errors and proposed plans are never folded", () => {
  const s = segments([
    tool("update_plan", { v: 1 }), tool("run_shell"), tool("update_plan", { v: 2 }), tool("run_shell", { command: "b" }),
    { type: "error", text: "boom" }, tool("propose_plan"),
  ]);
  assert.deepEqual(s.map((x) => x.type), ["plan", "group", "block", "block"]);
});

test("labels say what happened", () => {
  assert.equal(groupLabel([tool("run_shell"), tool("run_shell"), tool("edit_file", { path: "src/train.py" })]), "Ran 2 commands, edited train.py");
  assert.equal(groupLabel([tool("read_file", { path: "a.py" }), tool("read_file", { path: "b.py" })]), "Read 2 files");
  assert.equal(groupLabel([tool("edit_file", { path: "a.py" }), tool("edit_file", { path: "a.py" })]), "Edited a.py");
  assert.equal(groupLabel([tool("launch_run"), tool("save_paper")]), "Launched a run, 1 more step");
  assert.equal(groupLabel([tool("save_paper")]), "Did a step");
  assert.equal(groupLabel([{ type: "reasoning", text: "x" }]), "Thought about it");
});

test("every step is counted when the sentence is cut", () => {
  const label = groupLabel([tool("run_shell"), tool("read_file", { path: "a" }), tool("edit_file", { path: "a" }), tool("launch_run"), tool("run_status"), tool("save_paper")]);
  assert.equal(label, "Ran a command, read a, edited a, 3 more steps");
});

test("a launched run gets its own card; a failed launch stays a step", () => {
  const ok = tool("launch_run", {}, { output: "Launched run run_ab12.\nrun run_ab12 [x]" });
  const s = segments([tool("run_shell"), ok, tool("launch_run", { a: 1 }, { status: "error", output: "Error: run run_x failed" })]);
  assert.deepEqual(s.map((x) => x.type), ["group", "run", "group"]);
  assert.equal(s[1].type === "run" && s[1].runId, "run_ab12");
});

test("failures, live output and duration", () => {
  assert.equal(failedSteps([tool("run_shell", {}, { status: "error" }), tool("run_shell")]), 1);
  assert.deepEqual(outputTail("a\r\n\r\nb\nc\n", 2), ["b", "c"]);
  assert.deepEqual(outputTail(undefined), []);
  assert.equal(workSpan([tool("run_shell", {}, { endedAt: 5000 }), tool("run_shell", {}, { endedAt: 9000 })], 1000), 8000);
  assert.equal(workSpan([text("x")], 1000), null);
});

test("edit calls read the same in every shape", () => {
  const one = [{ old: "a", new: "b" }];
  assert.deepEqual(editPairs({ path: "x", edits: [{ old_text: "a", new_text: "b" }] }), one);
  assert.deepEqual(editPairs({ path: "x", old_text: "a", new_text: "b" }), one);
  assert.deepEqual(editPairs({ old_string: "a", new_string: "b" }), one);
  assert.deepEqual(editPairs({ path: "x", content: "all" }), []);
});

test("a denied or failed edit is not told as an edit", () => {
  const no = tool("edit_file", { path: "a.py" }, { status: "denied" });
  assert.equal(groupLabel([no]), "Denied: edit a.py");
  assert.equal(groupLabel([no, tool("run_shell")]), "Ran a command");
  assert.equal(groupLabel([tool("edit_file", { path: "a.py" }, { status: "error" })]), "Not done: edit a.py");
  assert.equal(deniedSteps([no, tool("run_shell")]), 1);
});

test("waiting for an answer is not work", () => {
  assert.equal(workSpan([tool("run_shell", {}, { endedAt: 9000, waitedMs: 5000 })], 1000), 3000);
});
