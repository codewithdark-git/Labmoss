import assert from "node:assert/strict";
import { test } from "node:test";
import type { RunStatus } from "../src/lib/api.ts";
import { projectSuggestions } from "../src/lib/suggestions.ts";

const run = (id: string, status: RunStatus, createdAt: number, command = `python ${id}.py`, label?: string) => ({ id, status, createdAt, command, handle: label ? { label } : {} });

test("an empty project suggests nothing of its own", () => {
  assert.deepEqual(projectSuggestions([], []), []);
});

test("the last stopped and the last failed run come first", () => {
  const s = projectSuggestions([run("run_a", "failed", 1), run("run_b", "cancelled", 3, "python t.py", "s3 long"), run("run_c", "failed", 2)], ["NOTES.md", "README.md"]);
  assert.deepEqual(s.map((x) => x.title), ["Continue s3 long", "Explain why python run_c.py failed", "Pick up from NOTES.md", "Get to know this project"]);
  assert.match(s[0].prompt, /run_b/);
});

test("work that was finished later is not brought up again", () => {
  const s = projectSuggestions([run("run_a", "cancelled", 1, "python t.py"), run("run_b", "succeeded", 2, "python t.py")], ["train.py"]);
  assert.deepEqual(s.map((x) => x.kind), ["code"]);
});
