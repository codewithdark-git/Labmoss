import assert from "node:assert/strict";
import { test } from "node:test";
import {
  askBeforeStop, buildSeries, canGoOn, continuesFrom, currentSegments, fixMessage, healthWord, invalidText, isStopping, panels, resetText, runNote, runTitle,
  scriptName, segmentMarks, showExitCode, splitOf, stageMarks, stepRange, togglePin,
} from "../src/lib/runFacts.ts";
import { isSetting } from "../src/lib/sweep.ts";
import type { MetricPoint, RunFacts } from "../src/lib/api.ts";

const pts = (key: string, rows: [number | null, number | null][], t0 = 0): MetricPoint[] => rows.map(([step, value], i) => ({ step: step as number, key, value, t: t0 + i }));
const facts = (f: Partial<RunFacts>): RunFacts => ({ points: 1, resets: [], invalid: [], startedOver: false, health: { level: "good", text: "Healthy" }, ...f });

test("steps 500 to 900, then 0 to 400: two lines, a mark, and the last value logged", () => {
  const rows: [number, number][] = [500, 600, 700, 800, 900].map((s, i) => [s, 0.75 - i * 0.05]);
  rows.push(...[0, 100, 200, 300, 400].map((s, i): [number, number] => [s, 1 - i * 0.05]));
  const [s] = buildSeries([{ points: pts("loss", rows) }]);
  assert.deepEqual(s.segments.map((g) => [g.from, g.to, g.pieces.flat().length, g.start]), [[500, 900, 5, "first"], [0, 400, 5, "restart"]]);
  assert.equal(s.last, 0.8);
  assert.deepEqual(currentSegments(s.segments), [false, true]);
  assert.deepEqual(segmentMarks(s.segments), [{ x: 900, from: 900, to: 0, kind: "restart" }]);
  assert.equal(resetText({ from: 900, to: 0 }), "Restarted at step 0 (was at 900)");
  assert.equal(stepRange({ facts: facts({ firstStep: 500, lastStep: 400, maxStep: 900, resets: [{ from: 900, to: 0, t: 5, kind: "restart" }] }) }), "step 500 to 900, then 0 to 400");
});

test("a line that arrives a step or two late is not a restart", () => {
  const [s] = buildSeries([{ points: pts("acc", [[10, 0.1], [12, 0.2], [11, 0.15], [13, 0.3]]) }]);
  assert.equal(s.segments.length, 1);
  assert.deepEqual(s.segments[0].pieces[0].map((p) => p.x), [10, 11, 12, 13]);
  // The last value logged, also when a late line came last.
  assert.equal(buildSeries([{ points: pts("acc", [[10, 0.1], [12, 0.2], [11, 0.15]]) }])[0].last, 0.15);
});

test("an invalid value leaves a gap and says where", () => {
  const [s] = buildSeries([{ points: pts("loss", [[100, 1], [200, 0.9], [300, null], [400, null], [500, 0.7]]) }]);
  assert.deepEqual(s.segments[0].pieces.map((p) => p.map((q) => q.x)), [[100, 200], [500]]);
  assert.deepEqual([s.last, s.min, s.max, s.total], [0.7, 0.7, 1, 5]);
  assert.equal(invalidText(s.invalid[0]), "2 invalid values from step 300, recovered at step 500");
  assert.equal(invalidText({ key: "loss", step: 400, count: 1 }), "Invalid value at step 400, not recovered");
  const [none] = buildSeries([{ points: pts("loss", [[1, null], [2, null]]) }]);
  assert.deepEqual([none.segments.length, none.last, none.total], [0, null, 2]);
});

test("steps that count from 0 in each epoch stay one line", () => {
  const points = pts("loss", [[0, 3], [100, 2.5], [0, 2], [100, 1.5], [0, 1.2], [100, 1]]);
  const resets = [{ from: 100, to: 0, t: 2, kind: "phase" as const }, { from: 100, to: 0, t: 4, kind: "phase" as const }];
  const [s] = buildSeries([{ points, resets }]);
  assert.deepEqual([s.segments.length, s.phases], [1, 2]);
  assert.deepEqual(s.segments[0].pieces[0].map((p) => p.x), [0, 100, 101, 201, 202, 302]);
  assert.deepEqual(s.segments[0].pieces[0].map((p) => p.step), [0, 100, 0, 100, 0, 100]);
});

