// Shared wording for the Kaggle weekly GPU quota, so Home, the Overview panel and Settings say the same thing.
import type { KaggleQuota } from "./api";

/** Where the quota came from. Only problems get colour, so "Estimated" stays neutral. */
export const QUOTA_SOURCE: Record<KaggleQuota["source"], { label: string; tone: "good" | "warn" | "neutral"; hint: string }> = {
  cli: { label: "Live", tone: "good", hint: "Read live from your Kaggle account." },
  estimate: { label: "Estimated", tone: "neutral", hint: "Estimated from the Kaggle runs Labmoss launched this week." },
  unavailable: { label: "Not reported", tone: "neutral", hint: "Kaggle did not report a quota." },
};

/** When the quota resets ("Mon 03:00 PM"); the raw string if it is not a date, null if missing. */
export function resetText(s?: string | null) {
  if (!s) return null;
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return s;
  return d.toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" });
}
