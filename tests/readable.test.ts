import { test } from "node:test";
import assert from "node:assert/strict";
import { plainMath } from "../src/lib/plainMath.ts";
import { htmlToMarkdown, projectPicture } from "../src/lib/mdHtml.ts";

test("formulas in abstracts read as text", () => {
  assert.equal(plainMath("an $\\alpha$-divergence of $\\mathcal{O}(n^2)$"), "an α-divergence of O(n²)");
  assert.equal(plainMath("$x_{1}$ and $W_{ij}$, $\\frac{a}{b} \\leq 10^{-3}$"), "x₁ and W_(ij), a/b ≤ 10⁻³");
  assert.equal(plainMath("\\emph{fast} at 95\\% on \\(k \\times k\\)"), "fast at 95% on k × k");
  assert.equal(plainMath("the {\\it scale invariant} loss \\cite{Li17}."), "the scale invariant loss.");
  assert.equal(plainMath("$\\text{L}_2$ norm $$E=mc^2$$"), "L₂ norm E=mc²");
});

test("prices and plain text are left alone", () => {
  for (const s of ["costs $5 and $10 more", "C:\\Users\\me", "no maths here"]) assert.equal(plainMath(s), s);
});

test("the usual README header becomes Markdown", () => {
  const md = htmlToMarkdown('<p align="center">\n  <img src="docs/a (1).png" alt="Logo" width="400">\n</p>\n<a href="https://x.y/z">Site</a><br>next');
  assert.match(md, /^!\[Logo\]\(docs\/a%20%281%29\.png\)$/m);
  assert.match(md, /\[Site\]\(https:\/\/x\.y\/z\) {2}\nnext/);
  assert.ok(!md.includes("<"));
});

test("code and unknown tags stay as they are", () => {
  const code = "```html\n<p>hi</p>\n```\n\nuse `<br>` here";
  assert.equal(htmlToMarkdown(code), code);
  assert.equal(htmlToMarkdown("<script>x</script> a < b"), "<script>x</script> a < b");
});

test("pictures are looked for inside the project only", () => {
  assert.equal(projectPicture("./img/a%20b.png?raw=1", "docs/README.md"), "docs/img/a b.png");
  assert.equal(projectPicture("../a.png", "docs/README.md"), "a.png");
  assert.equal(projectPicture("/a.png", "docs/README.md"), "a.png");
  for (const s of ["../../x.png", "https://a.b/c.png", "file:///c:/x.png", "//a/b.png", ""]) assert.equal(projectPicture(s, "docs/README.md"), null, s);
});
