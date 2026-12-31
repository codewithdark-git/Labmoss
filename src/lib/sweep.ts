// Turning one command into several (a sweep), and saying how commands differ. No dependencies, tested.

export interface Variant { command: string; label: string }

/** Most runs one sweep may start. */
export const SWEEP_MAX = 24;

/** `{a,b,c}` groups of a command: at least two choices, no spaces around them needed, no nesting. */
const GROUP = /\{([^{}]*,[^{}]*)\}/g;

/** What the choice belongs to: the flag before it (`--lr {…}`, `--lr={…}`, `lr={…}`), else its position. */
function nameBefore(before: string, n: number): string {
  const m = /(?:(?:^|\s)--?([A-Za-z_][\w.-]*)[=\s]+|(?:^|\s)([A-Za-z_][\w.-]*)=)["']?$/.exec(before);
  return m ? m[1] ?? m[2] : `v${n}`;
}

/**
 * Every combination of the `{a,b}` groups in a command. A command without groups gives one variant with
 * an empty label. More than `SWEEP_MAX` combinations gives `null`: the caller says so.
 */
export function expandSweep(command: string): Variant[] | null {
  const groups: { at: number; len: number; choices: string[]; name: string }[] = [];
  for (const m of command.matchAll(GROUP)) {
    const choices = m[1].split(",").map((c) => c.trim());
    // `${a,b}` is a shell variable form, and an empty choice is almost always a mistake.
    if (command[m.index - 1] === "$" || choices.some((c) => !c)) continue;
    groups.push({ at: m.index, len: m[0].length, choices: [...new Set(choices)], name: nameBefore(command.slice(0, m.index), groups.length + 1) });
  }
  if (!groups.length) return [{ command, label: "" }];
  const total = groups.reduce((n, g) => n * g.choices.length, 1);
  if (total > SWEEP_MAX) return null;
  const out: Variant[] = [];
  const pick = new Array<number>(groups.length).fill(0);
  for (let i = 0; i < total; i++) {
    let cmd = "", from = 0;
    groups.forEach((g, k) => { cmd += command.slice(from, g.at) + g.choices[pick[k]]; from = g.at + g.len; });
    out.push({ command: cmd + command.slice(from), label: groups.map((g, k) => `${g.name}=${g.choices[pick[k]]}`).join(" ") });
    // Count up with the last group fastest, so runs come in the order the choices were written.
    for (let k = groups.length - 1; k >= 0; k--) {
      if (++pick[k] < groups[k].choices.length) break;
      pick[k] = 0;
    }
  }
  return out;
}

/** A command as words; quotes keep words together. */
function words(command: string): string[] {
  return (command.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((w) => w.replace(/^(["'])(.*)\1$/, "$2"));
}

/** Named settings of a command (`--lr 3e-4`, `--lr=3e-4`, `lr=3e-4`, `--amp`) and the other words. */
export function settings(command: string): Map<string, string> {
  const out = new Map<string, string>();
  const w = words(command);
  let free = 0;
  for (let i = 0; i < w.length; i++) {
    // `python -c "code"`: the code is one thing, not a setting named c.
    if (w[i] === "-c" && i > 0 && /python/i.test(w[i - 1]) && i + 1 < w.length) {
      const code = w[++i].replace(/\s+/g, " ").trim();
      out.set(`#${free++}`, code.length > 60 ? `${code.slice(0, 59)}…` : code);
      continue;
    }
    const eq = /^(?:--?)?([A-Za-z_][\w.-]*)=(.*)$/.exec(w[i]);
    if (eq) { out.set(eq[1], eq[2]); continue; }
    const flag = /^--?([A-Za-z_][\w.-]*)$/.exec(w[i]);
    if (flag) {
      const next = w[i + 1];
      if (next != null && !/^--?[A-Za-z_]/.test(next)) { out.set(flag[1], next); i++; } else out.set(flag[1], "on");
      continue;
    }
    out.set(`#${free++}`, w[i]);
  }
  return out;
}

/** For each command, only what it does differently from the others: "lr=3e-4 bs=64". Empty when all are the same. */
export function commandDiffs(commands: string[]): string[] {
  const maps = commands.map(settings);
  const keys = [...new Set(maps.flatMap((m) => [...m.keys()]))];
  const differing = keys.filter((k) => new Set(maps.map((m) => m.get(k) ?? "")).size > 1);
  return maps.map((m) => differing.map((k) => {
    const v = m.get(k);
    return k.startsWith("#") ? v ?? "" : v == null ? `no ${k}` : v === "on" ? k : `${k}=${v}`;
  }).filter(Boolean).join(" "));
}

/** Lower is better for losses and errors, higher for everything else. */
export const lowerIsBetter = (metric: string) => /loss|err|perplex|ppl|mse|mae|rmse|wer|cer|fid|nll|bpd|bpc|distance|regret/i.test(metric);

/** A command as one line: a line that ends in \\, ` or ^ goes on, and other line breaks become spaces, as in a one-line field. */
export const oneLine = (text: string) => text.replace(/[ \t]*[\\`^][ \t]*\r?\n[ \t]*/g, " ").replace(/\r?\n/g, " ");

const isLoss = (k: string) => /loss/.test(k) || k.split(/[_/\-. ]/).some((w) => ["nll", "perplexity", "ppl"].includes(w));
const isScore = (k: string) => k.split(/[_/\-. ]/).some((w) => ["acc", "f1", "auc", "bleu", "rouge", "iou", "map", "recall", "precision"].some((p) => w.startsWith(p)));

/**
 * A configuration value that a script logs next to its results (lr, epoch, stage, clip length, batch size): more or
 * less of it is never "better", and it is drawn as it was set. The same rule as `is_setting` in compare.rs.
 */
export function isSetting(key: string): boolean {
  const k = key.toLowerCase();
  if (isLoss(k)) return false;
  const w = k.split(/[_/\-. ]/).filter(Boolean);
  const has = (...any: string[]) => any.some((x) => w.includes(x));
  const pair = (a: string, b: string) => w.some((x, i) => x === a && w[i + 1] === b);
  const size = has("len", "length", "size", "frames", "seconds", "tokens");
  return has("lr", "learningrate", "wd", "warmup", "seed", "momentum", "dropout", "bs", "batchsize")
    || pair("learning", "rate") || pair("weight", "decay") || (has("batch") && size)
    || (size && has("clip", "max", "seq", "sequence", "context", "block"))
    || k === "maxlen" || k === "seqlen" || pair("grad", "clip") || pair("clip", "grad") || (has("max") && has("grad") && has("norm"))
    // Where the run was, not how well it did. "stage2_acc" is a result of a stage.
    || ["step", "steps", "epoch", "epochs", "stage", "phase", "iteration", "iter"].includes(w[w.length - 1]);
}

/** The same for these runs: also every name that one of their commands sets, when it is not a loss or a score. */
export function isSettingOf(key: string, commands: string[]): boolean {
  if (isSetting(key)) return true;
  const plain = (s: string) => s.toLowerCase().replace(/-/g, "_");
  const k = key.toLowerCase();
  return !isLoss(k) && !isScore(k) && commands.some((c) => [...settings(c).keys()].some((s) => plain(s) === plain(key)));
}
