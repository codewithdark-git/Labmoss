import assert from "node:assert/strict";
import { test } from "node:test";
import { bestOther, chainOf, distinctNames, groupRuns, mainMetric, nextOf } from "../src/lib/runGroups.ts";
import type { Run } from "../src/lib/api.ts";

const run = (id: string, command: string, min: number, more: Partial<Run> = {}): Run => ({
  id, projectId: "p", backend: "local", command, status: "succeeded", handle: {}, metrics: {}, gpu: false, createdAt: min * 60_000, ...more,
});
const newest = (...r: Run[]) => r.sort((a, b) => b.createdAt - a.createdAt);
const show = (runs: Run[]) => groupRuns(runs).map((i) => ("run" in i ? i.run.id : `${i.group.kind}:${i.group.title}(${i.group.runs.map((r) => r.id).join()})`));

test("the runs of a sweep are one group, and a later run is not", () => {
  const list = newest(run("a", "python t.py --lr 1e-3", 0), run("b", "python t.py --lr 3e-4", 1), run("c", "python t.py --lr 1e-4", 60), run("d", "python eval.py", 1));
  assert.deepEqual(show(list), ["c", "sweep:Sweep of lr(b,a)", "d"]);
  // The name each run gets is not what is swept.
  assert.deepEqual(show(newest(run("a", "python t.py --lr 1 run_name=x", 0), run("b", "python t.py --lr 2 run_name=y", 1))), ["sweep:Sweep of lr(b,a)"]);
  // The same command twice is not a sweep, and neither is the same setting in another chat.
  assert.deepEqual(show(newest(run("a", "python t.py --lr 1", 0), run("b", "python t.py --lr 1", 1))), ["b", "a"]);
  assert.deepEqual(show(newest(run("a", "python t.py --lr 1", 0), run("b", "python t.py --lr 2", 1, { chatId: "c" }))), ["b", "a"]);
});

test("a continued training is one group and one chain", () => {
  const a = run("a", "python t.py run_name=s3", 0);
  const b = run("b", a.command, 500, { handle: { continues: { from: "a" } } });
  const c = run("c", a.command, 900, { handle: { resume: { from: "b" } } });
  const other = run("x", "python t.py run_name=s4", 600);
  const all = newest(a, b, c, other);
  assert.deepEqual(show(all), ["chain:s3(c,b,a)", "x"]);
  for (const r of [a, b, c]) assert.deepEqual(chainOf(r, all).map((q) => q.id), ["a", "b", "c"]);
  assert.deepEqual(nextOf("a", all).map((r) => r.id), ["b"]);
  // The first run was deleted: the others stay together. A loop of links ends.
  assert.deepEqual(show(newest(b, c)), ["chain:s3(c,b)"]);
  const loop = [run("l", "x", 0, { handle: { continues: { from: "m" } } }), run("m", "x", 1, { handle: { continues: { from: "l" } } })];
  assert.equal(chainOf(loop[0], loop).length, 2);
  assert.ok(groupRuns(loop).length);
});

test("runs with the same name are told apart by what they change", () => {
  assert.deepEqual(distinctNames([run("a", "t --lr 1 --name s", 0), run("b", "t --lr 2 --name s", 0), run("c", "t --lr 2 --name z", 0)]), ["s (lr=1 name=s)", "s (lr=2 name=s)", "z"]);
});

test("the best other run is of the same metric, never a setting", () => {
  assert.equal(mainMetric({ lr: 1, step: 5, train_loss: 1, val_loss: 2 }), "val_loss");
  assert.equal(mainMetric({ lr: 1, step: 5 }), null);
  const m = (id: string, metrics: Record<string, number>, more: Partial<Run> = {}) => run(id, `t --s ${id}`, 0, { metrics, ...more });
  const a = m("a", { val_loss: 0.5 }), b = m("b", { val_loss: 0.4 }), c = m("c", { val_loss: 0.1 }, { status: "failed" }), d = m("d", { val_loss: 0.3 }, { handle: { continues: { from: "a" } } });
  assert.equal(bestOther(a, [a, b, c, d])?.id, "b");
  assert.equal(bestOther(b, [a, b, c, d])?.id, "d");
  assert.equal(bestOther(a, [a]), null);
  assert.equal(bestOther(m("e", { acc: 0.9 }), [m("f", { acc: 0.5 }), m("g", { acc: 0.7 })], { metric: "acc", direction: "max" })?.id, "g");
});
