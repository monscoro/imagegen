import * as fs from "fs";
import * as path from "path";
import type { ImageDirective, DirectiveSource, InclinationScope } from "./types";
import { INCLINATION_SCOPES, sanitizeInclinationScope } from "./types";
import { CURATED_DIRECTIVES } from "./curatedDirectives";
import { getCacheFile, resolveExistingCacheFile, dropLegacyCacheFile, dropLegacyActiveState } from "./cachePaths";
import {
  resolveWorkingDirKey,
  activeStackFileFor,
  NO_WORKING_DIR_KEY,
  type WorkingDirCapable,
} from "./workspace";

export { type WorkingDirCapable } from "./workspace";

/** Altes project-lokales Verzeichnis, nur noch als Lese-Fallback (siehe cachePaths). */
const LEGACY_PROJECT_TMP = path.join(__dirname, "tmp");
const STORE_FILE = getCacheFile("directives.json");

interface PersistedStore {
  activeIds: string[];
  directives: ImageDirective[];
}

/**
 * Aktiver Stack pro Working Dir (siehe workspace.ts). Gehalten wird nur der
 * Key des zuletzt benutzten Buckets, damit ein Working-Dir-Wechsel ohne
 * Controller-Zugriff nicht versehentlich einen fremden Stack anwendet.
 */
let currentScopeKey: string | null = null;

interface ActiveStack {
  dir: string;
  activeIds?: string[];
  activeRecords?: string[];
}

function loadActiveStack(scopeKey: string): string[] {
  try {
    const file = activeStackFileFor(scopeKey);
    if (!fs.existsSync(file)) return [];
    const parsed = JSON.parse(fs.readFileSync(file, "utf-8")) as Partial<ActiveStack>;
    if (parsed && Array.isArray(parsed.activeIds)) {
      return [
        ...new Set(
          parsed.activeIds
            .filter((id): id is string => typeof id === "string" && !!id.trim())
            .map((id) => id.trim().toLowerCase())
        ),
      ];
    }
  } catch {
    // fehlend/kaputt = nichts aktiv
  }
  return [];
}

