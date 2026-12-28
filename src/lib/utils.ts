import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

/** shadcn/ui's class helper: clsx plus Tailwind-aware merging (a later class wins). */
export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}
