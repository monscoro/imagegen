import { type ModelInfo, type LoRAInfo, type ModelSource, type VideoModelList } from "./types";
import { CURATED_MODELS, getCuratedEditModels } from "./curatedModels";
import {
  getCachedProviderModels,
  setCachedProviderModels,
  getCachedTrendingModels,
  setCachedTrendingModels,
  getCachedDownloadedModels,
  setCachedDownloadedModels,
  getCachedVideoModels,
  setCachedVideoModels,
  getCachedLoRAs,
  setCachedLoRAs,
} from "./modelCache";
import {
  readHfCatalogCache,
  writeHfCatalogCache,
  fetchHfCatalog,
  getHfCatalogCacheFile,
  hfCatalogCacheExists,
  type HFCatalogEntry,
  type HFTask,
} from "./hfCatalogCache";

const HF_API_BASE = "https://huggingface.co/api";

/**
 * Timeout fuer die drei Ranking-Listen (provider/trending/downloads). Die
 * holen bis zu 500 Zeilen (fetchLimit), weil die Filterkette Quantisierungen,
 * LoRAs, Altlasten und providerlose Modelle verwirft — mit den 15 s der
 * kleinen Abfragen wuerden sie auf langsamen Leitungen ins Timeout laufen.
 * Kurze Listen (returned < limit) sind trotzdem normal: verwirft die Kette
 * mehr als 11/12 der Zeilen, kommt einfach weniger zurueck.
 */
const HF_LIST_TIMEOUT_MS = 30_000;

interface HFModel {
  id: string;
  downloads?: number;
  likes?: number;
  tags?: string[];
  pipeline_tag?: string;
  createdAt?: string;
}

export function getCuratedModels(): ModelInfo[] {
  return CURATED_MODELS;
}

const QUANTIZATION_MARKERS = [
  "gguf",
  "gptq",
  "awq",
  "exl2",
  "imatrix",
  "quanto",
  "hqq",
  "mxfp4",
  "w4a16",
  "w8a8",
  "fp8",
  "int8",
  "int4",
  "4bit",
  "8bit",
  "q4",
  "q5",
  "q6",
  "q8",
  "nf4",
  "bnb",
];

/**
 * Repo-Name in Tokens zerlegt (Trenner: alles ausser a-z0-9). "valorant-style"
 * wird zu {valorant, style} statt "lora" als Substring zu enthalten — ein
 * includes()-Check wuerde solche Namen fälschlich als LoRA/Quantisierung
 * verwerfen. Geprueft wird nur der Repo-Name, nicht der Autor.
 */
function repoNameTokens(modelId: string): Set<string> {
  const repo = modelId.slice(modelId.indexOf("/") + 1).toLowerCase();
  return new Set(repo.split(/[^a-z0-9]+/).filter((t) => t.length > 0));
}

function isQuantizationArtifact(modelId: string): boolean {
  const tokens = repoNameTokens(modelId);
  return QUANTIZATION_MARKERS.some((marker) => tokens.has(marker));
}

/**
 * LoRAs sind Adapter, keine eigenstaendigen Bildmodelle, und tauchen in
 * `pipeline_tag=image-to-image` genauso auf wie Basis-Modelle. Im Katalog
 * machen sie 53 % der nutzbaren image-to-image-Modelle aus (35 % bei
 * text-to-image) — darunter mit 1549 Likes der meistgelikte Eintrag ueberhaupt
 * (fal/Qwen-Image-Edit-2511-Multiple-Angles-LoRA). Als `model_id` sind sie
 * nicht aufrufbar, also fliegen sie aus den Modelllisten raus.
 *
 * Geprueft wird nur der Repo-Name, nicht der Autor: sonst wuerde ein Autor
 * namens "lora-collective" komplett verschwinden. Und nur ganze Tokens, kein
 * Substring: "valorant-style" enthaelt "lora", ist aber kein Adapter.
 *
 * Die eigentliche LoRA-Suche (getLoRAsForModel, list_loras) filtert bewusst
 * NICHT — dort sind genau diese Modelle gesucht.
 */
function isLoRAArtifact(modelId: string): boolean {
  const tokens = repoNameTokens(modelId);
  return tokens.has("lora") || tokens.has("loras");
}

/**
 * Verwirft, was als `model_id` nicht aufrufbar ist. Vier Gruende, alle
 * gemessen an den echten Katalogdaten:
 *
 * 1. Quantisierungen (GGUF/GPTQ/…) — 26 % der trending-Top-100.
 * 2. LoRAs — 53 % der nutzbaren image-to-image-Modelle.
 * 3. Pre-SDXL-Modelle — Schwelle Juli 2023, siehe isPreSdxlArtifact.
 * 4. Modelle ohne liveen Provider — ohne einen scheitert backend='hf'.
 *
 * Zu Punkt 4 zwei Ausnahmen, beide mit derselben Begruendung — ein Katalog-
 * ausfall darf nicht Models wegfiltern, die nachweislich verfuegbar sind:
 *   - Ist der Katalog nicht geladen, wird gar nicht nach Provider gefiltert.
 *     Sonst wuerde genau dann jede Liste leer, wenn ohnehin etwas kaputt ist.
 *   - source='provider': die Anfrage ist selbst nach Provider gefiltert
 *     (`?inference_provider=fal-ai`), das Ergebnis belegt also ein Mapping.
 *     Kennt der Katalog das Modell, gilt sein Status (live noetig). Kennt er
 *     es nicht (ausserhalb der 1000 meistgelikten je Task), bleibt es drin.
 *   - Fehlte beim Abruf genau die Task-Seite dieser Liste (`coversTasks` in
 *     `incompleteTasks`), gilt derselbe Schluss: nicht gelistet heisst nicht
 *     abgefragt, nicht "providerlos".
 *
 * In den uebrigen Quellen gilt: was der Katalog nicht kennt, kann nicht
 * belegt werden und fliegt raus — dort gibt es keinen Query-Beweis.
 */
