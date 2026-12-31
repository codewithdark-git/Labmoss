import assert from "node:assert/strict";
import { test } from "node:test";
import { commandDiffs, expandSweep, isSetting, isSettingOf, lowerIsBetter, oneLine } from "../src/lib/sweep.ts";

test("a command with choices becomes one run per combination", () => {
  assert.deepEqual(expandSweep("python train.py --epochs 3"), [{ command: "python train.py --epochs 3", label: "" }]);
  assert.deepEqual(expandSweep("python train.py --lr {1e-3, 3e-4} --bs={32,64}")!.map((v) => [v.command, v.label]), [
    ["python train.py --lr 1e-3 --bs=32", "lr=1e-3 bs=32"],
    ["python train.py --lr 1e-3 --bs=64", "lr=1e-3 bs=64"],
    ["python train.py --lr 3e-4 --bs=32", "lr=3e-4 bs=32"],
    ["python train.py --lr 3e-4 --bs=64", "lr=3e-4 bs=64"],
  ]);
  assert.deepEqual(expandSweep("python t.py {a,b} optimizer.name={adam,sgd}")!.map((v) => v.label), ["v1=a optimizer.name=adam", "v1=a optimizer.name=sgd", "v1=b optimizer.name=adam", "v1=b optimizer.name=sgd"]);
  // The same choice twice is one run.
  assert.equal(expandSweep("x --a {1,1,2}")!.length, 2);
});

test("what is not a choice is left alone, and a sweep that is too large is refused", () => {
  for (const c of ['python -c "print({1: 2})"', "echo ${a,b}", "x {a,}", "x {}", "x {a}"]) {
    assert.deepEqual(expandSweep(c), [{ command: c, label: "" }], c);
  }
  assert.equal(expandSweep("x {1,2,3,4,5} {1,2,3,4,5}"), null);
});

test("commands are compared by their settings", () => {
  assert.deepEqual(commandDiffs(["python train.py --lr 1e-3 --bs 32 --amp", "python train.py --bs 32 --lr=3e-4", "python train.py lr=1e-3 --bs 64"]),
    ["lr=1e-3 bs=32 amp", "lr=3e-4 bs=32 no amp", "lr=1e-3 bs=64 no amp"]);
  assert.deepEqual(commandDiffs(["python a.py", "python b.py"]), ["a.py", "b.py"]);
  assert.deepEqual(commandDiffs(["python a.py --x 1", "python a.py --x 1"]), ["", ""]);
  assert.ok(lowerIsBetter("val_loss") && lowerIsBetter("WER") && !lowerIsBetter("accuracy"));
});

test("code after python -c is compared as one thing", () => {
  assert.deepEqual(commandDiffs(['python -c "print(1)"', 'python -c "print(2)"']), ["print(1)", "print(2)"]);
});

test("a setting has no winner", () => {
  for (const k of ["lr", "learning_rate", "train/lr", "encoder_lr", "step", "epoch", "stage", "clip_len", "max_len", "batch_size", "warmup_steps", "weight_decay", "seed", "max_grad_norm"]) assert.ok(isSetting(k), k);
  for (const k of ["loss", "val_loss", "stage_loss", "epoch_loss", "acc", "stage2_acc", "clip_score", "step_time", "f1", "reward"]) assert.ok(!isSetting(k), k);
  assert.ok(isSettingOf("width", ["t --width 1"]) && !isSettingOf("width", ["t --depth 1"]) && !isSettingOf("acc", ["t --acc 1"]));
});

test("a pasted command of several lines becomes one", () => {
  assert.equal(oneLine("python t.py \\\n  --lr 1 `\r\n --bs 2\n--amp"), "python t.py --lr 1 --bs 2 --amp");
  assert.equal(oneLine("python t.py"), "python t.py");
});
