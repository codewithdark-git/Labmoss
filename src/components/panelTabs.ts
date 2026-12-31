// What the title bar, the shortcuts and the side panel share. Apart from the panel, which brings the terminal and the
// file viewer with it, so the first screen does not wait for them.
import { useSyncExternalStore } from "react";
import { FolderOpen, Globe, LayoutList, MessageCircleQuestion, SquareTerminal } from "lucide-react";
import { DRAWER_QUERY } from "../lib/oneplace";
import { useApp, type PanelTab } from "../lib/store";

/** The panel tabs and their shortcuts: the one table the top bar, the close button and App's key handler read. */
export const PANEL_TABS: { id: PanelTab; label: string; icon: typeof FolderOpen; needsProject: boolean; shortcut: string[] }[] = [
  { id: "files", label: "Files", icon: FolderOpen, needsProject: true, shortcut: ["Ctrl", "Shift", "E"] },
  { id: "terminal", label: "Terminal", icon: SquareTerminal, needsProject: true, shortcut: ["Ctrl", "`"] },
  { id: "tasks", label: "Work", icon: LayoutList, needsProject: false, shortcut: ["Ctrl", "."] },
  { id: "ask", label: "Ask about a run", icon: MessageCircleQuestion, needsProject: false, shortcut: ["Ctrl", "Shift", "A"] },
  { id: "sources", label: "Sources", icon: Globe, needsProject: false, shortcut: ["Ctrl", "Shift", "S"] },
];

export const small = window.matchMedia(DRAWER_QUERY);
const onSmall = (f: () => void) => { small.addEventListener("change", f); return () => small.removeEventListener("change", f); };
/** The panel is open as a drawer: a window under 1200px has no room for it beside the page. */
export function useDrawer(): boolean {
  const narrow = useSyncExternalStore(onSmall, () => small.matches);
  return useApp((s) => s.panel !== null) && narrow;
}