function keepUsableModels<T extends { id: string; createdAt?: string }>(
  models: T[],
  limit: number,
  providerQueried: boolean = false,
  coversTasks: readonly HFTask[] = []
): T[] {
  const catalogLoaded = hfCatalogIndex !== null;
  // Deckt der Katalog die Task dieser Liste ueberhaupt nicht ab, darf die
  // Unbekannt-Regel nicht greifen — sonst verliert die Liste genau die
  // Modelle, die ein Timeout der Task-Seite verursacht hat.
  const taskPageMissing = coversTasks.some((t) => hfCatalogIncompleteTasks.has(t));
  const kept = models.filter((m) => {
    if (isQuantizationArtifact(m.id)) return false;
    if (isLoRAArtifact(m.id)) return false;
    if (isPreSdxlArtifact(m.id, m.createdAt)) return false;
    if (catalogLoaded) {
      const known = getHfCatalogEntry(m.id) !== null;
      if (known && getHfLiveProviders(m.id).length === 0) return false;
      if (!known && !providerQueried && !taskPageMissing) return false;
    }
    return true;
  });
  return kept.length > limit ? kept.slice(0, limit) : kept;
}

/** SDXL-Basis ist Juli 2023; davor ist alles Vor-SDXL. */
const SDXL_EPOCH_MS = Date.UTC(2023, 6, 1);

/**
 * Direkte Altlast-Repos. Eine Namens-Deny-Liste der Community-Finetunes
 * (`dreamshaper-7`, `Realistic_Vision_V5.1`, …) waere unbrauchbar: die tragen
 * weder "stable-diffusion" im Namen noch einen `base_model`-Tag — geprueft,
 * beide Signale fehlen. Deshalb entscheidet das Datum, und die Liste hier
 * faengt nur die offiziellen Repos sowie spaeter hochgeladene Altlasten ab.
 *
 * "stable-diffusion-3" und "-xl" matchen bewusst NICHT: SD 3.x und SDXL
 * bleiben drin, sie sind juenger als die Schwelle und technisch relevant.
 */
const PRE_SDXL_NAME =
  /stable-diffusion-(v1|v2|1|2)(\b|[-_.])|runwayml\/|compvis\/|\bsd-?(v1|1\.5|15|2)\b|\bv1-5\b/i;

function isPreSdxlArtifact(modelId: string, createdAt?: string): boolean {
  const repo = modelId.slice(modelId.indexOf("/") + 1);
  if (PRE_SDXL_NAME.test(repo)) return true;
  if (typeof createdAt === "string") {
    const t = Date.parse(createdAt);
    if (Number.isFinite(t) && t < SDXL_EPOCH_MS) return true;
  }
  return false;
}

const HF_CATALOG_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours
/** Nach einem Fehlschlag nicht sofort erneut versuchen, sonst wartet jeder Aufruf ins Timeout. */
const HF_CATALOG_BACKOFF_MS = 10 * 60 * 1000;

let hfCatalogIndex: Map<string, HFCatalogEntry> | null = null;
let hfCatalogFetchedAt = 0;
let hfCatalogPromise: Promise<Map<string, HFCatalogEntry>> | null = null;
let lastHfFetchFailureAt = 0;
/**
 * Task-Seiten, die beim letzten erfolgreichen Abruf fehlten. Fuer diese Tasks
 * ist der Katalog lueckenhaft: ein Modell, das er nicht kennt, wurde nie
 * abgefragt und darf nicht als providerlos verworfen werden.
 */
let hfCatalogIncompleteTasks: ReadonlySet<HFTask> = new Set<HFTask>();

/**
 * Baut den Lookup-Index. Ein Modell kann in beiden Task-Seiten stehen
 * (FLUX.2-dev etwa), dann werden die Provider-Meldungen vereinigt statt dass
 * eine Seite die andere ueberschreibt — der Eintrag bleibt der erste gefundene,
 * die Latenz ist der beste verfuegbare Wert.
 */
/**
 * Fuehrt dieselbe ID ueber mehrere Task-Seiten zusammen (Provider, Likes).
 * Exportiert fuer den Katalog-Test: die Bevorzugung des faehigeren
 * image-*-Tasks bei Dual-Modellen ist sonst nicht testbar.
 */
export function indexHfCatalog(entries: HFCatalogEntry[]): Map<string, HFCatalogEntry> {
  const index = new Map<string, HFCatalogEntry>();
  for (const entry of entries) {
    const known = index.get(entry.id);
    if (!known) {
      index.set(entry.id, entry);
      continue;
    }
    const merged = new Map(known.providers.map((p) => [p.provider, p]));
    for (const p of entry.providers) {
      const seen = merged.get(p.provider);
      if (!seen) merged.set(p.provider, p);
      else if (p.latencyMs > 0 && (seen.latencyMs === 0 || p.latencyMs < seen.latencyMs)) {
        merged.set(p.provider, { ...seen, latencyMs: p.latencyMs, status: seen.status === "unknown" ? p.status : seen.status });
      }
    }
    known.providers = [...merged.values()];
    known.likes = Math.max(known.likes, entry.likes);
    // Steht das Modell auf BEIDEN Seiten desselben Medientyps (text-* UND
    // image-*), gilt der faehigere Task: "image-*" kann mehr (Startframe bei
    // Video, Edit bei Bild). Bisher gewann der ERSTE Treffer, und text-* wird
    // zuerst geholt (CATALOG_TASKS) — ein duales Modell wurde also als
    // "nur text" etikettiert: video_task:'text-to-video' (obwohl es ein
    // Startframe kann) bzw. image_edit:false (obwohl es editieren kann).
    if (
      (known.task === "text-to-image" && entry.task === "image-to-image") ||
      (known.task === "text-to-video" && entry.task === "image-to-video")
    ) {
      known.task = entry.task;
    }
  }
  return index;
}

