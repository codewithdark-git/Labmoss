// Addresses from tools, models and fetched pages are untrusted. Only plain web links become links:
// a javascript:, data:, file: or custom-scheme address is shown as text and never opened.

/** The address when it is an http(s) URL, else undefined. */
export function webUrl(url: string | null | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const p = new URL(url.trim()).protocol;
    return p === "http:" || p === "https:" ? url.trim() : undefined;
  } catch {
    return undefined;
  }
}

/** The address when it is an http(s) or mailto: URL (what the system browser or mail app may open). */
export function openableUrl(url: string | null | undefined): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url.trim()).protocol === "mailto:" ? url.trim() : webUrl(url);
  } catch {
    return undefined;
  }
}
