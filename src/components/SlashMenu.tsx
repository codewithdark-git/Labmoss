// A skill or agent picked for a message with the / menu, as a chip in the sent message. The menu
// itself is chatcn's slash menu inside the composer's rich editor (components/Composer.tsx).
import { BookOpen, Bot, X } from "lucide-react";
import type { Mention } from "../lib/mentions";
import { IconButton, cn } from "./ui";

export function MentionChip({ m, onRemove }: { m: Mention; onRemove?: () => void }) {
  const Icon = m.kind === "agent" ? Bot : BookOpen;
  return (
    <span className={cn("inline-flex h-7 max-w-[240px] items-center gap-1.5 rounded-md bg-surface-2 text-xs text-fg-muted", onRemove ? "pl-2 pr-0.5" : "px-2")} title={m.kind === "agent" ? "Agent" : "Skill"}>
      <Icon aria-hidden className="size-3.5 shrink-0 text-fg-subtle" />
      <span className="truncate">{m.name}</span>
      {onRemove && (
        <IconButton label={`Remove ${m.name}`} tip="Remove" size="sm" onClick={onRemove} className="text-fg-subtle hover:bg-surface-3"><X /></IconButton>
      )}
    </span>
  );
}