function rememberHfCatalog(
  index: Map<string, HFCatalogEntry>,
  fetchedAt: number,
  incompleteTasks: ReadonlySet<HFTask>
): Map<string, HFCatalogEntry> {
  hfCatalogIndex = index;
  hfCatalogFetchedAt = fetchedAt;
  hfCatalogIncompleteTasks = incompleteTasks;
  return index;
}

function indexFromDisk(): {
  index: Map<string, HFCatalogEntry>;
  fetchedAt: number;
  incompleteTasks: ReadonlySet<HFTask>;
  models: HFCatalogEntry[];
} | null {
  const disk = readHfCatalogCache();
  if (!disk) return null;
  const index = indexHfCatalog(disk.models);
  return index.size > 0
    ? {
        index,
        fetchedAt: disk.fetchedAt,
        incompleteTasks: new Set(disk.incompleteTasks),
        models: disk.models,
      }
    : null;
}

/**
 * Teilabruf mit dem Altbestand zusammenfuehren.
 *
 * Faellt beim Holen eine Task-Seite aus (Timeout, 5xx), wurde die komplette
 * Datei vorher mit dem Teilbestand ueberschrieben — die Zuordnung des
 * ausgefallenen Tasks war damit fuer 12h weg. Jetzt bleiben die alten
 * Eintraege dieses Tasks erhalten; nur wenn der Altbestand fuer den Task
 * ebenfalls nichts hergibt, bleibt er unvollstaendig.
 */
export function mergeCatalogTasks(
  fresh: { models: HFCatalogEntry[]; incompleteTasks: HFTask[] },
  previous: HFCatalogEntry[] | null
): { models: HFCatalogEntry[]; incompleteTasks: HFTask[] } {
  if (fresh.incompleteTasks.length === 0 || !previous || previous.length === 0) {
    return { models: fresh.models, incompleteTasks: fresh.incompleteTasks };
  }
  const models = [...fresh.models];
  const stillIncomplete: HFTask[] = [];
  for (const task of fresh.incompleteTasks) {
    const old = previous.filter((e) => e.task === task);
    if (old.length > 0) {
      models.push(...old);
    } else {
      // Weder neu noch alt vorhanden: der Task bleibt unvollstaendig, damit
      // die Filterkette "nicht gelistet" nicht als "kein Provider" liest.
      stillIncomplete.push(task);
    }
  }
  return { models, incompleteTasks: stillIncomplete };
}

async function loadHfCatalog(): Promise<Map<string, HFCatalogEntry>> {
  const now = Date.now();
  const disk = indexFromDisk();

  // 1) Frischer Platten-Cache: gar kein Netzwerkzugriff.
  if (disk && now - disk.fetchedAt < HF_CATALOG_TTL_MS) {
    return rememberHfCatalog(disk.index, disk.fetchedAt, disk.incompleteTasks);
  }

  // 2) Veraltet, aber vor kurzem erst gescheitert: veraltete Daten bedienen,
  //    statt bei toter Verbindung jeden Aufruf erneut zu versuchen.
  if (disk && now - lastHfFetchFailureAt < HF_CATALOG_BACKOFF_MS) {
    return rememberHfCatalog(disk.index, disk.fetchedAt, disk.incompleteTasks);
  }

  // 3) Neu holen.
  try {
    const raw = await fetchHfCatalog();
    // Teilabruf: alte Eintraege der ausgefallenen Tasks behalten (siehe
    // mergeCatalogTasks). Sonst waere die Zuordnung eines Tasks nach einem
    // einzelnen 5xx fuer 12h weg — die README-Zusage "one timeout cannot
    // cost you the mapping for 12 hours" waere falsch.
    const merged = mergeCatalogTasks(raw, disk?.models ?? null);
    const index = indexHfCatalog(merged.models);
    if (index.size === 0) {
      throw new Error("HF model catalog contained no usable model entries.");
    }
    const fetchedAt = Date.now();
    // Auch ein unvollstaendiger Katalog wird geschrieben (die drei gelungenen
    // Seiten sind mehr wert als ein Komplettverlust) — incompleteTasks wandert
    // mit, damit die Filterkette die Luecke nicht als "kein Provider" liest.
    writeHfCatalogCache(merged.models, merged.incompleteTasks, fetchedAt);
    lastHfFetchFailureAt = 0;
    return rememberHfCatalog(index, fetchedAt, new Set(merged.incompleteTasks));
  } catch (error) {
    lastHfFetchFailureAt = Date.now();
    // 4) lieber veraltete Katalogdaten liefern als gar keine. Ohne Platten-Cache
    //    bleibt es bei den kuratierten Modellen (Aufrufer-Fallback).
    if (disk) return rememberHfCatalog(disk.index, disk.fetchedAt, disk.incompleteTasks);
    throw error;
  }
}

/**
 * Katalog mit Provider-Zuordnung, 12h TTL auf Platte, stale-while-error.
 * Der Aufrufer faellt bei einem Wurf auf die kuratierte Liste zurueck.
 */
async function getHfCatalog(): Promise<Map<string, HFCatalogEntry>> {
  if (hfCatalogIndex && Date.now() - hfCatalogFetchedAt < HF_CATALOG_TTL_MS) {
    return hfCatalogIndex;
  }
  // In-Flight-Dedup: parallele Aufrufe setzen nur einen Doppel-Request ab.
  if (!hfCatalogPromise) {
    hfCatalogPromise = loadHfCatalog().finally(() => {
      hfCatalogPromise = null;
    });
  }
  return hfCatalogPromise;
}

/**
 * Katalog-Zugriff fuer die Listenvarianten. Bewusst synchron: die Aufrufer
 * laufen in einer Mapping-Schleife und sollen nicht auf einen await warten
 * muessen. Liefert null, solange der Katalog noch nicht geladen wurde.
 */
function getHfCatalogEntry(modelId: string): HFCatalogEntry | null {
  return hfCatalogIndex?.get(modelId) ?? null;
}

/** Provider mit Status live — nur die sind tatsaechlich aufrufbar. */
function getHfLiveProviders(modelId: string): string[] {
  const entry = getHfCatalogEntry(modelId);
  if (!entry) return [];
  return entry.providers.filter((p) => p.status === "live").map((p) => p.provider);
}

