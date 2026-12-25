import assert from "node:assert/strict";
import { test } from "node:test";
import { diffLines, parseUnified } from "../src/lib/diff.ts";
import { parseNotebook } from "../src/lib/notebook.ts";

const show = (a: string, b: string) => diffLines(a, b).map((r) => `${{ same: " ", add: "+", del: "-", gap: "~" }[r.kind]}${r.text}`).join("|");

test("a diff keeps the lines around and between two changes", () => {
  assert.equal(show("a\nb\nc\nd\ne", "a\nB\nc\nd\nx\ne"), " a|-b|+B| c| d|+x| e");
  assert.equal(show("a\nb", "a\nb"), " a| b");
  assert.equal(show("", "x"), "-|+x");
  // Line endings alone are not a change.
  assert.equal(show("a\r\nb", "a\nb"), " a| b");
  assert.deepEqual(diffLines("a\nb\nc", "a\nc").map((r) => [r.kind, r.n]), [["same", 1], ["del", 2], ["same", 2]]);
});

test("a notebook gives its cells, text, errors and images, never HTML", () => {
  const nb = JSON.stringify({ cells: [
    { cell_type: "markdown", source: ["# Title\n", "text"] },
    { cell_type: "code", execution_count: 3, source: "print(1)", outputs: [
      { output_type: "stream", name: "stdout", text: ["10%\r", "100%\n"] },
      { output_type: "execute_result", data: { "text/html": "<script>bad()</script>", "text/plain": ["1"] } },
      { output_type: "display_data", data: { "image/png": "aGk=\n" } },
      { output_type: "display_data", data: { "image/png": "\" onerror=" } },
      { output_type: "error", ename: "E", evalue: "v", traceback: ["\u001b[31mE\u001b[0m: v"] },
    ] },
  ], nbformat: 4 });
  const cells = parseNotebook(nb)!;
  assert.equal(cells[0].source, "# Title\ntext");
  assert.equal(cells[1].count, 3);
  assert.deepEqual(cells[1].outputs, [
    { kind: "text", text: "100%" }, { kind: "text", text: "1" }, { kind: "image", src: "data:image/png;base64,aGk=" }, { kind: "error", text: "E: v" },
  ]);
  assert.equal(parseNotebook("{}"), null);
  assert.equal(parseNotebook("not json"), null);
});

test("git's diff becomes rows with the right line numbers", () => {
  const d = parseUnified("diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -2,3 +2,3 @@ def f():\n a\n-b\n+B\n c\n@@ -20 +20,2 @@\n--- old\n+z\n+y\n\\ No newline at end of file\n");
  assert.deepEqual(d.map((r) => [r.kind, r.n, r.text]), [
    ["gap", 2, "def f():"], ["same", 2, "a"], ["del", 3, "b"], ["add", 3, "B"], ["same", 4, "c"],
    ["gap", 20, ""], ["del", 20, "-- old"], ["add", 20, "z"], ["add", 21, "y"],
  ]);
  assert.deepEqual(parseUnified("Binary files a/x and b/x differ\n"), []);
});
