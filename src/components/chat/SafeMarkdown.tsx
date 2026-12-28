// The one Markdown renderer for model text in Labmoss: chatcn Markdown (Streamdown, KaTeX math,
// Shiki code, Mermaid) with the app's safety rules on top.
// - Links never navigate the app window: http(s) and mailto open in the system browser, others are inert.
// - A picture from the web never loads by itself (that would tell its server the text was read):
//   it shows as a link with its address.
// - Raw HTML stays text (rehype-raw is off in chatcn/markdown.tsx).
// - KaTeX's stylesheet is bundled (main.tsx), never fetched from a CDN.
import { memo, type ComponentProps, type MouseEvent } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { ImageOff } from "lucide-react";
import { Markdown as ChatcnMarkdown } from "@/components/ui/chatcn/markdown";
import { cn } from "@/lib/utils";

type Components = NonNullable<ComponentProps<typeof ChatcnMarkdown>["components"]>;

export function safeOpen(href?: string) {
  if (!href || !/^(https?:|mailto:)/i.test(href)) return;
  openUrl(href).catch(() => { /* no browser: nothing to do */ });
}

const hostOf = (url: string) => { try { return new URL(url).host; } catch { return url; } };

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
    if (!/^https?:/i.test(url)) return <span className="text-chatcn-fg-subtle">{label}</span>;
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
export const Markdown = memo(function Markdown({ text, streaming = false, announce = false, size = "md", className }: {
  text: string; streaming?: boolean;
  /** Read the text to screen readers once, when streaming ends (the answer that ends a turn). */
  announce?: boolean;
  size?: "sm" | "md"; className?: string;
}) {
  return (
    <ChatcnMarkdown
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