/**
 * Geschwindigkeit aus der gemessenen Anfrage-Latenz. Herkunft: die API meldet
 * `performance.requestLatencyMs` pro Provider, im Katalog Median 14,8 s,
 * Spanne 0,5–30 s. Genutzt wird der schnellste live-Provider, weil ein Modell
 * mit einem schnellen und einem langsamen Provider trotzdem schnell nutzbar ist.
 * Ohne Messwert null, damit der Aufrufer seine eigene Angabe behält.
 */
function hfSpeedFromLatency(latencyMs: number): "fast" | "medium" | "slow" | null {
  if (!latencyMs || latencyMs <= 0) return null;
  if (latencyMs <= 8000) return "fast";
  if (latencyMs <= 20000) return "medium";
  return "slow";
}

function getHfBestLiveLatency(modelId: string): number {
  const entry = getHfCatalogEntry(modelId);
  if (!entry) return 0;
  const live = entry.providers.filter((p) => p.status === "live" && p.latencyMs > 0);
  return live.length > 0 ? Math.min(...live.map((p) => p.latencyMs)) : 0;
}

/** Alter/Status des Katalog-Caches fuer list_models und Diagnose. */
export function getHfCatalogCacheInfo(): {
  fetchedAt: Date | null;
  expiresInMs: number;
  file: string;
  persisted: boolean;
  models: number;
  modelsWithProviders: number;
  lastFetchFailureAt: Date | null;
  incompleteTasks: HFTask[];
} {
  const now = Date.now();
  const file = getHfCatalogCacheFile();

  // Der Index liegt nach dem ersten Katalogzugriff im Speicher — und genau
  // dort stehen dieselben Daten, die vorher von der Platte gelesen wurden.
  // Die Datei ist ~430 KB: sie bei JEDEM list_models-Aufruf neu zu lesen und
  // zu parsen kostete mehrere Millisekunden pro Aufruf, ohne neuen Inhalt zu
  // liefern. Der Speicherstand ist zugleich der aktuellere (ein Refetch im
  // Prozess schreibt die Datei, der Index ist aber schon aktualisiert).
  if (hfCatalogIndex) {
    let modelsWithProviders = 0;
    for (const entry of hfCatalogIndex.values()) {
      // Nur live zaehlen: staging/error-only Modelle sind nicht aufrufbar,
      // und die Filterkette (keepUsableModels, image-edit) verlangt live.
      if (entry.providers.some((p) => p.status === "live")) modelsWithProviders++;
    }
    return {
      fetchedAt: new Date(hfCatalogFetchedAt),
      expiresInMs: Math.max(0, HF_CATALOG_TTL_MS - (now - hfCatalogFetchedAt)),
      file,
      persisted: hfCatalogCacheExists(),
      models: hfCatalogIndex.size,
      modelsWithProviders,
      lastFetchFailureAt: lastHfFetchFailureAt > 0 ? new Date(lastHfFetchFailureAt) : null,
      incompleteTasks: [...hfCatalogIncompleteTasks],
    };
  }

  // Noch kein Speicherstand: die Platte ist die Quelle (erster Aufruf nach
  // einem Plugin-Neustart).
  const disk = readHfCatalogCache();
  // Ueber eindeutige IDs zaehlen, nicht ueber die rohen Array-Eintraege: ein
  // Modell steht in beiden Task-Seiten und wuerde sonst doppelt gezaehlt.
  // Bewusst ein Set statt indexHfCatalog(): der Merge der Providerlisten ist
  // fuer zwei Zaehlwerte unnoetig teuer, und diese Funktion laeuft bei jedem
  // list_models-Aufruf.
  const seen = new Set<string>();
  let modelsWithProviders = 0;
  if (disk) {
    const withProviders = new Set<string>();
    for (const entry of disk.models) {
      seen.add(entry.id);
      // Nur live zaehlen: staging/error-only Modelle sind nicht aufrufbar,
      // und die Filterkette (keepUsableModels, image-edit) verlangt live.
      if (entry.providers.some((p) => p.status === "live")) withProviders.add(entry.id);
    }
    modelsWithProviders = withProviders.size;
  }
  return {
    fetchedAt: disk ? new Date(disk.fetchedAt) : null,
    expiresInMs: disk ? Math.max(0, HF_CATALOG_TTL_MS - (now - disk.fetchedAt)) : 0,
    file,
    persisted: disk !== null,
    models: seen.size,
    modelsWithProviders,
    lastFetchFailureAt: lastHfFetchFailureAt > 0 ? new Date(lastHfFetchFailureAt) : null,
    // Aus dem Speicher, nicht von der Platte: nach einem In-Memory-Refetch
    // koennen die beiden auseinanderlaufen, und gefragt ist der aktive Stand.
    incompleteTasks: [...hfCatalogIncompleteTasks],
  };
}

/**
 * Laedt den Katalog fuer die Anreicherung, ohne dass ein Fehlschlag die
 * Modulliste kippt. Der Katalog ist eine Ergaenzung: fehlt er, bleibt die
 * Liste mit ihren bisherigen Platzhaltern bestehen.
 */
export async function ensureCatalogBestEffort(): Promise<void> {
  try {
    await getHfCatalog();
  } catch {
    // Katalog optional — die Liste ist auch ohne ihn korrekt, nur ungenauer.
  }
}

/**
 * Baut den Listen-Eintrag und reichert ihn aus dem Katalog an.
 *
 * Der Katalog beantwortet drei Fragen, die die Listenabfrage nicht kann:
 *   - ist das Modell ueberhaupt image_edit-faehig (`pipeline_tag`)
 *   - bietet gerade jemand das Modell an (`status: live`)
 *   - wie schnell war er dabei (`performance.requestLatencyMs`)
 *
 * Steht ein Modell nicht im Katalog (die API listet je Seite hoechstens 1000
 * nach Likes), bleibt image_edit leer statt auf false gesetzt werden. Das
 * unterscheidet "kann kein Edit" von "weiss es nicht".
 *
 * `parameters` und `license` werden hier bewusst NICHT gesetzt: die
 * Listen-Antwort enthaelt weder `safetensors` noch `cardData`, der alte Code
 * las beide Felder und lieferte dadurch dauerhaft undefined. Nur die kuratierte
 * Liste traegt handgepflegte Werte, dort kommen sie aus curatedModels.ts.
 */
