// Run with: npm test. cleanSvg itself needs a DOM; its CSS step is pure and tested here.
import assert from "node:assert/strict";
import { test } from "node:test";
import { stripCssUrls } from "../src/lib/cleanSvg.ts";

test("remote url() and @import are removed from diagram CSS", () => {
  assert.equal(stripCssUrls("fill: url(https://evil.example/p?d=1);"), "fill: none;");
  assert.equal(stripCssUrls("background:url('//evil.example/x.png')"), "background:none");
  assert.equal(stripCssUrls('background: URL("http://a.b/c")'), "background: none");
  assert.equal(stripCssUrls("@import url(https://evil.example/a.css); .x{}"), " .x{}");
  assert.equal(stripCssUrls("background: image-set('https://e.x/a.png' 1x)"), "background: none");
});

test("same-document references and data pictures stay", () => {
  assert.equal(stripCssUrls("fill: url(#gradient-1)"), "fill: url(#gradient-1)");
  assert.equal(stripCssUrls("marker-end: url('#arrow')"), "marker-end: url('#arrow')");
  const pic = "background: url(data:image/png;base64,iVBORw0KGgo=)";
  assert.equal(stripCssUrls(pic), pic);
  assert.equal(stripCssUrls("background: url(data:image/svg+xml;utf8,<svg/>)"), "background: none");
});
