import test from "node:test";
import assert from "node:assert/strict";

// A small in-memory localStorage, so the history can be exercised under node.
const store = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, String(v)); },
    removeItem: (k: string) => { store.delete(k); },
    clear: () => store.clear(),
  },
});

const { clearPromptHistory, completePrompt, forgetPrompts, looksSecret, recallPrompts, rememberPrompt } = await import("../src/lib/promptHistory.ts");

test("prompts that hold a key or token are not kept", () => {
  for (const t of [
    "use hf_abcdefghijklmnopqrstuvwxyz123456 to push",
    "my key is sk-proj-abcdefghijklmnopqrstuvwxyz0123",
    "sk-ant-api03-abcdefghijklmnopqrstuvwx",
    "token ghp_abcdefghijklmnop1234567890",
    "github_pat_11ABCDEFG0123456789_abc",
    "aws AKIAIOSFODNN7EXAMPLE",
    "slack xoxb-1234-5678-abcdef",
    "-----BEGIN OPENSSH PRIVATE KEY-----",
    "curl -H 'Authorization: Bearer abc.def.ghi123'",
    "secret 0123456789abcdef0123456789abcdef",
    "base64 QWxhZGRpbjpvcGVuIHNlc2FtZQ9xYzR1d2Vy",
  ]) assert.equal(looksSecret(t), true, t);
  for (const t of [
    "Fine-tune a small text classifier on the IMDB dataset",
    "Read src/components/ui/chatcn/rich-prompt-input.tsx and explain it",
    "use sk-learn and scikit-learn for the baseline",
    "rename train_model_with_learning_rate_schedule",
  ]) assert.equal(looksSecret(t), false, t);
});

test("remember, recall, forget and clear", () => {
  store.clear();
  rememberPrompt("Train the baseline on Kaggle", { chatId: "c1", projectId: "p1" });
  rememberPrompt("Explain the data pipeline", { chatId: "c2", projectId: "p1" });
  rememberPrompt("Plot the loss curve", { chatId: "c3", projectId: "p2" });
  rememberPrompt("push with hf_abcdefghijklmnopqrstuvwxyz123456", { chatId: "c3", projectId: "p2" });
  assert.deepEqual(recallPrompts(), ["Plot the loss curve", "Explain the data pipeline", "Train the baseline on Kaggle"]);
  // The same prompt again moves to the front, once.
  rememberPrompt("Train the baseline on Kaggle", { chatId: "c1", projectId: "p1" });
  assert.deepEqual(recallPrompts(), ["Train the baseline on Kaggle", "Plot the loss curve", "Explain the data pipeline"]);
  forgetPrompts({ chatId: "c2" });
  assert.deepEqual(recallPrompts(), ["Train the baseline on Kaggle", "Plot the loss curve"]);
  forgetPrompts({ projectId: "p1" });
  assert.deepEqual(recallPrompts(), ["Plot the loss curve"]);
  clearPromptHistory();
  assert.deepEqual(recallPrompts(), []);
});

test("older lists of plain strings still load, without anything secret", () => {
  store.clear();
  store.set("lf.promptHistory", JSON.stringify(["Plot the loss curve", "key sk-proj-abcdefghijklmnopqrstuvwxyz0123", 3]));
  assert.deepEqual(recallPrompts(), ["Plot the loss curve"]);
  assert.equal(completePrompt("Plot the", recallPrompts()), " loss curve");
});