test("points without a step, or all at the same one, are drawn in order", () => {
  const [a] = buildSeries([{ points: pts("val_r2", [[null, 0.5], [null, 0.6]]) }]);
  assert.deepEqual([a.usesStep, a.segments[0].pieces[0].map((p) => p.x)], [false, [0, 1]]);
  assert.equal(buildSeries([{ points: pts("x", [[5, 1], [5, 2]]) }])[0].usesStep, false);
  assert.deepEqual(buildSeries([{ points: pts("x", [[5, 1]]) }])[0].segments[0].pieces[0][0].x, 5);
  assert.deepEqual(buildSeries([]), []);
});

test("a continued training is one chart, and a run that started over is not hidden in it", () => {
  const first = pts("loss", [[0, 3], [1000, 2], [2000, 1.5]]);
  const on = buildSeries([{ points: first }, { points: pts("loss", [[1800, 1.6], [3000, 1]]) }])[0];
  assert.deepEqual([on.segments.length, currentSegments(on.segments), segmentMarks(on.segments)[0].kind], [2, [true, true], "joined"]);
  const over = buildSeries([{ points: first }, { points: pts("loss", [[0, 3], [100, 2.9]]) }])[0];
  assert.deepEqual([currentSegments(over.segments), segmentMarks(over.segments)[0].kind], [[false, true], "restart"]);
  // A metric that only the second run logged is that run's own line.
  assert.equal(buildSeries([{ points: first }, { points: pts("acc", [[2100, 0.5], [2200, 0.6]]) }])[1].segments[0].start, "first");
});

test("a run is called by its script's name, then its note, then its command", () => {
  const run = (command: string, label?: string) => ({ command, handle: label ? { label } : {} });
  assert.equal(scriptName("python t.py --run-name a --output_dir out/b"), "a");
  assert.equal(scriptName("python t.py --output_dir=runs\\s3_seed2/"), "s3_seed2");
  assert.equal(scriptName("python t.py --lr 1"), null);
  assert.equal(runTitle(run("python t.py run_name=ladder_G", "Resume S3")), "ladder_G");
  assert.equal(runNote(run("python t.py run_name=ladder_G", "Resume S3")), "Resume S3");
  assert.equal(runTitle(run("python t.py", "Resume S3")), "Resume S3");
  assert.equal(runNote(run("python t.py", "Resume S3")), null);
  assert.equal(runTitle(run("python t.py")), "python t.py");
});

test("the step range also reads runs from before 0.6.2", () => {
  assert.equal(stepRange({ facts: facts({ firstStep: 0, lastStep: 42450, maxStep: 42450 }) }), "step 0 to 42,450");
  assert.equal(stepRange({ metrics: { step: 300, loss: 1 } }), "step 300");
  assert.equal(stepRange({ facts: null, metrics: {} }), null);
  assert.equal(stepRange({ facts: facts({ firstStep: 7, lastStep: 7, maxStep: 7 }) }), "step 7");
  const r = { from: 900, to: 0, t: 1, kind: "restart" as const };
  assert.equal(stepRange({ facts: facts({ firstStep: 0, lastStep: 50, maxStep: 900, resets: [r, r] }) }), "step 0 to 50 after 2 restarts");
});

test("a row names what needs a look, and nothing when it is fine", () => {
  assert.equal(healthWord(null), null);
  assert.equal(healthWord(facts({})), null);
  assert.equal(healthWord(facts({ resets: [{ from: 9, to: 0, t: 0, kind: "phase" }] })), null);
  assert.equal(healthWord(facts({ resets: [{ from: 9, to: 0, t: 0, kind: "restart" }] })), "Restarted");
  assert.equal(healthWord(facts({ resets: [{ from: 9, to: 0, t: 0, kind: "unclear" }] })), "May have restarted");
  assert.equal(healthWord(facts({ startedOver: true, resets: [{ from: 9, to: 0, t: 0, kind: "restart" }] })), "Started over");
  assert.equal(healthWord(facts({ invalid: [{ key: "loss", step: 4, count: 1 }] })), "Invalid value");
  assert.equal(healthWord(facts({ invalid: [{ key: "loss", step: 4, count: 1, recoveredAt: 5 }] })), "Invalid value, recovered");
  assert.equal(healthWord(facts({ health: { level: "warn", text: "Loss flat for 5,000 steps" } })), "Loss flat for 5,000 steps");
});

test("a run the user stopped shows no exit code", () => {
  assert.equal(showExitCode({ status: "cancelled", exitCode: 1 }), false);
  assert.equal(showExitCode({ status: "failed", exitCode: 1 }), true);
  assert.equal(showExitCode({ status: "succeeded", exitCode: 0 }), false);
  assert.equal(showExitCode({ status: "lost", exitCode: null }), false);
});

