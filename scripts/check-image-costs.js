"use strict";
// Funktionaler Test fuer die Bild-Tariflogik (src/imageCost.ts).
//
// Warum ein eigener Test: die Schaetzung geht als Geldversprechen ans LLM
// ("~0.06 pollen"), und eine flache Angabe war fuer die empfohlene
// Einstellung (quality: medium bei grok) rund 30% daneben. Fixtures 1:1 aus
// GET /image/models, Stand 12/2026, live verifiziert.
//
// Aufruf: npm run build && node scripts/check-image-costs.js
const fs = require("fs");
const path = require("path");

const outDir = path.join(__dirname, "..");
const built = path.join(outDir, "imageCost.js");
if (!fs.existsSync(built)) {
  console.error("imageCost.js fehlt - erst `npm run build` ausfuehren.");
  process.exit(1);
}
const { estimateImageCostFor, formatImageRate, formatImagePricing } = require(built);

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

// x-ai/grok-imagine-image-2.0 — Flat-Rate mit Qualitaets-/Groessenstaffel und
// Input-Image-Rate. Empfohlene Einstellung ist quality: medium.
const grok = {
  name: "x-ai/grok-imagine-image-2.0",
  flat_rate: true,
  pricing: { currency: "pollen", promptImageTokens: "0.01", completionImageTokens: "0.06" },
  pricing_variants: [
    { name: "low_1k", label: "Low · 1K", description: "Applies to low-quality 1K requests.", pricing: { currency: "pollen", promptImageTokens: "0.01", completionImageTokens: "0.04" } },
    { name: "low_2k", label: "Low · 2K", description: "Applies to low-quality 2K requests.", pricing: { currency: "pollen", promptImageTokens: "0.01", completionImageTokens: "0.06" } },
    { name: "medium_2k", label: "Medium · 2K", description: "Applies to medium-quality 2K requests.", pricing: { currency: "pollen", promptImageTokens: "0.01", completionImageTokens: "0.08" } },
  ],
};

// black-forest-labs/flux.1-kontext-pro — flach, KEINE Input-Image-Rate.
const kontext = {
  name: "black-forest-labs/flux.1-kontext-pro",
  flat_rate: true,
  pricing: { currency: "pollen", completionImageTokens: "0.03" },
};

// openai/gpt-image-2 — token-basiert (flat_rate: false): Basisrate-Naeherung,
// KEIN Input-Image-Zuschlag (der Faktor gilt pro Token, nicht pro Bild).
const gptImage = {
  name: "openai/gpt-image-2",
  flat_rate: false,
  pricing: {
    currency: "pollen",
    promptTextTokens: "0.000005",
    promptImageTokens: "0.000008",
    completionImageTokens: "0.00003",
  },
};

// --- 1) Qualitaetsstaffel ----------------------------------------------------

eq(
  "estimate: quality medium greift die Medium-Variante (grok)",
  estimateImageCostFor(grok, { quality: "medium", referenceImages: 0 }),
  "~0.0800 pollen (Medium · 2K)"
);
eq(
  "estimate: ohne quality gilt der Server-Default medium",
  estimateImageCostFor(grok, {}),
  "~0.0800 pollen (Medium · 2K)"
);
eq(
  "estimate: quality low nennt die Groessen-Spanne",
  estimateImageCostFor(grok, { quality: "low", referenceImages: 0 }),
  "~0.0400–0.0600 pollen (Low · 1K, Low · 2K)"
);
check(
  "estimate: unbekannte Qualitaet rät nicht, sie nennt die Staffel",
  estimateImageCostFor(grok, { quality: "hd" }).includes("~0.0400–0.0800 pollen"),
  estimateImageCostFor(grok, { quality: "hd" })
);

// --- 2) Input-Image-Zuschlag (promptImageTokens) ----------------------------

eq(
  "estimate: Referenzbilder nennen die Input-Image-Rate als obere Grenze (grok)",
  estimateImageCostFor(grok, { quality: "medium", referenceImages: 3 }),
  "~0.0800 pollen (Medium · 2K) + up to 3 × ~0.0100 pollen for input images"
);
eq(
  "estimate: ohne Referenzbilder kein Zuschlag",
  estimateImageCostFor(grok, { quality: "medium", referenceImages: 0 }),
  "~0.0800 pollen (Medium · 2K)"
);
eq(
  "estimate: Modell ohne Input-Image-Rate bleibt beim Bildpreis (kontext)",
  estimateImageCostFor(kontext, { referenceImages: 2 }),
  "~0.0300 pollen"
);
check(
  "estimate: token-basiert bekommt KEINEN Input-Image-Zuschlag (gpt-image-2)",
  !estimateImageCostFor(gptImage, { referenceImages: 3 }).includes("input images"),
  estimateImageCostFor(gptImage, { referenceImages: 3 })
);

// --- 3) Sonderfaelle ---------------------------------------------------------

eq(
  "estimate: flaches Modell ohne Staffel = Basisrate (kontext)",
  estimateImageCostFor(kontext, {}),
  "~0.0300 pollen"
);
check(
  "estimate: ohne Katalogeintrag kein Preisversprechen",
  estimateImageCostFor(undefined, {}) === undefined
);
eq("Tarifformat ist historisch (toFixed(4))", formatImageRate(0.06), "~0.0600 pollen");
eq("Sehr kleine Token-Raten im Exponentialformat", formatImageRate(0.00003), "~3.0e-5 pollen");

// --- 4) Preiszeile fuer list_models ----------------------------------------

eq(
  "list_models: quality-Staffel statt flacher Basisrate (grok)",
  formatImagePricing(grok),
  "~0.0400–0.0800 pollen (Low · 1K 0.0400, Low · 2K 0.0600, Medium · 2K 0.0800)"
);
eq(
  "list_models: flache Rate ohne Varianten (kontext)",
  formatImagePricing(kontext),
  "~0.0300 pollen"
);
check(
  "list_models: ohne numerischen Tarif kein Preisversprechen",
  formatImagePricing({ name: "unpriced" }) === undefined
);

if (failures > 0) {
  console.error(`\n${failures} Bild-Kosten-Check(s) fehlgeschlagen.`);
  process.exit(1);
}
console.log("\nAll image-cost checks passed.");
