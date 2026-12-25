// Written by scripts/themes.py: the colour themes and what their preview shows
// (sidebar, page, buttons, second colour).
export type Swatch = [string, string, string, string];
export const PALETTES: { id: string; label: string; light: Swatch; dark: Swatch }[] = [
  { id: "moss", label: "Moss", light: ["#ebf3ec", "#fafdfa", "#0b8644", "#0a8282"], dark: ["#0b100c", "#121813", "#0b8644", "#53d4d4"] },
  { id: "ocean", label: "Ocean", light: ["#e5f2fb", "#f9fcff", "#057bb5", "#05837e"], dark: ["#071015", "#0e171d", "#057bb5", "#56d5ce"] },
  { id: "orchid", label: "Orchid", light: ["#f3edf8", "#fdfbfe", "#9a59be", "#a74e7c"], dark: ["#100c14", "#18141c", "#9a59be", "#fb9ac9"] },
  { id: "ember", label: "Ember", light: ["#f8eee9", "#fffbf9", "#bf5425", "#946900"], dark: ["#130d0a", "#1b1411", "#bf5425", "#e6b55d"] },
  { id: "midnight", label: "Midnight", light: ["#eceffe", "#fbfcfe", "#636ad4", "#885aa9"], dark: ["#0b0e18", "#131520", "#636ad4", "#d7a6fb"] },
  { id: "graphite", label: "Graphite", light: ["#f1f0ee", "#fcfcfb", "#636fbd", "#257b9f"], dark: ["#0f0e0d", "#161614", "#636fbd", "#79caf0"] },
];