test("stopping: old runs are asked about, and a local run that saves counts as stopping", () => {
  const now = 10_000_000;
  assert.equal(askBeforeStop({ startedAt: now - 60_000, createdAt: 0 }, now), false);
  assert.equal(askBeforeStop({ startedAt: now - 200_000, createdAt: 0 }, now), true);
  assert.equal(askBeforeStop({ startedAt: null, createdAt: now - 3_600_000 }, now), true);
  assert.equal(isStopping({ status: "running", handle: { stoppingAt: 5 } }), true);
  assert.equal(isStopping({ status: "cancelled", handle: { stoppingAt: 5 } }), false);
  assert.equal(isStopping({ status: "running" }), false);
});

test("Continue is offered until a later run got further", () => {
  const run = { id: "a", status: "cancelled" as const, facts: facts({ lastStep: 900 }), metrics: {} };
  assert.equal(canGoOn(run, []), true);
  assert.equal(canGoOn({ ...run, status: "running" }, []), false);
  assert.equal(canGoOn(run, [{ status: "running", facts: null, metrics: {} }]), false);
  assert.equal(canGoOn(run, [{ status: "failed", facts: null, metrics: {} }]), true);
  assert.equal(canGoOn(run, [{ status: "cancelled", facts: facts({ lastStep: 1200 }), metrics: {} }]), false);
  assert.equal(continuesFrom({ handle: { continues: { from: "a" } } }), "a");
  assert.equal(continuesFrom({ handle: { resume: { from: "b" } } }), "b");
  assert.equal(continuesFrom({ handle: { continues: null } }), null);
});

test("training and validation share a chart; settings and two of a side do not", () => {
  assert.deepEqual(splitOf("eval/loss"), { base: "loss", split: "validation" });
  assert.deepEqual(splitOf("loss"), { base: "loss", split: "training" });
  const s = (...keys: string[]) => panels(keys.map((k) => buildSeries([{ points: pts(k, [[1, 1], [2, 2]]) }])[0]), isSetting).map((p) => p.series.map((q) => q.key));
  assert.deepEqual(s("val_loss", "train_loss", "lr"), [["train_loss", "val_loss"], ["lr"]]);
  assert.deepEqual(s("loss", "val_loss", "acc"), [["loss", "val_loss"], ["acc"]]);
  assert.deepEqual(s("loss", "train_loss"), [["loss"], ["train_loss"]]);
  assert.deepEqual(s("val_acc", "test_acc"), [["val_acc"], ["test_acc"]]);
});

test("up to three charts are pinned", () => {
  assert.deepEqual(togglePin([], ["loss", "val_loss"]), ["loss"]);
  assert.deepEqual(togglePin(["loss"], ["loss", "val_loss"]), []);
  // Pinned while it had its own chart, unpinned from the shared one.
  assert.deepEqual(togglePin(["val_loss"], ["loss", "val_loss"]), []);
  assert.deepEqual(togglePin(["a", "b", "c"], ["d"]), ["b", "c", "d"]);
});

test("stage changes are marked", () => {
  const series = buildSeries([{ points: pts("stage", [[0, 1], [100, 1], [200, 2], [300, 3]]) }]);
  assert.deepEqual(stageMarks(series), [{ x: 200, text: "Stage 2" }, { x: 300, text: "Stage 3" }]);
  // Across a continued training, but not from an attempt that was given up.
  const more = pts("stage", [[300, 3], [400, 4]]);
  assert.deepEqual(stageMarks(buildSeries([{ points: pts("stage", [[0, 1], [200, 2]]) }, { points: more }])).map((m) => m.x), [200, 300, 400]);
  assert.deepEqual(stageMarks(buildSeries([{ points: [...pts("stage", [[0, 1], [900, 2]]), ...pts("stage", [[0, 1], [400, 1]])] }])), []);
  assert.deepEqual(stageMarks([]), []);
});

test("the agent gets the run, its command and the reason", () => {
  const m = fixMessage({ id: "run_1", command: "python t.py", status: "failed" }, { title: "Out of memory", cause: "The batch is too large.", evidence: "a\nCUDA out of memory" });
  assert.match(m, /^Run run_1 \(python t\.py\) failed\./);
  assert.match(m, /Out of memory\. The batch is too large\.\n> a\n> CUDA out of memory$/);
  assert.match(fixMessage({ id: "r", command: "c", status: "diverged" }), /invalid loss/);
});

test("a count that starts again without a logged epoch is not called a restart", () => {
  const points = [0, 100, 200, 0, 100].map((step, i) => ({ key: "loss", step, value: 1, t: i })) as never;
  const [s] = buildSeries([{ points, resets: [{ from: 200, to: 0, t: 3, kind: "unclear" }] }]);
  assert.deepEqual(segmentMarks(s.segments).map((m) => m.kind), ["unclear"]);
});
