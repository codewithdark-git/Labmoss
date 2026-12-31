// The one Markdown renderer for model text in Labmoss: chatcn Markdown (Streamdown, KaTeX math,
// Shiki code, Mermaid) with the app's safety rules on top.
// - Links never navigate the app window: http(s) and mailto open in the system browser, others are inert.
// - A picture from the web never loads by itself (that would tell its server the text was read):
//   it shows as a link with its address.
// - Raw HTML stays text (rehype-raw is off in chatcn/markdown.tsx).
// - KaTeX's stylesheet is bundled (main.tsx), never fetched from a CDN.
import { createContext, memo, useContext, useEffect, useState, type ComponentProps, type MouseEvent } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { ImageOff } from "lucide-react";
import { Markdown as ChatcnMarkdown } from "@/components/ui/chatcn/markdown";
import { cn } from "@/lib/utils";
import { api } from "../../lib/api";
import { htmlToMarkdown, projectPicture } from "../../lib/mdHtml";

type Components = NonNullable<ComponentProps<typeof ChatcnMarkdown>["components"]>;

export function safeOpen(href?: string) {
  if (!href || !/^(https?:|mailto:)/i.test(href)) return;
  openUrl(href).catch(() => { /* no browser: nothing to do */ });
}

const hostOf = (url: string) => { try { return new URL(url).host; } catch { return url; } };

/** Set while a file of the project is shown: its pictures come from the project folder, through the same
 *  reader as every other file (nothing outside the folder). Model text has no such place. */
const PictureRoot = createContext<{ projectId: string; file: string } | null>(null);

function ProjectPicture({ projectId, path, alt }: { projectId: string; path: string; alt: string }) {
  const [src, setSrc] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    let gone = false;
    api.readProjectFile(projectId, path)
      .then((p) => { if (!gone) setSrc(p.kind === "image" && p.data && p.mime ? `data:${p.mime};base64,${p.data}` : null); })
      .catch(() => { if (!gone) setSrc(null); });
    return () => { gone = true; };
  }, [projectId, path]);
  if (src) return <img src={src} alt={alt} className="my-3 max-w-full rounded-md" />;
  return <span className="text-chatcn-fg-subtle" title={path}>{src === null ? `${alt || path} (picture not found)` : alt || path}</span>;
}

function Picture({ src, alt }: { src: string; alt?: string }) {
  const root = useContext(PictureRoot);
  const path = root ? projectPicture(src, root.file) : null;
  if (root && path) return <ProjectPicture projectId={root.projectId} path={path} alt={alt?.trim() ?? ""} />;
  return <span className="text-chatcn-fg-subtle">{alt?.trim() || src || "image"}</span>;
}

const components: Components = {
  a: ({ href, children, className, node: _node, ...rest }: ComponentProps<"a"> & { node?: unknown }) => {
    const url = typeof href === "string" ? href : "";
    const external = /^(https?:|mailto:)/i.test(url);
    return (
      <a
        {...rest}
        href={external ? url : undefined}
        title={url || undefined}
        className={cn("text-chatcn-fg underline decoration-chatcn-border-strong underline-offset-[3px] hover:decoration-chatcn-fg", className)}
        onClick={(e: MouseEvent) => { e.preventDefault(); safeOpen(url); }}
      >
        {children}
      </a>
    );
  },
  img: ({ src, alt }: ComponentProps<"img"> & { node?: unknown }) => {
    const url = typeof src === "string" ? src : "";
    const label = alt?.trim() || hostOf(url) || "image";
    if (/^data:image\//i.test(url)) return <img src={url} alt={alt ?? ""} className="my-3 max-w-full rounded-md" />;
    if (!/^https?:/i.test(url)) return <Picture src={url} alt={alt} />;
    return (
      <a
        href={url}
        title={`Picture from ${hostOf(url)}, not loaded. Opens in your browser.`}
        onClick={(e) => { e.preventDefault(); safeOpen(url); }}
        className="inline-flex items-center gap-1 text-chatcn-fg-muted underline decoration-chatcn-border-strong underline-offset-[3px]"
      >
        <ImageOff aria-hidden className="size-3.5" />
        {label}
      </a>
    );
  },
};

const CODE_BLOCK = { collapseAfter: 24 } as const;

/**
 * Model text as Markdown. `streaming` heals unfinished syntax and shows the caret; `size="sm"` is
 * the 13px used for narration between steps and sub-agent answers.
 */
const DOLLAR_MATH = { singleDollar: true };

export const Markdown = memo(function Markdown({ text, streaming = false, announce = false, size = "md", className, dollarMath = false }: {
  text: string; streaming?: boolean;
  /** Read the text to screen readers once, when streaming ends (the answer that ends a turn). */
  announce?: boolean;
  size?: "sm" | "md"; className?: string;
  /** Also read $x$ as a formula. For files; in answers a dollar is more often money. */
  dollarMath?: boolean;
}) {
  return (
    <ChatcnMarkdown
      math={dollarMath ? DOLLAR_MATH : true}
      streaming={streaming}
      announce={announce}
      caret={streaming}
      components={components}
      codeBlock={CODE_BLOCK}
      className={cn(size === "sm" && "chatcn-text-13 [&_p]:leading-5", className)}
    >
      {text}
    </ChatcnMarkdown>
  );
});

/** A Markdown file of the project: its harmless HTML as Markdown, its pictures from the project folder. */
export function FileMarkdown({ projectId, file, text }: { projectId: string; file: string; text: string }) {
  return (
    <PictureRoot.Provider value={{ projectId, file }}>
      <Markdown text={htmlToMarkdown(text)} dollarMath />
    </PictureRoot.Provider>
  );
}
