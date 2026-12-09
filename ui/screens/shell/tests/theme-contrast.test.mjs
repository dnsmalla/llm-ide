// Readability guard for every theme (light included): the colour pairs the screens actually use must meet WCAG AA
// (4.5:1 for text), and screen stylesheets must take colours from the theme tokens instead of raw literals, so a
// colour chosen for the dark theme cannot slip into the light one.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const UI = resolve(HERE, "../../..");
const TOKENS = join(UI, "kit/src/styles/tokens.generated.css");

/** Theme id -> { token name -> [r, g, b, a] } (0..1), each theme layered over :root like the browser does. */
function themes() {
  const css = readFileSync(TOKENS, "utf8");
  const blocks = {};
  for (const m of css.matchAll(/(:root(?:\[data-theme="([\w-]+)"\])?)\s*\{([^}]*)\}/g)) {
    const vars = {};
    for (const v of m[3].matchAll(/--tok-color-([\w-]+):\s*rgb\(([\d.]+)% ([\d.]+)% ([\d.]+)%(?: \/ ([\d.]+)%)?\)/g)) {
      vars[v[1]] = [v[2] / 100, v[3] / 100, v[4] / 100, v[5] === undefined ? 1 : v[5] / 100];
    }
    blocks[m[2] ?? ":root"] = vars;
  }
  const out = {};
  for (const [id, vars] of Object.entries(blocks)) if (id !== ":root") out[id] = { ...blocks[":root"], ...vars };
  return out;
}

const lin = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const lum = ([r, g, b]) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
const over = ([r, g, b, a], [br, bg, bb]) => [r * a + br * (1 - a), g * a + bg * (1 - a), b * a + bb * (1 - a), 1];
function ratio(fg, bg) {
  const [l1, l2] = [lum(fg), lum(bg)].sort((x, y) => y - x);
  return (l1 + 0.05) / (l2 + 0.05);
}

const SURFACES = ["body", "surface", "surface2"];
/** Token used as text colour (or icon) -> minimum ratio on every surface. */
const TEXT = {
  text: 4.5, "text-muted": 4.5, accent: 4.5, accent2: 4.5, accent3: 4.5, accent4: 4.5, danger: 4.5,
  "category-purple": 4.5, "category-teal": 4.5, "category-amber": 4.5,
};
/** Filled controls: `color: var(--tok-color-body)` on these fills (primary, success, warning and danger buttons). */
const FILLS = ["accent", "accent2", "accent3", "accent4", "danger"];

test("the guard reads every theme and every screen stylesheet (never passes on an empty parse)", () => {
  const all = themes();
  assert.ok(Object.keys(all).includes("light") && Object.keys(all).length >= 3, `themes parsed: ${Object.keys(all)}`);
  for (const [id, t] of Object.entries(all)) for (const k of [...SURFACES, ...Object.keys(TEXT)]) assert.ok(t[k], `${id} lacks ${k}`);
  assert.ok(cssFiles(UI).length >= 20, "screen stylesheets found");
});

test("every theme's text colours are readable on every surface (WCAG AA 4.5:1)", () => {
  const bad = [];
  for (const [id, t] of Object.entries(themes())) {
    for (const s of SURFACES) {
      for (const [name, min] of Object.entries(TEXT)) {
        const r = ratio(over(t[name], t[s]), t[s]);
        if (r < min) bad.push(`${id}: ${name} on ${s} = ${r.toFixed(2)}`);
      }
    }
  }
  assert.deepEqual(bad, []);
});

test("primary shell buttons keep their filled accent and readable label on hover", () => {
  const css = readFileSync(join(UI, "screens/shell/shell.css"), "utf8");
  const rule = /\.sh-button-primary:hover:not\(:disabled\)\s*\{([^}]*)\}/.exec(css);
  assert.ok(rule, "the hover rule exists");
  assert.match(rule[1], /background:\s*var\(--tok-color-accent\)/, "hover keeps the filled accent");
  assert.match(rule[1], /color:\s*var\(--tok-color-body\)/, "hover keeps the body label colour");
  assert.doesNotMatch(rule[1], /background:\s*color-mix/, "no pale hover fill under a light label");
});

test("every theme's filled buttons keep their label readable (body colour on the fill)", () => {
  const bad = [];
  for (const [id, t] of Object.entries(themes())) {
    for (const f of FILLS) {
      const r = ratio(t.body, t[f]);
      if (r < 4.5) bad.push(`${id}: body on ${f} = ${r.toFixed(2)}`);
    }
  }
  assert.deepEqual(bad, []);
});

function cssFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "tests" || name === "gallery") continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...cssFiles(p));
    else if (name.endsWith(".css") && name !== "tokens.generated.css") out.push(p);
  }
  return out;
}

// Properties that paint text, icons, borders or fills. Shadows, overlays and masks may use a black tint: they darken
// whatever is under them and read the same in every theme.
const PAINT = /(?:^|[;{\s])(color|fill|stroke|border(?:-[a-z]+)*|outline(?:-color)?|caret-color|accent-color|text-decoration-color|background(?:-color)?)\s*:\s*([^;}]*)/g;
const LITERAL = /#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(|(?<![-\w])(?:white|black)(?![-\w])/;
/** A backdrop (`background: <black tint>`) dims the page under a dialog; it is the one allowed literal fill. */
const BACKDROP = /^(?:color-mix\(in srgb,\s*#000 \d+%,\s*transparent\)|rgba?\(0,?\s*0,?\s*0(?:,|\s*\/)\s*[\d.]+%?\))$/;

test("screen stylesheets paint with theme tokens, not raw colours", () => {
  const bad = [];
  for (const file of cssFiles(UI)) {
    const lines = readFileSync(file, "utf8").split("\n");
    lines.forEach((line, i) => {
      // A raw value as the fallback of var(--tok-…, <fallback>) is never used while the tokens load.
      const code = line.replace(/\/\*.*?\*\//g, "").replace(/var\(--[\w-]+,\s*[^()]*(?:\([^()]*\))?[^()]*\)/g, "var()");
      for (const m of code.matchAll(PAINT)) {
        const value = m[2].trim();
        if (!LITERAL.test(value)) continue;
        if (/^background/.test(m[1]) && BACKDROP.test(value)) continue;
        bad.push(`${relative(UI, file)}:${i + 1} ${m[1]}: ${value.slice(0, 60)}`);
      }
    });
  }
  assert.deepEqual(bad, []);
});

test("disabled and switched-off controls stay legible: no screen fades them below the shared level", () => {
  const bad = [];
  for (const file of cssFiles(UI)) {
    const text = readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    // Innermost rules only ([^{}] on both sides), so a rule inside @media/@supports is still seen.
    for (const m of text.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const sel = m[1].trim();
      // `:not(:disabled)` is the ENABLED state; only a selector that targets the off state counts.
      if (!/disabled|aria-disabled|aria-pressed="false"/.test(sel.replace(/:not\([^)]*\)/g, ""))) continue;
      const where = `${relative(UI, file)}: ${sel.replace(/\s+/g, " ").slice(0, 70)}`;
      const op = /(?:^|;)\s*opacity:\s*([^;]+)/.exec(m[2]);
      if (!op) continue;
      const value = op[1].trim();
      // The shared level lives in consistency.css, which the web app does not load: a use needs its own fallback.
      if (value.startsWith("var(")) { if (!/^var\(--ui-disabled-opacity,\s*0?\.6\)$/.test(value)) bad.push(`${where} opacity ${value}`); }
      else if (Number(value) < 0.6) bad.push(`${where} opacity ${value}`);
    }
  }
  assert.deepEqual(bad, []);
});
