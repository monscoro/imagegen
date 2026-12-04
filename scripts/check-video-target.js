"use strict";
// Funktionaler Test fuer die Modell-/Parameter-Aufloesung von generate_video
// (src/video.ts -> resolveVideoTarget).
//
// Der Guard-Test prueft nur Quelltext. Diese Aufloesung entscheidet aber
// darueber, ob ein Call ueberhaupt startet: bei falscher Aufloesung bricht
// der Call AB, bevor ein Render beginnt — oder (noch schlimmer) startet er
// mit der falschen Aufloesung und damit mit dem falschen Preis.
//
// Fixtures entsprechen 1:1 den Feldern des Live-Katalogs (GET /video/models),
// Stand 12/2026, live verifiziert.
//
// Aufruf: npm run build && node scripts/check-video-target.js
const fs = require("fs");
const path = require("path");

const outDir = path.join(__dirname, "..");
const built = path.join(outDir, "video.js");
if (!fs.existsSync(built)) {
  console.error("video.js fehlt — erst `npm run build` ausfuehren.");
  process.exit(1);
}
const { resolveVideoTarget, VIDEO_TIER_MODELS } = require(built);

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
function throws(name, fn, needle) {
  try {
    fn();
    check(name, false, "kein Fehler geworfen");
  } catch (err) {
    const msg = String(err && err.message ? err.message : err);
    check(name, msg.includes(needle), `Fehlertext "${msg}" enthaelt "${needle}" nicht`);
  }
}

// --- Fixtures: echte Katalogeintraege ---------------------------------------

const seedance = {
  name: "bytedance/seedance-1-pro-fast",
  min_duration: 2,
  max_duration: 10,
  resolutions: ["720p", "480p", "1080p"],
  video_capabilities: ["start_frame"],
  pricing: { currency: "pollen", completionVideoSeconds: "0.021021" },
  pricing_variants: [
    { name: "480p", label: "480p", pricing: { currency: "pollen", completionVideoSeconds: "0.0099225" } },
    { name: "1080p", label: "1080p", pricing: { currency: "pollen", completionVideoSeconds: "0.0486" } },
  ],
  pricing_default_label: "720p",
};
const minimax = {
  name: "minimax/minimax-h3-max-turbo",
  min_duration: 5,
  max_duration: 15,
  allowed_durations: [5, 10, 15],
  resolutions: ["480p", "768p", "1080p"],
  video_capabilities: ["start_frame", "end_frame", "audio_output"],
  pricing: { currency: "pollen" },
  pricing_variants: [
    { name: "768p", label: "768p", pricing: { currency: "pollen" } },
    { name: "1080p", label: "1080p", pricing: { currency: "pollen" } },
  ],
  pricing_default_label: "480p",
};
const grok = {
  name: "x-ai/grok-imagine-video",
  min_duration: 1,
  max_duration: 15,
  resolutions: ["720p"],
  video_capabilities: ["start_frame"],
  pricing: { currency: "pollen", completionVideoSeconds: "0.07" },
};

const pricingFlip = {
  name: "pricing-flip",
  min_duration: 2,
  max_duration: 10,
  resolutions: ["480p", "720p"],
  video_capabilities: ["start_frame"],
  pricing: { currency: "pollen", completionVideoSeconds: "0.02" },
  pricing_variants: [
    { name: "480p", label: "480p", pricing: { currency: "pollen", completionVideoSeconds: "0.05" } },
    { name: "720p", label: "720p", pricing: { currency: "pollen", completionVideoSeconds: "0.01" } },
  ],
};

const map = new Map();
for (const m of [seedance, minimax, grok, pricingFlip]) {
  map.set(m.name.toLowerCase(), m);
  for (const a of m.aliases || []) map.set(a.toLowerCase(), m);
}

const base = {
  modelId: "",
  tier: "draft",
  duration: 5,
  resolution: "",
  aspectRatio: "",
  audio: false,
  wantEndFrame: false,
};
const resolve = (over) => resolveVideoTarget({ ...base, ...over }, map);

// --- 1) Leeres resolution = guenstigste unterstuetzte Aufloesung ------------
// Regression: der Tool-Default war fest "480p" — das final-Tier
// (grok-imagine-video) kann nur 720p und brach mit "Resolution '480p' is not
// supported" ab, obwohl der Aufruf dokumentiert war.
eq("final-Tier: leeres resolution -> 720p (nur moegliche Aufloesung)",
  resolve({ tier: "final" }).resolution, "720p");
eq("draft-Tier: leeres resolution -> 480p (guenstigster Tarif)",
  resolve({ tier: "draft" }).resolution, "480p");
