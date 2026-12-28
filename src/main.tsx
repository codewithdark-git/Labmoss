import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import "./index.css";
import "katex/dist/katex.min.css";
import { configureMath } from "./components/ui/chatcn/math";
import { applyStoredLook } from "./lib/theme";
import { Toaster } from "./components/ui/sonner";
import { TooltipProvider } from "./components/ui/tooltip";

applyStoredLook();

/** A page that fails to draw shows what went wrong and a way back, instead of an empty window. */
// KaTeX CSS is bundled above; math never fetches it from a CDN.
configureMath({ stylesheet: false });

class Whole extends React.Component<{ children: React.ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) { return { error }; }
  componentDidCatch(error: Error, info: React.ErrorInfo) { console.error("[labmoss] page failed", error, info.componentStack); }
  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <div className="flex h-screen flex-col items-center justify-center gap-3 bg-bg px-8 text-center text-fg">
        <div className="text-base font-semibold">This page could not be shown</div>
        <div className="max-w-md text-[13px] text-fg-muted">Your runs and chats are safe: they keep going in the background. Reload to carry on.</div>
        <pre className="max-h-32 max-w-xl overflow-auto whitespace-pre-wrap rounded-lg bg-surface-2 px-3 py-2 text-left font-mono text-[11px] text-fg-subtle">{String(error.message || error)}</pre>
        <button type="button" className="h-8 rounded-lg bg-fg px-3 text-[13px] font-medium text-bg transition-transform duration-150 active:scale-[0.97]" onClick={() => window.location.reload()}>Reload</button>
      </div>
    );
  }
}

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <TooltipProvider>
      <Whole><App /></Whole>
      <Toaster position="bottom-right" />
    </TooltipProvider>
  </React.StrictMode>,
);