function toModelInfo(
  m: HFModel,
  source: ModelSource,
  description: string,
  assumedProvider?: string
): ModelInfo {
  const entry = getHfCatalogEntry(m.id);
  const live = getHfLiveProviders(m.id);
  const latency = getHfBestLiveLatency(m.id);
  const isVideo = source === "video";
  return {
    id: m.id,
    // Video-Rows: Provider in den Text — dort steht sonst nur Boilerplate,
    // und die Zeile ist die einzige Stelle mit Live-Signal.
    description:
      isVideo && live.length > 0 ? `${description} — live: ${live.join(", ")}` : description,
    style: "varies",
    speed: hfSpeedFromLatency(latency) ?? "medium",
    // Bild-Modelle laufen ueber kostenlose Provider, Video-Modelle werden
    // vom Provider abgerechnet — "free" waere hier eine falsche Zusage.
    access: isVideo ? "pro" : "free",
    source,
    // image_edit gilt nur fuer Bild-Tasks: auf einer Video-Liste waere ein
    // false ("bekannt nicht editierbar") fuer ein Feld, das dort nichts soll.
    image_edit: entry ? (isVideo ? undefined : entry.task === "image-to-image") : undefined,
    // Bei source='provider' belegt die Query selbst die Verfuegbarkeit. Der
    // Katalog kennt das Modell dann vielleicht nicht (ausserhalb der Top-1000
    // nach Likes) — statt das Feld zu leeren, wird der abgefragte Provider
    // genannt. Ein erfundener Status waere es nicht, der Name ist die Quelle.
    hf_providers: live.length > 0 ? live : assumedProvider ? [assumedProvider] : undefined,
    hf_latency_ms: latency > 0 ? latency : undefined,
    ...(isVideo
      ? {
          backend: "hf" as const,
          // generate_video ist image-to-video (Startframe Pflicht). Der
          // Katalog kennt den Task — ohne dieses Feld waehlt das LLM einen
          // text-to-video-Kandidaten und der Call scheitert am Startframe.
          video_task:
            entry?.task === "text-to-video" || entry?.task === "image-to-video"
              ? entry.task
              : undefined,
        }
      : {}),
  };
}

