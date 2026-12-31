import { test } from "node:test";
import assert from "node:assert/strict";
import { resultsMood, runMood } from "../src/lib/mood.ts";

const run = (status: string, level?: string, text = "", points = 9) => ({ status, facts: level ? { points, health: { level, text } } : null }) as never;
const exp = (metric: number | null, createdAt: number, status = "keep") => ({ metric, createdAt, status }) as never;

test("a run's mood comes from its status first, then from its own numbers", () => {
  assert.equal(runMood(run("failed", "good", "Healthy: loss still falling")), "upset");
  assert.equal(runMood(run("diverged")), "upset");
  assert.equal(runMood(run("cancelled")), "sleep");
  assert.equal(runMood(run("running")), "grow");
  assert.equal(runMood(run("running", "good", "Healthy: loss still falling")), "down");
  assert.equal(runMood(run("running", "good", "Healthy: numbers are coming in")), "up");
  assert.equal(runMood(run("running", "warn", "loss is climbing")), "worse");
  assert.equal(runMood(run("running", "bad", "Restarted from step 0")), "upset");
  assert.equal(runMood(run("succeeded", "good", "Healthy: no problem in its numbers")), "cheer");
});

test("results: better, level, worse and crashed, in both directions", () => {
  assert.equal(resultsMood([exp(0.9, 1), exp(0.94, 2)]), "up");
  assert.equal(resultsMood([exp(0.4, 1), exp(0.3, 2)], "min"), "down");
  assert.equal(resultsMood([exp(0.9, 1), exp(0.9004, 2)]), "flat");
  assert.equal(resultsMood([exp(0.4, 1), exp(0.6, 2)], "min"), "worse");
  assert.equal(resultsMood([exp(0.9, 1), exp(null, 2, "crash")]), "upset");
  assert.equal(resultsMood([]), null);
});
