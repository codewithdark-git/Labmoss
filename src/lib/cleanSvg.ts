// Cleans an SVG string produced from untrusted text (a Mermaid diagram in a model answer, a
// README, a notebook cell) before it is put into the page. Mermaid's "strict" mode only runs
// labels through DOMPurify, which keeps <img src="https://…">, <a href>, image shapes and CSS
// url(...): any of those would load from or navigate to the web by themselves. Labmoss never
// loads a web resource unasked and never lets content navigate the app window, so:
// - elements that load or embed anything are removed (img, image without a data: picture,
//   iframe, object, embed, link, script, audio, video, source, track, picture, meta, base),
// - links are unwrapped: their text stays, the target goes,
// - every href/src-like attribute that is not a same-document "#id" is removed,
// - event-handler attributes are removed,
// - CSS url(...) that is not "#id" or a data: picture, and @import, are removed from style
//   attributes and <style> elements.

const DROP = new Set(["img", "iframe", "object", "embed", "link", "script", "audio", "video", "source", "track", "picture", "meta", "base", "frame", "frameset", "portal"]);
const URL_ATTRS = new Set(["href", "xlink:href", "src", "srcset", "action", "formaction", "background", "poster", "data", "ping", "cite", "longdesc", "lowsrc", "dynsrc"]);

const isLocalRef = (v: string) => v.trim().startsWith("#");
const isDataPicture = (v: string) => /^\s*data:image\/(png|jpe?g|gif|webp);base64,/i.test(v);

/** CSS with every url(...) that is not "#id" or a data: picture, and every @import, removed. Exported for tests. */
export function stripCssUrls(css: string): string {
  return css
    .replace(/@import\b[^;]*;?/gi, "")
    .replace(/url\(\s*(['"]?)([^)'"]*)\1\s*\)/gi, (whole, _q: string, target: string) => (isLocalRef(target) || isDataPicture(target) ? whole : "none"))
    // image-set()/-webkit-image-set() can name pictures without url().
    .replace(/(-webkit-)?image-set\([^)]*\)/gi, "none");
}

/** The SVG with nothing in it that can load from, or navigate to, anywhere outside itself. */
export function cleanSvg(svg: string): string {
  // A <template>'s content is an inert document: nothing in it loads or runs while we look.
  const t = document.createElement("template");
  t.innerHTML = svg;
  // Document order, so an unwrapped link's children are still visited; nodes inside a removed
  // element are skipped (template content is never "connected", so test containment).
  for (const el of Array.from(t.content.querySelectorAll("*"))) {
    if (!t.content.contains(el)) continue;
    const tag = el.localName.toLowerCase();
    if (DROP.has(tag)) { el.remove(); continue; }
    if (tag === "image") {
      const ref = el.getAttribute("href") ?? el.getAttribute("xlink:href") ?? "";
      if (!isDataPicture(ref)) { el.remove(); continue; }
    }
    // SMIL can set an href (or a style with url()) after the picture is drawn.
    if ((tag === "set" || tag.startsWith("animate")) && /href|style|src/i.test(el.getAttribute("attributeName") ?? "")) { el.remove(); continue; }
    if (tag === "a") {
      el.replaceWith(...Array.from(el.childNodes));
      continue;
    }
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      if (name.startsWith("on")) el.removeAttribute(attr.name);
      else if (URL_ATTRS.has(name) || name.endsWith(":href")) {
        if (!isLocalRef(attr.value) && !(tag === "image" && isDataPicture(attr.value))) el.removeAttribute(attr.name);
      } else if (name === "style") el.setAttribute("style", stripCssUrls(attr.value));
    }
    if (tag === "style") el.textContent = stripCssUrls(el.textContent ?? "");
  }
  return t.innerHTML;
}
