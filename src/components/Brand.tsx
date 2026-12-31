// The Labmoss mark and wordmark, for the title bar.
import { Moss } from "./mission/Presence";
import { cn } from "./ui";

/** Brand mark: the moss character on its dark tile. The colours are the brand's own and do not follow the theme.
 *  The same drawing is public/logo.svg and the app icon. It stands still: what the agent does is said elsewhere. */
export function BrandMark({ className }: { className?: string }) {
  return (
    <span aria-hidden className={cn("pointer-events-none flex size-5 shrink-0 items-center justify-center rounded-[23%] bg-[#131a16] shadow-[inset_0_0_0_1px_#2a3a31]", className)}>
      <Moss mood="rest" still className="size-[82%]" tone="text-[#6fdc97]" />
    </span>
  );
}

/** Mark plus the 13px semibold wordmark. `className` sets the row's layout (height, padding). */
export default function Brand({ className }: { className?: string }) {
  return (
    <div className={cn("flex select-none items-center gap-2", className)}>
      <BrandMark />
      <span className="pointer-events-none text-ui font-semibold text-fg">Labmoss</span>
    </div>
  );
}
