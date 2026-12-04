import * as fs from "fs";
import * as path from "path";
import * as os from "os";

/**
 * Zentrale Ablageorte fuer alle Plugin-Caches und -Stores.
 *
 * Vor dem Umbenennen von `hf-image-gen` auf `image-gen` lagen die Dateien in
 * ~/.cache/hf-image-gen/, noch frueher im projekt-lokalen tmp/ des Plugins.
 * Beide bleiben als Migrationsquellen erhalten: solange am neuen Ort noch
 * nichts liegt, wird die Altdatei gelesen, damit Directives
 * (Neigungsprompts) und die Bibliothek nach dem Update nicht verloren gehen.
 * Nach dem ersten erfolgreichen Schreiben in den aktuellen Cache fallen die
 * Quellen weg (`dropLegacyCacheFile`) — ein Downgrade liest sonst einen
 * eingefrorenen Stand.
 *
 * WICHTIG: der aktuelle Cache hat beim Lesen VORRANG vor den Altquellen.
 * Stand die Altquelle vorne (frueherer Fehler), las jeder Start den
 * eingefrorenen Altstand aus tmp/, waehrend die Aenderungen seit dem Update
 * in den aktuellen Cache geschrieben wurden — sie waren beim Neustart weg.
 * Altquellen sind Migrationsquellen, kein Overlay.
 *
 * Ueberschreiben laesst sich der Pfad per IMAGE_GEN_CACHE_DIR (alt:
 * HF_IMAGE_GEN_CACHE_DIR, wird weiterhin gelesen), damit Tests und Probes die
 * echten Dateien nicht anfassen. Mit gesetztem Override gibt es bewusst
 * weder Legacy-Fallback noch das tmp/-Verzeichnis.
 */
const CACHE_DIR_NAME = "image-gen";
const LEGACY_CACHE_DIR_NAME = "hf-image-gen";

/** Erster nicht-leerer Wert aus IMAGE_GEN_CACHE_DIR / HF_IMAGE_GEN_CACHE_DIR. */
function overrideDir(): string | null {
  for (const raw of [process.env.IMAGE_GEN_CACHE_DIR, process.env.HF_IMAGE_GEN_CACHE_DIR]) {
    const value = (raw ?? "").trim();
    if (value) return value;
  }
  return null;
}

export function getCacheDir(): string {
  return overrideDir() ?? path.join(os.homedir(), ".cache", CACHE_DIR_NAME);
}

export function getCacheFile(name: string): string {
  return path.join(getCacheDir(), name);
}

function legacyCacheFile(name: string): string {
  return path.join(os.homedir(), ".cache", LEGACY_CACHE_DIR_NAME, name);
}

/**
 * Projekt-lokales tmp/ der alten Store-Ablage (liegt neben den kompilierten
 * Modulen, also im Plugin-Ordner). War frueher die PRIMAERE Ablage — existiert
 * deshalb auf fast jeder Installation mit echten Nutzerdaten.
 */
function legacyProjectTmpFile(name: string): string {
  return path.join(__dirname, "tmp", name);
}

/** Alle Altquellen einer Datei (Migrationskandidaten). */
function legacyCandidates(name: string): string[] {
  return [legacyProjectTmpFile(name), legacyCacheFile(name)];
}

/**
 * Lesepfad: der aktuelle Cache zuerst, dann die Altquellen. Ohne Treffer wird
 * der aktuelle Cache zurueckgegeben (Datei existiert dann noch nicht).
 */
export function resolveExistingCacheFile(name: string): string {
  const current = getCacheFile(name);
  if (overrideDir()) return current;
  for (const candidate of [current, ...legacyCandidates(name)]) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      // nicht lesbar / Race — als "nicht vorhanden" behandeln
    }
  }
  return current;
}

/**
 * Altquellen nach einem erfolgreichen Schreiben in den aktuellen Cache
 * entfernen. Best-effort: ein Fehler darf den Store nicht beeinflussen.
 */
export function dropLegacyCacheFile(name: string): void {
  if (overrideDir()) return;
  try {
    for (const legacy of legacyCandidates(name)) {
      if (fs.existsSync(legacy)) fs.rmSync(legacy, { force: true });
    }
  } catch {
    // beste-effort
  }
}

/**
 * Entfernt den alten globalen Aktivierungs-Stand aus directives.json /
 * library.json. Der aktive Stack liegt jetzt pro Working Dir; wer die alte
 * Datei nach einem Downgrade liest, wuerde sonst wieder einen globalen Stack
 * sehen, den es nicht mehr gibt. Die Profil-/Record-Definitionen bleiben
 * unangetastet — nur die Aktivierungsfelder werden entfernt.
 *
 * Beim Laden des Stores aufgerufen, nicht beim Speichern: beim Speichern liegt
 * die gerade geschriebene Datei ohne Aktivierungsfelder vor, ein Read-Modify-
 * Write wuerde dort nie greifen.
 *
 * Gescrubbt wird JEDE vorhandene Fassung (aktueller Cache und Altquellen):
 * die Datei, die der Store gerade liest, ist nicht immer die im aktuellen
 * Cache — liegt dort nichts, liest er die Altquelle, und die muesste sonst
 * beim Downgrade den globalen Stack wiederbeleben.
 */
export function dropLegacyActiveState(name: "directives.json" | "library.json"): void {
  try {
    const targets = overrideDir() ? [getCacheFile(name)] : [getCacheFile(name), ...legacyCandidates(name)];
    for (const file of targets) {
      try {
        if (!fs.existsSync(file)) continue;
        const parsed = JSON.parse(fs.readFileSync(file, "utf-8")) as Record<string, unknown>;
        if (!parsed || typeof parsed !== "object") continue;
        const hadActive =
          Array.isArray(parsed.activeIds) ||
          Array.isArray(parsed.activeRecords) ||
          "activeId" in parsed;
        if (!hadActive) continue;
        delete parsed.activeIds;
        delete parsed.activeRecords;
        delete parsed.activeId;
        fs.writeFileSync(file, JSON.stringify(parsed, null, 2), "utf-8");
      } catch {
        // beste-effort: eine kaputte Altdatei darf den Start nicht verhindern
      }
    }
  } catch {
    // beste-effort
  }
}
