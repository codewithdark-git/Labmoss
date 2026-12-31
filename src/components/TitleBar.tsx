// The window's own title bar, in place of the Windows frame: brand on the left, window buttons on the
// right, drag anywhere between. It sits on the chrome colour, so the window reads as one surface.
import { useEffect, useState, type ReactNode } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { isTauri } from "@tauri-apps/api/core";
import Brand from "./Brand";
import { PanelLeft } from "lucide-react";
import { useApp } from "../lib/store";
import { useJobs } from "./home/live";
import { IconButton, cn } from "./ui";

/** 10px glyphs on the pixel grid, so the 1px strokes stay sharp. */
function Glyph({ children }: { children: ReactNode }) {
  return (
    <svg aria-hidden viewBox="0 0 10 10" className="size-2.5" fill="none" stroke="currentColor" strokeWidth="1">{children}</svg>
  );
}

/** The full bar height is the target (so the screen corner closes a maximized window); only the inner tile lights up. */
function WindowButton({ label, danger, onClick, children }: { label: string; danger?: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      tabIndex={-1}
      aria-label={label}
      title={label}
      onClick={onClick}
      className="group flex h-full w-9 items-center justify-center last:w-10 last:pr-1"
    >
      <span
        className={cn(
          "flex h-7 w-8 items-center justify-center rounded-lg transition-colors duration-150",
          danger
            ? "group-hover:bg-danger group-hover:text-bg group-active:opacity-80"
            : "group-hover:bg-chrome-selected group-hover:text-fg group-active:bg-surface-3",
        )}
      >
        {children}
      </span>
    </button>
  );
}

/** Puts the sidebar away or back. While it is away a dot tells that a chat needs the person. */
function SidebarButton() {
  const open = useApp((s) => s.sidebar);
  const shown = useApp((s) => s.hasSidebar);
  const toggle = useApp((s) => s.toggleSidebar);
  const needs = useJobs().jobs.some((j) => j.state === "needs");
  useEffect(() => {
    if (!shown) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.code === "KeyB" && !(e.target as HTMLElement | null)?.closest?.("[data-terminal], .xterm")) { e.preventDefault(); if (!e.repeat) toggle(); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [shown, toggle]);
  if (!shown) return null;
  return (
    <span className="relative ml-2 flex">
      <IconButton label={open ? "Hide the sidebar" : "Show the sidebar"} shortcut={["Ctrl", "B"]} aria-expanded={open} tipSide="bottom" tipAlign="start" className="text-fg-subtle hover:bg-chrome-hover active:bg-chrome-selected aria-expanded:bg-transparent aria-expanded:hover:bg-chrome-hover" onClick={toggle}>
        <PanelLeft />
      </IconButton>
      {!open && needs && <span role="status" className="pointer-events-none absolute right-1 top-1 size-1.5 rounded-full bg-warn"><span className="sr-only">A chat needs you</span></span>}
    </span>
  );
}

export default function TitleBar() {
  const [maximized, setMaximized] = useState(false);
  const [focused, setFocused] = useState(true);

  useEffect(() => {
    if (!isTauri()) return;
    const w = getCurrentWindow();
    let gone = false;
    const stops: (() => void)[] = [];
    const keep = (p: Promise<() => void>) => void p.then((stop) => (gone ? stop() : stops.push(stop))).catch(() => {});
    const read = () => void w.isMaximized().then((m) => { if (!gone) setMaximized(m); }).catch(() => {});
    read();
    keep(w.onResized(read));
    keep(w.onFocusChanged((e) => setFocused(e.payload)));
    return () => { gone = true; stops.forEach((stop) => stop()); };
  }, []);

  return (
    // Above dialogs: the window can always be moved, minimized or closed.
    <header data-tauri-drag-region className="relative z-[60] flex h-9 shrink-0 select-none items-center bg-chrome">
      <Brand className={cn("pointer-events-none h-full pl-4 transition-opacity duration-150", !focused && "opacity-60")} />
      <SidebarButton />
      {isTauri() && (
        <div role="group" aria-label="Window" className={cn("ml-auto flex h-full transition-colors duration-150", focused ? "text-fg-muted" : "text-fg-subtle")}>
          <WindowButton label="Minimize" onClick={() => void getCurrentWindow().minimize()}>
            <Glyph><path d="M0 5.5h10" /></Glyph>
          </WindowButton>
          <WindowButton label={maximized ? "Restore" : "Maximize"} onClick={() => void getCurrentWindow().toggleMaximize()}>
            <Glyph>
              {maximized
                ? <><rect x="0.5" y="2.5" width="7" height="7" rx="1.5" /><path d="M2.5 .5h5a2 2 0 0 1 2 2v5" /></>
                : <rect x="0.5" y="0.5" width="9" height="9" rx="1.5" />}
            </Glyph>
          </WindowButton>
          {/* Goes through the close request, so active work still asks first. */}
          <WindowButton label="Close" danger onClick={() => void getCurrentWindow().close()}>
            <Glyph><path d="M.5 .5l9 9M9.5 .5l-9 9" /></Glyph>
          </WindowButton>
        </div>
      )}
    </header>
  );
}
