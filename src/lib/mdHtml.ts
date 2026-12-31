// READMEs often use a little HTML. The viewer never renders raw HTML, so the harmless part of it is turned
// into the same Markdown (pictures, links, line breaks, headings, emphasis) and layout tags are dropped.
// Anything else stays visible as text.
const attr = (tag: string, name: string) => {
  const m = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(tag);
  return (m?.[1] ?? m?.[2] ?? m?.[3] ?? "").trim();
};
/** An address that cannot leave the (…) of a Markdown link. */
const address = (s: string) => s.replace(/&amp;/g, "&").replace(/\s/g, "%20").replace(/\(/g, "%28").replace(/\)/g, "%29").replace(/[<>]/g, "");
const label = (s: string) => s.replace(/[[\]\n]/g, " ").trim();

function convert(s: string): string {
  return s
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<img\b[^>]*>/gi, (t) => (attr(t, "src") ? `![${label(attr(t, "alt"))}](${address(attr(t, "src"))})` : ""))
    .replace(/<a\b[^>]*>([\s\S]*?)<\/a>/gi, (t, inner: string) => {
      const href = attr(t.slice(0, t.indexOf(">") + 1), "href");
      const text = inner.trim();
      return href && text ? `[${text.replace(/\n/g, " ")}](${address(href)})` : text;
    })
    .replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_, n: string, inner: string) => `\n\n${"#".repeat(Number(n))} ${inner.trim().replace(/\s*\n\s*/g, " ")}\n\n`)
    .replace(/<(strong|b)>([^<]*)<\/\1>/gi, (_, _t, inner: string) => (inner.trim() ? `**${inner.trim()}**` : inner))
    .replace(/<(em|i)>([^<]*)<\/\1>/gi, (_, _t, inner: string) => (inner.trim() ? `*${inner.trim()}*` : inner))
    .replace(/<summary\b[^>]*>([\s\S]*?)<\/summary>/gi, (_, inner: string) => `\n\n**${inner.trim()}**\n\n`)
    .replace(/<br\s*\/?>/gi, "  \n")
    .replace(/<hr\s*\/?>/gi, "\n\n---\n\n")
    .replace(/<\/?(p|div|center|details|picture|figure|figcaption|section)\b[^>]*>/gi, "\n\n")
    .replace(/<\/?(span|sub|sup|kbd|small|source|font)\b[^>]*>/gi, "");
}

/** Code, in blocks or in a line, is left as it is. */
export function htmlToMarkdown(text: string): string {
  if (!/<[a-z!/]/i.test(text)) return text;
  return text
    .split(/(^(?: {0,3})(?:```|~~~)[\s\S]*?^(?: {0,3})(?:```|~~~)[^\n]*$|`[^`\n]+`)/m)
    .map((part, i) => (i % 2 ? part : convert(part)))
    .join("")
    // Indentation inside HTML would turn the text into a code block.
    .replace(/^[ \t]+(!\[|\[!\[|\[)/gm, "$1");
}

/** A picture's address inside the project, from the folder of the file that shows it; null when it is not one. */
export function projectPicture(src: string, file: string): string | null {
  if (!src || /^[a-z][a-z0-9+.-]*:|^\/\//i.test(src)) return null;
  let path = src.split(/[?#]/)[0];
  try { path = decodeURIComponent(path); } catch { /* keep it as written */ }
  const parts = path.startsWith("/") ? [] : file.replace(/\\/g, "/").split("/").slice(0, -1);
  for (const p of path.replace(/\\/g, "/").split("/")) {
    if (!p || p === ".") continue;
    if (p === "..") { if (!parts.length) return null; parts.pop(); } else parts.push(p);
  }
  return parts.join("/") || null;
}
