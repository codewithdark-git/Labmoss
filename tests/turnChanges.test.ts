import assert from "node:assert/strict";
import { test } from "node:test";
import { countLines, turnChange } from "../src/lib/turnChanges.ts";

test("repeated edits of the same lines are counted once", () => {
  const c = turnChange([
    { pairs: [{ old: "lr = 1", new: "lr = 2\nwd = 0" }] },
    { pairs: [{ old: "lr = 2", new: "lr = 3" }] },
    { pairs: [{ old: "wd = 0", new: "wd = 1" }] },
  ]);
  assert.deepEqual(c, { additions: 2, deletions: 1 });
});

test("an edit that covers an earlier one goes back to the first text", () => {
  const c = turnChange([{ pairs: [{ old: "b", new: "B" }] }, { pairs: [{ old: "a\nB\nc", new: "a\nb\nc" }] }]);
  assert.deepEqual(c, { additions: 0, deletions: 0 });
});

test("edits in different places add up", () => {
  assert.deepEqual(turnChange([{ pairs: [{ old: "a", new: "A" }] }, { pairs: [{ old: "z", new: "Z\nY" }] }]), { additions: 3, deletions: 2 });
});

test("a new file counts its last text", () => {
  assert.deepEqual(turnChange([{ content: "a\nb\nc\n", created: true }, { pairs: [{ old: "b\n", new: "" }] }]), { additions: 2, deletions: 0 });
});

test("an overwrite is a difference when the file was read before", () => {
  assert.deepEqual(turnChange([{ content: "a\nB\nc\n" }], "a\nb\nc\n"), { additions: 1, deletions: 1 });
  assert.deepEqual(turnChange([{ content: "a\nB\nc\n" }]), { additions: 3, deletions: 0 });
});

test("an edit that does not fit the known text still counts", () => {
  assert.deepEqual(turnChange([{ pairs: [{ old: "x", new: "y" }] }], "a\nb"), { additions: 1, deletions: 1 });
});

test("empty texts have no lines", () => {
  assert.deepEqual(countLines("", "a\nb\n"), { additions: 2, deletions: 0 });
  assert.deepEqual(countLines("a", ""), { additions: 0, deletions: 1 });
  assert.deepEqual(countLines("a\r\nb", "a\nb"), { additions: 0, deletions: 0 });
});
