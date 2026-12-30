// TUI palettes and provider identity — presentation only.
//
// Both palettes separate bright titles, body copy, muted metadata and section
// headings. Label inks retain contrast on normal and selected backgrounds. They
// are deliberately NOT src/web/ledger.mjs's COLORS: that palette is tuned
// for a white browser page, and the terminal's dark ground needs its own.
// What both surfaces DO share is the meaning behind a colour (accent =
// wants you, bad = failed, ok = ready), which lives in the state model, not
// here.

export const PALETTES = {
  dark: {
    bg: "#19191b",
    surface: "#222225",
    sidebar: "#19191b",
    field: "#302e34",
    title: "#f3f2ee",
    fg: "#deddd7",
    dim: "#b6b5ad",
    ghost: "#a9a8a2",
    heading: "#c8c6c1",
    code: "#a2d4ba",
    rule: "#59575c",
    accent: "#b5a3ff",
    key: "#d3c5ff",
    ok: "#a2d4ba",
    bad: "#ffa489",
    sel: "#353044"
  },
  light: {
    bg: "#f3f2ee",
    surface: "#fcfbf8",
    sidebar: "#f3f2ee",
    field: "#ffffff",
    title: "#171718",
    fg: "#363632",
    dim: "#565651",
    ghost: "#615f5a",
    heading: "#514d57",
    code: "#285d4f",
    rule: "#aaa8a1",
    accent: "#5734fa",
    key: "#4b359b",
    ok: "#285d4f",
    bad: "#943e27",
    sel: "#eae5ff"
  }
};

export function palette(theme) {
  return PALETTES[theme] ?? PALETTES.dark;
}

// --- provider identity -------------------------------------------------------
//
// The ledger row has room for two characters of provider, not twelve. The
// design fixes signatures for the built-in providers; a configured
// (ACP/command manifest) provider gets a derived one, because the TUI must
// be provider-agnostic — it may not have a table of every provider that can
// ever exist.
const NATIVE_SIGNATURES = {
  "claude-code": "CC",
  "deepseek-harness": "DS",
  codex: "CX",
  gemini: "GM",
  opencode: "OC"
};

// Initials of a two-word name ("Acme Agent" -> "AA"), else the first two
// letters of the id. Always exactly two characters, always upper case.
export function providerSignature(id, displayName = "") {
  if (!id) return "??";
  if (NATIVE_SIGNATURES[id]) return NATIVE_SIGNATURES[id];
  const words = String(displayName || id)
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean);
  const sig =
    words.length >= 2
      ? words[0][0] + words[1][0]
      : String(words[0] ?? id).slice(0, 2);
  return sig.toUpperCase().padEnd(2, "·").slice(0, 2);
}

// The name the ledger prints beside the signature. Upper case is the TUI's
// register for identity, the same way the Web ledger uppercases run rows.
export function providerName(id, displayName = "") {
  return String(displayName || id || "unknown").toUpperCase();
}
