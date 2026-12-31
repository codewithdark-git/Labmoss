import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import type { DictationEngine, SpeechLanguage } from "../src/lib/api.ts";
import { LANGUAGES, NOTHING_HEARD, barLevel, clock, consentText, downloadSize, hasFiles, hintTerms, joinAt, microphoneProblem, pickEngine, readSettings, serviceProblem, speaks, tailOf } from "../src/lib/dictation.ts";

const engine = (id: string, more: Partial<DictationEngine> = {}): DictationEngine => ({ id, name: id, host: `${id}.example`, model: "m", passesOn: false, allowed: false, ...more });

test("words join what is around the cursor with the right spaces", () => {
  assert.equal(joinAt("", "", "  Train it.  "), "Train it.");
  assert.equal(joinAt("Please", "", "train it"), " train it");
  assert.equal(joinAt("Please ", "", "train it"), "train it");
  assert.equal(joinAt("Please", "again", "train it"), " train it ");
  assert.equal(joinAt("Please", " again", "train it"), " train it");
  assert.equal(joinAt("Use this", ".", "model"), " model");
  assert.equal(joinAt("(", ")", "ten epochs"), "ten epochs");
  assert.equal(joinAt("ok", "", ", then stop"), ", then stop");
  assert.equal(joinAt("line\n", "", "next"), "next");
  assert.equal(joinAt("یہ", "؟", "ماڈل"), " ماڈل");
  assert.equal(joinAt("a", "b", " \n "), "");
  assert.equal(joinAt("", "", "one\n two"), "one two");
});

const lang = (id: string, here: boolean, more: string[] = []): SpeechLanguage => ({ id, here, bytes: here ? 0 : 30, shared: here ? 0 : 5, with: more });

test("the engine follows the choice, and falls back", () => {
  const two = [engine("groq"), engine("openai")];
  const known = [lang("en", false, ["es"]), lang("es", false, ["en"]), lang("ur", false)];
  const pick = (choice: string, engines = two, language = "", speech = known, windows = true) => pickEngine(choice, engines, speech, language, windows);
  assert.deepEqual(pick("auto"), { kind: "local" });
  assert.deepEqual(pick("auto", two, "ur,en"), { kind: "local" });
  // Pashto is not among them.
  assert.deepEqual(pick("auto", two, "ps,en"), { kind: "service", engine: two[0] });
  assert.deepEqual(pick("local", [], "ps"), { kind: "windows" });
  assert.deepEqual(pick("openai"), { kind: "service", engine: two[1] });
  assert.deepEqual(pick("gone"), { kind: "local" });
  assert.deepEqual(pick("windows"), { kind: "windows" });
  assert.deepEqual(pick("windows", two, "", [], false), { kind: "service", engine: two[0] });
  assert.deepEqual(pick("auto", [], "", [], true), { kind: "windows" });
  assert.deepEqual(pick("auto", [], "", [], false), { kind: "none" });
});

test("speech files: which are here, and what is left to download", () => {
  const none = [lang("en", false, ["es"]), lang("es", false, ["en"]), lang("ur", false)];
  assert.equal(hasFiles(none, ""), false);
  assert.equal(downloadSize(none, "en"), 35);
  assert.equal(downloadSize(none, "ur,en"), 65);
  assert.equal(downloadSize(none, "en,es"), 35, "one file for both");
  const some = [{ ...lang("en", true, ["es"]) }, { ...lang("es", true, ["en"]) }, { ...lang("ur", false), shared: 0 }];
  assert.ok(hasFiles(some, "") && hasFiles(some, "en,es") && !hasFiles(some, "ur,en"));
  assert.equal(downloadSize(some, "ur,en"), 30);
  assert.equal(speaks([], ""), false);
});

test("every language this PC knows has a name to choose it by", () => {
  const rust = readFileSync(new URL("../src-tauri/src/speech.rs", import.meta.url), "utf8");
  const ids = [...rust.matchAll(/langs: &\[([^\]]+)\]/g)].flatMap((m) => [...m[1].matchAll(/"(\w+)"/g)].map((x) => x[1]));
  assert.ok(ids.length > 60);
  for (const id of ids) assert.ok(LANGUAGES.some((l) => l.id === id), id);
  assert.equal(new Set(LANGUAGES.map((l) => l.id)).size, LANGUAGES.length);
});

test("while speaking, the end of the text shows, cut between words", () => {
  assert.equal(tailOf("short"), "short");
  const t = tailOf("one two three four five six seven", 16);
  assert.equal(t, "…five six seven");
});

test("settings read back safely, and sending by itself is off", () => {
  assert.deepEqual(readSettings({}), { engine: "auto", language: "", autoSend: false });
  assert.deepEqual(readSettings({ "dictation.engine": "windows", "dictation.language": "ur,en", "dictation.autoSend": true }), { engine: "windows", language: "ur,en", autoSend: true });
  assert.deepEqual(readSettings({ "dictation.engine": 3, "dictation.language": "xx", "dictation.autoSend": "yes" }), { engine: "auto", language: "", autoSend: false });
});

test("the permission says where the recording goes", () => {
  const plain = consentText(engine("groq"), "CIFAR");
  assert.match(plain, /groq\.example/);
  assert.match(plain, /project's name/);
  assert.match(consentText(engine("hf", { passesOn: true })), /passes them on to a speech service/);
  assert.equal(hintTerms(" CIFAR ")[0], "CIFAR");
  assert.equal(hintTerms(null)[0], "PyTorch");
});

test("every failure has a plain sentence and a next step", () => {
  assert.equal(microphoneProblem("NotAllowedError", false, true).action, "microphone");
  assert.equal(microphoneProblem("NotAllowedError", true, true).action, "windows");
  assert.equal(microphoneProblem("NotFoundError", false, true).action, "retry");
  assert.equal(microphoneProblem("NotReadableError", false, true).title, "Microphone in use");
  assert.equal(serviceProblem({ kind: "silent", message: "x" }), NOTHING_HEARD);
  assert.equal(serviceProblem({ kind: "key", message: "Check the key." }).action, "providers");
  assert.deepEqual(serviceProblem({ kind: "offline", message: "No line." }), { title: "No connection", text: "No line.", action: "retry" });
  assert.equal(serviceProblem("boom").text, "boom");
  assert.ok(serviceProblem(undefined).text);
});

test("the meter and the clock", () => {
  assert.equal(barLevel(new Float32Array(64)), 0);
  const speech = barLevel(new Float32Array(64).fill(0.1));
  assert.ok(speech > 0.4 && speech < 0.7);
  assert.equal(barLevel(new Float32Array(64).fill(1)), 1);
  assert.equal(clock(0), "0:00");
  assert.equal(clock(65_400), "1:05");
});
