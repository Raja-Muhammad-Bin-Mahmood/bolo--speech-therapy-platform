/** BOLO — the colour inventory shared by the design snapshot scripts. */

/** Runs in the page: every colour value from computed styles. */
export function collectColours() {
  const props = [
    "color", "backgroundColor", "borderTopColor", "borderRightColor", "borderBottomColor",
    "borderLeftColor", "outlineColor", "boxShadow", "textShadow", "backgroundImage",
    "fill", "stroke", "caretColor", "textDecorationColor",
  ];
  const re = /(rgba?\([^)]*\)|oklch\([^)]*\)|oklab\([^)]*\)|color\([^)]*\)|#[0-9a-f]{3,8}\b)/gi;
  const found = new Set();
  const visit = (el, pseudo) => {
    const cs = getComputedStyle(el, pseudo);
    if (pseudo && (cs.content === "none" || cs.content === "normal")) return;
    if (cs.display === "none") return;
    for (const p of props) {
      const v = cs[p];
      if (!v || v === "none") continue;
      for (const m of v.matchAll(re)) {
        const c = m[0].replace(/\s+/g, " ");
        if (/^rgba\([^)]*,\s*0\)$/.test(c)) continue; // fully transparent
        found.add(c);
      }
    }
  };
  for (const el of document.querySelectorAll("body *")) {
    visit(el, null);
    visit(el, "::before");
    visit(el, "::after");
  }
  return [...found].sort();
}

