// How many lines one answer changed in a file, from its first state to its last: an edit of an edit is
// not counted twice. The steps only hold pieces of the file, so pieces that build on each other are
// joined; with the whole file known (written or read in this answer) the count is exact.
// Pure, tested in tests/turnChanges.test.ts.
import { diffLines } from "./diff.ts";

export interface FileEdit {
  /** The new text of the whole file, for a write. */
  content?: string;
  /** The file did not exist before this write. */
  created?: boolean;
  /** Replacements, for an edit. */
  pairs?: { old: string; new: string; all?: boolean }[];
}
export interface LineCount { additions: number; deletions: number }

/** Lines added and removed between two texts; an empty text has no lines. */
export function countLines(before: string, after: string): LineCount {
  const a = before.replace(/\r?\n$/, ""), b = after.replace(/\r?\n$/, "");
  const size = (s: string) => (s === "" ? 0 : s.split("\n").length);
  if (a === "" || b === "") return { additions: size(b), deletions: size(a) };
  const rows = diffLines(a, b);
  return { additions: rows.filter((r) => r.kind === "add").length, deletions: rows.filter((r) => r.kind === "del").length };
}

const swap = (text: string, from: string, to: string, all?: boolean) => (all ? text.split(from).join(to) : text.replace(from, () => to));

/** Every replacement made in the whole text; null when one does not fit it. */
function applyAll(text: string, pairs: NonNullable<FileEdit["pairs"]>): string | null {
  for (const p of pairs) {
    if (!p.old || !text.includes(p.old)) return null;
    text = swap(text, p.old, p.new, p.all);
  }
  return text;
}

/** First to last. `before`: the file as it was, when it is known. */
export function turnChange(edits: FileEdit[], before?: string): LineCount {
  // The whole file, followed from step to step for as long as every step fits.
  let whole: string | null = before ?? null;
  let start: string | null = before ?? null;
  // Pieces of a file whose whole text is not known: what stood there first, and what stands there now.
  let pieces: { first: string; now: string }[] = [];
  for (const e of edits) {
    if (e.content !== undefined) {
      if (start === null) {
        // What it replaced is not known, so only the new lines can be counted.
        start = "";
        pieces = [];
      }
      whole = e.content;
      continue;
    }
    const pairs = (e.pairs ?? []).filter((p) => p.old || p.new);
    if (whole !== null) {
      const next = applyAll(whole, pairs);
      if (next !== null) { whole = next; continue; }
      // The file is not what we thought: count what is known up to here, and go on with pieces.
      if (start !== null) pieces.push({ first: start, now: whole });
      whole = null;
      start = null;
    }
    for (const p of pairs) {
      const inside = p.old ? pieces.find((x) => x.now.includes(p.old)) : undefined;
      if (inside) { inside.now = swap(inside.now, p.old, p.new, p.all); continue; }
      // It covers text that earlier steps wrote: put back what stood there first.
      let first = p.old;
      const covered = pieces.filter((x) => x.now.trim() && first.includes(x.now) && ((first = swap(first, x.now, x.first)), true));
      pieces = pieces.filter((x) => !covered.includes(x));
      pieces.push({ first, now: p.new });
    }
  }
  const all = [...(whole !== null && start !== null ? [{ first: start, now: whole }] : []), ...pieces].map((x) => countLines(x.first, x.now));
  return { additions: all.reduce((n, c) => n + c.additions, 0), deletions: all.reduce((n, c) => n + c.deletions, 0) };
}
