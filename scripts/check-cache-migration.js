"use strict";
// Funktionaler Test fuer die Cache-Migrationslogik (src/cachePaths.ts).
//
// Warum: die Altquellen (projekt-lokales tmp/, altes ~/.cache/hf-image-gen/)
// sind Migrationsquellen, kein Overlay. Stand die tmp/-Datei in der
// Lesereihenfolge VOR dem aktuellen Cache, las jeder Plugin-Start den
// eingefrorenen Altstand — und die seit dem Update gemachten Aenderungen
// (geschrieben in den aktuellen Cache) waren beim Neustart weg. Dieser Test
// fixiert die Reihenfolge und die Migration-Aufraeumung.
//
// Aufruf: npm run build && node scripts/check-cache-migration.js
const fs = require("fs");
const os = require("os");
const path = require("path");

const outDir = path.join(__dirname, "..");
const built = path.join(outDir, "cachePaths.js");
if (!fs.existsSync(built)) {
  console.error("cachePaths.js fehlt - erst `npm run build` ausfuehren.");
  process.exit(1);
}

// Homedir in einen Temp-Ordner legen: die echte Nutzerablage
// (~/.cache/image-gen, ~/.cache/hf-image-gen) darf nicht angefasst werden.
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "image-gen-migration-"));
os.homedir = () => path.join(tmpRoot, "home");
delete process.env.IMAGE_GEN_CACHE_DIR;
delete process.env.HF_IMAGE_GEN_CACHE_DIR;

const { resolveExistingCacheFile, dropLegacyCacheFile, dropLegacyActiveState, getCacheFile } =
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

// Proben-Dateiname: bewusst KEIN echter Store-Name. Die Altquelle tmp/ liegt
// im echten Plugin-Ordner (neben den kompilierten Modulen) — dort duerfen die
// realen legacy directives.json/library.json einer Entwickler-Installation
// nicht angefasst werden.
const PROBE = "migration-probe.json";
const legacyTmp = path.join(outDir, "tmp", PROBE);
const legacyHome = path.join(tmpRoot, "home", ".cache", "hf-image-gen", PROBE);
const current = getCacheFile(PROBE);
const tmpDir = path.join(outDir, "tmp");
const tmpDirExisted = fs.existsSync(tmpDir);

function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(obj, null, 2), "utf-8");
}
function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf-8"));
}
function reset() {
  for (const f of [legacyTmp, legacyHome, current]) {
    try {
      fs.rmSync(f, { force: true });
    } catch {}
  }
}

try {
  // --- 1) Aktueller Cache gewinnt gegen die Altquellen ----------------------
  reset();
  writeJson(legacyTmp, { directives: [{ id: "alt" }] });
  writeJson(legacyHome, { directives: [{ id: "auch-alt" }] });
  writeJson(current, { directives: [{ id: "neu" }] });
  check(
    "aktueller Cache hat Vorrang vor tmp/ und hf-image-gen/",
    resolveExistingCacheFile(PROBE) === current,
    resolveExistingCacheFile(PROBE)
  );

  // --- 2) Ohne aktuellen Cache wird die Altquelle gelesen (Migration) ------
  reset();
  writeJson(legacyTmp, { directives: [{ id: "alt" }] });
  check("tmp/-Altquelle wird gelesen, wenn am neuen Ort nichts liegt",
    resolveExistingCacheFile(PROBE) === legacyTmp, resolveExistingCacheFile(PROBE));
  reset();
  writeJson(legacyHome, { directives: [{ id: "alt-home" }] });
  check("hf-image-gen/-Altquelle wird gelesen, wenn am neuen Ort nichts liegt",
    resolveExistingCacheFile(PROBE) === legacyHome, resolveExistingCacheFile(PROBE));

  // --- 3) Ohne jede Datei zeigt der Pfad auf den aktuellen Cache -----------
  reset();
  check("ohne Dateien zeigt der Pfad auf den aktuellen Cache",
    resolveExistingCacheFile(PROBE) === current, resolveExistingCacheFile(PROBE));

  // --- 4) Nach dem ersten Schreiben fallen die Altquellen weg --------------
  reset();
  writeJson(legacyTmp, { directives: [{ id: "alt" }] });
  writeJson(legacyHome, { directives: [{ id: "alt-home" }] });
  writeJson(current, { directives: [{ id: "neu" }] });
  dropLegacyCacheFile(PROBE);
  check("tmp/-Altquelle wird nach dem Schreiben entfernt", !fs.existsSync(legacyTmp));
  check("hf-image-gen/-Altquelle wird nach dem Schreiben entfernt", !fs.existsSync(legacyHome));
  check("die aktuelle Datei bleibt unangetastet",
    readJson(current).directives[0].id === "neu");

  // --- 5) Alt-Home-Datei allein wird ebenfalls aufgeraeumt -----------------
  reset();
  writeJson(legacyHome, { directives: [] });
  dropLegacyCacheFile(PROBE);
  check("auch eine einzelne hf-image-gen/-Altquelle wird entfernt",
    !fs.existsSync(legacyHome));

  // --- 6) dropLegacyActiveState scrubbt JEDE Fassung ----------------------
  reset();
  writeJson(legacyTmp, { activeId: "x", activeIds: ["x"], directives: [{ id: "alt" }] });
  writeJson(current, { activeIds: ["y"], activeRecords: ["b/r"], directives: [] });
  dropLegacyActiveState(PROBE);
  const scrubbedTmp = readJson(legacyTmp);
  const scrubbedCurrent = readJson(current);
  check("Altquelle tmp/ verliert den globalen Aktivierungs-Stand",
    !("activeIds" in scrubbedTmp) && !("activeId" in scrubbedTmp),
    JSON.stringify(scrubbedTmp));
  check("aktueller Cache verliert den globalen Aktivierungs-Stand",
    !("activeIds" in scrubbedCurrent) && !("activeRecords" in scrubbedCurrent),
    JSON.stringify(scrubbedCurrent));
  check("die Profil-Definitionen bleiben erhalten",
    scrubbedTmp.directives[0].id === "alt");

  // --- 7) Override schaltet Altquellen komplett ab -------------------------
  reset();
  process.env.IMAGE_GEN_CACHE_DIR = path.join(tmpRoot, "override");
  writeJson(legacyTmp, { directives: [{ id: "alt" }] });
  check("mit IMAGE_GEN_CACHE_DIR wird nur der Override-Pfad gelesen",
    resolveExistingCacheFile(PROBE) === getCacheFile(PROBE) &&
      getCacheFile(PROBE).startsWith(path.join(tmpRoot, "override")),
    resolveExistingCacheFile(PROBE));
  dropLegacyCacheFile(PROBE);
  check("mit Override bleibt die Altquelle stehen (nicht unser Eigentum)",
    fs.existsSync(legacyTmp));
  delete process.env.IMAGE_GEN_CACHE_DIR;
} finally {
  reset();
  // tmp/ nur entfernen, wenn der Test es angelegt hat.
  try {
    if (!tmpDirExisted && fs.existsSync(tmpDir) && fs.readdirSync(tmpDir).length === 0) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  } catch {}
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

if (failures > 0) {
  console.error(`\n${failures} Migrations-Check(s) fehlgeschlagen.`);
  process.exit(1);
}
console.log("\nAll cache-migration checks passed.");
