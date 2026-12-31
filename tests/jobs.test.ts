import { test } from "node:test";
import assert from "node:assert/strict";
import { askReason, goalProgress, jobState, resultLine, runResult } from "../src/lib/jobs.ts";

const st = (state: string, message = "") => ({ chatId: "c", state, message, updatedAt: 1 }) as never;
const exp = (id: string, metric: number | null, status: string, createdAt: number, more = {}) => ({ id, metric, status, createdAt, change: id, hypothesis: "", ...more }) as never;

test("one state per job, and a question always comes first", () => {
  assert.equal(jobState(st("waiting_approval"), true), "needs");
  assert.equal(jobState(st("paused", "Waiting for your answer: edit a.py")), "needs");
  assert.equal(jobState(st("paused", "Labmoss was closed")), "paused");
  assert.equal(jobState(st("waiting_run")), "waiting");
  assert.equal(jobState(undefined, true), "working");
  assert.equal(jobState(st("idle"), false, true), "done");
  assert.equal(jobState(null), "idle");
});

test("why a chat needs the person, in plain words", () => {
  const why = (what: string) => askReason(`Waiting for your answer: ${what}`);
  assert.deepEqual(["launch_run", "start a run: python train.py", "run git push", "write file a.py", "setup python env", "delegate"].map(why),
    ["wants to start a run", "wants to start a run: python train.py", "wants to run git push", "wants to write a.py", "wants to set up Python", "wants to ask a sub-agent"]);
  // A tool the table does not know, and a status that says nothing.
  assert.deepEqual(["mcp__files__move_all", "browser click", "a step of the agent"].map(why), ["wants to use mcp files move all", "wants to use browser click", ""]);
  assert.deepEqual(["Waiting for your approval", "Run python train.py?", "", undefined].map(askReason), ["", "Run python train.py?", "", ""]);
});

test("a run's result is the goal's metric when the run has it, else the most telling one", () => {
  const m = { step: 9, lr: 0.1, loss: 0.2, val_acc: 0.944 };
  assert.deepEqual(runResult(m, "val_acc"), ["val_acc", 0.944]);
  assert.deepEqual(runResult(m, "bleu"), ["loss", 0.2]);
  assert.deepEqual(runResult({ val_loss: 0.3, loss: 0.2 }), ["val_loss", 0.3]);
  assert.deepEqual(runResult({ step: 1, lr: 0.1, speed: 3 }), ["speed", 3]);
  assert.equal(runResult({ step: 1, lr: 0.1 }, "acc"), null);
  assert.equal(runResult(null), null);
});

test("progress runs from the starting point to the target, in both directions", () => {
  const xs = [exp("a", 0.9, "baseline", 1), exp("b", 0.94, "keep", 2), exp("c", 0.99, "discard", 3), exp("d", 0.98, "keep", 4, { doubt: "not in the log" })];
  const p = goalProgress({ objective: "", metric: "acc", direction: "max", target: 0.95, allowGpu: false }, xs)!;
  assert.equal(p.best, 0.94);
  assert.ok(Math.abs(p.part! - 0.8) < 1e-9 && !p.reached);
  const low = goalProgress({ objective: "", metric: "loss", direction: "min", baseline: 2, target: 1, allowGpu: false }, [exp("a", 0.9, "keep", 1)])!;
  assert.deepEqual([low.part, low.reached], [1, true]);
  assert.equal(goalProgress({ objective: "", metric: "acc", direction: "max", target: 0.95, allowGpu: false }, [])!.part, null);
  assert.equal(goalProgress(null, xs), null);
});

test("the best line only moves with kept results", () => {
  assert.deepEqual(resultLine([exp("c", 0.99, "discard", 3), exp("a", 0.9, "baseline", 1), exp("x", null, "crash", 2)]).map((p) => [p.id, p.best, p.failed]), [["a", 0.9, false], ["x", 0.9, true], ["c", 0.9, false]]);
});

