// A safety net for models that write their tool calls as text: the call itself is never something to
// read. Code (fenced or inline) is left alone, so an answer about such tags still shows them.
// Pure, tested in tests/chatText.test.ts.

/** Code first, so that a tag inside it is matched as code and kept. */
const PARTS = new RegExp(
  [
    "(```[\\s\\S]*?(?:```|$)|~~~[\\s\\S]*?(?:~~~|$)|`[^`\\n]+`)",
    "<tool_calls?>[\\s\\S]*?(?:</tool_calls?>|$)",
    "<function=[\\w.\\-]+>[\\s\\S]*?(?:</function>|$)",
    "<\\|tool_calls?_(?:section_)?begin\\|>[\\s\\S]*?(?:<\\|tool_calls?_(?:section_)?end\\|>|$)",
    // What is left when the opening tag went another way.
    "</(?:tool_calls?|function|parameter)>",
    "<\\|tool_calls?_(?:section_)?end\\|>",
  ].join("|"),
  "g",
);
const STARTS = ["<tool_call>", "<tool_calls>", "<function=", "<|tool_call"];

/** The text without tool calls written in it. `live`: also hide a tag that is still being written. */
export function hideToolText(text: string, live = false): string {
  if (!text.includes("<")) return text;
  let out = text.replace(PARTS, (_m, code?: string) => code ?? "");
  if (live) {
    const at = out.lastIndexOf("<");
    const tail = at < 0 ? "" : out.slice(at);
    if (tail.length > 2 && STARTS.some((s) => s.startsWith(tail))) out = out.slice(0, at);
  }
  return out === text ? text : out.replace(/\n{3,}/g, "\n\n").trimEnd();
}
