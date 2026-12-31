import { test } from "node:test";
import assert from "node:assert/strict";
import { matchCommands } from "../src/lib/commandMatch.ts";

const all = [
  { group: "Do", label: "New chat" },
  { group: "Go to", label: "Runs", hint: "CIFAR" },
  { group: "Chats", label: "Why did the run fail?" },
  { group: "Runs", label: "cifar-resnet (lr 0.1)", hint: "Failed" },
  { group: "Projects", label: "CIFAR", hint: "D:/work/cifar" },
];
const labels = (q: string) => matchCommands(all, q).map((c) => c.label);

test("every word must fit, in any order, and the label counts most", () => {
  assert.deepEqual(labels("cifar runs"), labels("runs cifar"));
  assert.equal(labels("resnet failed")[0], "cifar-resnet (lr 0.1)");
  assert.equal(labels("runs")[0], "Runs");
  assert.deepEqual(labels("zzz"), []);
  assert.deepEqual(labels("(lr"), ["cifar-resnet (lr 0.1)"]);
});

test("without words every group shows a few, in its own order", () => {
  const many = Array.from({ length: 50 }, (_, i) => ({ group: "Runs", label: `run ${i}` }));
  const got = matchCommands([...all.slice(0, 2), ...many], "");
  assert.deepEqual(got.slice(0, 2).map((c) => c.label), ["New chat", "Runs"]);
  assert.equal(got.length, 8);
});
