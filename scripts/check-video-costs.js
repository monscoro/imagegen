"use strict";
// Funktionaler Test fuer die Video-Tariflogik (src/videoCost.ts).
//
// Warum ein eigener Test: der Guard-Test prueft nur Quelltext. Die Kosten-
// zeilen gehen aber direkt als Geldversprechen an das LLM ("~0.02 pollen"),
// und ein still falscher Tarif faellt beim Lesen nicht auf. Dieser Test
// rechnet gegen Fixtures, die 1:1 den Feldern des Live-Katalogs
// (GET /video/models) entsprechen — Stand 12/2026, live verifiziert.
//
// Aufruf: npm run build && node scripts/check-video-costs.js
const fs = require("fs");
const path = require("path");

const outDir = path.join(__dirname, "..");
const built = path.join(outDir, "videoCost.js");
if (!fs.existsSync(built)) {
  console.error("videoCost.js fehlt — erst `npm run build` ausfuehren.");
  process.exit(1);
}
const { formatVideoPricing, estimateVideoCost, parsePollenRate, formatPollenRate } =
  require(built);

let failures = 0;
function check(name, cond, detail = "") {
  if (cond) {
    console.log(`ok - ${name}`);
  } else {
    failures++;
    console.error(`FAIL - ${name}${detail ? ` (${detail})` : ""}`);
  }
}
function eq(name, actual, expected) {
  check(name, actual === expected, `erwartet "${expected}", war "${actual}"`);
}

// --- Fixtures: echte Katalogeintraege ---------------------------------------

// bytedance/seedance-1-pro-fast — Basisrate 720p, Varianten 480p/1080p.
const seedance = {
  name: "bytedance/seedance-1-pro-fast",
  pricing: { currency: "pollen", completionVideoSeconds: "0.021021" },
  pricing_variants: [
    { name: "480p", label: "480p", pricing: { currency: "pollen", completionVideoSeconds: "0.0099225" } },
    { name: "1080p", label: "1080p", pricing: { currency: "pollen", completionVideoSeconds: "0.0486" } },
  ],
  pricing_default_label: "720p",
  resolutions: ["720p", "480p", "1080p"],
};

// minimax/minimax-h3-max-turbo — kein fester Tarif, provider-billed.
const minimax = {
  name: "minimax/minimax-h3-max-turbo",
  pricing: { currency: "pollen" },
  pricing_variants: [
    { name: "768p", label: "768p", pricing: { currency: "pollen" } },
    { name: "1080p", label: "1080p", pricing: { currency: "pollen" } },
  ],
  pricing_default_label: "480p",
  resolutions: ["480p", "768p", "1080p"],
};

// x-ai/grok-imagine-video — eine Rate, eine Aufloesung, kein pricing_default_label.
const grok = {
  name: "x-ai/grok-imagine-video",
  pricing: { currency: "pollen", completionVideoSeconds: "0.07" },
  resolutions: ["720p"],
};

// --- 1) Preiszeile fuer list_models -----------------------------------------

eq(
  "list_models: volle Aufloesungsstaffel (seedance)",
  formatVideoPricing(seedance),
  "0.00992–0.0486 pollen/s (480p 0.00992, 720p 0.021, 1080p 0.0486)"
);
eq(
  "list_models: provider-billed ohne fixen Tarif (minimax)",
  formatVideoPricing(minimax),
  "provider-billed (480p/768p/1080p; no fixed pollen/s)"
);
eq(
  "list_models: Einzelrate mit Aufloesung (grok)",
  formatVideoPricing(grok),
  "0.07 pollen/s @720p"
);

// --- 2) Kosten fuer generate_video ------------------------------------------

eq(
  "estimated_cost: exakte Aufloesung (480p)",
  estimateVideoCost(seedance, { rendered: 1, requested: 1, duration: 2, resolution: "480p" }),
  "1 clip(s) × 2s × 0.00992 pollen/s @480p = ~0.0198 pollen"
);
eq(
  "estimated_cost: 4 Cuts a 2s 480p",
  estimateVideoCost(seedance, { rendered: 4, requested: 4, duration: 2, resolution: "480p" }),
  "4 clip(s) × 2s × 0.00992 pollen/s @480p = ~0.0794 pollen"
);
check(
  "estimated_cost: zaehlt nur gerenderte Clips",
  estimateVideoCost(seedance, { rendered: 3, requested: 4, duration: 2, resolution: "480p" })
    .startsWith("3 clip(s) (von 4 angeforderten) × 2s × 0.00992 pollen/s @480p"),
  estimateVideoCost(seedance, { rendered: 3, requested: 4, duration: 2, resolution: "480p" })
);
eq(
  "estimated_cost: provider-billed bleibt ehrlich (minimax)",
  estimateVideoCost(minimax, { rendered: 1, requested: 1, duration: 5, resolution: "480p" }),
  "1 clip(s) × 5s @480p — provider-billed (no fixed pollen/s); see list_models source='video'"
);
eq(
  "estimated_cost: Einzelrate (grok, 720p)",
  estimateVideoCost(grok, { rendered: 1, requested: 1, duration: 5, resolution: "720p" }),
  "1 clip(s) × 5s × 0.07 pollen/s @720p = ~0.35 pollen"
);

// Aufloesung ohne eigenen Tarif: nicht raten, Spanne nennen.
const mixed = {
  name: "mixed",
  pricing: { currency: "pollen", completionVideoSeconds: "0.021" },
  pricing_variants: [
    { name: "480p", label: "480p", pricing: { currency: "pollen", completionVideoSeconds: "0.0099225" } },
  ],
  pricing_default_label: "720p",
  resolutions: ["480p", "720p", "1080p"],
};
check(
  "estimated_cost: unbekannte Aufloesung nennt die Spanne statt zu raten",
  estimateVideoCost(mixed, { rendered: 1, requested: 1, duration: 2, resolution: "1080p" })
    .includes("rate depends on resolution (0.00992–0.021 pollen/s)"),
  estimateVideoCost(mixed, { rendered: 1, requested: 1, duration: 2, resolution: "1080p" })
);

// Ohne Katalogeintrag (Katalog nicht erreichbar): kein erfundener Preis.
check(
  "estimated_cost: ohne Katalogeintrag kein Preisversprechen",
  estimateVideoCost(undefined, { rendered: 1, requested: 1, duration: 2, resolution: "480p" })
    .includes("provider-billed"),
  estimateVideoCost(undefined, { rendered: 1, requested: 1, duration: 2, resolution: "480p" })
);

// --- 3) Preis-Parsing -------------------------------------------------------

check("Preise als String werden geparst", parsePollenRate("0.021021") === 0.021021);
check("Preise als Zahl bleiben erhalten", parsePollenRate(0.07) === 0.07);
check("Unsinn wird verworfen", parsePollenRate("abc") === undefined);
check("Fehlender Preis wird verworfen", parsePollenRate(undefined) === undefined);
check("Negativer Preis wird verworfen", parsePollenRate("-1") === undefined);
eq("Tarifformat ist kompakt", formatPollenRate(0.0099225), "0.00992");
eq("Tarifformat rundet auf 3 signifikante Stellen", formatPollenRate(0.021021), "0.021");

if (failures > 0) {
  console.error(`\n${failures} Video-Kosten-Check(s) fehlgeschlagen.`);
  process.exit(1);
}
console.log("\nAll video-cost checks passed.");
