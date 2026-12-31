import { clsx, type ClassValue } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

/** The app's own text sizes (index.css), so that a size does not take the text colour away. */
const twMerge = extendTailwindMerge({ extend: { classGroups: { "font-size": [{ text: ["micro", "ui", "read", "title", "page"] }] } } });

/** shadcn/ui's class helper: clsx plus Tailwind-aware merging (a later class wins). */
export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}
