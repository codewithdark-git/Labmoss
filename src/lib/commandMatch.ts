/** Which commands fit the words typed, in the given order of groups; without words, a short start list. */
export interface Matchable { group: string; label: string; hint?: string }

const PER_GROUP = 6;

export function matchCommands<T extends Matchable>(all: T[], query: string): T[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const counts = new Map<string, number>();
  // Asked for something: the best group first, so Enter does what was typed.
  const scored = all
    .map((c) => ({ c, s: score(c, words) }))
    .filter((x) => x.s > 0);
  const best = new Map<string, number>();
  for (const { c, s } of scored) best.set(c.group, Math.max(best.get(c.group) ?? 0, s));
  const order = [...new Set(all.map((c) => c.group))];
  scored.sort((a, b) =>
    a.c.group === b.c.group
      ? b.s - a.s
      : (best.get(b.c.group) ?? 0) - (best.get(a.c.group) ?? 0) || order.indexOf(a.c.group) - order.indexOf(b.c.group));
  return scored
    .filter(({ c }) => {
      const n = (counts.get(c.group) ?? 0) + 1;
      counts.set(c.group, n);
      return n <= (words.length ? 20 : PER_GROUP);
    })
    .map((x) => x.c);
}

function score(c: Matchable, words: string[]): number {
  if (!words.length) return 1;
  const label = c.label.toLowerCase();
  const rest = `${c.group} ${c.hint ?? ""}`.toLowerCase();
  let s = 0;
  for (const w of words) {
    if (label.startsWith(w)) s += 4;
    else if (new RegExp(`(^|[^a-z0-9])${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`).test(label)) s += 3;
    else if (label.includes(w)) s += 2;
    else if (rest.includes(w)) s += 1;
    else return 0;
  }
  return s;
}
