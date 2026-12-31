import { test } from "node:test";
import assert from "node:assert/strict";
import { inboxItems } from "../src/lib/inbox.ts";

const chat = (id: string) => ({ id, projectId: "p", title: id, updatedAt: 1 }) as never;
const run = (id: string, status: string, endedAt: number, more = {}) => ({ id, projectId: "p", status, endedAt, createdAt: 0, ...more }) as never;
const base = { chats: {}, byChat: {}, unseen: {}, runs: [], live: {}, seen: new Set<string>(), now: 1000, nameOf: (r: { id: string }) => r.id } as never as Parameters<typeof inboxItems>[0];

test("questions come first, then errors, runs and new answers", () => {
  const items = inboxItems({
    ...base,
    chats: { a: chat("a"), b: chat("b"), c: chat("c"), d: chat("d") },
    byChat: { b: { chatId: "b", state: "waiting_approval", message: "Run python train.py?", updatedAt: 5 }, c: { chatId: "c", state: "error", message: "", updatedAt: 6 } },
    unseen: { a: true, b: true },
    runs: [run("r", "failed", 900, { exitCode: 1 }), run("ok", "succeeded", 900), run("mine", "cancelled", 900)],
  });
  assert.deepEqual(items.map((i) => i.id), ["chat:b", "chat:c", "run:r", "chat:a"]);
  assert.equal(items[0].detail, "Run python train.py?");
  assert.equal(items[2].detail, "Failed with exit code 1");
});

test("a chat paused because nobody answered is a question; other pauses are not", () => {
  const items = inboxItems({
    ...base,
    chats: { a: chat("a"), b: chat("b") },
    byChat: {
      a: { chatId: "a", state: "paused", message: "Waiting for your answer: run git push", updatedAt: 5 },
      b: { chatId: "b", state: "paused", message: "Labmoss was closed while the agent was working", updatedAt: 6 },
    },
  });
  assert.deepEqual(items.map((i) => [i.id, i.kind, i.detail]), [["chat:a", "approval", "wants to run git push"]]);
});

test("old and put away runs stay away, a live run in trouble is listed", () => {
  const items = inboxItems({
    ...base, now: 10 * 86_400_000,
    runs: [run("old", "failed", 1), run("seen", "failed", 10 * 86_400_000)],
    seen: new Set(["seen"]),
    live: { l: run("l", "running", 0, { facts: { health: { level: "warn", text: "Restarted at step 0" } } }), g: run("g", "running", 0, { facts: { health: { level: "good", text: "Fine" } } }) },
  });
  assert.deepEqual(items.map((i) => [i.id, i.detail]), [["run:l", "Restarted at step 0"]]);
});

test("a warning that was put away does not hide the failure that follows, and a put away failure stays away", () => {
  const health = { health: { level: "warn", text: "Restarted at step 0" } };
  const live = { r: run("r", "running", 0, { facts: health }) };
  const [warning] = inboxItems({ ...base, live });
  const seen = new Set([warning.seenKey!]);
  assert.deepEqual(inboxItems({ ...base, live, seen }), []);
  assert.equal(inboxItems({ ...base, live: { r: run("r", "running", 0, { facts: { health: { level: "bad", text: "The loss is NaN" } } }) }, seen }).length, 1);
  const runs = [run("r", "failed", 900, { facts: health })];
  const [failure] = inboxItems({ ...base, runs, seen });
  assert.equal(failure.id, "run:r");
  assert.deepEqual(inboxItems({ ...base, runs, seen: new Set([...seen, failure.seenKey!]) }), []);
});
