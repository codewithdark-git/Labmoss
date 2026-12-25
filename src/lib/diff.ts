// Line diff for the file viewer: what changed in a file since it was opened.
export interface DiffRow { kind: "same" | "add" | "del" | "gap"; text: string; /** Line number in the new text (old text for removed lines). */ n: number }

/** Beyond this many cell comparisons the changed middle is shown as one block. */
const MAX_CELLS = 4_000_000;

export function diffLines(before: string, after: string): DiffRow[] {
  const a = before.split(/\r?\n/), b = after.split(/\r?\n/);
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const out: DiffRow[] = [];
  const same = (i: number) => out.push({ kind: "same", text: b[i], n: i + 1 });
  const del = (i: number) => out.push({ kind: "del", text: a[i], n: i + 1 });
  const add = (i: number) => out.push({ kind: "add", text: b[i], n: i + 1 });
  for (let i = 0; i < pre; i++) same(i);
  const aEnd = a.length - suf, bEnd = b.length - suf;
  const h = aEnd - pre, w = bEnd - pre;
  if (h * w > MAX_CELLS) {
    for (let i = pre; i < aEnd; i++) del(i);
    for (let j = pre; j < bEnd; j++) add(j);
  } else {
    // Longest common subsequence of the part that differs.
    const L = new Uint32Array((h + 1) * (w + 1));
    for (let i = h - 1; i >= 0; i--) {
      for (let j = w - 1; j >= 0; j--) {
        L[i * (w + 1) + j] = a[pre + i] === b[pre + j]
          ? L[(i + 1) * (w + 1) + j + 1] + 1
          : Math.max(L[(i + 1) * (w + 1) + j], L[i * (w + 1) + j + 1]);
      }
    }
    let i = 0, j = 0;
    while (i < h || j < w) {
      if (i < h && j < w && a[pre + i] === b[pre + j]) { same(pre + j); i++; j++; }
      else if (i < h && (j >= w || L[(i + 1) * (w + 1) + j] >= L[i * (w + 1) + j + 1])) del(pre + i++);
      else add(pre + j++);
    }
  }
  for (let j = bEnd; j < b.length; j++) same(j);
  return out;
}

/** The rows of a unified diff (`git diff`); a "gap" stands for the unchanged lines between two hunks. */
export function parseUnified(diff: string): DiffRow[] {
  const out: DiffRow[] = [];
  let a = 0, b = 0, inHunk = false;
  const lines = diff.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  for (const raw of lines) {
    const l = raw.replace(/\r$/, "");
    const h = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(l);
    if (h) {
      a = Number(h[1]);
      b = Number(h[2]);
      if (inHunk || b > 1) out.push({ kind: "gap", text: h[3].trim(), n: b });
      inHunk = true;
    } else if (!inHunk || l.startsWith("\\")) continue;
    else if (l[0] === "+") out.push({ kind: "add", text: l.slice(1), n: b++ });
    else if (l[0] === "-") out.push({ kind: "del", text: l.slice(1), n: a++ });
    else if (l[0] === "…") out.push({ kind: "gap", text: l, n: b });
    else { out.push({ kind: "same", text: l.slice(1), n: b++ }); a++; }
  }
  return out;
}
