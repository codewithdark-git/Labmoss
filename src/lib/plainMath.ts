// LaTeX in titles and abstracts (arXiv) as plain text people can read: "$\\alpha$-divergence" becomes
// "α-divergence". Only for running text; formulas in answers are drawn with KaTeX.
const SYMBOL: Record<string, string> = {
  alpha: "α", beta: "β", gamma: "γ", delta: "δ", epsilon: "ε", varepsilon: "ε", zeta: "ζ", eta: "η", theta: "θ", vartheta: "ϑ", iota: "ι", kappa: "κ",
  lambda: "λ", mu: "μ", nu: "ν", xi: "ξ", pi: "π", rho: "ρ", sigma: "σ", tau: "τ", upsilon: "υ", phi: "φ", varphi: "φ", chi: "χ", psi: "ψ", omega: "ω",
  Gamma: "Γ", Delta: "Δ", Theta: "Θ", Lambda: "Λ", Xi: "Ξ", Pi: "Π", Sigma: "Σ", Phi: "Φ", Psi: "Ψ", Omega: "Ω",
  times: "×", cdot: "·", pm: "±", mp: "∓", leq: "≤", le: "≤", geq: "≥", ge: "≥", neq: "≠", ne: "≠", approx: "≈", sim: "~", simeq: "≃", equiv: "≡", propto: "∝",
  ll: "≪", gg: "≫", infty: "∞", in: "∈", notin: "∉", subset: "⊂", subseteq: "⊆", cup: "∪", cap: "∩", to: "→", rightarrow: "→", leftarrow: "←", Rightarrow: "⇒",
  mapsto: "↦", partial: "∂", nabla: "∇", sum: "∑", prod: "∏", int: "∫", forall: "∀", exists: "∃", ell: "ℓ", ldots: "…", dots: "…", cdots: "⋯", star: "*", ast: "*",
  circ: "∘", otimes: "⊗", oplus: "⊕", dagger: "†", langle: "⟨", rangle: "⟩", lVert: "‖", rVert: "‖", Vert: "‖", mid: "|", quad: " ", qquad: " ",
  log: "log", ln: "ln", exp: "exp", min: "min", max: "max", arg: "arg", argmin: "argmin", argmax: "argmax", sin: "sin", cos: "cos", tanh: "tanh", lim: "lim", Pr: "Pr", det: "det",
};
const UP: Record<string, string> = { "0": "⁰", "1": "¹", "2": "²", "3": "³", "4": "⁴", "5": "⁵", "6": "⁶", "7": "⁷", "8": "⁸", "9": "⁹", "+": "⁺", "-": "⁻", n: "ⁿ", i: "ⁱ", "(": "⁽", ")": "⁾" };
const DOWN: Record<string, string> = { "0": "₀", "1": "₁", "2": "₂", "3": "₃", "4": "₄", "5": "₅", "6": "₆", "7": "₇", "8": "₈", "9": "₉", "+": "₊", "-": "₋" };

const small = (s: string, map: Record<string, string>, mark: string) => ([...s].every((c) => map[c]) ? [...s].map((c) => map[c]).join("") : s.length > 1 ? `${mark}(${s})` : `${mark}${s}`);

function formula(src: string): string {
  let s = src;
  // Innermost groups first, a few rounds deep.
  for (let i = 0; i < 6; i++) {
    const before = s;
    s = s
      .replace(/\\(?:mathbb|mathcal|mathbf|mathrm|mathit|mathsf|mathtt|mathfrak|boldsymbol|bm|text|textbf|textit|textrm|texttt|textsc|emph|operatorname\*?|hat|tilde|bar|vec|widehat|widetilde|overline|underline)\s*\{([^{}]*)\}/g, "$1")
      .replace(/\\(?:t|d)?frac\s*\{([^{}]*)\}\s*\{([^{}]*)\}/g, "$1/$2")
      .replace(/\\sqrt\s*\{([^{}]*)\}/g, "√($1)");
    if (s === before) break;
  }
  return s
    .replace(/\\(?:left|right|big|Big|bigl|bigr|displaystyle|textstyle|rm|bf|it|limits|nolimits)(?![A-Za-z])/g, "")
    .replace(/\\([A-Za-z]+)/g, (_, name: string) => SYMBOL[name] ?? name)
    .replace(/\\([%$&#_{}])/g, "$1")
    .replace(/\\[,;:! ]/g, " ")
    .replace(/\^\s*(?:\{([^{}]*)\}|(\S))/g, (_, a?: string, b?: string) => small((a ?? b ?? "").trim(), UP, "^"))
    .replace(/_\s*(?:\{([^{}]*)\}|(\S))/g, (_, a?: string, b?: string) => small((a ?? b ?? "").trim(), DOWN, "_"))
    .replace(/[{}]/g, "")
    .replace(/~/g, src.includes("~") ? " " : "~")
    .replace(/\s+/g, " ")
    .trim();
}

export function plainMath(text: string): string {
  if (!/[$\\]/.test(text)) return text;
  return text
    .replace(/\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]|\\\(([\s\S]+?)\\\)/g, (_, a?: string, b?: string, c?: string) => formula(a ?? b ?? c ?? ""))
    // A price is not a formula: "$5 and $10" has a space before the second sign.
    .replace(/(^|[^\\$])\$(?!\s)([^$\n]*?[^\s\\$])\$(?!\d)/g, (_, before: string, f: string) => before + formula(f))
    .replace(/\{\\(?:it|bf|em|tt|sc|rm)\s+([^{}]*)\}/g, "$1")
    .replace(/\s*~?\\cite[a-z]*\*?(?:\[[^\]]*\])*\{[^{}]*\}/g, "")
    .replace(/\\(?:emph|textbf|textit|texttt|textsc|text)\{([^{}]*)\}/g, "$1")
    .replace(/\\([%$&#_])/g, "$1");
}
