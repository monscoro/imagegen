"use strict";
// Funktionaler Test fuer den Merge eines teilweise fehlgeschlagenen
// HF-Katalogabrufs (src/hfApi.ts -> mergeCatalogTasks).
//
// Hintergrund: faellt beim Holen EINE Task-Seite aus (Timeout, 5xx), wurde
// die Cache-Datei vorher mit dem Teilbestand ueberschrieben — die
// Provider-Zuordnung des ausgefallenen Tasks war damit fuer 12 Stunden weg.
// Der Merge haelt die alten Eintraege dieses Tasks und meldet den Task nur
// dann als unvollstaendig, wenn weder neu noch alt etwas da ist.
//
// Aufruf: npm run build && node scripts/check-hf-catalog-merge.js
const fs = require("fs");
const path = require("path");

const outDir = path.join(__dirname, "..");
const built = path.join(outDir, "hfApi.js");
if (!fs.existsSync(built)) {
  console.error("hfApi.js fehlt — erst `npm run build` ausfuehren.");
  process.exit(1);
}
const { mergeCatalogTasks, indexHfCatalog } = require(built);

let failures = 0;
function check(name, cond, detail = "") {
  if (cond) {
    console.log(`ok - ${name}`);
  } else {
    failures++;
    console.error(`FAIL - ${name}${detail ? ` (${detail})` : ""}`);
  }
}

const entry = (id, task) => ({
  id,
  task,
  likes: 10,
  providers: [{ provider: "fal-ai", status: "live", latencyMs: 1200 }],
});

// --- 1) Vollstaendiger Abruf: nichts zu tun -------------------------------
const complete = { models: [entry("a", "text-to-image")], incompleteTasks: [] };
const mergedComplete = mergeCatalogTasks(complete, [entry("old", "text-to-image")]);
check("vollstaendiger Abruf bleibt unveraendert",
  mergedComplete.models.length === 1 && mergedComplete.incompleteTasks.length === 0,
  JSON.stringify(mergedComplete));

// --- 2) Teilabruf mit Altbestand fuer den ausgefallenen Task -------------
const partial = { models: [entry("a", "text-to-image")], incompleteTasks: ["image-to-video"] };
const previous = [entry("a", "text-to-image"), entry("b", "image-to-video")];
const merged = mergeCatalogTasks(partial, previous);
check("alter Eintrag des ausgefallenen Tasks bleibt erhalten",
  merged.models.some((m) => m.id === "b" && m.task === "image-to-video"),
  JSON.stringify(merged.models.map((m) => m.id)));
check("Task gilt nach dem Merge als abgedeckt",
  merged.incompleteTasks.length === 0,
  JSON.stringify(merged.incompleteTasks));
check("frische Eintraege bleiben erhalten",
  merged.models.some((m) => m.id === "a"));

// --- 3) Teilabruf ohne Altbestand fuer den Task -> unvollstaendig ----------
const mergedNoOld = mergeCatalogTasks(partial, [entry("a", "text-to-image")]);
check("Task ohne Altbestand bleibt als unvollstaendig gemeldet",
  mergedNoOld.incompleteTasks.includes("image-to-video"),
  JSON.stringify(mergedNoOld.incompleteTasks));

// --- 4) Kein Altbestand ueberhaupt ----------------------------------------
const mergedNoCache = mergeCatalogTasks(partial, null);
check("ohne Altbestand bleibt der Task unvollstaendig",
  mergedNoCache.incompleteTasks.includes("image-to-video"),
  JSON.stringify(mergedNoCache.incompleteTasks));

// --- 5) Mehrere ausgefallene Tasks, Altbestand nur fuer einen -----------
const multi = {
  models: [entry("a", "text-to-image")],
  incompleteTasks: ["image-to-video", "text-to-video"],
};
const mergedMulti = mergeCatalogTasks(multi, [entry("b", "image-to-video")]);
check("Altbestand rettet den einen Task",
  mergedMulti.models.some((m) => m.id === "b") &&
    !mergedMulti.incompleteTasks.includes("image-to-video"),
  JSON.stringify(mergedMulti.incompleteTasks));
check("der Task ohne Altbestand bleibt unvollstaendig",
  mergedMulti.incompleteTasks.includes("text-to-video"),
  JSON.stringify(mergedMulti.incompleteTasks));

// Dual-Task-Modell: text-to-video wurde zuerst geholt; die Aufwertung in
// indexHfCatalog muss image-to-video gewinnen lassen (Startframe-faehig),
// sonst zeigt list_models video_task:'text-to-video' und das LLM meidet ein
// Modell, das generate_video bedienen koennte.
const dualEntry = (task, provider, likes) => ({
  id: "dual/model",
  task,
  likes,
  providers: [{ provider, status: "live", latencyMs: 1200 }],
});
const dual = indexHfCatalog([
  dualEntry("text-to-video", "fal-ai", 100),
  dualEntry("image-to-video", "wavespeed", 200),
]);
check("Dual-Task-Modell wird als image-to-video indiziert",
  dual.get("dual/model")?.task === "image-to-video",
  dual.get("dual/model")?.task);
check("Provider und Likes beider Seiten bleiben erhalten",
  dual.get("dual/model")?.providers.length === 2 && dual.get("dual/model")?.likes === 200,
  JSON.stringify(dual.get("dual/model")));

if (failures > 0) {
  console.error(`\n${failures} Katalog-Merge-Check(s) fehlgeschlagen.`);
  process.exit(1);
}
console.log("\nAll hf-catalog-merge checks passed.");
