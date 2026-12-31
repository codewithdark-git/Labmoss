import assert from "node:assert/strict";
import { test } from "node:test";
import { hideToolText } from "../src/lib/toolText.ts";
import { segments } from "../src/lib/steps.ts";

test("a tool call written as text is never shown", () => {
  assert.equal(hideToolText("I will wait.\n\n<tool_call> <function=wait_for_run> <parameter=run_id>run_1</parameter> </function> </tool_call>"), "I will wait.");
  assert.equal(hideToolText("<tool_call>{\"name\":\"read_file\"}</tool_call>\nDone."), "\nDone.");
  assert.equal(hideToolText("Now <function=run_status>\n</function>"), "Now");
  assert.equal(hideToolText("Reading.\n<tool_call>{\"name\":"), "Reading.");
  assert.equal(hideToolText("ok </tool_call>"), "ok");
});

test("code that is about such tags stays", () => {
  const fence = "Models write:\n```xml\n<tool_call>{}</tool_call>\n```\nand `<tool_call>` inline.";
  assert.equal(hideToolText(fence), fence);
  assert.equal(hideToolText("a < b and <div>"), "a < b and <div>");
});

test("a tag still being written is hidden only while it streams", () => {
  assert.equal(hideToolText("Reading.\n<tool_c", true), "Reading.");
  assert.equal(hideToolText("Reading.\n<tool_c"), "Reading.\n<tool_c");
  assert.equal(hideToolText("x < 3", true), "x < 3");
});

test("a message that is only a tool call has no text block", () => {
  assert.deepEqual(segments([{ type: "text", text: "<tool_call>{}</tool_call>" }]), []);
});