// Diskriminierender Fall: der guenstigste TARIF liegt hier bei 720p, obwohl
// 480p die kleinste Aufloesung ist. Ohne die videoRatePoints()-Auswahl wuerde
// die blosse Groessenleiter 480p liefern — der Test bliebe dann gruen, obwohl
// der Fix entfernt wurde.
eq("leeres resolution waehlt den guenstigsten Tarif, nicht die kleinste Aufloesung",
  resolve({ modelId: "pricing-flip" }).resolution, "720p");
eq("standard-Tier: ohne Tarifdaten -> Katalog-Default 480p",
  resolve({ tier: "standard" }).resolution, "480p");
eq("final-Tier waehlt weiterhin das final-Modell",
  resolve({ tier: "final" }).model, VIDEO_TIER_MODELS.final);

// --- 2) Explizite Aufloesung bleibt hart validiert -------------------------
throws("explizite, unmoegliche Aufloesung schlaegt weiterhin fehl",
  () => resolve({ tier: "final", resolution: "480p" }),
  "not supported");
eq("explizite, moegliche Aufloesung bleibt erhalten",
  resolve({ tier: "draft", resolution: "1080p" }).resolution, "1080p");

// --- 3) Dauer ---------------------------------------------------------------
throws("Dauer unter dem Minimum schlaegt fehl",
  () => resolve({ tier: "standard", duration: 2 }),
  "outside");
throws("Dauer ausserhalb der erlaubten Liste schlaegt fehl",
  () => resolve({ tier: "standard", duration: 7 }),
  "not supported");
eq("erlaubte Dauer wird uebernommen",
  resolve({ tier: "standard", duration: 10 }).duration, 10);

// --- 4) Faehigkeiten: Audio und Endframe werden still entfernt --------------
const noAudio = resolve({ tier: "draft", audio: true });
check("audio=true faellt bei einem Modell ohne audio_output weg",
  noAudio.audio === false && noAudio.notes.some((n) => n.includes("audio=true")),
  JSON.stringify(noAudio.notes));
const withAudio = resolve({ tier: "standard", audio: true });
check("audio=true bleibt bei einem Modell mit audio_output",
  withAudio.audio === true && !withAudio.notes.some((n) => n.includes("audio=true")),
  JSON.stringify(withAudio.notes));
const noEnd = resolve({ tier: "draft", wantEndFrame: true });
check("end_image faellt bei einem Modell ohne end_frame weg",
  noEnd.sendEndFrame === false && noEnd.notes.some((n) => n.includes("end_frame")),
  JSON.stringify(noEnd.notes));
const withEnd = resolve({ tier: "standard", wantEndFrame: true });
check("end_image bleibt bei einem Modell mit end_frame",
  withEnd.sendEndFrame === true && !withEnd.notes.some((n) => n.includes("end_frame")),
  JSON.stringify(withEnd.notes));

// --- 5) Unbekanntes Modell: Passthrough statt harter Fehler -----------------
const unknown = resolve({ modelId: "some/new-model", resolution: "480p", duration: 3 });
eq("unbekanntes Modell laeuft durch", unknown.model, "some/new-model");
check("unbekanntes Modell blockiert nicht", unknown.resolution === "480p");
const unknownBlank = resolve({ modelId: "some/new-model", duration: 3 });
check(
  "unbekanntes Modell mit leerem resolution bekommt den Provider-Hinweis",
  unknownBlank.resolution === "" &&
    unknownBlank.notes.some((n) => n.includes("not in the video catalog")),
  JSON.stringify(unknownBlank)
);

// --- 5b) Modell ohne start_frame: fail fast (generate_video braucht es) -----
const noStart = {
  name: "mirelo/sfx-2.0",
  min_duration: 1,
  max_duration: 120,
  resolutions: ["source"],
  video_capabilities: ["reference_videos", "audio_output"],
  pricing: { currency: "pollen", completionVideoSeconds: "0.01" },
};
for (const m of [noStart]) {
  map.set(m.name.toLowerCase(), m);
}
throws("Modell ohne start_frame wird hart abgelehnt",
  () => resolve({ modelId: "mirelo/sfx-2.0", duration: 5 }),
  "start_frame");

// --- 6) Offline-Fallback (Katalog nicht erreichbar) --------------------------
// Ohne Live-Katalog gilt die statische Tabelle. Sie muss dieselbe billige
// Aufloesung liefern wie der Live-Pfad — sonst rendert ein Offline-Call
// ungeplant in 720p und kostet das Doppelte.
const offline = (over) => resolveVideoTarget({ ...base, ...over });
eq("offline: draft-Tier loest 480p auf (guenstigste Leiter)",
  offline({ tier: "draft" }).resolution, "480p");
eq("offline: final-Tier loest 720p auf",
  offline({ tier: "final" }).resolution, "720p");
eq("offline: standard-Tier loest 480p auf",
  offline({ tier: "standard" }).resolution, "480p");

if (failures > 0) {
  console.error(`\n${failures} Video-Target-Check(s) fehlgeschlagen.`);
  process.exit(1);
}
console.log("\nAll video-target checks passed.");
