// One "…" menu for a chat, shared by the sidebar row and the top bar: Rename, any extra items the
// host adds (the top bar adds Project settings and Open in terminal), then "Delete chat…", which
// turns the menu into a confirm: "Delete this chat?" / Cancel / Delete chat.
import { useEffect, useId, useState, type ReactNode } from "react";
import { MoreHorizontal, Pencil, Trash2 } from "lucide-react";
import { errText, type Chat } from "../lib/api";
import { useChats } from "../lib/chats";
import { MenuItem, MenuSeparator, Popover } from "./PermissionPicker";
import { Button } from "./ui";

export default function ChatMenu({
  chat, onRename, open: openProp, onOpenChange, side = "bottom", align = "end",
  trigger, triggerLabel = "Chat actions", triggerTitle, triggerClass, className, panelClass = "w-56", extra, onError,
}: {
  chat: Chat;
  /** Start renaming in place (the host owns the title editor). */
  onRename: () => void;
  /** Controlled open state (optional). */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  side?: "top" | "bottom";
  align?: "start" | "end";
  /** Trigger content; defaults to a 16px "…" icon. */
  trigger?: ReactNode;
  triggerLabel?: string;
  triggerTitle?: string;
  /** Extra trigger classes (merged last). The trigger is a square icon trigger. */
  triggerClass?: string;
  /** Popover wrapper classes. */
  className?: string;
  /** Menu width while showing items; the confirm is always w-64. */
  panelClass?: string;
  /** Host items between Rename and Delete chat…; call `close` when one is chosen. */
  extra?: (close: () => void) => ReactNode;
  /** Where a delete error goes; defaults to the chat list's error line. */
  onError?: (message: string) => void;
}) {
  const [openState, setOpenState] = useState(false);
  const open = openProp ?? openState;
  const setOpen = (o: boolean) => { if (openProp == null) setOpenState(o); onOpenChange?.(o); };
  const [confirming, setConfirming] = useState(false);
  const titleId = useId();
  useEffect(() => { if (!open) setConfirming(false); }, [open]);
  useEffect(() => { setConfirming(false); }, [chat.id]);

  const close = () => setOpen(false);
  const remove = async () => {
    close();
    try { await useChats.getState().remove(chat.id); }
    catch (e) {
      const msg = `Could not delete the chat: ${errText(e)}`;
      if (onError) onError(msg); else useChats.getState().setError(msg);
    }
  };

  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      side={side}
      align={align}
      triggerLabel={triggerLabel}
      triggerTitle={triggerTitle}
      triggerSize="icon"
      triggerClass={triggerClass}
      className={className}
      trigger={trigger ?? <MoreHorizontal className="size-4" />}
      panelClass={confirming ? "w-64" : panelClass}
    >
      {confirming ? (
        <div role="group" aria-labelledby={titleId} className="p-2">
          <div id={titleId} className="text-ui font-medium text-fg">Delete this chat?</div>
          <div className="mt-0.5 text-xs leading-snug text-fg-muted">Its messages are removed. This cannot be undone.</div>
          <div className="mt-3 flex justify-end gap-1.5">
            <Button size="sm" variant="ghost" autoFocus onClick={() => setConfirming(false)}>Cancel</Button>
            <Button size="sm" variant="danger" onClick={() => void remove()}>Delete chat</Button>
          </div>
        </div>
      ) : (
        <>
          <MenuItem icon={<Pencil />} label="Rename" onSelect={() => { close(); onRename(); }} />
          {extra?.(close)}
          <MenuSeparator />
          <MenuItem icon={<Trash2 className="text-danger" />} tone="danger" label="Delete chat…" onSelect={() => setConfirming(true)} />
        </>
      )}
    </Popover>
  );
}