function saveActiveStack(scopeKey: string, activeIds: string[]): void {
  try {
    const file = activeStackFileFor(scopeKey);
    // Bestehende Datei zuerst lesen: der libraryStore schreibt activeRecords in
    // dieselbe Datei, die duerfen sich nicht gegenseitig wegschreiben.
    let existing: { dir?: string; activeIds?: string[]; activeRecords?: string[] } = {};
    try {
      if (fs.existsSync(file)) {
        existing = JSON.parse(fs.readFileSync(file, "utf-8")) as typeof existing;
      }
    } catch {
      existing = {};
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const payload: ActiveStack = {
      dir: scopeKey === NO_WORKING_DIR_KEY ? "" : scopeKey,
      activeIds,
      ...(Array.isArray(existing.activeRecords) ? { activeRecords: existing.activeRecords } : {}),
    };
    fs.writeFileSync(file, JSON.stringify(payload, null, 2), "utf-8");
  } catch {
    // best-effort: eine nicht schreibbare Stack-Datei darf kein Tool scheitern lassen
  }
}

/**
 * Bindet den aktiven Stack an den Working Dir des aktuellen Chats. Von jedem
 * Tool und vom PromptPreprocessor aufzurufen, BEVOR der Stack gelesen oder
 * geschrieben wird — sonst stuende nach einem Verzeichniswechsel der Stack
 * des vorherigen Verzeichnisses weiter.
 */
export function bindActiveScope(ctl: WorkingDirCapable | undefined | null): string {
  const key = resolveWorkingDirKey(ctl);
  if (key !== currentScopeKey) {
    currentScopeKey = key;
    cache.activeIds = loadActiveStack(key);
  }
  return key;
}

/** Nur fuer Diagnose: der Bucket, auf den der Stack gerade gebunden ist. */
export function getActiveScopeKey(): string | null {
  return currentScopeKey;
}

function loadPersisted(): PersistedStore {
  try {
    // Alter globaler Aktivierungs-Stand zuerst aus der Datei entfernen — er
    // darf nicht gelesen und nach einem Downgrade nicht wieder geschrieben
    // werden. Muss VOR dem Einlesen passieren (siehe cachePaths).
    dropLegacyActiveState("directives.json");
    const file = resolveExistingCacheFile("directives.json", [
      path.join(LEGACY_PROJECT_TMP, "directives.json"),
    ]);
    if (fs.existsSync(file)) {
      const raw = fs.readFileSync(file, "utf-8");
      const parsed = JSON.parse(raw) as PersistedStore & { activeId?: string | null };
      if (
        parsed &&
        ("activeIds" in parsed || "activeId" in parsed || "directives" in parsed) &&
        Array.isArray(parsed.directives)
      ) {
        // sanitize
        const dirs: ImageDirective[] = parsed.directives
          .filter((d) => d && typeof d.id === "string" && typeof d.prompt === "string")
          .map((d) => {
            const scope = sanitizeInclinationScope((d as { scope?: unknown }).scope);
            return {
              id: String(d.id).trim().toLowerCase(),
              description: String(d.description ?? ""),
              prompt: String(d.prompt ?? ""),
              source: "user" as DirectiveSource,
              readonly: false,
              ...(scope ? { scope } : {}),
            };
          });
        // activeIds/activeId werden bewusst nicht mehr gelesen: der aktive
        // Stack ist pro Working Dir (siehe bindActiveScope). Ein alter globaler
        // Stand wird verworfen — das ist die gewollte Semantik, kein Working Dir
        // darf den Stack eines anderen erben.
        return { activeIds: [], directives: dirs };
      }
    }
  } catch {
    // ignore corrupt file
  }
  return { activeIds: [], directives: [] };
}

/**
 * Schreibt die Profil-Definitionen. Der aktive Stack wandert bewusst NICHT mit
 * — er liegt pro Working Dir in `.image-gen-inclinations.json`.
 */
function savePersisted(store: PersistedStore): void {
  try {
    fs.mkdirSync(path.dirname(STORE_FILE), { recursive: true });
    fs.writeFileSync(STORE_FILE, JSON.stringify({ directives: store.directives }, null, 2), "utf-8");
    dropLegacyCacheFile("directives.json");
  } catch {
    // best-effort
  }
}

/** Persistiert Definitionen und den aktiven Stack des gebundenen Buckets. */
function persistAll(): void {
  savePersisted(cache);
  if (currentScopeKey !== null) saveActiveStack(currentScopeKey, cache.activeIds);
}

// In-memory cache, initialized once per plugin lifecycle
let cache: PersistedStore = loadPersisted();

function reloadCache(): void {
  cache = loadPersisted();
}

export function getAllDirectives(): ImageDirective[] {
  const curated = CURATED_DIRECTIVES;
  const fromFile = cache.directives;

  const map = new Map<string, ImageDirective>();
  for (const d of curated) map.set(d.id, d);
  for (const d of fromFile) {
    // User-Profile überschreiben Curated nicht.
    if (curated.some((c) => c.id === d.id)) continue;
    map.set(d.id, d);
  }
  return Array.from(map.values());
}

export function getActiveIds(): string[] {
  return [...cache.activeIds];
}

export function getActiveDirectives(): ImageDirective[] {
  if (cache.activeIds.length === 0) return [];
  const all = getAllDirectives();
  const kept: string[] = [];
  for (const id of cache.activeIds) {
    if (all.some((d) => d.id === id) && !kept.includes(id)) kept.push(id);
  }
  if (kept.length !== cache.activeIds.length) {
    // Hängende ids (z.B. gelöschtes Profil) prUNen
    cache.activeIds = kept;
    persistAll();
  }
  return kept
    .map((id) => all.find((d) => d.id === id))
    .filter((d): d is ImageDirective => d !== undefined);
}

export function addActiveDirective(id: string): ImageDirective {
  const norm = id.trim().toLowerCase();
  const all = getAllDirectives();
  const found = all.find((d) => d.id === norm);
  if (!found) throw new Error(`Stimmungsprompt "${id}" nicht gefunden. Nutze inclination_prompt_list für Namen oder inclination_prompt_manage({action:"create", …}) für ein neues Profil.`);
  if (!cache.activeIds.includes(found.id)) {
    cache.activeIds.push(found.id);
    persistAll();
  }
  return found;
}

export function removeActiveDirective(id: string): boolean {
  const norm = id.trim().toLowerCase();
  if (!cache.activeIds.includes(norm)) return false;
  cache.activeIds = cache.activeIds.filter((i) => i !== norm);
  persistAll();
  return true;
}

export function clearActiveDirectives(): void {
  if (cache.activeIds.length === 0) return;
  cache.activeIds = [];
  persistAll();
}

export function createDirective(
  id: string,
  description: string,
  prompt: string,
  scope?: InclinationScope
): ImageDirective {
  const norm = id.trim().toLowerCase();
  if (!/^[a-z0-9_-]{1,64}$/.test(norm))
    throw new Error(`Ungültiger Name "${id}". Erlaubt: a-z, 0-9, -, _ (1-64 Zeichen), z.B. "my-noir".`);
  if (!prompt.trim()) throw new Error("Prompt darf nicht leer sein.");
  const all = getAllDirectives();
  if (all.some((d) => d.id === norm)) throw new Error(`Name "${norm}" existiert bereits (curated/user). Wähle einen anderen Namen oder nutze update.`);
  const dir: ImageDirective = {
    id: norm,
    description: description.trim() || norm,
    prompt: prompt.trim(),
    source: "user",
    readonly: false,
    ...(scope && INCLINATION_SCOPES.includes(scope) ? { scope } : {}),
  };
  cache.directives.push(dir);
  persistAll();
  return dir;
}

export function updateDirective(
  id: string,
  description: string | undefined,
  prompt: string | undefined,
  scope?: InclinationScope
): ImageDirective {
  const norm = id.trim().toLowerCase();
  const curated = CURATED_DIRECTIVES.find((d) => d.id === norm);
  if (curated) throw new Error(`"${norm}" ist ein kuratiertes Beispiel-Profil (read-only) und kann nicht verändert werden.`);

  const idx = cache.directives.findIndex((d) => d.id === norm);
  if (idx === -1) throw new Error(`Profil "${norm}" nicht gefunden oder nicht editierbar. Nur per Tool erstellte Profile (user) können geändert werden.`);

  if (description !== undefined && description !== null) {
    const d = description.trim();
    if (d) cache.directives[idx].description = d;
  }
  if (prompt !== undefined && prompt !== null) {
    const p = prompt.trim();
    if (p) cache.directives[idx].prompt = p;
  }
  if (scope && INCLINATION_SCOPES.includes(scope)) cache.directives[idx].scope = scope;
  persistAll();
  return cache.directives[idx];
}

export function deleteDirective(id: string): void {
  const norm = id.trim().toLowerCase();
  if (CURATED_DIRECTIVES.some((d) => d.id === norm))
    throw new Error(`"${norm}" ist kuratiertes Beispiel (read-only) und kann nicht gelöscht werden.`);
  const idx = cache.directives.findIndex((d) => d.id === norm);
  if (idx === -1) throw new Error(`Profil "${norm}" nicht gefunden.`);
  cache.directives.splice(idx, 1);
  cache.activeIds = cache.activeIds.filter((i) => i !== norm);
  persistAll();
}

export function getDirectiveById(id: string): ImageDirective | null {
  const norm = id.trim().toLowerCase();
  return getAllDirectives().find((d) => d.id === norm) ?? null;
}

// For testing / reload
export function _reload(): void {
  reloadCache();
}

export function _getStoreFile(): string {
  return STORE_FILE;
}
