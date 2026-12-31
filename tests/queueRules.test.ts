import assert from "node:assert/strict";
import { test } from "node:test";
import type { Message } from "../src/lib/api.ts";
import { afterTurn, beaten, wasStopped } from "../src/lib/queueRules.ts";

const items = [{ id: "q1", text: "one" }, { id: "q2", text: "two" }];
const answer = (...texts: string[]): Message => ({ id: "m", chatId: "c", role: "assistant", createdAt: 0, parts: texts.map((text) => ({ type: "text", text })) });

test("a turn that ended well sends the first message only", () => {
  assert.deepEqual(afterTurn({ items, held: null }, { stopped: false }), { send: items[0], held: null });
});

test("nothing is sent after Stop or an error", () => {
  assert.deepEqual(afterTurn({ items, held: null }, { stopped: true }), { send: null, held: "stopped" });
  assert.deepEqual(afterTurn({ items, held: null }, { stopped: false, error: "boom" }), { send: null, held: "error" });
});

test("a held queue stays held until the user sends", () => {
  assert.deepEqual(afterTurn({ items, held: "stopped" }, { stopped: false }), { send: null, held: "stopped" });
  assert.deepEqual(afterTurn({ items: [], held: "stopped" }, { stopped: false }), { send: null, held: null });
});

test("a stopped answer is recognised by its end", () => {
  assert.equal(wasStopped([answer("Working", "Stopped.")]), true);
  assert.equal(wasStopped([answer("Stopped.", "More")]), false);
  assert.equal(wasStopped([]), false);
  assert.equal(beaten("A turn is already running in this chat"), true);
});
