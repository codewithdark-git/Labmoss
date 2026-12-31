import { test } from "node:test";
import assert from "node:assert/strict";
import { readPlace } from "../src/lib/lastPlace.ts";

const place = (v: object) => readPlace(JSON.stringify(v), ["p1"]);

test("a saved place is used only while its project exists", () => {
  assert.deepEqual(place({ view: "runs", projectId: "p1", projectOpen: true, chatId: null, runId: "r1" }), { view: "runs", projectId: "p1", projectOpen: true, chatId: null, runId: "r1" });
  assert.equal(place({ view: "runs", projectId: "gone", projectOpen: true }), null);
  assert.equal(place({ view: "literature", projectId: null, projectOpen: false })?.view, "literature");
});

test("damaged or unknown places are ignored", () => {
  for (const s of [null, "", "{", "3", "null", '{"view":"onboarding"}', '{"view":"nope"}']) assert.equal(readPlace(s, ["p1"]), null);
});
