// A render_ui tool call drawn with chatcn's generative UI renderer. What the user does in it (a form
// sent, a choice picked, a button pressed) goes into the composer as a plain note for the agent.
// The spec comes from the model, so it is untrusted:
// - the note says only what the user saw and did (a button's visible label, the values typed),
//   never the spec's hidden action names or payloads, and is marked as coming from a widget;
// - it is never sent by itself: the user reads it in the composer and presses Send;
// - pictures in the spec load only when they are embedded data, never from the web.
import { useMemo } from "react";
import { GenUI, type GenUIAction, type GenUINode } from "@/lib/chatcn-genui";
import { useComposerBridge } from "../../lib/composerBridge";
import type { ToolPart } from "../../lib/steps";
import { parseInput } from "./toolView";

const show = (v: unknown): string => {
  if (v == null) return "";
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (typeof v === "object") {
    const o = v as Record<string, unknown>;
    for (const k of ["label", "title", "name"]) if (typeof o[k] === "string") return o[k] as string;
  }
  try { return JSON.stringify(v); } catch { return String(v); }
};
const pairs = (o: Record<string, unknown>) => Object.entries(o).map(([k, v]) => `${k}: ${show(v)}`).join(", ");
const quote = (s: string) => `"${s.replace(/\s+/g, " ").trim().slice(0, 120)}"`;

/** A short note, marked as widget input, that says what the user did. Exported for tests. */
export function describeAction(a: GenUIAction): string {
  const what = (() => {
    switch (a.type) {
      case "form.submit": return `sent the form with ${pairs(a.values) || "no values"}`;
      case "form.cancel": return "closed the form without sending it";
      case "confirm": return "confirmed";
      case "cancel": return "declined";
      case "select": return `picked ${quote(show(a.item))}`;
      case "calculator.submit": return `used the calculator with ${pairs(a.values)}; it gave ${pairs(a.results)}`;
      case "button": return `pressed the button ${quote(a.label || "Continue")}`;
    }
  })();
  return `[Widget] I ${what}.`;
}

const isDataPicture = (v: unknown) => typeof v === "string" && /^\s*data:image\/(png|jpe?g|gif|webp);base64,/i.test(v);
const isWebLink = (v: unknown) => typeof v === "string" && /^https?:\/\//i.test(v.trim());

/**
 * The resolved widget tree with every picture that is not embedded data removed (carousel item
 * images, the map picture), and carousel links kept only when they are plain web links (they open
 * in the system browser). Runs after A2UI and JSON are read, so bound or wrapped values are caught
 * too, and leaves data fields (table cells, chart rows) alone whatever their names. Exported for tests.
 */
export function withoutWebPictures(node: GenUINode): GenUINode {
  if (node.kind === "stack") return { ...node, children: node.children.map(withoutWebPictures) };
  if (node.kind !== "widget") return node;
  if (node.type === "carousel" && Array.isArray(node.props.items)) {
    const items = (node.props.items as Record<string, unknown>[]).map((it) => {
      if (!it || typeof it !== "object") return it;
      const { image, href, ...rest } = it;
      return { ...rest, ...(isDataPicture(image) ? { image } : {}), ...(isWebLink(href) ? { href } : {}) };
    });
    return { ...node, props: { ...node.props, items } };
  }
  if (node.type === "map" && "src" in node.props && !isDataPicture(node.props.src)) {
    const { src: _drop, ...props } = node.props;
    return { ...node, props };
  }
  return node;
}

export function GenUIPart({ part, chatId, live }: { part: ToolPart; chatId: string; live: boolean }) {
  const spec = useMemo(() => parseInput(part.input), [part.input]);
  return (
    <GenUI
      spec={spec}
      transform={withoutWebPictures}
      streaming={live && part.status === "running"}
      onAction={(a) => useComposerBridge.getState().insert(chatId, describeAction(a))}
    />
  );
}