export async function getProviderModels(
  provider: string,
  limit: number = 20,
  token?: string
): Promise<ModelInfo[]> {
  const cached = getCachedProviderModels(provider, limit);
  if (cached) return cached;

  const fetchLimit = Math.min(limit * 12, 500);
  const url = `${HF_API_BASE}/models?inference_provider=${provider}&pipeline_tag=text-to-image&sort=trendingScore&limit=${fetchLimit}`;

  const headers: Record<string, string> = { Accept: "application/json" };
  if (token) headers["Authorization"] = `Bearer ${token}`;

  const res = await fetch(url, { headers, signal: AbortSignal.timeout(HF_LIST_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`HF API error: ${res.status} ${res.statusText}`);

  // providerQueried=true: die ?inference_provider=-Query belegt selbst die
  // Body ZUERST lesen: die Antwort darf nicht ueber den Katalog-Abruf hinweg
  // (kalt bis zu 4×30 s) unkonsumiert offen bleiben — Server oder Proxies
  // schliessen die Verbindung dann, und res.json() wuerfe "terminated",
  // obwohl der Abruf gelungen war.
  const rawModels = (await res.json()) as HFModel[];
  // Katalog VOR der Filterkette: keepUsableModels() braucht den Katalog, um
  // "bekannt, aber kein live-Provider" von "unbekannt" zu trennen. Ohne
  // geladenen Katalog (erster Aufruf im Prozess) faellt die Pruefung komplett
  // aus — und das ungefilterte Ergebnis landete dann 12h im Cache. Der
  // Video-Pfad macht es seit jeher richtig.
  await ensureCatalogBestEffort();

  // Verfuegbarkeit, unbekannte Modelle bleiben drin (siehe keepUsableModels).
  const models = keepUsableModels(rawModels, limit, true, ["text-to-image"]);

  const result = models.map((m) =>
    toModelInfo(m, "provider", `${m.id} — Text-to-Image model via ${provider}`, provider)
  );

  setCachedProviderModels(provider, limit, result);
  return result;
}

export async function getTrendingModels(
  limit: number = 20,
  token?: string
): Promise<ModelInfo[]> {
  const cached = getCachedTrendingModels(limit);
  if (cached) return cached;

  const fetchLimit = Math.min(limit * 12, 500);
  const url = `${HF_API_BASE}/models?pipeline_tag=text-to-image&sort=trendingScore&limit=${fetchLimit}`;

  const headers: Record<string, string> = { Accept: "application/json" };
  if (token) headers["Authorization"] = `Bearer ${token}`;

  const res = await fetch(url, { headers, signal: AbortSignal.timeout(HF_LIST_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`HF API error: ${res.status} ${res.statusText}`);

  // coversTasks deckt sich mit dem pipeline_tag der URL oben — nicht mit dem
  // Namen der Liste. Eine Liste ohne pipeline_tag wuerde hier alle vier
  // Katalog-Tasks nennen muessen.
  // Body zuerst, dann Katalog, dann filtern (siehe getProviderModels):
  // sonst faellt die Provider-Pruefung beim ersten Aufruf im Prozess aus,
  // und die Antwort bliebe waehrend des Katalog-Abrufs offen.
  const rawModels = (await res.json()) as HFModel[];
  await ensureCatalogBestEffort();
  const models = keepUsableModels(rawModels, limit, false, ["text-to-image"]);

  const result = models.map((m) =>
    toModelInfo(m, "trending", `${m.id} — Trending text-to-image model`)
  );
  setCachedTrendingModels(limit, result);
  return result;
}

export async function getDownloadedModels(
  limit: number = 20,
  token?: string
): Promise<ModelInfo[]> {
  const cached = getCachedDownloadedModels(limit);
  if (cached) return cached;

  const fetchLimit = Math.min(limit * 12, 500);
  const url = `${HF_API_BASE}/models?pipeline_tag=text-to-image&sort=downloads&limit=${fetchLimit}`;

  const headers: Record<string, string> = { Accept: "application/json" };
  if (token) headers["Authorization"] = `Bearer ${token}`;

  const res = await fetch(url, { headers, signal: AbortSignal.timeout(HF_LIST_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`HF API error: ${res.status} ${res.statusText}`);

  // Body zuerst, dann Katalog, dann filtern (siehe getProviderModels).
  const rawModels = (await res.json()) as HFModel[];
  await ensureCatalogBestEffort();
  const models = keepUsableModels(rawModels, limit, false, ["text-to-image"]);

  const result = models.map((m) =>
    toModelInfo(m, "downloads", `${m.id} — Popular text-to-image model`)
  );

  setCachedDownloadedModels(limit, result);
  return result;
}

/**
 * Video-Modelle fuer list_models source='video' (HF-Seite).
 *
 * Beide Video-Tasks live (text-to-video + image-to-video, trendingScore),
 * zusammengeführt und deduped — ein Modell steht oft in beiden. Gleiche
 * Filterkette wie die Ranking-Listen: LoRA-Adapter und Quantisierungen sind
 * auch hier keine aufrufbaren Modelle (die Listen sind voll davon, siehe
 * MiniMax-LoRAs); die Pre-SDXL-Schwelle laeuft ins Leere (alles post-2023).
 * Provider-Nachweis gibt es keinen (kein ?inference_provider=?), also gilt
 * die Standardregel: unbekannt + Katalog geladen = raus, bekannt + kein
 * live-Provider = raus.
 */
const HF_VIDEO_TAGS = ["text-to-video", "image-to-video"] as const;

export async function getHfVideoModels(
  limit: number = 20,
  token?: string
): Promise<VideoModelList> {
  const tokenKey = tokenFingerprint(token);
  const cached = getCachedVideoModels(limit, tokenKey);
  if (cached) return cached;

  const fetchLimit = Math.min(limit * 12, 500);
  const headers: Record<string, string> = { Accept: "application/json" };
  if (token) headers["Authorization"] = `Bearer ${token}`;

  const seen = new Map<string, HFModel>();
  // Pro Tag best-effort (wie fetchHfCatalog): faellt eine Seite aus, traegt
  // die andere die Liste allein — nur beide tot lassen eine leere Liste
  // zurueck. Welche Seite fehlte, wird gemeldet: eine halbe Liste sieht sonst
  // vollstaendig aus.
  const failedTags: string[] = [];
  for (const tag of HF_VIDEO_TAGS) {
    try {
      const url = `${HF_API_BASE}/models?pipeline_tag=${tag}&sort=trendingScore&limit=${fetchLimit}`;
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(HF_LIST_TIMEOUT_MS) });
      if (!res.ok) throw new Error(`HF API error: ${res.status} ${res.statusText}`);
      for (const m of (await res.json()) as HFModel[]) {
        if (m?.id && !seen.has(m.id)) seen.set(m.id, m);
      }
    } catch {
      failedTags.push(tag);
    }
  }
  if (seen.size === 0) {
    // Beide Seiten tot (oder leer): als unvollstaendige LEERE Liste melden,
    // nicht werfen. Ein Wurf landete in list_models im stillen catch - die
    // Antwort enthielt dann nur die Pollinations-Haelfte und sah vollstaendig
    // aus, obwohl das genau der Fall ist, den incompleteTags absichern soll.
    // Und ohne kurzen Cache haette jeder Aufruf waehrend des Ausfalls erneut
    // 2 Requests und bis zu 60 s gekostet.
    const empty: VideoModelList = {
      rows: [],
      incompleteTags: failedTags.length > 0 ? [...failedTags] : [...HF_VIDEO_TAGS],
    };
    setCachedVideoModels(limit, empty, EMPTY_RESULT_TTL_MS, tokenKey);
    return empty;
  }

  // Katalog ZUERST (anders als bei den Bild-Listen): Video-Listen sind voll
  // mit nicht aufrufbarem Beiwerk (Workflows, Merges, ControlNets) — ohne
  // Provider-Filter kaeme beim ersten Call nach jedem Reload nur Schrott.
  // Platten-Cache macht das im Normalfall netzfrei.
  await ensureCatalogBestEffort();
  // Tag-Reihenfolge (T2V vor I2V) sagt nichts ueber Qualitaet — likes ueber
  // beide Tags sortiert, damit kein I2V-only-Treffer unter allen T2V landet.
  const byLikes = [...seen.values()].sort((a, b) => (b.likes ?? 0) - (a.likes ?? 0));
  const models = keepUsableModels(byLikes, limit, false, HF_VIDEO_TAGS);

  const result: VideoModelList = {
    rows: models.map((m) =>
      toModelInfo(m, "video", `${m.id} — Video model (HuggingFace pipeline_tag)`)
    ),
    incompleteTags: failedTags,
  };

  // Unvollstaendige Listen kurz cachen (10 min) statt gar nicht: ohne Cache
  // wuerde jede list_models-Anfrage die fehlende Seite erneut probieren —
  // bei einem laenger anhaltenden Ausfall waeren das 2 Requests und bis zu
  // 60 s pro Aufruf. Die incompleteTags wandern mit, sodass der Hinweis auch
  // aus dem Cache kommt. Nach 10 Minuten wird neu versucht.
  setCachedVideoModels(
    limit,
    result,
    failedTags.length > 0 ? EMPTY_RESULT_TTL_MS : undefined,
    tokenKey
  );
  return result;
}

/**
 * Editing-native Modelle fuer list_models source='image-edit'.
 *
 * Quelle ist der image-to-image-Teil des Katalogs statt einer handgepflegten
 * ID-Liste: die Katalogseite ist mit 494 Modellen nicht abgeschnitten, damit
 * sind alle editing-faehigen Modelle erfasst, die ein Provider anbietet.
 *
 * Anders als bei den Ranking-Listen wird hier auf live-Provider gefiltert.
 * Der Unterschied ist nicht kosmetisch: image_edit mit backend='hf' geht
 * zwingend ueber einen Inference-Provider, ein Modell ohne liveen Provider
 * kann der Aufrufer gar nicht verwenden. In den allgemeinen Listen dagegen
 * bleibt es relevant, weil dort auch lokal geladene Modelle (lmstudio) gemeint
 * sind.
 *
 * Die kuratierten Modelle kommen zuerst und behalten ihre handgeschriebene
 * Beschreibung — die ist besser als "varies" — werden aber um Provider und
 * Latenz ergaenzt. Fehlt der Katalog, bleibt es bei den kuratierten IDs.
 */
export async function getHfImageEditModels(limit: number = 20): Promise<ModelInfo[]> {
  await ensureCatalogBestEffort();
  const curated = getCuratedEditModels();

  if (!hfCatalogIndex) return curated.slice(0, limit);

  const withProvider = [...hfCatalogIndex.values()].filter(
    (e) =>
      e.task === "image-to-image" &&
      e.providers.some((p) => p.status === "live") &&
      // Nur die Namenshaelfte der Altschwelle: HFCatalogEntry hat kein
      // createdAt (die expand=inferenceProviderMapping-Projektion liefert es
      // nicht), deshalb greift hier isPreSdxlArtifact ohne Datum. Offizielle
      // Alt-Repos fliegen trotzdem raus; Finetunes wie dreamshaper-7, die nur
      // ueber das Datum erkennbar waeren, schluepfen auf diesem Pfad durch,
      // waehrend die Ranking-Listen sie per createdAt verwerfen.
      !isPreSdxlArtifact(e.id)
  );
  if (withProvider.length === 0) return curated.slice(0, limit);

  const byLikes = [...withProvider].sort((a, b) => b.likes - a.likes);
  const seen = new Set<string>();
  const result: ModelInfo[] = [];

  // 1) kuratierte Modelle in ihrer Kurationsreihenfolge, mit Katalogdaten angereichert
  for (const model of curated) {
    seen.add(model.id);
    const live = getHfLiveProviders(model.id);
    const latency = getHfBestLiveLatency(model.id);
    result.push({
      ...model,
      image_edit: true,
      hf_providers: live.length > 0 ? live : undefined,
      hf_latency_ms: latency > 0 ? latency : undefined,
    });
  }

  // 2) der Rest aus dem Katalog, nach Likes
  for (const entry of byLikes) {
    if (seen.has(entry.id)) continue;
    if (isQuantizationArtifact(entry.id) || isLoRAArtifact(entry.id)) continue;
    const latency = getHfBestLiveLatency(entry.id);
    result.push({
      id: entry.id,
      description: `${entry.id} — Image-to-image model (HuggingFace pipeline_tag)`,
      style: "varies",
      speed: hfSpeedFromLatency(latency) ?? "medium",
      access: "free",
      source: "image-edit",
      image_edit: true,
      hf_providers: getHfLiveProviders(entry.id),
      hf_latency_ms: latency > 0 ? latency : undefined,
    });
  }

  return result.slice(0, limit);
}

/**
 * Kurzer Fingerprint des HF-Tokens fuer den Cache-Key. Der Token aendert das
 * Ergebnis (gated Repos, Sichtbarkeit), der Cache-Key muss ihn also abbilden
 * — sonst liefert eine Suche mit Token A die Treffer von Token B fuer 12h.
 * Gehasht, nicht im Klartext: der Key ist prozesslokal, aber ein Hash ist
 * trotzdem die unauffaelligere Form.
 */
function tokenFingerprint(token?: string): string {
  if (!token) return "anon";
  let hash = 0;
  for (let i = 0; i < token.length; i++) {
    hash = (hash * 31 + token.charCodeAt(i)) >>> 0;
  }
  return hash.toString(36);
}

/** Leeres Suchergebnis: kurz halten, nicht 12h. */
const EMPTY_RESULT_TTL_MS = 10 * 60 * 1000;

export async function getLoRAsForModel(
  baseModel: string,
  search: string = "",
  limit: number = 15,
  token?: string
): Promise<LoRAInfo[]> {
  // Prozess-Cache (Phase 2.B, 12h wie list_models): LoRA-Suchen sind
  // user-spezifisch und klein — kein Platten-Cache, Key mit allen Parametern.
  // Normalisiert wird EINMAL: der Key und die Query muessen dieselbe
  // Schreibweise sehen, sonst teilen sich " Anime" und "anime" einen Key,
  // obwohl sie unterschiedlich gefragt werden.
  const baseKey = baseModel.trim();
  const searchKey = search.trim();
  const cacheKey =
    `${baseKey.toLowerCase()}|${searchKey.toLowerCase()}|${limit}|${tokenFingerprint(token)}`;
  const cached = getCachedLoRAs(cacheKey);
  if (cached) return cached;

  const modelKey = baseKey.toLowerCase();
  let query: string;

  if (modelKey.includes("flux")) {
    query = searchKey ? `${searchKey.toLowerCase()} flux lora` : "flux lora";
  } else if (modelKey.includes("sdxl") || modelKey.includes("stable-diffusion")) {
    query = searchKey ? `${searchKey.toLowerCase()} sdxl lora` : "sdxl lora";
  } else if (modelKey.includes("krea")) {
    query = searchKey ? `${searchKey.toLowerCase()} krea lora` : "krea lora";
  } else if (modelKey.includes("qwen")) {
    query = searchKey ? `${searchKey.toLowerCase()} qwen lora` : "qwen lora";
  } else if (modelKey.includes("wan")) {
    query = searchKey ? `${searchKey.toLowerCase()} wan lora` : "wan lora";
  } else if (modelKey.includes("ltx")) {
    query = searchKey ? `${searchKey.toLowerCase()} ltx lora` : "ltx lora";
  } else if (modelKey.includes("hunyuan")) {
    query = searchKey ? `${searchKey.toLowerCase()} hunyuan video lora` : "hunyuan video lora";
  } else if (modelKey.includes("cogvideo")) {
    query = searchKey ? `${searchKey.toLowerCase()} cogvideo lora` : "cogvideo lora";
  } else if (modelKey.includes("minimax")) {
    // "minimax" allein trifft auch Text-Modelle — Video-Disambiguierung noetig.
    query = searchKey ? `${searchKey.toLowerCase()} minimax video lora` : "minimax video lora";
  } else {
    query = searchKey.toLowerCase() || `${baseKey.split("/").pop()?.toLowerCase() ?? ""} lora`;
  }

  const url = `${HF_API_BASE}/models?search=${encodeURIComponent(query)}&filter=lora&sort=downloads&limit=${limit}`;

  const headers: Record<string, string> = { Accept: "application/json" };
  if (token) headers["Authorization"] = `Bearer ${token}`;

  const res = await fetch(url, { headers, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`HF API error: ${res.status} ${res.statusText}`);

  const models = (await res.json()) as HFModel[];

  function extractBaseModel(m: HFModel): string {
    // Nur der Tag traegt: die Listen-Antwort enthaelt kein `cardData`, ein
    // `cardData.base_model`-Zweig waere hier dauerhaft undefined gewesen.
    const tag = (m.tags ?? []).find((t) => t.startsWith("base_model:"));
    return tag ? tag.replace("base_model:", "") : "unknown";
  }

  const result = models
    .map((m) => ({
      id: m.id,
      downloads: m.downloads ?? 0,
      likes: m.likes ?? 0,
      base_model: extractBaseModel(m),
      tags: (m.tags ?? []).filter((t) => LORA_FAMILY_TAGS.includes(t)),
      description: describeLoRA(m),
    }))
    .filter((m) => {
      if (!baseModel) return true;
      const loraBase = m.base_model.toLowerCase();
      const searchBase = baseModel.toLowerCase();
      const modelShort = searchBase.split("/").pop() || "";
      if (loraBase.includes(searchBase) || loraBase.includes(modelShort)) return true;
      // Video-LoRAs deklarieren die Familie statt der Version
      // ("Comfy-Org/MiniMax-H3" statt "MiniMax-H3-Turbo") — Familien-Match,
      // sonst wuerde der Versionsfilter fast alles verwerfen. Token-Praefix
      // (kein Substring), damit "swan" nicht zu "wan" wird.
      const family = matchesVideoFamily(baseModel);
      return family ? matchesVideoFamily(loraBase) === family : false;
    });

  // Leere Treffer werden nur kurz gehalten: HF-Suche ist pingelig, ein
  // transientes Leerergebnis ist von "diese LoRA existiert nicht" nicht zu
  // unterscheiden - 12h lang waere das eine falsche Aussage ans LLM.
  setCachedLoRAs(
    cacheKey,
    result,
    result.length === 0 ? EMPTY_RESULT_TTL_MS : undefined
  );
  return result;
}

/** Video-Basis-Modell? Entscheidet Query-Formulierung und Usage-Texte. */
const VIDEO_MODEL_FAMILIES = ["wan", "ltx", "hunyuan", "cogvideo", "minimax"];

/**
 * Familien-Match per Token-Praefix statt Substring: "wan2" gehoert zu "wan",
 * "swan" nicht (Substring wuerde treffen). Nutzt repoNameTokens wie die
 * Artefakt-Filter.
 */
function matchesVideoFamily(modelId: string): string | null {
  const tokens = repoNameTokens(modelId);
  for (const f of VIDEO_MODEL_FAMILIES) {
    for (const t of tokens) {
      if (t === f || t.startsWith(f)) return f;
    }
  }
  return null;
}

export function isVideoBaseModelId(modelId: string): boolean {
  return matchesVideoFamily(modelId) !== null;
}

/** Familien-Tags (Bild + Video) fuer das tags-Feld. */
const LORA_FAMILY_TAGS = [
  "lora",
  "flux",
  "sdxl",
  "stable-diffusion",
  "krea",
  "qwen",
  "wan",
  "ltx",
  "hunyuan",
  "cogvideo",
  "minimax",
  "video",
];

/** Rauschen raus: Lizenzen, Regionen, base_model-Tags, Sprachcodes (ausser "xl"), Task-/Runtime-Tags. */
const LORA_TAG_NOISE =
  /^(arxiv:|license:|region:|base_model:)|^(?!xl$)[a-z]{2}$|^(diffusers|comfyui|safetensors|transformers|pytorch|text-to-video|image-to-video|text-to-image|image-to-image)$/;

/**
 * Kurzbeschreibung aus Listen-Daten: Die List-Response enthaelt kein cardData,
 * also sind Likes/Downloads + die auffaelligsten Tags alles, was das LLM zur
 * Auswahl bekommt. Max. 6 Tags, ASCII (Encoding-Historie des Repos).
 */
function describeLoRA(m: HFModel): string {
  const stats = `${m.likes ?? 0} likes, ${m.downloads ?? 0} downloads`;
  const notable = (m.tags ?? [])
    .filter((t) => !LORA_FAMILY_TAGS.includes(t) && !LORA_TAG_NOISE.test(t))
    .slice(0, 6);
  return notable.length > 0 ? `${stats} | ${notable.join(", ")}` : stats;
}

export async function getDefaultLoRAs(
  baseModel: string,
  limit: number = 10,
  token?: string
): Promise<LoRAInfo[]> {
  return getLoRAsForModel(baseModel, "", limit, token);
}
