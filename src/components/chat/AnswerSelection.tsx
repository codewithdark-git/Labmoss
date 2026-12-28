// Selected text in an answer gets chatcn's SelectionToolbar: Ask puts the quote and the question
// in this chat's composer, Explain sends "Explain this:" with the quote, Copy copies it.
import { useRef, type MouseEvent, type ReactNode } from "react";
import { SelectionToolbar, type SelectionToolbarAction } from "@/components/ui/chatcn/selection-toolbar";
import { CircleHelpIcon, CopyIcon, MessageSquareIcon } from "@/lib/chatcn-icons";
import { quoteBlock, useComposerBridge } from "../../lib/composerBridge";

const ACTIONS: SelectionToolbarAction[] = [
  { id: "ask", label: "Ask", icon: <MessageSquareIcon /> },
  { id: "explain", label: "Explain", icon: <CircleHelpIcon /> },
  { id: "copy", label: "Copy", icon: <CopyIcon /> },
];

export function AnswerSelection({ chatId, disabled, className, children, onClickCapture }: {
  chatId: string; disabled?: boolean; className?: string; children: ReactNode;
  onClickCapture?: (e: MouseEvent<HTMLDivElement>) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const insert = useComposerBridge.getState().insert;
  return (
    <div ref={ref} className={className} onClickCapture={onClickCapture}>
      {children}
      <SelectionToolbar
        target={ref}
        actions={ACTIONS}
        disabled={disabled}
        askPlaceholder="Ask about this…"
        onAsk={(question, sel) => insert(chatId, quoteBlock(sel.text) + question.trim())}
        onAction={(action, sel) => {
          if (action === "explain") insert(chatId, `Explain this:\n${quoteBlock(sel.text)}`, { send: true });
        }}
      />
    </div>
  );
}
