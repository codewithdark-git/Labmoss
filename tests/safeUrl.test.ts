import { test } from "node:test";
import assert from "node:assert/strict";
import { openableUrl, webUrl } from "../src/lib/safeUrl.ts";

test("only http(s) addresses are web links", () => {
  assert.equal(webUrl("https://arxiv.org/abs/2512.02793"), "https://arxiv.org/abs/2512.02793");
  assert.equal(webUrl(" HTTP://example.com/x "), "HTTP://example.com/x");
  for (const bad of ["javascript:alert(1)", "JavaScript:alert(1)", "data:text/html,<b>x</b>", "file:///C:/Windows/win.ini",
    "vbscript:x", "ms-settings:", "//evil.example/x", "not a url", "", null, undefined]) {
    assert.equal(webUrl(bad as string | null | undefined), undefined, String(bad));
  }
});

test("mail links may also be opened, nothing else", () => {
  assert.equal(openableUrl("mailto:someone@example.com"), "mailto:someone@example.com");
  assert.equal(openableUrl("https://huggingface.co/datasets/x"), "https://huggingface.co/datasets/x");
  assert.equal(openableUrl("file:///etc/passwd"), undefined);
  assert.equal(openableUrl("javascript:void(0)"), undefined);
});
