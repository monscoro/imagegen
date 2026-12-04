import { text, tool, type Tool, type ToolCallContext, type ToolsProvider } from "@lmstudio/sdk";
import type { ModelInfo, VideoModelList, LoRAInfo } from "./types";

/**
 * Argumente der geteilten image_edit-Kernfunktion. `image_edit` und
 * `compose_images` nutzen dieselbe Implementierung und unterscheiden sich nur
 * in der Zod-Validierung: dort ist `image` Pflicht und `images` optional, hier
 * sind mindestens zwei Referenzen Pflicht. Deshalb dieser Typ statt zweier
 * fast identischer Objektliterale.
 */
type ImageEditArgs = {
  image: string;
  images?: string[];
  prompt: string;
  backend: "hf" | "pollinations";
  model_id: string;
  provider: string;
  negative_prompt: string;
  lora_id: string;
  lora_scale: number;
  quality?: "low" | "medium" | "high" | "hd";
  width: number;
  height: number;
  name: string;
  /** Hinweis aus compose_images (Auto-Modellwahl), vom Kern in notes uebernommen. */
  autoNote?: string;
};

type ToolContext = ToolCallContext;


import { InferenceClient } from "@huggingface/inference";
import { z } from "zod";
import { writeFile, mkdir } from "fs/promises";
import * as path from "path";
import * as os from "os";
import { pluginConfigSchematics } from "./config";
import {
  getCuratedModels,
  getProviderModels,
  getTrendingModels,
  getDownloadedModels,
  getLoRAsForModel,
  getDefaultLoRAs,
  getHfImageEditModels,
  getHfVideoModels,
  isVideoBaseModelId,
  getHfCatalogCacheInfo,
  ensureCatalogBestEffort,
} from "./hfApi";
import { checkRateLimit, recordGeneration } from "./rateLimit";
import { resolveImageInput } from "./imageInput";
import { listOutputImages } from "./workspace";
import { lookupLibrary, isBallerinaBook, isBallerinaProfile } from "./curatedLibrary";
import {
  getAllBooks,
  getAllRecords,
  getBookById,
  getRecordById,
  createBook,
  updateBook,
  deleteBook,
  createRecord,
  updateRecord,
  deleteRecord,
  getActiveRecordRefs,
  addActiveRecord,
  removeActiveRecord,
  removeActiveRecordsOfBook,
  clearActiveRecords,
  listAspects,
  refOf,
  bindActiveScope as bindRecordScope,
} from "./libraryStore";
import {
  getPollinationsModels,
  buildPollinationsPostBody,
  buildPollinationsEditForm,
  inspectPollinationsEditReferences,
  describePollinationsReferenceSupport,
  getPollinationsModelCapabilities,
  getPollinationsVideoCapabilities,
  getPollinationsVideoCatalogCacheInfo,
  listPollinationsCatalogExtras,
  detectImageMime,
  getPollinationsKnownCost,
  POLLINATIONS_DEFAULT_MODEL,
  POLLINATIONS_DEFAULT_EDIT_MODEL,
  type PollinationsEditModelCapabilities,
  type PollinationsVideoModelCapabilities,
} from "./pollinations";
import { getHfCosts, getPollinationsCostMap, getCatalogState } from "./costCache";
import { estimateImageCostFor, type ImageCostOptions } from "./imageCost";
import {
  resolveVideoTarget,
  uploadStillToPollinations,
  buildVideoRequestUrl,
  downloadVideo,
  HF_DEFAULT_VIDEO_MODEL,
  type VideoTier,
} from "./video";
import { formatVideoPricing, estimateVideoCost } from "./videoCost";
import { getModelCacheInfo } from "./modelCache";
import {
  getAllDirectives,
  getActiveIds,
  addActiveDirective,
  removeActiveDirective,
  clearActiveDirectives,
  createDirective,
  updateDirective,
  deleteDirective,
  getDirectiveById,
  bindActiveScope as bindProfileScope,
  getActiveScopeKey as getProfileScopeKey,
} from "./directiveStore";
import {
  workingDirLabel,
  NO_WORKING_DIR_KEY,
  type WorkingDirCapable,
} from "./workspace";

function json(obj: unknown): string {
  return JSON.stringify(obj, null, 2);
}

/**
 * Katalog-Faehigkeiten fuer Listen-Ausgaben. Fehlschlaege werden geschluckt: eine
 * nicht erreichbare Capability-Quelle darf list_models nicht unbenutzbar machen,
 * dann fehlen die Multi-Image-Felder und der Aufrufer sieht den Fallback-Hinweis.
 */
async function loadPollinationsCapabilities(): Promise<
  Map<string, PollinationsEditModelCapabilities> | null
> {
  try {
    return await getPollinationsModelCapabilities();
  } catch {
    return null;
  }
}

/**
 * Totale Video-Rows aus dem Live-Katalog (/video/models): eine Zeile pro Modell,
 * Aliase deduped. Absichtlich schlank — Dauer/Resolution/Caps/Preis in EINER
 * Beschreibungszeile, damit die Liste nicht pro Modell explodiert.
 *
 * Die Tarif-Auswertung (Basisrate + pricing_variants) liegt in videoCost.ts —
 * dort auch funktional getestet (scripts/check-video-costs.js).
 */
function buildPollinationsVideoRows(
  caps: Map<string, PollinationsVideoModelCapabilities> | null
): ModelInfo[] {
  if (!caps) return [];
  const seen = new Set<string>();
  const rows: ModelInfo[] = [];
  for (const cap of caps.values()) {
    const key = cap.name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    // Wie bei den Image-Extras: fremde Kategorien und Community-Spiegel
    // gehoeren nicht in die Liste.
    if (cap.category && cap.category !== "video") continue;
    if (cap.community) continue;
    const parts: string[] = [];
    if (cap.title && cap.title !== cap.name) parts.push(cap.title);
    if (cap.min_duration !== undefined) {
      parts.push(`${cap.min_duration}–${cap.max_duration ?? cap.min_duration}s`);
    }
    if (cap.resolutions?.length) parts.push(cap.resolutions.join("/"));
    const caps = cap.video_capabilities ?? [];
    // start_frame ist die Faehigkeit, die generate_video BRAUCHT (es schickt
    // immer ein Startframe). Ohne sie ist die Zeile fuer dieses Tool nicht
    // nutzbar — z.B. mirelo/sfx-2.0 (Audio-Effekte auf ein Referenzvideo) und
    // minimax/minimax-h3 (nur audio_output). Solche Modelle als
    // "image-to-video" zu etikettieren, waere eine falsche Zusage.
    const hasStartFrame = caps.includes("start_frame");
    const vcaps = caps.filter((c) => c !== "start_frame");
    if (vcaps.length) parts.push(vcaps.join("+"));
    const noStartNote = hasStartFrame
      ? ""
      : " — no start_frame: not usable with generate_video (it needs a start frame)";
    // Volle Tarifstaffel statt nur der Default-Rate: bei seedance kostet 480p
    // 0.00992, 720p 0.021 und 1080p 0.0486 pollen/s — die Zeile muss das zeigen,
    // sonst plant das LLM mit dem teuersten oder einem falschen Preis.
    const cost = formatVideoPricing(cap);
    // Degraded-Upstream transparent machen: wer einen angeschlagenen Upstream waehlt,
    // soll es vor dem bezahlten Call sehen (z.B. seedance-2.0).
    const degraded = cap.health?.status === "degraded" ? " (degraded upstream)" : "";
    rows.push({
      id: cap.name,
      description: (parts.length > 0 ? `${cap.name} — ${parts.join(", ")}` : cap.name) + degraded + noStartNote,
      style: "varies",
      speed: "medium",
      access: cap.paid_only ? "pro" : "free",
      source: "video",
      // Die Video-Liste mischt Pollinations- und HF-Modelle: ohne diese
      // Felder ruft das LLM ein HF-Modil mit dem Default-Backend auf.
      backend: "pollinations",
      ...(hasStartFrame ? { video_task: "image-to-video" as const } : {}),
      ...(cost ? { cost } : {}),
    });
  }
  return rows;
}

async function loadPollinationsVideoCapabilities(): Promise<
  Map<string, PollinationsVideoModelCapabilities> | null
> {
  try {
    return await getPollinationsVideoCapabilities();
  } catch {
    return null;
  }
}

/**
 * Liefert source/readonly nur dann als Abschnitts-Meta zurueck, wenn ALLE Eintraege
 * identisch sind — sonst bleibt es pro Eintrag stehen. Spart bei kuratierten,
 * read-only Sammlungen (der Normalfall) sehr viele Tokens.
 */
function uniformMeta<T extends { source: string; readonly: boolean }>(
  items: readonly T[]
): { source: T["source"]; readonly: boolean } | null {
  if (items.length === 0) return null;
  const first = items[0];
  const same = items.every((i) => i.source === first.source && i.readonly === first.readonly);
  return same ? { source: first.source, readonly: first.readonly } : null;
}

/** Facetten als kompakter String statt Objektliste: "aftercare×2, bondage, play". */
function facetSummary(records: readonly { aspect: string }[]): string {
  const counts = new Map<string, number>();
  for (const r of records) counts.set(r.aspect, (counts.get(r.aspect) ?? 0) + 1);
  return Array.from(counts.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([aspect, n]) => (n > 1 ? `${aspect}×${n}` : aspect))
    .join(", ");
}

/**
 * Kostenschaetzung fuer Render-Results (Planungshilfe fuer die Tool-LLM).
 * Pollinations: Live-Katalog zuerst (12h-Cache) — dort stehen die
 * Qualitaets-/Groessenstaffeln (grok: Low·1K 0.04 … Medium·2K 0.08) und die
 * Input-Image-Rate; die statische kuratierte Tabelle greift offline.
 * HF laeuft ueber Provider-Credits. Meldet ehrlich "unknown" statt zu raten.
 */
async function estimateImageCost(
  backend: string,
  modelToUse: string,
  opts: ImageCostOptions = {}
): Promise<string> {
  if (backend === "pollinations") {
    try {
      const caps = await getPollinationsModelCapabilities();
      const live = estimateImageCostFor(caps.get(modelToUse.trim().toLowerCase()), opts);
      if (live) return live;
    } catch {
      // Katalog nicht erreichbar — kuratierte Tabelle oder "unknown".
    }
    const curated = getPollinationsKnownCost(modelToUse);
    if (curated) return curated;
    return "unknown — see list_models source='pollinations'";
  }
  return getHfCosts()[modelToUse]?.cost ?? "provider credit (HF, see list_models)";
}

/**
 * Sammelt die Referenz-Reihenfolge fuer image_edit: 'image' (erste Referenz, immer
 * String) gefolgt von 'images' (optionale weitere Referenzen).
 *
 * Behebt zudem den haeufigsten LLM-Fehler: ein Array wird als JSON-String in
 * 'image' geschickt (image: "[\"C:\\\\a.jpg\", \"C:\\\\b.jpg\"]"), weil das Schema
 * frueher eine anyOf-Union war. Solche Strings werden hier als Array erkannt und
 * aufgeloest, statt als Dateiname mit dem Literal '["..."]' zu scheitern.
 */
function normalizeImageEditReferences(image: string, images?: string[]): string[] {
  const clean = (value: string): string => value.trim();
  let head: string[];

  if (image.trim().startsWith("[")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(image);
    } catch {
      parsed = undefined;
    }
    if (Array.isArray(parsed) && parsed.every((entry) => typeof entry === "string")) {
      head = (parsed as string[]).map(clean);
    } else {
      throw new Error(
        `The 'image' parameter must be a single path/URL string, but it looks like a ` +
        `malformed array: ${image.slice(0, 120)}. Pass the first reference as 'image' and any ` +
        `further references as 'images' (e.g. images=["/abs/b.jpg"]).`
      );
    }
  } else {
    head = [clean(image)];
  }

  const refs = [...head, ...(images ?? []).map(clean)];
  if (refs.length === 0) {
    throw new Error(
      `No reference image was supplied ('image' resolved to an empty list). Pass a single ` +
        `path/URL as 'image'.`
    );
  }
  if (refs.some((value) => !value)) {
    throw new Error("Every image entry must be a non-empty file path or public image URL.");
  }
  if (refs.length > 16) {
    throw new Error(`At most 16 reference images are supported, but ${refs.length} were supplied.`);
  }
  return refs;
}

/**
 * Tools, die den aktiven Inclination-Stack lesen oder veraendern. Nur fuer
 * diese wird der Stack an den Working Dir des Chats gebunden — generate_image
 * und Co. sollen den Stack nicht unnoetig wechseln.
 */
const INCLINATION_TOOLS = new Set([
  "inclination_prompt_list",
  "inclination_prompt_manage",
  "inclination_prompt_library",
]);

/**
 * Bindet beide Stacks (Profile + Library-Records) an den Working Dir des
 * aktuellen Chats. Beide Stores teilen sich denselben Bucket-Key; jeder merkt
 * sich, ob sein Key vom letzten Aufruf abweicht, und laedt dann neu.
 *
 * Der Working Dir kommt vom Session-Controller dieser Tools: der SDK erzeugt
 * pro initSession einen ToolsProviderController MIT workingDirectoryPath
 * (siehe @lmstudio/sdk, setToolsProvider) — die Tool-Closures kennen also den
 * Ordner ihres Chats. Bisher banden die Stores ueber den Broker (workspace.ts)
 * an den Working Dir der zuletzt gesehenen Prediction, also potenziell eines
 * ANDEREN Chats — das war die Quelle der Cross-Bucket-Schreibvorgaenge.
 * Der ctx des ToolCallContext bleibt eine Attrappe (der SDK reicht den
 * Working Dir an Tool-Calls nicht durch), der ctl nicht.
 */
function bindInclinationScope(ctl: WorkingDirCapable | null): string {
  // Beide Stores bekommen dasselbe Argument und `resolveWorkingDirKey` ist
  // deterministisch — die zurueckgegebenen Keys sind identisch, ein
  // Nachpruefen ist damit gegenstandslos. Beide muessen aber aufgerufen
  // werden: jeder merkt sich seinen eigenen letzten Key und laedt nur dann neu.
  bindProfileScope(ctl);
  return bindRecordScope(ctl);
}

function safe_impl<T extends Record<string, unknown>>(
  name: string,
  fn: (params: T, ctx: ToolCallContext) => Promise<string>
): (params: T, ctx: ToolCallContext) => Promise<string> {
  return async (params: T, ctx: ToolCallContext) => {
    if (ctx.signal.aborted) {
      return JSON.stringify({ tool_error: true, tool: name, error: "cancelled" });
    }
    try {
      return await fn(params, ctx);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return JSON.stringify({
        tool_error: true,
        tool: name,
        error: msg,
        hint: "Read the error above, fix the parameter causing the issue, and retry the tool call.",
      }, null, 2);
    }
  };
}

function levenshtein(a: string, b: string): number {
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}

/** Ähnlichkeits-Vorschläge: Substring-Treffer zuerst, dann Edit-Distance (Tippfehler). */
function suggestIds(candidates: string[], target: string): string[] {
  const t = target.toLowerCase();
  return candidates
    .map((c) => {
      const lc = c.toLowerCase();
      return { c, sub: lc.includes(t) || (t.length >= 4 && t.includes(lc)), d: levenshtein(lc, t) };
    })
    .filter((x) => x.sub || x.d <= Math.max(2, Math.floor(t.length / 3)))
    .sort((x, y) => (x.sub === y.sub ? x.d - y.d : x.sub ? -1 : 1))
    .slice(0, 5)
    .map((x) => x.c);
}

function profileNotFound(clean: string): Error {
  const close = suggestIds(getAllDirectives().map((d) => d.id), clean);
  return new Error(
    `Profil "${clean}" nicht gefunden.` +
      (close.length ? ` Meintest du: ${close.join(", ")}?` : "") +
      ` Neues anlegen: inclination_prompt_manage({store:"profile", action:"create", name:"${clean}", ` +
      `description:"Kurzbeschreibung", prompt:"inclination: …"}). Verfügbar: inclination_prompt_list.`
  );
}

function bookNotFound(clean: string): Error {
  const all = getAllBooks();
  const close = suggestIds(all.map((b) => b.id), clean);
  return new Error(
    `Buch "${clean}" nicht gefunden.` +
      (close.length ? ` Meintest du: ${close.join(", ")}?` : "") +
      ` Neues Buch: inclination_prompt_manage({store:"book", action:"create", name:"${clean}", description:"…"}). ` +
      `Vorhandene Bücher: ${all.map((b) => b.id).join(", ")}.`
  );
}

function recordNotFound(ref: string): Error {
  const close = suggestIds(getAllRecords().map((r) => refOf(r.book, r.id)), ref);
  return new Error(
    `Record "${ref}" nicht gefunden.` +
      (close.length ? ` Meintest du: ${close.join(", ")}?` : "") +
      ` Neuer Record: inclination_prompt_manage({store:"record", action:"create", book:"…", name:"…", aspect:"…", content:"…"}). ` +
      `Katalog: inclination_prompt_library({query:""}).`
  );
}

function resolvePath(p: string): string {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
  return path.resolve(p);
}

function slugifyFilename(raw: string): string {
  return raw
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/^-+|-+$/g, "");
}

function timestampedFilename(ext: "png" | "jpeg" | "webp", prefix: "hf" | "pl" = "hf", name = ""): string {
  const ts = new Date().toISOString().replace(/[:.]/g, "-").replace("T", "_").slice(0, 19);
  const slug = slugifyFilename(name);
  return `${prefix}-${ts}${slug ? `-${slug}` : ""}.${ext}`;
}

async function saveImageBuffer(
  buffer: Buffer,
  mimeType: string,
  outputDir: string,
  prefix: "hf" | "pl" = "hf",
  name = ""
): Promise<{ filePath: string; filename: string }> {
  const ext: "png" | "jpeg" | "webp" =
    mimeType.includes("jpeg") || mimeType.includes("jpg") ? "jpeg"
    : mimeType.includes("webp") ? "webp"
    : "png";
  const filename = timestampedFilename(ext, prefix, name);
  const filePath = path.join(outputDir, filename);
  await writeFile(filePath, buffer);
  return { filePath, filename };
}

export const toolsProvider: ToolsProvider = async (ctl) => {
  const cfg = ctl.getPluginConfig(pluginConfigSchematics);

  const getToken = () => cfg.get("hfApiToken").trim();
  const getPollinationsKey = () => {
    try {
      return (cfg.get("pollinationsApiKey") as unknown as string)?.trim() ?? "";
    } catch {
      return "";
    }
  };
  const getModel = () => cfg.get("defaultModel").trim() || "black-forest-labs/FLUX.1-dev";
  const getEditModel = () =>
    cfg.get("defaultEditModel").trim() || "black-forest-labs/FLUX.2-dev";
  const getOutputDir = () => resolvePath(cfg.get("outputDirectory").trim() || "~/images");
  const getRateLimitConfig = () => ({
    cooldownMs: Number(cfg.get("rateLimitCooldown")) || 5000,
    dailyCap: Number(cfg.get("rateLimitDailyCap")) || 75,
  });
  // Config-Schalter für das Neigungsprompt-Subsystem (default an).
  const inclinationsEnabled = cfg.get("enableInclinationPrompts") !== false;
  // Config-Schalter für Video (default an): generate_video kostet pro Sekunde.
  const videoEnabled = cfg.get("enableVideo") !== false;
  // Experiment-Schalter fürs Ballerina-Lorebook (default an): aus blendet Buch,
  // Records und Profil aus list/library/manage aus (Stack bleibt, pausiert nur).
  const ballerinaEnabled = cfg.get("enableBallerinaLorebook") !== false;
  const ballerinaOff = () =>
    new Error(
      "Ballerina-Lorebook ist experimentell und in der Config deaktiviert " +
      "(enableBallerinaLorebook). Zum Nutzen in den Plugin-Einstellungen einschalten."
    );

  let isGenerating = false;
  let lastPollinationsCall = 0;

  /**
   * Tool-Wrapper fuer diese Session: der aktive Inclination-Stack haengt am
   * Working Dir des Chats, und `ctl` ist der Session-Controller mit genau
   * diesem Working Dir. Bindung VOR dem Impl-Aufruf, sonst laeuft ein Tool
   * gegen den Stack des vorherigen Verzeichnisses (Cache im Modul, nicht pro
   * Aufruf).
   */
  const safe = <T extends Record<string, unknown>>(
    name: string,
    fn: (params: T, ctx: ToolCallContext) => Promise<string>
  ) =>
    safe_impl(name, async (params: T, ctx: ToolCallContext) => {
      if (INCLINATION_TOOLS.has(name)) bindInclinationScope(ctl ?? null);
      return fn(params, ctx);
    });

  /** Geteilter Kern von image_edit und compose_images — nicht doppelt pflegen. */
  const runImageEdit = async ({ image, images, prompt, backend, model_id, provider, negative_prompt, lora_id, lora_scale, quality, width, height, name, autoNote }: ImageEditArgs, ctx: ToolContext): Promise<string> => {
      const usePollinations = backend === "pollinations";
      const imageInputs = normalizeImageEditReferences(image, images);
      if (!usePollinations && imageInputs.length !== 1) {
        throw new Error(
          `backend='hf' supports exactly one reference image, but ${imageInputs.length} were supplied. ` +
          "Use backend='pollinations' and a model whose max_reference_images is high enough."
        );
      }
      ctx.status(`Reading ${imageInputs.length === 1 ? "reference image" : `${imageInputs.length} reference images`}…`);
      const cleanLora = lora_id.trim();
      const cleanNegative = negative_prompt.trim();

      if (!usePollinations) {
        const token = getToken();
        if (!token) {
          throw new Error(
            "HuggingFace API token is not set. " +
            "Go to plugin settings and paste your token from huggingface.co/settings/tokens. " +
            "Alternatively use backend='pollinations' which needs no HF token."
          );
        }
      }
      if (usePollinations && cleanLora) {
        throw new Error(
          "lora_id is not supported with backend='pollinations'. " +
          "Use backend='hf' with a FLUX base model for LoRAs."
        );
      }

      const rateLimitResult = checkRateLimit(getRateLimitConfig());
      if (!rateLimitResult.ok) {
        throw new Error(rateLimitResult.error);
      }

      const pollinationsKey = usePollinations ? getPollinationsKey() : "";
      if (usePollinations) {
        if (!pollinationsKey) {
          throw new Error(
            "Pollinations API key is not set (required since Sep 2026). " +
            "Set pollinationsApiKey in plugin config (get one at https://enter.pollinations.ai/keys) " +
            "or use backend='hf'."
          );
        }
        // Key ist oben garantiert: ~1 Request pro 5s (gleicher Account/Rate-Limit wie generate_image).
        const pollinationsCooldownMs = 5_000;
        const waited = Date.now() - lastPollinationsCall;
        if (waited < pollinationsCooldownMs) {
          throw new Error(
            `Pollinations allows ~1 request per ${pollinationsCooldownMs / 1000}s on your tier. ` +
            `Wait ${Math.ceil((pollinationsCooldownMs - waited) / 1000)}s and retry.`
          );
        }
      }

      if (isGenerating) {
        throw new Error("Another generation is already in progress. Wait for it to finish.");
      }
      isGenerating = true;

      try {
        const outputDir = getOutputDir();
        await mkdir(outputDir, { recursive: true });

        const modelToUse = usePollinations
          ? model_id.trim() || POLLINATIONS_DEFAULT_EDIT_MODEL
          : model_id.trim() || getEditModel();
        let maxReferenceImages: number | undefined;
        let referenceWarning: string | null = null;
        if (usePollinations && imageInputs.length > 1) {
          const referenceCheck = await inspectPollinationsEditReferences(
            modelToUse,
            imageInputs.length
          );
          maxReferenceImages = referenceCheck.maxReferenceImages;
          referenceWarning = referenceCheck.warning;
        }

        const inputImages = await Promise.all(
          imageInputs.map((imageInput) => resolveImageInput(imageInput, [outputDir]))
        );
        const primaryInput = inputImages[0];

        let outBuffer: Buffer;
        let mimeType: string;
        const notes: string[] = [];

        if (quality !== undefined && !usePollinations) {
          notes.push("quality is only supported with backend='pollinations' and was ignored here.");
        }
        if ((width || height) && !usePollinations) {
          notes.push("width/height are only supported with backend='pollinations' and were ignored here.");
        }

        if (usePollinations) {
          if (cleanNegative) {
            notes.push("negative_prompt is not supported by Pollinations and was ignored.");
          }
          if (autoNote) {
            notes.push(autoNote);
          }
          if ((width && !height) || (!width && height)) {
            notes.push("POST size needs width AND height (WIDTHxHEIGHT); a single dimension was ignored. Use both for exact size.");
          }
          if (provider.trim() && provider.trim() !== "auto") {
            notes.push(`provider='${provider.trim()}' is HF-only and was ignored (backend='pollinations').`);
          }
          if (imageInputs.length > 1) {
            notes.push(
              `Sent ${imageInputs.length} ordered reference images to Pollinations in one request; ` +
              `catalog limit for '${modelToUse}' is max_reference_images: ${maxReferenceImages}.`
            );
          }
          if (referenceWarning) {
            notes.push(referenceWarning);
          }

          const { url, headers, form, qualityDropped } = buildPollinationsEditForm({
            prompt,
            model: modelToUse,
            images: inputImages,
            apiKey: pollinationsKey,
            quality,
            width: width || undefined,
            height: height || undefined,
          });
          if (qualityDropped && quality) {
            notes.push(`quality='${quality}' is only documented for gpt-image/grok-imagine-image-2.0 models and was ignored for '${modelToUse}'.`);
          }

          ctx.status(`Editing with Pollinations (${modelToUse})…`);
          // Zeitstempel VOR dem Request: die API ist auch dann beruehrt, wenn
          // der Call fehlschlaegt (Rate-Limit, Timeout, Non-Image-Antwort).
          // Waere der Stempel erst im Erfolgsfall gesetzt, laeuft der Cooldown
          // nach einem Fehlschlag sofort weiter und wuerde das Limit treiben.
          lastPollinationsCall = Date.now();
          const res = await fetch(url, {
            method: "POST",
            headers,
            body: form,
            signal: AbortSignal.timeout(180_000),
          });
          if (!res.ok) {
            const errText = await res.text().catch(() => "");
            if (res.status === 401) {
              throw new Error("Pollinations API error: 401 Unauthorized — set pollinationsApiKey in plugin config.");
            }
            if (res.status === 402 || res.status === 403) {
              throw new Error(`Pollinations API error: ${res.status} ${res.statusText} ${errText} — paid_only model or exhausted Pollen budget? Check key balance / use a free model.`);
            }
            throw new Error(`Pollinations API error: ${res.status} ${res.statusText} ${errText}`);
          }

          // Antwort: JSON mit data[0].b64_json ODER data[0].url (ggf. nachladen).
          const contentType = (res.headers.get("content-type") || "").toLowerCase();
          if (contentType.includes("application/json")) {
            const jsonRes = await res.json() as {
              data?: { b64_json?: string; url?: string }[];
            };
            const item = jsonRes.data?.[0];
            if (item?.b64_json) {
              outBuffer = Buffer.from(item.b64_json, "base64");
              mimeType = detectImageMime(outBuffer);
            } else if (item?.url) {
              const dl = await fetch(item.url, { signal: AbortSignal.timeout(60_000) });
              if (!dl.ok) {
                throw new Error(`Pollinations returned an image URL but download failed: ${dl.status} ${dl.statusText}`);
              }
              outBuffer = Buffer.from(await dl.arrayBuffer());
              mimeType = detectImageMime(outBuffer);
            } else {
              throw new Error("Pollinations API returned no image data");
            }
          } else {
            outBuffer = Buffer.from(await res.arrayBuffer());
            mimeType = contentType.startsWith("image/") ? contentType.split(";")[0] : detectImageMime(outBuffer);
            if (!mimeType.startsWith("image/")) {
              const preview = outBuffer.toString("utf-8").slice(0, 200);
              throw new Error(`Pollinations returned non-image content (${mimeType}): ${preview}`);
            }
          }
          notes.push("Pollinations API (gen.pollinations.ai POST /v1/images/edits): safe=false, private, no watermark with key. Credit consumed.");
        } else {
          const token = getToken();
          const providerToUse = (provider.trim() || "auto") as
            "auto" | "fal-ai" | "replicate" | "wavespeed" | "together" | "nscale";

          const hf = new InferenceClient(token);
          // Copy out of the Node buffer pool so TS accepts it as BlobPart.
          const inputBlob = new Blob([new Uint8Array(primaryInput.buffer)], {
            type: primaryInput.mimeType,
          });

          const parameters: Record<string, unknown> = {};
          if (cleanNegative) parameters.negative_prompt = cleanNegative;
          if (cleanLora) parameters.loras = [{ path: cleanLora, scale: lora_scale }];

          ctx.status(`Editing with ${modelToUse}…`);
          let blob: Blob;
          try {
            blob = await hf.imageToImage({
              provider: providerToUse,
              model: modelToUse,
              inputs: inputBlob,
              parameters: {
                prompt,
                ...parameters,
              },
            }) as unknown as Blob;
          } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err);
            if (/not supported for task image-to-image/i.test(msg)) {
              throw new Error(
                `${msg} — use an editing-native model instead: ` +
                `'black-forest-labs/FLUX.2-dev' (default), 'black-forest-labs/FLUX.1-Kontext-dev' ` +
                `or 'Qwen/Qwen-Image-Edit'. ` +
                `Base text-to-image models (FLUX.1-dev, SDXL, Qwen-Image) have no image-to-image provider mapping.`
              );
            }
            throw err;
          }

          mimeType = blob.type || "image/png";
          outBuffer = Buffer.from(await blob.arrayBuffer());
        }

        const { filePath, filename } = await saveImageBuffer(outBuffer, mimeType, outputDir, usePollinations ? "pl" : "hf", name);

        recordGeneration();
        const quota = checkRateLimit(getRateLimitConfig());

        return json({
          success: true,
          file_path: filePath,
          filename,
          output_dir: outputDir,
          backend: usePollinations ? "pollinations" : "hf",
          model_used: modelToUse,
          estimated_cost: await estimateImageCost(usePollinations ? "pollinations" : "hf", modelToUse, {
            quality,
            referenceImages: imageInputs.length,
          }),
          input_image: imageInputs.length === 1 ? imageInputs[0] : imageInputs,
          input_image_count: imageInputs.length,
          input_source: primaryInput.source,
          input_sources: inputImages.map((input) => input.source),
          max_reference_images: maxReferenceImages,
          prompt,
          negative_prompt: cleanNegative || null,
          lora_used: cleanLora || null,
          lora_scale: cleanLora ? lora_scale : null,
          file_size_bytes: outBuffer.length,
          mime_type: mimeType,
          quota: {
            guard: "plugin daily limit (config), not HF credits",
            limit: quota.limit,
            used: quota.used,
            remaining: quota.remaining,
            resets_in_hours: quota.resetInHours,
          },
          notes: notes.length > 0 ? notes : undefined,
          message:
            `Edited image saved to ${filePath}` +
            (quota.remaining === 0
              ? " — daily generation quota reached; next generation is blocked until local midnight."
              : ""),
        });
      } finally {
        isGenerating = false;
      }
  };

  const tools: Tool[] = [

    tool({
      name: "generate_image",
      description: text`
        Generate an image from a text prompt. Saves the image to disk and returns the file path.

        Use when the user asks to generate, create, draw, paint, or visualize something.
        To edit an existing image instead, use image_edit.

        Backends (parameter 'backend'):
        - "hf" (default): HuggingFace Inference Providers. Requires HF API token from config.
          Models are HuggingFace IDs — browse with list_models (source curated/provider/trending/downloads).
          LoRAs: pass lora_id (fal-ai sub-provider); browse with list_loras.
          BEST QUALITY for complex/detailed prompts — recommended for production.
        - "pollinations": Pollinations.ai — requires pollinationsApiKey in config.
          Uses gen.pollinations.ai API. Browse models with list_models source='pollinations'.

        MODEL IDS for pollinations backend:
        • Use FULL canonical IDs (e.g. "black-forest-labs/flux.1-schnell").
        • Valid short aliases: "flux" (= flux.1-schnell), "kontext" (= flux.1-kontext-pro),
          "seedream5" (= seedream-5.0-lite). ALL OTHER IDs MUST BE FULL FORM.
        • Blank model_id defaults to "black-forest-labs/flux.1-schnell".

        PARAMETERS:
        • prompt: descriptive text — subject, style, lighting, mood, quality terms.
        • width/height: pollinations only. POST needs BOTH (a single dimension is ignored).
          Sizes do NOT change the price — Pollinations bills flat per image - except grok-imagine-image-2.0, which has a quality/size price ladder (0.04-0.08).
        • seed: POST never sends seed — any seed value is ignored (note in result).
        • quality: only for gptimage/grok-imagine-image-2.0 family; ignored otherwise.
        • negative_prompt: HF only, ignored with pollinations.
        • lora_id: HF only, rejected with error on pollinations.

        COST vs CAPABILITY (plan before rendering — every call bills):
        • Pollinations image prices are FLAT per image (flux ~0.002, klein ~0.005,
          kontext ~0.03, seedream ~0.035, grok-2.0 0.04-0.08 pollen je nach quality/size; gpt-image-2/gemini
          token-based). Smaller sizes do NOT save money. Live costs: list_models.
        • Cheap models fail complex scenes: flux.1-schnell is for simple/fast drafts,
          NOT for multi-figure choreography, fine hands, or dense fashion-editorial —
          those need FLUX.1-dev (hf), grok-imagine-image-2.0 or gpt-image-2.
          A failed cheap call + a retry costs MORE than one capable call.
        • The result carries 'estimated_cost' — use it to budget sets before rendering.

        FILES: saved under plugin output directory (config 'Output Directory'). Optional
        'name' appends a readable filename slug (sanitized) after the timestamp — set it
        when the user asks to name/label the file; it also makes list_image_directory
        filtering useful. Hand the image to other tools as the returned absolute
        file_path (image_edit accepts it from ANY earlier tool result — do NOT strip it
        to a bare filename). Find results via list_image_directory.
        quota.remaining counts plugin daily limit, not HF credits.
      `,
      parameters: {
        prompt: z.string().min(1).describe(
          "Text description of the image. Be specific — subject, style, lighting, mood, quality terms."
        ),
        model_id: z.string().default("").describe(
          "Model override. For backend='hf': HuggingFace model ID (e.g. 'stabilityai/stable-diffusion-xl-base-1.0'), " +
          "blank = default from plugin config. For backend='pollinations': full Pollinations model ID " +
          "(e.g. 'black-forest-labs/flux.1-schnell', 'black-forest-labs/flux.1-kontext-pro'), " +
          "blank = 'black-forest-labs/flux.1-schnell'."
        ),
        backend: z.enum(["hf", "pollinations"]).default("hf").describe(
          "Image backend: 'hf' (HuggingFace, needs token) or 'pollinations' (no token, filter off by default)."
        ),
        negative_prompt: z.string().default("").describe(
          "What to exclude from the image (e.g. 'blurry, low quality, text, watermark'). " +
          "HF only — ignored with backend='pollinations'."
        ),
        lora_id: z.string().default("").describe(
          "HuggingFace model ID of a LoRA adapter to apply (e.g. 'alvdansen/flux-koda'). " +
          "HF backend + FLUX base models only. Use list_loras to discover available LoRAs."
        ),
        lora_scale: z.number().min(0).max(2).default(1.0).describe(
          "Strength of the LoRA adapter. 0.5–1.0 is typical; higher = stronger effect."
        ),
        width: z.number().int().min(0).max(2048).default(0).describe(
          "Output width in pixels (backend='pollinations' only, ignored with backend='hf'). " +
          "0 = backend default. Portrait e.g. 768 with height 1152 for fashion editorial."
        ),
        height: z.number().int().min(0).max(2048).default(0).describe(
          "Output height in pixels (backend='pollinations' only, ignored with backend='hf'). " +
          "0 = backend default."
        ),
        seed: z.number().int().min(0).default(0).describe(
          "Seed (backend='pollinations' only, ignored with backend='hf'). " +
          "0 = random. POST /v1/images/generations does not accept seed — any value is ignored (note in result)."
        ),
        quality: z.enum(["low", "medium", "high", "hd"]).optional().describe(
          "Output quality (backend='pollinations' only, ignored with backend='hf'). " +
          "Blank or unset = medium (server default). " +
          "Only documented for gpt-image and grok-imagine models; for other models it is ignored and a note is added to the result."
        ),
        name: z.string().default("").describe(
          "Optional filename label (e.g. 'red cat runway'). Sanitized to lowercase " +
          "a-z0-9- (max 40 chars) and appended after the timestamp: " +
          "hf-2026-09-23_12-00-00_red-cat-runway.png. Blank or fully sanitized away " +
          "= timestamp only. Pass it when the user asks to name/label the file."
        ),
      },
      implementation: safe("generate_image", async ({ prompt, model_id, backend, negative_prompt, lora_id, lora_scale, width, height, seed, quality, name }, ctx) => {
        ctx.status("Generating image…");
        const usePollinations = backend === "pollinations";
        const cleanLora = lora_id.trim();

        if (!usePollinations) {
          const token = getToken();
          if (!token) {
            throw new Error(
              "HuggingFace API token is not set. " +
              "Go to plugin settings and paste your token from huggingface.co/settings/tokens. " +
              "Alternatively use backend='pollinations' which needs no token."
            );
          }
        }
        if (usePollinations && cleanLora) {
          throw new Error(
            "lora_id is not supported with backend='pollinations'. " +
            "Use backend='hf' with a FLUX base model for LoRAs."
          );
        }

        const rateLimitResult = checkRateLimit(getRateLimitConfig());
        if (!rateLimitResult.ok) {
          throw new Error(rateLimitResult.error);
        }
        const pollinationsKey = usePollinations ? getPollinationsKey() : "";
        if (usePollinations && !pollinationsKey) {
          throw new Error(
            "Pollinations API key is not set (required since Sep 2026). " +
            "Set pollinationsApiKey in plugin config (get one at https://enter.pollinations.ai/keys) " +
            "or use backend='hf'."
          );
        }
        if (usePollinations) {
          // Key ist oben garantiert: ~1 Request pro 5s (Seed tier).
          const pollinationsCooldownMs = 5_000;
          const waited = Date.now() - lastPollinationsCall;
          if (waited < pollinationsCooldownMs) {
            throw new Error(
              `Pollinations allows ~1 request per ${pollinationsCooldownMs / 1000}s on your tier. ` +
              `Wait ${Math.ceil((pollinationsCooldownMs - waited) / 1000)}s and retry.`
            );
          }
        }

        if (isGenerating) {
          throw new Error("Another generation is already in progress. Wait for it to finish.");
        }
        isGenerating = true;

        try {
          const cleanNegative = negative_prompt.trim();
          const outputDir = getOutputDir();

          await mkdir(outputDir, { recursive: true });

          let buffer: Buffer;
          let mimeType: string;
          let modelToUse: string;
          const notes: string[] = [];

          if (usePollinations) {
            modelToUse = model_id.trim() || POLLINATIONS_DEFAULT_MODEL;
            if (cleanNegative) {
              notes.push("negative_prompt is not supported by Pollinations and was ignored.");
            }

            // POST /v1/images/generations mit Bearer-Auth (einziger Pfad: anonymer
            // Zugang wurde Sep 2026 entfernt, Key ist oben garantiert).
            // Hinweis: seed ist im POST-Schema nicht dokumentiert und wird nicht gesendet;
            // quality nur bei Modellen mit dokumentiertem Support (gpt-image/grok-imagine).
            const { url, headers, body, qualityDropped } = buildPollinationsPostBody({
              prompt,
              model: modelToUse,
              width: width || undefined,
              height: height || undefined,
              quality,
              apiKey: pollinationsKey,
            });
            if (seed) {
              notes.push("seed is not sent by POST /v1/images/generations and was ignored.");
            }
            if (qualityDropped) {
              notes.push(`quality='${quality}' is only documented for gpt-image and grok-imagine models and was ignored for '${modelToUse}'.`);
            }
            if ((width && !height) || (!width && height)) {
              notes.push("POST size needs width AND height (WIDTHxHEIGHT); a single dimension was ignored. Use both for exact size.");
            }
            ctx.status(`Calling Pollinations API (${modelToUse}, quality=${quality ?? "medium"}, auth=key)…`);
            // Siehe image_edit: Stempel vor dem Request, damit auch Fehlschlaege
            // den Cooldown bezahlen und das Konto nicht ausbremst.
            lastPollinationsCall = Date.now();
            const res = await fetch(url, {
              method: "POST",
              headers,
              body: JSON.stringify(body),
              signal: AbortSignal.timeout(180_000),
            });
            if (!res.ok) {
              const errText = await res.text().catch(() => "");
              if (res.status === 401) {
                throw new Error("Pollinations API error: 401 Unauthorized — invalid or expired key. Check pollinationsApiKey in plugin config (get one at https://enter.pollinations.ai/keys).");
              }
              if (res.status === 402 || res.status === 403) {
                throw new Error(`Pollinations API error: ${res.status} ${res.statusText} ${errText} — paid_only model or exhausted Pollen budget? Check key balance / use a free model.`);
              }
              throw new Error(`Pollinations API error: ${res.status} ${res.statusText} ${errText}`);
            }
            const jsonRes = await res.json() as { data?: { b64_json?: string }[] };
            if (!jsonRes.data?.[0]?.b64_json) {
              throw new Error("Pollinations API returned no image data");
            }
            buffer = Buffer.from(jsonRes.data[0].b64_json, "base64");
            mimeType = detectImageMime(buffer);
            if (!mimeType.startsWith("image/")) {
              const preview = buffer.toString("utf-8").slice(0, 200);
              throw new Error(`Pollinations returned non-image content (${mimeType}): ${preview}`);
            }
            notes.push("Pollinations API (gen.pollinations.ai POST): safe=false, private (hidden from public feed), no watermark with key. Credit consumed.");
          } else {
            const token = getToken();
            modelToUse = model_id.trim() || getModel();
            const hf = new InferenceClient(token);

            const parameters: Record<string, unknown> = {};
            if (cleanNegative) parameters.negative_prompt = cleanNegative;
            if (cleanLora) parameters.loras = [{ path: cleanLora, scale: lora_scale }];

            ctx.status(`Calling ${modelToUse}…`);
            const blob = await hf.textToImage({
              provider: cleanLora ? "fal-ai" : "auto",
              model: modelToUse,
              inputs: prompt,
              parameters,
            }) as unknown as Blob;

            mimeType = blob.type || "image/png";
            buffer = Buffer.from(await blob.arrayBuffer());
          }

          const { filePath, filename } = await saveImageBuffer(buffer, mimeType, outputDir, usePollinations ? "pl" : "hf", name);

          recordGeneration();
          const quota = checkRateLimit(getRateLimitConfig());

          return json({
            success: true,
            file_path: filePath,
            filename,
            output_dir: outputDir,
            backend: usePollinations ? "pollinations" : "hf",
            model_used: modelToUse,
            estimated_cost: await estimateImageCost(usePollinations ? "pollinations" : "hf", modelToUse, {
              quality,
              referenceImages: 0,
            }),
            lora_used: cleanLora || null,
            lora_scale: cleanLora ? lora_scale : null,
            prompt,
            negative_prompt: cleanNegative || null,
            file_size_bytes: buffer.length,
            mime_type: mimeType,
            quota: {
              guard: "plugin daily limit (config), not HF credits",
              limit: quota.limit,
              used: quota.used,
              remaining: quota.remaining,
              resets_in_hours: quota.resetInHours,
            },
            notes: notes.length > 0 ? notes : undefined,
            message: `Image saved to ${filePath}${quota.remaining === 0 ? " — daily generation quota reached; next generation is blocked until local midnight." : ""}`,
          });
        } finally {
          isGenerating = false;
        }
      }),
    }),

    tool({
      name: "image_edit",
      description: text`
        Edit one or more existing images with a change instruction.
        Reference image(s) = KEEP, prompt = CHANGE: pose, composition and identity stay,
        the instruction transforms material, light, mood or details. Use generate_image
        instead when there is no reference image yet.

        ONE REFERENCE OR SEVERAL? If the result has to MERGE two or more images into
        one — a person from image 1 wearing the garment from image 2, in the style of
        image 3 — use compose_images instead. It requires at least 2 references and
        is the right tool for combining sources. This tool is the single-reference
        variant and also accepts 'images' for Pollinations, but prefer
        compose_images when combining is the actual task.

        REFERENCE IMAGES
        • 'image' = the FIRST reference, always a plain string. Prefer the ABSOLUTE
          file_path from an earlier generate_image/image_edit result; a bare filename
          (output directory first) and public URLs also work, but relative paths resolve
          against the plugin process CWD, not the chat directory. For a single-image edit
          this is all you need — leave 'images' unset.
        • 'images' = OPTIONAL further references, 1–15, in order. Set it ONLY for 2+
          references and ONLY with backend='pollinations':
          image='/abs/subject.jpg', images=['/abs/style.png'].
          Never put an array in 'image' — that parameter is a string.
        • All references go into ONE request, so the prompt can address them by
          position: "use image 1 as the subject and image 2 only as the visual style".
        • HF accepts exactly one reference and rejects additional ones.

        BACKENDS
        • backend='hf' (default, one image): needs HF token. Editing-native models only —
          base T2I models have no I2I mapping and fail. Pick with list_models
          source='image-edit' (FLUX.2-dev is the default). lora_id/negative_prompt/
          provider are HF-only (ignored or rejected on pollinations).
        • backend='pollinations': needs pollinationsApiKey. Blank model_id =
          "x-ai/grok-imagine-image-2.0" (successor of the removed Grok Imagine Quality:
          few filters, the safe pick for intimate fashion-editorial, up to 3 references,
          paid). For a single reference "black-forest-labs/flux.1-kontext-pro"
          (alias kontext) is more precise, but its content filter is strict — it flags
          intimate editorial edits and still charges credits. Browse with
          list_models source='pollinations'.

        MULTI-REFERENCE MODEL LIMITS
        Verified to combine several references: klein (10), gpt-image-2 (16),
        seedream5 (14), nanobanana-pro (14) — or their full IDs. flux.1-kontext-pro
        really drops image 2.
        A mismatch only produces a warning in notes, never a hard error — the catalog
        limit is advisory.

        An active Neigungsprompt guides how the change is worded, same as generate_image.

        FILES: saved under the plugin output directory (config 'Output Directory').
        Optional 'name' appends a sanitized filename slug after the timestamp. Hand the
        result to other tools as the returned absolute file_path — do NOT strip it to a
        bare filename. Find results via list_image_directory.
        quota.remaining counts the plugin's own daily limit, not HF credits.
      `,
      parameters: {
        image: z.string().trim().min(1).describe(
          "The FIRST reference image — always a plain string, never an array. Absolute file_path " +
          "from an earlier result is PREFERRED; a bare filename, relative path or public http(s) " +
          "URL also work."
        ),
        images: z.array(z.string().trim().min(1)).min(1).max(15).optional().describe(
          "OPTIONAL further reference images, 1–15 entries, in order. Only set this for 2+ " +
          "references, and only with backend='pollinations'. Example: image='/abs/subject.jpg', " +
          "images=['/abs/style.png','/abs/pose.jpg']. All references — 'image' first, then " +
          "'images' — go into ONE request, so the prompt can address them by position: " +
          "'use image 1 as the subject and image 2 only as the style reference'. " +
          "Omit 'images' for a normal single-image edit."
        ),
        prompt: z.string().min(1).describe(
          "CHANGE instruction: what to transform (subject, garment, material, light, mood). " +
          "Be specific — everything not mentioned tends to stay as in the reference."
        ),
        backend: z.enum(["hf", "pollinations"]).default("hf").describe(
          "Edit backend: 'hf' (HuggingFace, needs token) or 'pollinations' " +
          "(needs pollinationsApiKey; uses POST /v1/images/edits)."
        ),
        model_id: z.string().default("").describe(
          "Model override. backend='hf': editing-native HF ID, blank = defaultEditModel " +
          "('black-forest-labs/FLUX.2-dev'); see list_models source='image-edit'. " +
          "backend='pollinations': full ID or alias, blank = 'x-ai/grok-imagine-image-2.0' " +
          "(few filters, up to 3 references, default). 'black-forest-labs/flux.1-kontext-pro' " +
          "(alias kontext) is the precise choice for a single reference (it drops further references). " +
          "For 2+ references use a multi-image model: klein (10), gpt-image-2 (16), " +
          "seedream5 (14), nanobanana-pro (14)."
        ),
        provider: z.string().default("auto").describe(
          "HF inference sub-provider. Default auto resolves via the model's own " +
          "image-to-image mapping - always prefer it. Known providers, from the live " +
          "catalog: fal-ai, replicate, wavespeed, together, nscale, zai-org, " +
          "hf-inference. HF backend only — ignored with backend='pollinations'."
        ),
        negative_prompt: z.string().default("").describe(
          "What to exclude from the image (e.g. 'blurry, low quality, text, watermark'). " +
          "HF only — ignored with backend='pollinations'."
        ),
        lora_id: z.string().default("").describe(
          "HuggingFace LoRA adapter ID (e.g. 'alvdansen/flux-koda'). HF backend + FLUX base " +
          "models only, passed through to fal-ai — rejected with backend='pollinations'."
        ),
        lora_scale: z.number().min(0).max(2).default(1.0).describe(
          "Strength of the LoRA adapter. 0.5–1.0 is typical; higher = stronger effect."
        ),
        quality: z.enum(["low", "medium", "high", "hd"]).optional().describe(
          "Image quality (backend='pollinations' only, ignored with backend='hf'). " +
          "Blank = medium (server default). Only documented for gpt-image/grok-imagine-image-2.0; " +
          "for other models it is ignored and a note is added to the result."
        ),
        width: z.number().int().min(0).max(2048).default(0).describe(
          "Output width in pixels (backend='pollinations' only, ignored with backend='hf'). " +
          "Needs height as well (POST size=WIDTHxHEIGHT); 0 = backend default."
        ),
        height: z.number().int().min(0).max(2048).default(0).describe(
          "Output height in pixels (backend='pollinations' only, ignored with backend='hf'). " +
          "Needs width as well; 0 = backend default. Portrait e.g. 768x1152 for fashion editorial."
        ),
        name: z.string().default("").describe(
          "Optional filename label for the result (e.g. 'latex-v2'). Sanitized to " +
          "lowercase a-z0-9- (max 40 chars) and appended after the timestamp: " +
          "hf-2026-09-23_12-00-00_latex-v2.png. Blank or fully sanitized away = " +
          "timestamp only. Pass it when the user asks to name/label the file."
        ),
      },
      implementation: safe("image_edit", runImageEdit),
    }),

    tool({
      name: "compose_images",
      description: text`
        Combine TWO OR MORE existing images into one new image. This is the multi-image
        variant of image_edit and shares its implementation — use image_edit for a single
        reference, this one whenever the result must merge several sources.

        WHY THIS EXISTS: a single reference means "change this image". Several references
        mean "build one image out of all of them" — a person from image 1 wearing the
        garment from image 2, in the style of image 3. That is a different task, not a
        variation of the single-image one, and it needs a model that accepts several
        references.

        HOW TO CALL IT
        • 'images' REQUIRES at least 2 entries, 15 max, and order matters. The call is
          rejected by the schema otherwise — this tool cannot do single-image edits.
        • Prefer the absolute file_path from an earlier generate_image/image_edit result.
          Bare filenames resolve against the plugin output directory first, relative paths
          against the plugin process CWD (not the chat directory). Public http(s) URLs
          work too. Use list_image_directory to find existing images — including
          images outside the output directory (pass their folders in 'directories').
        • All references go into ONE request, so the prompt can address them by position:
          "use image 1 as the subject, image 2 only for the garment, image 3 as style".
        • Use generate_image if there is no reference image yet.

        BACKEND: always Pollinations, and that is not a limitation you can work around.
        HuggingFace Inference accepts exactly one reference image and rejects additional
        ones, so a second image is impossible there. Needs pollinationsApiKey in config.

        MODELS THAT COMBINE SEVERAL REFERENCES (max_reference_images):
        • klein — 10 refs, cheapest, good for mass edits and compositing.
        • gpt-image-2 — 16 refs, highest count.
        • seedream5 (bytedance/seedream-5.0-lite) — 14 refs.
        • nanobanana-pro — 14 refs.
        Verified by actual multi-image calls, not by catalog claims. Avoid
        flux.1-kontext-pro here: it silently drops image 2. The catalog limit is advisory
        and a mismatch only warns in the notes, it never fails the call.
        Blank model_id picks the configured default — or leave auto_model on (default)
        and the tool picks by reference count (2 → default, 3–10 → klein, 11–16 →
        gpt-image-2); the choice is reported in the result notes. Browse with
        list_models source='pollinations' (see max_reference_images and multi_image).

        An active Neigungsprompt guides how the change is worded, same as generate_image.

        RETURNS the same fields as image_edit (file_path, output_dir, model_used,
        input_image_count, max_reference_images, quota) — file_path is the absolute path
        to hand to other tools, do NOT strip it to a bare filename.
      `,
      parameters: {
        images: z.array(z.string().trim().min(1)).min(2).max(15).describe(
          "REQUIRED, 2–15 reference images IN ORDER — this tool exists for the multi-image " +
          "case, one image is rejected. Prefer absolute file_path from an earlier result; " +
          "bare filenames, relative paths and public http(s) URLs also work. " +
          "Example: images=['/abs/subject.jpg','/abs/garment.png','/abs/style.jpg']. " +
          "The prompt can address them by position, so order them as used in the prompt."
        ),
        prompt: z.string().min(1).describe(
          "How the images combine: what each one contributes and what changes. " +
          "Be explicit about positions (\"use image 1 as the subject, image 2 only for the " +
          "garment, image 3 as the visual style\") and about what stays untouched. " +
          "Everything you do not mention tends to be carried over from the references."
        ),
        model_id: z.string().default("").describe(
          "Model override — always wins over auto_model. Blank + auto_model on (default) = " +
          "automatic pick by reference count. Blank + auto_model off = configured Pollinations " +
          "edit default. Pick a model whose max_reference_images covers your image count: " +
          "klein (10, cheapest), gpt-image-2 (16), seedream5 (14), nanobanana-pro (14). " +
          "Do NOT use flux.1-kontext-pro for 2+ images - it drops image 2 silently. " +
          "Full IDs or the row's alias from list_models source='pollinations' " +
          "(flux, kontext, seedream5, klein, gpt-image-2)."
        ),
        auto_model: z.boolean().default(true).describe(
          "Automatic model selection by reference count (only when model_id is blank): " +
          "2 references → configured default (non-restrictive), 3–10 → klein (cheapest verified " +
          "multi-image model), 11–16 → gpt-image-2 (highest count). The pick is reported in " +
          "the result notes; an explicit model_id always wins. Set false to force the default."
        ),
        quality: z.enum(["low", "medium", "high", "hd"]).optional().describe(
          "Image quality. Blank = medium (server default). Only documented for " +
          "gpt-image/grok-imagine-image-2.0; ignored for other models with a note."
        ),
        width: z.number().int().min(0).max(2048).default(0).describe(
          "Output width in pixels. Needs height as well (POST size=WIDTHxHEIGHT); " +
          "0 = backend default."
        ),
        height: z.number().int().min(0).max(2048).default(0).describe(
          "Output height in pixels. Needs width as well; 0 = backend default. " +
          "Portrait e.g. 768x1152 for fashion editorial."
        ),
        name: z.string().default("").describe(
          "Optional filename label for the result (e.g. 'outfit-composite'). Sanitized to " +
          "lowercase a-z0-9- (max 40 chars) and appended after the timestamp: " +
          "pl-2026-09-25_12-00-00_outfit-composite.png. Blank = timestamp only."
        ),
      },
      implementation: safe("compose_images", async (args, ctx) => {
        // Auf den geteilten Kern abbilden: erstes Bild wird 'image', der Rest 'images'.
        // Das ist der ganze Unterschied — die Logik bleibt an einer Stelle.
        const [first, ...rest] = args.images;
        // Auto-Modellwahl nach Referenzanzahl — nur wenn kein explizites Modell
        // gesetzt ist. Staffelung: Default (tolerant) → klein (billig, 10) →
        // gpt-image-2 (16). Die Wahl landet ueber autoNote in den notes.
        let modelId = args.model_id;
        let autoNote: string | undefined;
        if (!modelId.trim() && args.auto_model) {
          const count = args.images.length;
          modelId =
            count <= 2
              ? POLLINATIONS_DEFAULT_EDIT_MODEL
              : count <= 10
                ? "black-forest-labs/flux.2-klein-4b"
                : "openai/gpt-image-2";
          autoNote =
            `auto_model picked '${modelId}' for ${count} references ` +
            `(2 → default, 3–10 → klein, 11–16 → gpt-image-2). ` +
            `Override any time with model_id.`;
        }
        return runImageEdit(
          {
            image: first,
            images: rest.length > 0 ? rest : undefined,
            prompt: args.prompt,
            backend: "pollinations",
            model_id: modelId,
            provider: "auto",
            negative_prompt: "",
            lora_id: "",
            lora_scale: 1.0,
            quality: args.quality,
            width: args.width,
            height: args.height,
            name: args.name,
            autoNote,
          },
          ctx
        );
      }),
    }),

    tool({
      name: "generate_video",
      description: text`
        Animate a still image into a short video clip (image-to-video).
        Typical chain: generate_image / compose_images → generate_video.

        • 'image' (required): start frame — absolute file_path from an earlier result (preferred),
          bare filename (output dir), relative path or public URL. With backend='pollinations',
          local files are uploaded to the Pollinations media store first (unlisted, 30-day
          lifecycle); public URLs skip the upload. With backend='hf' the bytes go straight
          to the inference provider.
        • 'motion' OR 'cuts' (one required): 'motion' renders one clip; 'cuts' (2–6) renders an
          exploration set of the SAME still with different motions, sequentially — one failed cut
          doesn't kill the set. Blank motion = you write it: camera move + subject motion, scaled
          to the duration ("5s: slow dolly-in, fabric sways in wind").
          Motion vocabulary (keep each cut to ONE move + ONE subject action):
          camera: static hold, slow dolly-in/out, slow orbit left/right, gentle tilt up/down,
          handheld sway, rack-focus pull; subject: gaze shift, head turn, breath/sway, fabric/hair
          moves in wind, step forward, kneel/rise, hand gesture, slow approach. Scale to duration
          (5s = one gesture, 10-15s = build + peak). Never still-photo terms (lens, DOF, bokeh,
          grain, megapixels) — those belong to the start-frame prompt, not motion.
        • 'tier' picks the model when model_id is blank (Pollinations only): draft (cheapest
          exploration), standard (sweet spot with audio), final (most tolerant filters).
          Explicit model_id wins. Model ids come from list_models source='video' — that
          list mixes both backends, so pass the row's backend: a model whose row says
          backend='hf' needs backend='hf', one with backend='pollinations' runs on the
          default backend.
        • 'duration' is validated against the model's limits and fails fast (veo 4/6/8, wan 2–15 …).
        • 'resolution': tier string per model ("480p"/"720p"/"1080p") — blank = cheapest
          resolution the model supports (draft 480p, final 720p), so exploration stays cheap.
          An explicit value is validated and fails fast if the model cannot do it.
          'aspect_ratio': "16:9"/"9:16" (blank = server decides).
        • 'end_image' (optional): end frame (models with end_frame capability). 'audio' where supported.

        BACKENDS: 'pollinations' (default, needs pollinationsApiKey) — full feature set above, verified live.
        'hf' (needs HF token with Inference-Providers permission): image-to-video via Inference Providers
        (default Wan2.2-TI2V-5B, provider 'auto' or fal-ai/replicate/wavespeed) — EXPERIMENTAL, not yet
        verified live (no working token in dev). HF v1 uses model defaults for length
        and size — duration/resolution/aspect_ratio/audio/end_image/tier are Pollinations-only
        and noted as ignored; video LoRAs need a live-verified provider path first (follow-up).
        Video requests send safe=false (filters off, documented default). If both 'motion' and 'cuts'
        are set, 'cuts' wins. Renders take minutes. Each clip counts one daily-guard
        unit. Pollinations bills per generated second at the model's resolution-specific
        rate — 'estimated_cost' names the applied rate and total; HF bills provider credit.
        list_models source='video' shows the full rate ladder (e.g. 480p/720p/1080p)
        or "provider-billed" when the catalog has no fixed pollen/s.
        Inclinations are scope-separated: entries with scope 'image' do NOT apply to
        'motion'/'cuts' — keep motion a pure movement description for the start frame
        (camera + subject motion), no still-photo terms (lens, DOF, bokeh, grain) from them.
        Entries with scope 'video' or 'both' DO apply, and those are the ones listed in the
        ACTIVE VIDEO CHOREOGRAPHY block — apply them as movement only, never as image style.
      `,
      parameters: {
        image: z.string().trim().min(1).describe(
          "Start frame — absolute file_path from an earlier generate_image/compose_images result " +
          "(preferred), bare filename (output dir), relative path or public http(s) URL."
        ),
        backend: z.enum(["pollinations", "hf"]).default("pollinations").describe(
          "Video backend: 'pollinations' (full features, needs pollinationsApiKey) or 'hf' " +
          "(HuggingFace Inference Providers, needs HF token; v1: model defaults for length/size)."
        ),
        provider: z.string().default("auto").describe(
          "HF inference sub-provider (backend='hf' only, ignored with 'pollinations'). " +
          "Default auto resolves via the model's own mapping - always prefer it. " +
          "Known video providers: fal-ai, replicate, wavespeed."
        ),
        end_image: z.string().default("").describe(
          "Optional end frame (same path rules as 'image'). Only models with end_frame capability " +
          "use it; others ignore it with a note. Pollinations only in v1 — ignored with backend='hf' (noted)."
        ),
        motion: z.string().default("").describe(
          "Motion prompt for ONE clip (camera + subject movement, scaled to 'duration'). " +
          "Required unless 'cuts' is set. Blank with empty 'cuts' fails."
        ),
        cuts: z.array(z.string().trim().min(1)).max(6).default([]).describe(
          "Exploration set: 2–6 motion variants of the SAME still, rendered sequentially " +
          "(cheap: use tier='draft' — resolution defaults to the cheapest the model " +
          "supports, 480p; a 4-cut set costs ~0.20 pollen at 5s). " +
          "One failed cut doesn't kill the set; each cut returns file_path or error. " +
          "A single entry behaves exactly like 'motion' (flat result shape)."
        ),
        model_id: z.string().default("").describe(
          "Model override — always wins over 'tier'. Blank = tier pick. Full IDs " +
          "(video aliases are NOT documented — use full IDs). " +
          "Browse: list_models source='video'."
        ),
        tier: z.enum(["draft", "standard", "final"]).default("standard").describe(
          "Model tier when model_id is blank (backend='pollinations' only, ignored with 'hf'): " +
          "draft = bytedance/seedance-1-pro-fast (cheapest), " +
          "standard = minimax/minimax-h3-max-turbo (sweet spot, audio), " +
          "final = x-ai/grok-imagine-video (most tolerant filters, 720p only). " +
          "Pick is reported in notes."
        ),
        duration: z.number().int().min(1).max(120).default(5).describe(
          "Clip length in seconds (backend='pollinations' only, ignored with 'hf' — noted). " +
          "Validated against the model's limits (fails fast with the valid values instead of burning a billed call)."
        ),
        aspect_ratio: z.string().default("").describe(
          'Orientation, e.g. "16:9" or "9:16" (fashion portrait). Blank = server decides. ' +
          "h3-max-turbo also supports 21:9/4:3/1:1/3:4. Pollinations only in v1 — ignored with backend='hf' (noted)."
        ),
        resolution: z.string().default("").describe(
          "Resolution tier per model (480p/720p/1080p; minimax uses 768p instead of 720p). " +
          "Blank = cheapest resolution the model supports (draft 480p, final 720p) — keeps " +
          "exploration cheap. An explicit value is validated and fails fast if the model " +
          "cannot do it. Higher tiers bill more per second. " +
          "Pollinations only in v1 — ignored with backend='hf' (noted)."
        ),
        audio: z.boolean().default(false).describe(
          "Generate audio with the video (only models with audio_output; some always add audio). " +
          "Pollinations only in v1 — ignored with backend='hf' (noted)."
        ),
        name: z.string().default("").describe(
          "Optional filename label (e.g. 'runway-turn'). Sanitized like image results: " +
          "pv-2026-09-26_12-00-00_runway-turn.mp4. Blank = timestamp only."
        ),
      },
      implementation: safe("generate_video", async (args, ctx) => {
        const usePollinations = args.backend !== "hf";
        const pollinationsKey = usePollinations ? getPollinationsKey() : "";
        if (usePollinations && !pollinationsKey) {
          throw new Error(
            "Pollinations API key is not set (required since Sep 2026). " +
            "Set pollinationsApiKey in plugin config (get one at https://enter.pollinations.ai/keys)."
          );
        }
        if (!usePollinations && !getToken()) {
          throw new Error(
            "HuggingFace API token is not set. " +
            "Go to plugin settings and paste your token from huggingface.co/settings/tokens. " +
            "Alternatively use backend='pollinations' which needs no HF token."
          );
        }
        const rateLimitResult = checkRateLimit(getRateLimitConfig());
        if (!rateLimitResult.ok) {
          throw new Error(rateLimitResult.error);
        }
        // Same account rate as generate_image (~1 request per 5s): fast-fail at
        // entry, plus a wait before every clip (renders take minutes, so the
        // wait is ~0 in practice — except after a preceding quick image call).
        // Pollinations-only: HF providers rate-limit per account behind the SDK.
        const pollinationsCooldownMs = 5_000;
        const waitForSlot = async () => {
          if (!usePollinations) return;
          const waitMs = pollinationsCooldownMs - (Date.now() - lastPollinationsCall);
          if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
        };
        const waited = Date.now() - lastPollinationsCall;
        if (usePollinations && waited < pollinationsCooldownMs) {
          throw new Error(
            `Pollinations allows ~1 request per ${pollinationsCooldownMs / 1000}s on your tier. ` +
            `Wait ${Math.ceil((pollinationsCooldownMs - waited) / 1000)}s and retry.`
          );
        }

        // motion vs cuts: cuts wins (noted); a single cut behaves exactly like
        // motion (flat result shape); neither means nothing to render.
        const notes: string[] = [];
        let motions: string[];
        if (args.cuts.length > 0) {
          motions = [...args.cuts];
          if (args.motion.trim()) {
            notes.push("Both 'motion' and 'cuts' were set — 'cuts' wins, 'motion' was ignored.");
          }
        } else if (args.motion.trim()) {
          motions = [args.motion.trim()];
        } else {
          throw new Error(
            "Provide 'motion' for one clip or 'cuts' (2–6 motion variants) for an exploration set. " +
            "Blank motion with empty cuts cannot render."
          );
        }
        // Jeder Clip kostet eine Daily-Guard-Einheit (recordGeneration pro Clip):
        // Vorkasse pruefen, damit ein 6er-Set nicht mitten im Satz an die Wand faehrt.
        if (rateLimitResult.remaining < motions.length) {
          throw new Error(
            `Not enough daily quota for ${motions.length} clip(s): ` +
            `${rateLimitResult.remaining} remaining of ${rateLimitResult.limit} ` +
            `(resets in ~${rateLimitResult.resetInHours}h). Reduce 'cuts' or wait.`
          );
        }

        // Cheap validation BEFORE any I/O: a failed render would still be billed.
        // Pollinations: model/tier + duration/resolution/aspect/audio/endframe
        // against the live catalog (disk-cached), static tables as fallback.
        // HF v1: explicit model or verified default; length/size come from model
        // defaults — the Pollinations-only knobs are noted once, not per param.
        let modelToUse: string;
        let duration: number | null;
        let aspectRatio: string | null;
        let resolution: string | null;
        let audio: boolean;
        let sendEndFrame: boolean;
        let liveVideoCaps: Map<string, PollinationsVideoModelCapabilities> | null = null;
        if (usePollinations) {
          liveVideoCaps = await loadPollinationsVideoCapabilities();
          const target = resolveVideoTarget(
            {
              modelId: args.model_id,
              tier: args.tier as VideoTier,
              duration: args.duration,
              resolution: args.resolution,
              aspectRatio: args.aspect_ratio,
              audio: args.audio,
              wantEndFrame: args.end_image.trim().length > 0,
            },
            liveVideoCaps ?? undefined
          );
          modelToUse = target.model;
          duration = target.duration;
          aspectRatio = target.aspectRatio || null;
          resolution = target.resolution || null;
          audio = target.audio;
          sendEndFrame = target.sendEndFrame;
          notes.push(...target.notes);
          // Unbekannte ID (Tippfehler?): weder Live-Katalog noch statische
          // Tabellen kennen sie — kein Fail (koennte neu sein), aber ehrlich
          // melden statt nach Upload + MinutenRender scheitern zu lassen.
          if (liveVideoCaps && !liveVideoCaps.has(modelToUse.toLowerCase())) {
            notes.push(
              `'${modelToUse}' is not in the live video catalog — passthrough without ` +
              "validation (possible typo or brand-new model). Check list_models source='video'."
            );
          }
          notes.push(
            "Pollinations video is billed per generated second (model pricing: GET /video/models). " +
            `This call requests ${motions.length} clip(s) of ${duration}s.`
          );
        } else {
          modelToUse = args.model_id.trim() || HF_DEFAULT_VIDEO_MODEL;
          duration = null;
          aspectRatio = null;
          resolution = null;
          audio = false;
          sendEndFrame = false;
          notes.push(
            `backend='hf' (v1): '${modelToUse}' renders with model defaults for length and size — ` +
            "duration/resolution/aspect_ratio/audio/end_image/tier are Pollinations-only and were ignored."
          );
        }

        // Lock BEFORE expensive I/O (matches runImageEdit): two concurrent calls
        // must not both pay uploads only for one to fail on the lock.
        if (isGenerating) {
          throw new Error("Another generation is already in progress. Wait for it to finish.");
        }
        isGenerating = true;

        try {
          const outputDir = getOutputDir();
          await mkdir(outputDir, { recursive: true });

          const startInput = await resolveImageInput(args.image, [outputDir]);
          const endInput = sendEndFrame
            ? await resolveImageInput(args.end_image, [outputDir])
            : null;

          // Pollinations: local stills go through the (unlisted) media store as
          // start frame; already-public URLs pass through without re-upload.
          // HF: bytes go straight to the inference provider (no upload).
          let imageUrls: string[] = [];
          if (usePollinations) {
            ctx.status("Uploading start frame…");
            const startUrl = startInput.url
              ?? await uploadStillToPollinations(startInput.buffer, startInput.mimeType, pollinationsKey);
            const endUrl = endInput
              ? endInput.url
                ?? await uploadStillToPollinations(endInput.buffer, endInput.mimeType, pollinationsKey)
              : null;
            imageUrls = endUrl ? [startUrl, endUrl] : [startUrl];
          }
          const filePrefix = usePollinations ? "pv" : "hv";

          const stamp = new Date().toISOString().replace(/[:.]/g, "-").replace("T", "_").slice(0, 19);
          const slug = slugifyFilename(args.name);
          const clips: { motion: string; file_path?: string; file_size_bytes?: number; error?: string }[] = [];

          for (let i = 0; i < motions.length; i++) {
            if (ctx.signal.aborted) {
              clips.push({ motion: motions[i], error: "cancelled" });
              break;
            }
            const motionText = motions[i];
            const tag = motions.length > 1 ? ` (cut ${i + 1}/${motions.length})` : "";
            try {
              let buffer: Buffer;
              if (usePollinations) {
                await waitForSlot();
                const url = buildVideoRequestUrl({
                  motion: motionText,
                  model: modelToUse,
                  duration: duration ?? args.duration,
                  aspectRatio: aspectRatio ?? "",
                  resolution: resolution ?? "",
                  audio,
                  imageUrls,
                });
                ctx.status(`Rendering video${tag} (${modelToUse}, ~minutes)…`);
                // Vor dem Request, aus demselben Grund wie bei den Bild-Calls:
                // auch ein abgebrochener Video-Call belegt den Slot.
                lastPollinationsCall = Date.now();
                buffer = await downloadVideo(url, pollinationsKey);
              } else {
                const providerToUse = (args.provider.trim() || "auto") as
                  "auto" | "fal-ai" | "replicate" | "wavespeed";
                const hf = new InferenceClient(getToken());
                const inputBlob = new Blob([new Uint8Array(startInput.buffer)], {
                  type: startInput.mimeType,
                });
                ctx.status(`Rendering video${tag} (${modelToUse} via ${providerToUse}, ~minutes)…`);
                const blob = await hf.imageToVideo({
                  provider: providerToUse,
                  model: modelToUse,
                  inputs: inputBlob,
                  parameters: { prompt: motionText },
                }) as unknown as Blob;
                buffer = Buffer.from(await blob.arrayBuffer());
              }
              const filename = `${filePrefix}-${stamp}${slug ? `-${slug}` : ""}${motions.length > 1 ? `-cut${i + 1}` : ""}.mp4`;
              const filePath = path.join(outputDir, filename);
              await writeFile(filePath, buffer);
              recordGeneration();
              clips.push({ motion: motionText, file_path: filePath, file_size_bytes: buffer.length });
            } catch (cutErr: unknown) {
              const msg = cutErr instanceof Error ? cutErr.message : String(cutErr);
              if (motions.length === 1) throw cutErr;
              clips.push({ motion: motionText, error: msg });
            }
          }

          const quota = checkRateLimit(getRateLimitConfig());
          const succeeded = clips.filter((c) => c.file_path);
          const quotaBlock = {
            guard: "plugin daily limit (config), not Pollen budget",
            limit: quota.limit,
            used: quota.used,
            remaining: quota.remaining,
            resets_in_hours: quota.resetInHours,
          };
          const base = {
            success: succeeded.length > 0,
            output_dir: outputDir,
            backend: usePollinations ? "pollinations" : "hf",
            model_used: modelToUse,
            // Faktisch gerenderte Clips abrechnen, nicht die angeforderte Zahl:
            // ein abgebrochener Cut wurde nicht generiert und faellt daher auch
            // nicht beim Provider an. `succeeded` ist die Menge, die wirklich
            // geschrieben wurde — mit motions.length zu rechnen, uebernimmt
            // fehlgeschlagene Cuts in die Kalkulation.
            estimated_cost: usePollinations
              ? estimateVideoCost(liveVideoCaps?.get(modelToUse.toLowerCase()), {
                  rendered: succeeded.length,
                  requested: motions.length,
                  duration,
                  resolution,
                })
              : "provider credit (HF)",
            duration,
            aspect_ratio: aspectRatio,
            resolution,
            audio,
            start_image: args.image,
            end_image: args.end_image.trim() || null,
            mime_type: "video/mp4",
            quota: quotaBlock,
            notes: notes.length > 0 ? notes : undefined,
          };
          if (motions.length === 1) {
            const clip = clips[0];
            // Single-Fehler werfen oben (tool_error). Der einzige verbleibende
            // Fehlerfall ist der Abbruch vor dem Render — dann gibt es keine
            // Datei, und eine Erfolgsmeldung mit `undefined` waere eine
            // erfundene Ausgabe.
            if (!clip?.file_path) {
              return json({
                ...base,
                success: false,
                error: clip?.error ?? "cancelled",
                motion: clip?.motion,
                message: "Video generation cancelled before the clip was rendered.",
              });
            }
            return json({
              ...base,
              file_path: clip.file_path,
              filename: path.basename(clip.file_path),
              file_size_bytes: clip.file_size_bytes,
              motion: clip.motion,
              message: `Video saved to ${clip.file_path}`,
            });
          }
          return json({
            ...base,
            rendered: succeeded.length,
            failed: clips.length - succeeded.length,
            clips,
            message: `${succeeded.length}/${clips.length} cuts rendered to ${outputDir}`,
          });
        } finally {
          isGenerating = false;
        }
      }),
    }),

    tool({
      name: "list_image_directory",
      description: text`
        List images in directories — the plugin output directory by default
        (generated results and reference images), or any directories you pass
        explicitly. Paginated and compact — use it instead of reading a large
        directory at once.

        Use when the user asks which images exist, wants the latest result, or
        needs to locate input/reference images for image_edit / compose_images —
        including images that live OUTSIDE the output directory (e.g. "one image
        from folder A, one from folder B": pass both folders in 'directories'
        and pick one entry per folder). Entries return 'filename'; pass the
        absolute path (directory + filename) to image_edit / compose_images —
        preferred over bare filenames. Walk large folders page by page via offset
        (sort/limit/offset/filter apply per directory).
      `,
      parameters: {
        directories: z.array(z.string().trim().min(1)).max(10).default([]).describe(
          "Directories to list (absolute paths or ~/ prefix; relative paths resolve " +
          "against the plugin process CWD, not the chat directory). Empty = only the " +
          "plugin output directory. Example: directories=['C:/fotos/shooting','C:/fotos/style'] " +
          "to combine one image per folder with compose_images."
        ),
        sort: z.enum(["newest", "oldest", "name"]).default("newest").describe(
          "Sort order per directory. Default newest first (limit=1 gives the latest image)."
        ),
        limit: z.number().int().min(1).max(100).default(20).describe(
          "Entries per page and directory (max 100)."
        ),
        offset: z.number().int().min(0).default(0).describe(
          "Skip this many entries per directory for paging (e.g. 20 for page 2 with limit 20)."
        ),
        filter: z.string().default("").describe(
          "Substring filter on filenames (e.g. a date or keyword). Leave blank for all."
        ),
      },
      implementation: safe("list_image_directory", async ({ directories, sort, limit, offset, filter }, ctx) => {
        const outputDir = getOutputDir();
        ctx.status("Listing image directories…");
        // Leeres Array = nur Output-Dir; doppelte (auch nach ~/ -Aufloesung
        // gleiche) Verzeichnisse nur einmal lesen. Fehlende Verzeichnisse
        // liefern eine leere Liste, keinen Fehler (siehe listOutputImages).
        const resolved = directories.length > 0
          ? [...new Set(directories.map((d) => resolvePath(d)))]
          : [outputDir];
        const results = [];
        for (const directory of resolved) {
          const result = await listOutputImages(directory, { sort, limit, offset, filter });
          results.push({
            directory,
            ...result,
            has_more: result.offset + result.entries.length < result.total,
          });
        }
        return json({
          output_directory: outputDir,
          directories: results,
          usage: "For image_edit / compose_images pass the absolute path: directory + filename (preferred over bare filename).",
        });
      }),
    }),

    tool({
      name: "list_models",
      description: text`
        Browse text-to-image models per backend.

        Sources (parameter 'source') — which catalog to list:
        - "curated" (default): expert-verified HuggingFace IDs for generate_image backend='hf',
          with descriptions and LoRA compatibility info.
        - "image-edit": every HuggingFace model whose pipeline_tag is image-to-image and
          that an inference provider currently serves (12h catalog cache, ~110 models),
          curated first (FLUX.2-dev is the default). Do NOT use text-to-image base models
          from the other sources here; they fail with "not supported for task".
        - "provider": HuggingFace IDs served by one inference sub-provider (needs 'provider',
          e.g. fal-ai, replicate) — for backend='hf'.
        - "trending" / "downloads": live HuggingFace catalog ranked by trendingScore or
          downloads — for backend='hf'.
        - "video": video models for generate_video — Pollinations live rows FIRST
          (full features: durations, resolutions, caps and pollen/s per row), then HF live
          rows (text-to-video + image-to-video tags, provider-enriched — for backend='hf').
          Every row names its 'backend' ('pollinations' | 'hf'). Rows that can take a start
          frame also carry 'video_task' ('image-to-video' | 'text-to-video'); a row without
          'video_task' is either text-to-video-only or its task could not be verified — do
          not use it for generate_video. generate_video is image-to-video (start frame
          required), so pick a row with video_task='image-to-video' and pass the matching
          backend.
          Pollinations 'cost' shows the complete resolution rate ladder when prices differ
          (e.g. 480p/720p/1080p pollen/s); "provider-billed" means the catalog has no fixed
          pollen/s for that model. No curated list — both sides are live and therefore current.
        - "pollinations": Pollinations.ai models (requires pollinationsApiKey in config).
          ALIASES: only "flux" (= flux.1-schnell), "kontext" (= flux.1-kontext-pro),
          "seedream5" (= seedream-5.0-lite). Use FULL IDs for all other models.

        MULTI-IMAGE (image_edit): every entry carries image_edit (can it edit at all),
        max_reference_images (recommended count) and multi_image (short label).
        - source="pollinations": values come from the live /image/models catalog
          (12h cache) and are ADVISORY — read multi_image, it names the known traps
          (e.g. kontext = "single (1) — verwirft weitere Referenzen still").
        - source="image-edit": HuggingFace only ever gets ONE reference here.
        Verified multi-reference Pollinations models: klein (10), gpt-image-2 (16),
        seedream5 (14), nanobanana-pro (14).

        HUGGINGFACE ROWS carry live catalog data, cached 12h on disk:
        - hf_providers: the inference providers currently serving it (status "live").
          For source="provider" the field can be missing: the query itself is the
          proof, the catalog only covers the 1000 most-liked models per task.
        - hf_latency_ms: measured request latency, the fastest live provider. This is
          where 'speed' comes from, so it is real data, not a guess.
        - image_edit: from the model's pipeline_tag. Absent = the model is outside the
          1000 most-liked per task, so HuggingFace simply does not say.
        Every model list is filtered down to what is actually callable: LoRAs and
        quantizations (GGUF/GPTQ/AWQ/FP8/INT8/…) are adapters, not models; models from
        before SDXL (July 2023) are dropped by repository date, so SD 1.x/1.5/2.x and
        their finetunes are gone while SDXL and SD 3.x stay; and a model no provider
        serves is removed, since backend='hf' would fail on it. If the catalog is
        unreachable, the provider filter is skipped rather than emptying every list.
        Use list_loras to search adapters.
        Two things HuggingFace does NOT publish, so they stay static here and are not
        derived from the catalog: max_reference_images (always 1 for HF) and per-call
        cost (HuggingFace gates its provider price list behind a login).

        source="pollinations" also returns catalog_extras: the live image models that
        are NOT in the curated list (no video models, no community mirrors), sorted by
        max_reference_images so the multi-image candidates come first. Every id there
        is usable as model_id. include_catalog:false skips the block (saves ~1.7k
        tokens); filter narrows it by id/alias/title/publisher.

        A note field on a row means max_reference_images does NOT tell the whole story.
        Most important: the whole FLUX.2 family (klein/pro/flex/max) is multi-image —
        klein (curated, 10) for cheap mass edits, pro for quality, flex for typography,
        max for consistency. BFL caps the API at 8 slots; the 10 from the catalog is
        the playground number. pro and max additionally share a 9MP input+output
        budget, so 8 references only fit at 1MP output.

        Rule of thumb: IDs from curated/provider/trending/downloads only work with
        generate_image backend='hf'; IDs from source='pollinations' only with
        backend='pollinations'; IDs from source='image-edit' only with image_edit.
        LoRA lookup (include_loras) and the list_loras tool are HF-only.
        SIZES: no source publishes supported sizes per model, so rows carry no size
        field — sizes are a request parameter, not catalog data. Pollinations rows
        accept width+height (generate_image, image_edit, compose_images; POST needs
        BOTH, a single dimension is ignored); HF rows ignore width/height.
        Model lists are cached for 12 hours to reduce API calls. The Pollinations
        catalog cache is persisted to disk (~/.cache/image-gen/pollinations-catalog.json),
        so it survives plugin reloads; if /image/models is unreachable the last known
        catalog is served instead of failing. catalog_cache in the result shows its
        age, path and whether the last fetch failed.
      `,
      parameters: {
        source: z.enum(["curated", "provider", "trending", "downloads", "pollinations", "image-edit", "video"])
          .default("curated")
          .describe("Which catalog to list. Default: curated (expert-verified HuggingFace IDs for backend='hf'). Use 'image-edit' for image_edit models, 'video' for generate_video models (Pollinations live rows first, then HF live rows)."),
        provider: z.string()
          .default("")
          .describe(
            "HF inference sub-provider (required when source='provider'). " +
            "Examples: fal-ai, nscale, replicate, wavespeed. " +
            "Not 'pollinations' — use source='pollinations' instead."
          ),
        limit: z.number()
          .min(5)
          .max(50)
          .default(20)
          .describe("Maximum number of models (only for provider/trending/downloads/video; ignored for curated/pollinations). 'limit' caps the HF half; the Pollinations half of 'video' always lists all live models (count in video_catalog_cache.models — it moves with the catalog). Filtering (quantizations, LoRAs, pre-SDXL, models without live provider) may return fewer — see requested_limit/returned."),
        include_loras: z.boolean()
          .default(false)
          .describe("Include compatible LoRAs per model (HF image sources only, skipped for source='pollinations'/'video'; slower, needs API calls)."),
        include_catalog: z.boolean()
          .default(true)
          .describe("source='pollinations' only: also list the live /image/models entries that are not in the curated list (sorted by max_reference_images). Set false to save tokens."),
        filter: z.string()
          .default("")
          .describe("source='pollinations' ONLY: substring filter for the catalog_extras block (id, alias, title, publisher). Empty = all. Has NO effect on any other source — those lists are already narrowed by the built-in filters, so use include_catalog:false to cut the extras block entirely."),
      },
      implementation: safe("list_models", async ({ source, provider, limit, include_loras, include_catalog, filter }, ctx) => {
        const token = getToken();
        const currentDefault = getModel();
        const editDefault = getEditModel();

        ctx.status(`Fetching ${source} models...`);

        let models;
        /** Hinweis auf eine unvollstaendige Quelle (z.B. halbe HF-Video-Liste). */
        let videoIncompleteNote: string | undefined;
        switch (source) {
          case "curated":
            models = getCuratedModels();
            break;
          case "provider":
            if (!provider.trim()) {
              throw new Error(
                "provider parameter is required when source='provider'. " +
                "Examples: fal-ai, nscale, replicate."
              );
            }
            if (provider.trim().toLowerCase() === "pollinations") {
              throw new Error(
                "provider='pollinations' is not a HuggingFace sub-provider. " +
                "Use source='pollinations' instead."
              );
            }
            models = await getProviderModels(provider.trim(), limit, token || undefined);
            break;
          case "trending":
            models = await getTrendingModels(limit, token || undefined);
            break;
          case "downloads":
            models = await getDownloadedModels(limit, token || undefined);
            break;
          case "pollinations":
            models = getPollinationsModels();
            break;
          case "image-edit":
            // dynamisch aus dem image-to-image-Katalog; faellt ohne Katalog
            // auf die kuratierten IDs zurueck (siehe getHfImageEditModels)
            models = await getHfImageEditModels(limit);
            break;
          case "video": {
            // Zwei Herkuenfte, eine Liste: Pollinations live (direkt nutzbar,
            // generate_video rendert heute nur dort) zuerst, dann HF live
            // (Provider-anreichert, Vorschein auf das kuenftige HF-Backend).
            // Jede Haelfte faellt eigenstaendig aus: HF-Fehler duerfen die
            // Pollinations-Rows nicht mitreissen und umgekehrt (dort via null).
            let hfVideo: VideoModelList = { rows: [], incompleteTags: [] };
            try {
              hfVideo = await getHfVideoModels(limit, token || undefined);
            } catch {
              // HF weg - Pollinations-Rows allein sind besser als tool_error.
              // Unsichtbar darf der Ausfall aber nicht sein: eine Liste ohne
              // die HF-Haelfte sieht vollstaendig aus (siehe incompleteTags).
              hfVideo = {
                rows: [],
                incompleteTags: ["text-to-video", "image-to-video"],
              };
            }
            const polliVideoCaps = await loadPollinationsVideoCapabilities();
            models = [
              ...buildPollinationsVideoRows(polliVideoCaps),
              ...hfVideo.rows,
            ];
            // Unvollstaendige Liste kennzeichnen: sonst schliesst das LLM aus
            // einer halben Liste, es gebe z.B. kein image-to-video-Modell. Das
            // gilt fuer BEIDE Haelften — der Ausfall der Pollinations-Haelfte
            // war bisher still (nur HF meldete etwas).
            const incompleteParts: string[] = [];
            if (hfVideo.incompleteTags.length > 0) {
              incompleteParts.push(
                hfVideo.incompleteTags.length >= 2
                  ? "the whole HF half failed to load"
                  : `the HF ${hfVideo.incompleteTags.join(", ")} page(s) failed to load, ` +
                    "so models of that kind are missing from the HF half"
              );
            }
            if (!polliVideoCaps) {
              incompleteParts.push(
                "the Pollinations video catalog was unreachable, so the Pollinations half is missing"
              );
            }
            if (incompleteParts.length > 0) {
              videoIncompleteNote = `video list incomplete: ${incompleteParts.join("; ")}.`;
            }
            break;
          }
          default:
            models = getCuratedModels();
        }

        const LORA_CAP = 10;
        let loraTruncated = false;
        // LoRA lookup is HF-only: Pollinations models have no HF LoRA ecosystem,
        // and video rows have none either.
        // Die Treffer werden NICHT in die Modell-Objekte geschrieben: die
        // Ranking-Quellen liefern ihre Zeilen aus dem Prozess-Cache, und ein
        // Mutieren haette die LoRA-Bloecke dauerhaft an die gecachten Zeilen
        // gehaengt — jeder spaetere Aufruf ohne include_loras haette sie mit
        //geschickt (Token-Ballast und ein falscher Eindruck).
        const loraByModel = new Map<string, { loras: LoRAInfo[]; count: number }>();
        if (include_loras && models.length > 0 && source !== "pollinations" && source !== "video") {
          const targets = models.slice(0, LORA_CAP);
          loraTruncated = models.length > LORA_CAP;
          ctx.status(`Loading compatible LoRAs for ${targets.length} models...`);
          for (const model of targets) {
            try {
              const loras = await getDefaultLoRAs(model.id, 5, token || undefined);
              loraByModel.set(model.id, { loras, count: loras.length });
            } catch {
              // LoRA query failed, continue
            }
          }
        }

        // Alles Folgende ist quellenabhaengig. Vorher liefen Katalogzugriffe und
        // Preismaps bei JEDEM Aufruf, egal welche Quelle angefragt war: eine
        // trending-Liste las den Pollinations-Preis-Katalog (2x 64 KB) und
        // einen Pollinations-Cache-Zustand, den sie nie ausgibt, und eine
        // pollinations-Liste las den 228-KB-HF-Katalog und indizierte 2000
        // Eintraege fuer einen Block, den sie nicht ausgibt.
        const isPollinations = source === "pollinations";
        // curated ist handgepflegt und braucht weder Preise noch Katalog.
        const needsHfCatalog = source !== "curated" && !isPollinations;
        const usesModelCache =
          source === "provider" ||
          source === "trending" ||
          source === "downloads" ||
          source === "video";

        // Preise: eine Quelle braucht genau eine Haelfte. curated/image-edit/
        // provider/trending/downloads/video zeigen HF-Modelle, nur source=pollinations
        // zeigt Pollinations-Preise aus dem Live-Katalog. (Video-Pollinations-Rows
        // tragen ihren Preis direkt in cost, siehe buildPollinationsVideoRows.)
        const costMap = isPollinations ? await getPollinationsCostMap() : getHfCosts();

        const catalogState = isPollinations ? getCatalogState() : null;
        const modelCacheInfo = usesModelCache ? getModelCacheInfo() : null;
        let hfCatalogInfo: Record<string, unknown> | null = null;
        if (needsHfCatalog) {
          // Best effort: ohne Katalog liefern die Quellen weiterhin ihre Liste.
          await ensureCatalogBestEffort();
          const raw = getHfCatalogCacheInfo();
          hfCatalogInfo = {
            file: raw.file,
            persisted: raw.persisted,
            fetched_at: raw.fetchedAt?.toISOString() ?? null,
            expires_in_hours: Math.round(raw.expiresInMs / 3600000),
            last_fetch_failure: raw.lastFetchFailureAt?.toISOString() ?? null,
            models: raw.models,
            models_with_providers: raw.modelsWithProviders,
            // Leere Liste = Katalog vollstaendig. Sonst sind die Modelle dieser
            // Tasks nicht als providerlos belegt, nur nicht abgefragt.
            incomplete_tasks: raw.incompleteTasks,
          };
        }

        // Multi-Image-Faehigkeit ausweisen: Pollinations aus dem Live-Katalog
        // (/image/models, gleiche Quelle + gleicher 12h-Cache wie image_edit),
        // HF-Edit-Modelle sind per Plugin-Bauweise auf genau eine Referenz begrenzt.
        let referenceNote: string | undefined;
        const capabilityMap = isPollinations ? await loadPollinationsCapabilities() : null;
        if (isPollinations && !capabilityMap) {
          referenceNote =
            "max_reference_images/multi_image fehlen: /image/models nicht erreichbar. " +
            "Für 2+ Referenzen empirisch geprüft: klein (10), gpt-image-2 (16), seedream5 (14), nanobanana-pro (14).";
        }
        const catalogExtras =
          isPollinations && include_catalog && capabilityMap
            ? listPollinationsCatalogExtras(
                capabilityMap,
                models.map((m) => m.id),
                filter
              ).map((row) => {
                // Kosten aus demselben Katalogstand wie die kuratierten Zeilen
                // (costMap). Ohne das Feld muesste das LLM gerade bei der
                // Mehrheit des Live-Katalogs (catalog_extras) den Preis raten —
                // list_models ist aber die Preisquelle fuer die Modellwahl.
                const cost = costMap[row.id]?.cost;
                return cost ? { ...row, cost } : row;
              })
            : null;

        // Der gemeldete Default muss auch wirklich in der Liste stehen — aber
        // nur dort, wo er hingehört: curated, image-edit, pollinations. In den
        // Ranking-Quellen (provider/trending/downloads) ist sein Fehlen KEIN
        // Fehler: der konfigurierte Default gehoert in eine andere Liste und
        // steht dort nicht zwingend in den Top-N. Die Warnung meldete sonst
        // einen Konfigurationsfehler, den es nicht gibt — das LLM meldete
        // dem Nutzer eine falsche Fehlkonfiguration.
        const effectiveDefault = isPollinations
          ? POLLINATIONS_DEFAULT_MODEL
          : source === "image-edit"
            ? editDefault
            : currentDefault;
        const defaultPresent = models.some((m) => m.id === effectiveDefault);
        const defaultBelongsHere =
          source === "curated" || source === "image-edit" || isPollinations;
        const defaultWarning = !defaultBelongsHere || defaultPresent
          ? undefined
          : source === "image-edit"
            ? `image_edit_default_model '${effectiveDefault}' steht nicht in dieser Liste — ` +
              "vermutlich von der Filterkette ausgeschlossen (vor SDXL, LoRA, Quantisierung " +
              "oder kein Provider) oder nicht (mehr) image-to-image-fähig. " +
              "Die Liste oben nutzen oder defaultEditModel in den Plugin-Einstellungen korrigieren."
            : `current_default_model '${effectiveDefault}' steht nicht in dieser Liste — ` +
              "vermutlich von der Filterkette ausgeschlossen (vor SDXL, LoRA, Quantisierung " +
              "oder kein Provider). Die Liste oben nutzen oder defaultModel in den " +
              "Plugin-Einstellungen korrigieren.";

        return json({
          source,
          // Ranking-Quellen koennen kuerzer ausfallen als limit: die Filterkette
          // (Quantisierung, LoRA, pre-SDXL, ohne live-Provider) verwirft aus bis
          // zu 500 API-Zeilen — returned < requested_limit ist normal, kein Fehler.
          ...(usesModelCache ? { requested_limit: limit, returned: models.length } : {}),
          // Bild-Default in einer Video-Antwort wuerde zum Missbrauch einladen
          // (is_default waere nie true) — video meldet keinen Default.
          ...(source === "video" ? {} : { current_default_model: currentDefault }),
          ...(isPollinations
            ? { pollinations_default_model: POLLINATIONS_DEFAULT_MODEL }
            : {}),
          ...(source === "image-edit" ? { image_edit_default_model: editDefault } : {}),
          ...(catalogState
            ? {
                catalog_cache: {
                  source: "https://gen.pollinations.ai/image/models",
                  file: catalogState.file,
                  persisted: catalogState.persisted,
                  fetched_at: catalogState.fetchedAt?.toISOString() ?? null,
                  expires_in_hours: Math.round(catalogState.expiresInMs / 3600000),
                  last_fetch_failure: catalogState.lastFetchFailureAt?.toISOString() ?? null,
                  models_priced: Object.keys(costMap).length,
                },
              }
            : {}),
          ...(modelCacheInfo
            ? {
                model_cache: {
                  provider: modelCacheInfo.provider,
                  trending: modelCacheInfo.trending,
                  downloads: modelCacheInfo.downloads,
                  video: modelCacheInfo.video,
                },
              }
            : {}),
          ...(hfCatalogInfo ? { hf_catalog_cache: hfCatalogInfo } : {}),
          ...(() => {
            // Video-Katalog-Diagnose nur bei source='video' (Token-Leitplanke).
            if (source !== "video") return {};
            const vraw = getPollinationsVideoCatalogCacheInfo();
            return {
              video_catalog_cache: {
                source: "https://gen.pollinations.ai/video/models",
                file: vraw.file,
                persisted: vraw.persisted,
                fetched_at: vraw.fetchedAt?.toISOString() ?? null,
                expires_in_hours: Math.round(vraw.expiresInMs / 3600000),
                last_fetch_failure: vraw.lastFetchFailureAt?.toISOString() ?? null,
                models: vraw.models,
              },
            };
          })(),
          ...(defaultWarning ? { default_not_in_list: defaultWarning } : {}),
          models: models.map((m) => {
            // is_default bezieht sich auf den Default des jeweiligen Katalogs:
            // pollinations → Pollinations-T2I-Default, image-edit → HF-Edit-Default, sonst HF-T2I-Default.
            // video meldet keinen Default (Feld waere ueberall false) — das Flag entfaellt dort.
            const lora = loraByModel.get(m.id);
            const row = {
              ...m,
              // HF-Video laeuft ueber Provider-Credits und hat keinen
              // pollen/s-Tarif: ohne diesen Text waere das Feld einfach leer,
              // was wie "gratis" aussehen koennte.
              cost:
                costMap[m.id]?.cost ??
                m.cost ??
                (source === "video" ? "provider credit (HF)" : undefined),
              ...(lora
                ? { compatible_loras: lora.loras, compatible_loras_count: lora.count }
                : {}),
              ...(source === "video"
                ? {}
                : {
                    is_default:
                      source === "pollinations"
                        ? m.id === POLLINATIONS_DEFAULT_MODEL
                        : source === "image-edit"
                          ? m.id === editDefault
                          : m.id === currentDefault,
                  }),
            };
            if (source === "image-edit") {
              return {
                ...row,
                image_edit: true,
                max_reference_images: 1,
                multi_image: "single (1) — HF erlaubt nur eine Referenz",
              };
            }
            if (source === "pollinations" && capabilityMap) {
              const support = describePollinationsReferenceSupport(m.id, capabilityMap);
              return {
                ...row,
                image_edit: support.imageEdit,
                max_reference_images: support.maxReferenceImages,
                multi_image: support.multiImage,
              };
            }
            return row;
          }),
          ...(referenceNote ? { reference_note: referenceNote } : {}),
          ...(videoIncompleteNote ? { list_incomplete: videoIncompleteNote } : {}),
          ...(catalogExtras
            ? {
                catalog_extras: {
                  count: catalogExtras.length,
                  note:
                    "Live-Modelle aus /image/models, die NICHT in der kuratierten Liste oben stehen " +
                    "(nur category=image, keine Community-Spiegel). Sortiert nach max_reference_images, " +
                    "also die Multi-Image-Kandidaten zuerst. Jede id ist direkt als model_id nutzbar " +
                    "(Aliase stehen in 'aliases'). include_catalog:false blendet den Block aus.",
                  models: catalogExtras,
                },
              }
            : {}),
          note: loraTruncated
            ? `LoRA lookup capped to first ${LORA_CAP} models to avoid API flood. Use list_loras with base_model for others.`
            : source === "curated"
              ? "Expert-verified HuggingFace IDs for generate_image backend='hf'. Use list_loras with base_model to find compatible LoRAs."
              : source === "pollinations"
                ? "Pollinations IDs for generate_image or image_edit with backend='pollinations' (requires pollinationsApiKey). " +
                  "Canonical IDs preferred; the catalog's short aliases work too (flux, kontext, seedream5, klein, " +
                  "gpt-image-2, grok-imagine-image-2.0, nanobanana-pro) - each row lists its own aliases. " +
                  "Each model's 'cost' comes from the same /image/models catalog (12h cache on disk), not a second request. " +
                  "For image_edit pick by 'multi_image'/'max_reference_images'; the catalog value is advisory. " +
                  "No LoRAs on this backend."
                : source === "image-edit"
                  ? "Editing-native IDs for the image_edit tool, taken from the cached image-to-image catalog " +
                    "(curated first, then the most-liked models a provider currently serves). " +
                    "image_edit_default_model applies here; current_default_model is the text-to-image default — do not use it for editing. " +
                    "backend='hf' accepts exactly ONE reference image — for 2+ use compose_images or source='pollinations'."
                  : "HuggingFace IDs for generate_image backend='hf'. Pass model_id to generate_image to use a model.",
        });
      }),
    }),

    tool({
      name: "list_loras",
      description: text`
        Search HuggingFace for LoRA adapters — image AND video base models
        (HF backend only — Pollinations models have no LoRA support).

        IMPORTANT: Avoid using the 'search' keyword filter! It often returns zero results because HuggingFace search is very strict.
        Instead, use only 'base_model' to find all compatible LoRAs, then pick from the results.
        Only use 'search' as a last resort with a very broad term (e.g. 'anime') if the result list is too large to browse.

        Use 'base_model' to find LoRAs compatible with a specific model.
        The base_model should be a model ID from list_models (e.g.
'black-forest-labs/FLUX.2-dev' for images, 'Lightricks/LTX-2.5' or 'Wan-AI/Wan2.2-TI2V-5B' for video).
        Each hit carries a short 'description' (likes/downloads + notable tags) for picking.
      `,
      parameters: {
        base_model: z.string()
          .default("")
          .describe(
            "Filter LoRAs by compatible base model. " +
              "Use model IDs from list_models (e.g. 'black-forest-labs/FLUX.2-dev', " +
              "'stabilityai/stable-diffusion-xl-base-1.0', or a video ID from " +
              "list_models source='video' like 'Lightricks/LTX-2.5'). " +
              "Leave blank to search all LoRAs."
          ),
        search: z.string()
          .default("")
          .describe(
            "AVOID using this — HuggingFace search is strict and often returns no results. " +
              "Only use as a last resort with a broad keyword (e.g. 'anime'). " +
              "Prefer using only base_model."
          ),
        limit: z.number()
          .min(5)
          .max(30)
          .default(15)
          .describe("Maximum number of results to return."),
      },
      implementation: safe("list_loras", async ({ base_model, search, limit }, ctx) => {
        const token = getToken();
        const cleanBaseModel = base_model.trim();
        const cleanSearch = search.trim();

        ctx.status(
          cleanBaseModel
            ? `Finding LoRAs for ${cleanBaseModel}...`
            : "Searching LoRAs..."
        );

        const results = await getLoRAsForModel(
          cleanBaseModel,
          cleanSearch,
          limit,
          token || undefined
        );

        // Video-LoRAs sind (noch) kein generate-Input: kein lora_id-Passthrough
        // wie bei Bildern, sondern eigenstaendig nutzbar (lokal/ComfyUI) und
        // Kandidaten fuer den kuenftigen HF-Video-Passthrough (Phase 3).
        const isVideoBase = cleanBaseModel ? isVideoBaseModelId(cleanBaseModel) : false;
        return json({
          query: cleanSearch || "all",
          base_model_filter: cleanBaseModel || "none (showing all)",
          results,
          count: results.length,
          usage: !cleanBaseModel
            ? "Pass the 'id' field as lora_id in generate_image (backend='hf'). Use base_model to filter for specific models."
            : isVideoBase
              ? `These LoRAs match video base ${cleanBaseModel} (see 'description' per hit for picking). ` +
                "Use them locally (ComfyUI/Diffusers: base model + LoRA) — character LoRAs keep a muse " +
                "consistent across clips, style/motion LoRAs carry aesthetics and camera moves. " +
                "They are NOT a generate_video parameter (Pollinations has no LoRA concept); " +
                "server-side video LoRA support is Phase-3 work."
              : `These LoRAs are compatible with ${cleanBaseModel}. Pass the 'id' field as lora_id in generate_image (backend='hf').`,
          note: isVideoBase
            ? "Video LoRAs are adapters, not models: they need their base model at render time. Check 'base_model' per hit."
            : "LoRA generation uses fal-ai provider. lora_scale default is 1.0; try 0.6–0.9 for subtle effects.",
        });
      }),
    }),

    tool({
      name: "inclination_prompt_list",
      description: text`
        Gesamtübersicht über das Neigungsprompt-System (READ-ONLY, verändert nichts) – einheitlicher Prefix inclination_prompt_.

        Drei Abschnitte, oben steht zuerst, was WIRKLICH injiziert wird:
        - active: state "leer"|"geladen" + profile_count/record_count + die aktiven Einträge
          (Records als ref "book/id"). state "leer" heißt: es wird nichts injiziert.
        - profiles: alle Stimmungsprompts. count/active_count; source+readonly stehen am
          Abschnittskopf, wenn alle Einträge gleich sind, sonst pro Eintrag. Aktive Einträge zuerst.
        - library: records_total, facets (Aspect-Übersicht) und books mit record_count,
          active_count und den Facetten des jeweiligen Buchs.

        filter: Substring über Profile, Bücher und Records (id/aspect/keys/Text).
        detail:"full" hängt alle Texte an (teuer); compact = nur Übersicht (default).
        "next" enthält fertige Tool-Aufrufe — Achtung: die Parameter heißen name/book, nicht id.

        Das ist DAS Einstiegstool, wenn unklar ist, was vorhanden ist und was gerade aktiv ist.
        Etwas ändern/anlegen/aktivieren → inclination_prompt_manage.
        Einen Record im Detail nachschlagen → inclination_prompt_library.
      `,
      parameters: {
        filter: z.string().default("").describe("Optional: Substring-Filter über Profile, Bücher und Records (id/aspect/keys/Text). Leer = alles."),
        detail: z.enum(["compact", "full"]).default("compact").describe("full = zusätzlich alle Prompt-/Content-Texte (teuer); compact = nur Übersicht (default)."),
      },
      implementation: safe("inclination_prompt_list", async ({ filter = "", detail = "compact" }) => {
        const full = detail === "full";
        const f = filter.trim().toLowerCase();
        const profiles = ballerinaEnabled
          ? getAllDirectives()
          : getAllDirectives().filter((d) => !isBallerinaProfile(d.id));
        const activeProfileIds = ballerinaEnabled
          ? getActiveIds()
          : getActiveIds().filter((id) => !isBallerinaProfile(id));
        const activeRefs = ballerinaEnabled
          ? getActiveRecordRefs()
          : getActiveRecordRefs().filter((ref) => !isBallerinaBook(ref.split("/")[0] ?? ""));
        const books = ballerinaEnabled
          ? getAllBooks()
          : getAllBooks().filter((b) => !isBallerinaBook(b.id));
        const records = ballerinaEnabled
          ? getAllRecords()
          : getAllRecords().filter((r) => !isBallerinaBook(r.book));

        const matchProfile = (d: (typeof profiles)[number]) =>
          !f || d.id.includes(f) || d.description.toLowerCase().includes(f);
        const matchRecord = (r: (typeof records)[number]) =>
          !f ||
          r.id.includes(f) ||
          r.book.includes(f) ||
          r.aspect.includes(f) ||
          r.keys.some((k) => k.toLowerCase().includes(f)) ||
          r.content.toLowerCase().includes(f);

        const profileEntries = profiles
          .filter(matchProfile)
          .map((d) => ({
            id: d.id,
            description: d.description,
            source: d.source,
            readonly: d.readonly,
            scope: d.scope ?? "image",
            is_active: activeProfileIds.includes(d.id),
            ...(full ? { prompt: d.prompt } : {}),
          }))
          .sort((a, b) => Number(b.is_active) - Number(a.is_active));

        const bookEntries = books.filter(
          (b) =>
            !f ||
            b.id.includes(f) ||
            b.description.toLowerCase().includes(f) ||
            records.some((r) => r.book === b.id && matchRecord(r))
        );

        const matchedRecords = records.filter(matchRecord);
        const profileMeta = uniformMeta(profileEntries);
        const activeTotal = activeProfileIds.length + activeRefs.length;

        // Beide Antworten teilen denselben Scope-Bericht: wo der Stack gilt und
        // ob er ueberhaupt wirkt. Ohne das haelt das LLM eine Aktivierung fuer
        // global und wundert sich im anderen Verzeichnis ueber die Wirkung.
        const scopeReport = () => {
          const scope = getProfileScopeKey() ?? NO_WORKING_DIR_KEY;
          const noWorkingDir = scope === NO_WORKING_DIR_KEY;
          return {
            working_dir: workingDirLabel(scope),
            applies_to: "nur dieses Verzeichnis",
            no_working_dir: noWorkingDir,
            // (none)-Bucket: gespeichert, aber NICHT injiziert (siehe
            // promptPreprocessor). Deshalb ist der Stack dort nur halb wahr.
            applied: !noWorkingDir,
            ...(noWorkingDir
              ? {
                  note:
                    "Chat ohne Arbeitsverzeichnis: Einträge werden gespeichert, aber nicht injiziert — " +
                    "aktuell wirkt nichts.",
                }
              : {}),
          };
        };

        return json({
          scope: scopeReport(),
          active: {
            // "geladen" waere im (none)-Bucket irrefuehrend: gespeichert,
            // aber nicht injiziert — das wirkt trotzdem wie "etwas aktiv".
            state:
              activeTotal === 0 ? "leer" : scopeReport().applied ? "geladen" : "gespeichert, nicht aktiv",
            profile_count: activeProfileIds.length,
            record_count: activeRefs.length,
            ...(activeTotal === 0
              ? { hint: "Nichts aktiv — es wird kein Stimmungsprompt/Record injiziert." }
              : !scopeReport().applied
                ? { hint: "Gespeichert, aber ohne Arbeitsverzeichnis wird nichts injiziert." }
                : {}),
            profiles: activeProfileIds.map((id) => {
              const p = profiles.find((x) => x.id === id);
              return { id, description: p?.description ?? "", scope: p?.scope ?? "image" };
            }),
            records: activeRefs.map((ref) => {
              const r = records.find((x) => refOf(x.book, x.id) === ref);
              return { ref, aspect: r?.aspect ?? "", scope: r?.scope ?? "image" };
            }),
          },
          profiles: {
            count: profileEntries.length,
            active_count: profileEntries.filter((p) => p.is_active).length,
            ...(profileMeta ?? {}),
            entries: profileEntries.map((p) => {
              const { source, readonly, ...rest } = p;
              return profileMeta ? rest : p;
            }),
          },
          library: {
            records_total: records.length,
            ...(f ? { records_matched: matchedRecords.length } : {}),
            facets: facetSummary(records),
            books: bookEntries.map((b) => {
              const own = records.filter((r) => r.book === b.id);
              return {
                id: b.id,
                description: b.description,
                record_count: own.length,
                active_count: own.filter((r) => activeRefs.includes(refOf(r.book, r.id))).length,
                facets: facetSummary(own),
                ...(b.readonly ? { readonly: true } : {}),
              };
            }),
          },
          ...(full
            ? {
                records: matchedRecords.map((r) => ({
                  ref: refOf(r.book, r.id),
                  book: r.book,
                  id: r.id,
                  aspect: r.aspect,
                  keys: r.keys,
                  is_active: activeRefs.includes(refOf(r.book, r.id)),
                  // Scope mitliefern: ohne ihn ist beim Volltext-Lesen nicht
                  // erkennbar, ob ein Record motion-relevant ist.
                  scope: r.scope ?? "image",
                  content: r.content,
                })),
              }
            : {}),
          ...(f ? { filter: f } : {}),
          next: {
            activate:
              "inclination_prompt_manage({action:'activate', store:'profile', name:'<profil-id>'}) — " +
              "bei store:'book' = name:'<book-id>' (aktiviert ALLE Records), bei store:'record' = " +
              "book:'<book>' + name:'<record>'. Idempotent, kein Toggle; aus ref 'skillset/a01' wird " +
              "book:'skillset' + name:'a01'. action:'clear' leert beide Stacks.",
            deactivate: "inclination_prompt_manage({action:'deactivate', …}) mit denselben Angaben",
            create:
              "inclination_prompt_manage({action:'create', store:'profile'|'book'|'record', name, description, …})",
            read_text:
              "inclination_prompt_library({query:'<id oder keyword>'}) für den Volltext eines Records, " +
              "detail:'full' hier für alle Texte auf einmal",
          },
        });
      }),
    }),

    tool({
      name: "inclination_prompt_manage",
      description: text`
        Einziges Tool, das etwas am Neigungsprompt-System VERÄNDERT (Inhalte und aktiver Stack) – einheitlicher Prefix inclination_prompt_.

        store wählt die Domäne:
        - profile (default): Stimmungsprompts, die injiziert werden (directives.json).
        - book: Container der Bibliothek (library.json) — id + description; delete räumt auch die Records.
        - record: Einzelner Bibliotheks-Eintrag {book, aspect, keys, content} — on-demand Nachschlagewerk,
          wird NICHT injiziert, solange er nicht per activate in den Stack wandert.

        action (alle idempotent — kein verstecktes Umschalten wie früher bei _set):
        - create: profile {description, prompt} | book {description} | record {book, name, aspect, content, keys}
          (record-create legt ein fehlendes Buch automatisch an und meldet das).
        - update / delete / get: wie erwartet; curated (skillset, lorebook, Beispiel-Profile) bleiben read-only.
        - activate / deactivate: Ziel hängt am store; store:"book" aktiviert/deaktiviert ALLE Records des Buchs.
        - clear: leert BEIDE Stacks (profile-Stack + Record-Stack), store wird ignoriert.
        - scope ("image"|"video"|"both", Default "image"): Wirkungsbereich bei create/update;
          "video"/"both"-Einträge landen im separaten VIDEO-Block und dürfen motion/cuts färben.
        Jede Mutation meldet active_profiles + active_records (Stack-Sichtbarkeit).

        Nur lesen: inclination_prompt_list (Gesamtübersicht) und inclination_prompt_library (Record-Volltext).
      `,
      parameters: {
        store: z.enum(["profile", "book", "record"]).default("profile").describe(
          "Ziel-Domäne: profile = Stimmungsprompt (injiziert), book = Bibliotheks-Buch, record = Bibliotheks-Eintrag."
        ),
        action: z.enum(["create", "update", "delete", "get", "activate", "deactivate", "clear", "list"]).describe(
          "Operation. 'list' existiert nicht mehr (Fehler nennt inclination_prompt_list)."
        ),
        name: z.string().default("").describe(
          "Id (a-z,0-9,-,_) von Profil, Buch oder Record. Bei store:'record' zusätzlich book angeben."
        ),
        book: z.string().default("").describe("Buch-Id — Pflicht bei store:'record'."),
        aspect: z.string().default("").describe(
          "Facette für records: session, role, positions, bondage, sensation, play, training, tones, aftercare, spaces, safety, realm, technique (oder eigener Slug)."
        ),
        description: z.string().default("").describe("Kurzbeschreibung/Titel — profile.create/update, book.create/update."),
        prompt: z.string().default("").describe("Neigungsprompt-Text (indirekt, nicht Bildinhalt) — profile.create/update."),
        content: z.string().default("").describe("Record-Volltext — record.create/update."),
        keys: z.string().default("").describe("Komma-getrennte Suchschlüssel — record.create/update."),
        scope: z.enum(["image", "video", "both"]).optional().describe(
          "Wirkungsbereich — profile/record.create/update. Default image (Standbilder); video/both landen im VIDEO-Block für motion/cuts."
        ),
      },
      implementation: safe_impl(
        "inclination_prompt_manage",
        async ({
          store = "profile",
          action = "",
          name = "",
          book = "",
          aspect = "",
          description = "",
          prompt = "",
          content = "",
          keys = "",
          scope = undefined,
        }) => {
          const stack = () => {
            const scope = getProfileScopeKey() ?? NO_WORKING_DIR_KEY;
            const noWorkingDir = scope === NO_WORKING_DIR_KEY;
            return {
              active_profiles: getActiveIds(),
              active_records: getActiveRecordRefs(),
              // Der aktive Stack gilt NUR fuer diesen Working Dir. Ohne diesen
              // Hinweis haelt das LLM eine Aktivierung fuer global und
              // wundert sich in einem anderen Verzeichnis ueber die Wirkung.
              scope: {
                working_dir: workingDirLabel(scope),
                applies_to: "nur dieses Verzeichnis",
                no_working_dir: noWorkingDir,
                applied: !noWorkingDir,
                ...(noWorkingDir
                  ? {
                      note:
                        "Chat ohne Arbeitsverzeichnis: Einträge werden gespeichert, aber nicht injiziert — " +
                        "aktuell wirkt nichts.",
                    }
                  : {}),
              },
            };
          };
          const cleanName = name.trim().toLowerCase();
          const cleanBook = book.trim().toLowerCase();
          const words = (s: string) => s.split(/\s+/).filter(Boolean).length;
          const splitKeys = (raw: string) => raw.split(",").map((k) => k.trim()).filter(Boolean);

          if (!action) {
            throw new Error(
              'action ist Pflicht: create, update, delete, get, activate, deactivate oder clear (store wählt profile|book|record).'
            );
          }
          if (action === "list") {
            throw new Error(
              'action:"list" wurde entfernt — inclination_prompt_list ist die read-only Gesamtübersicht (Profile + Bücher + aktive Stacks).'
            );
          }
          if (action === "clear") {
            clearActiveDirectives();
            clearActiveRecords();
            return json({
              success: true,
              action,
              ...stack(),
              message: "Beide Stacks geleert — alle Profile und Bibliotheks-Records deaktiviert.",
            });
          }

          if (store === "profile") {
            if (!cleanName) throw new Error('name (Profil-Id) ist Pflicht bei store:"profile".');
            if (!ballerinaEnabled && isBallerinaProfile(cleanName)) throw ballerinaOff();
            switch (action) {
              case "create": {
                if (!description.trim()) throw new Error("description ist Pflicht für profile.create.");
                if (!prompt.trim()) throw new Error("prompt ist Pflicht für profile.create.");
                const created = createDirective(cleanName, description, prompt, scope);
                return json({
                  success: true,
                  store,
                  action,
                  directive: created,
                  ...stack(),
                  message: `Profil "${created.id}" erstellt. Aktivieren: inclination_prompt_manage({store:"profile", action:"activate", name:"${created.id}"}).`,
                });
              }
              case "update": {
                const hasDesc = description.trim().length > 0;
                const hasPrompt = prompt.trim().length > 0;
                const hasScope = scope === "image" || scope === "video" || scope === "both";
                if (!hasDesc && !hasPrompt && !hasScope)
                  throw new Error("Für profile.update mindestens description, prompt oder scope mitgeben.");
                const updated = updateDirective(
                  cleanName,
                  hasDesc ? description : undefined,
                  hasPrompt ? prompt : undefined,
                  hasScope ? scope : undefined
                );
                return json({ success: true, store, action, directive: updated, ...stack(), message: `Profil "${updated.id}" aktualisiert.` });
              }
              case "delete": {
                deleteDirective(cleanName);
                return json({ success: true, store, action, deleted: cleanName, ...stack(), message: `Profil "${cleanName}" gelöscht.` });
              }
              case "get": {
                const found = getDirectiveById(cleanName);
                if (!found) throw profileNotFound(cleanName);
                return json({ success: true, store, action, directive: found, is_active: getActiveIds().includes(found.id), ...stack() });
              }
              case "activate": {
                const found = getDirectiveById(cleanName);
                if (!found) throw profileNotFound(cleanName);
                if (getActiveIds().includes(cleanName)) {
                  return json({
                    success: true,
                    store,
                    action,
                    already_active: true,
                    ...stack(),
                    message: `Profil "${cleanName}" ist bereits aktiv — keine Änderung.`,
                  });
                }
                const activated = addActiveDirective(cleanName);
                return json({
                  success: true,
                  store,
                  action,
                  activated: { id: activated.id, description: activated.description },
                  ...stack(),
                  message: `Profil "${activated.id}" aktiviert. Wird indirekt bei generate_image/image_edit berücksichtigt.`,
                });
              }
              case "deactivate": {
                const found = getDirectiveById(cleanName);
                if (!found) throw profileNotFound(cleanName);
                if (!getActiveIds().includes(cleanName)) {
                  return json({
                    success: true,
                    store,
                    action,
                    already_inactive: true,
                    ...stack(),
                    message: `Profil "${cleanName}" war nicht aktiv — keine Änderung.`,
                  });
                }
                removeActiveDirective(cleanName);
                return json({ success: true, store, action, deactivated: cleanName, ...stack(), message: `Profil "${cleanName}" deaktiviert.` });
              }
              default:
                throw new Error(`Unbekannter action "${action}".`);
            }
          }

          if (store === "book") {
            if (!cleanName) throw new Error('name (Buch-Id) ist Pflicht bei store:"book".');
            if (!ballerinaEnabled && isBallerinaBook(cleanName)) throw ballerinaOff();
            switch (action) {
              case "create": {
                const created = createBook(cleanName, description);
                return json({
                  success: true,
                  store,
                  action,
                  book: created,
                  ...stack(),
                  message: `Buch "${created.id}" erstellt. Records: inclination_prompt_manage({store:"record", action:"create", book:"${created.id}", …}).`,
                });
              }
              case "update": {
                if (!description.trim()) throw new Error("description ist Pflicht für book.update.");
                const updated = updateBook(cleanName, description);
                return json({ success: true, store, action, book: updated, ...stack(), message: `Buch "${updated.id}" aktualisiert.` });
              }
              case "delete": {
                const { deletedRecords } = deleteBook(cleanName);
                return json({
                  success: true,
                  store,
                  action,
                  deleted: cleanName,
                  deleted_records: deletedRecords,
                  ...stack(),
                  message: `Buch "${cleanName}" gelöscht${deletedRecords.length ? ` inkl. ${deletedRecords.length} Record(s)` : ""}.`,
                });
              }
              case "get": {
                const found = getBookById(cleanName);
                if (!found) throw bookNotFound(cleanName);
                const own = getAllRecords().filter((r) => r.book === found.id);
                const refs = getActiveRecordRefs();
                return json({
                  success: true,
                  store,
                  action,
                  book: found,
                  record_count: own.length,
                  active_count: own.filter((r) => refs.includes(refOf(r.book, r.id))).length,
                  records: own.map((r) => ({ id: r.id, aspect: r.aspect, keys: r.keys, is_active: refs.includes(refOf(r.book, r.id)) })),
                  note: "Volltexte: inclination_prompt_library({book:\"" + found.id + "\"}).",
                  scope: stack().scope,
                });
              }
              case "activate": {
                const found = getBookById(cleanName);
                if (!found) throw bookNotFound(cleanName);
                const own = getAllRecords().filter((r) => r.book === found.id);
                if (own.length === 0) {
                  return json({ success: true, store, action, activated_records: 0, ...stack(), message: `Buch "${found.id}" enthält keine Records.` });
                }
                let added = 0;
                let already = 0;
                let w = 0;
                for (const r of own) {
                  const res = addActiveRecord(r.book, r.id);
                  if (res.alreadyActive) already++;
                  else {
                    added++;
                    w += words(r.content);
                  }
                }
                return json({
                  success: true,
                  store,
                  action,
                  activated_records: added,
                  already_active: already,
                  estimated_words: w,
                  ...stack(),
                  message:
                    added > 0
                      ? `${added} Record(s) aus "${found.id}" aktiviert (${w} Wörter Injektion). Stilistisch verweben, nicht wörtlich präfixen.`
                      : `Alle ${already} Record(s) von "${found.id}" waren bereits aktiv — keine Änderung.`,
                });
              }
              case "deactivate": {
                const found = getBookById(cleanName);
                if (!found) throw bookNotFound(cleanName);
                const removed = removeActiveRecordsOfBook(found.id);
                return json({
                  success: true,
                  store,
                  action,
                  deactivated_records: removed,
                  ...stack(),
                  message: removed
                    ? `${removed} Record(s) aus "${found.id}" deaktiviert.`
                    : `Keine aktiven Records in "${found.id}" — keine Änderung.`,
                });
              }
              default:
                throw new Error(`Unbekannter action "${action}".`);
            }
          }

          // store === "record"
          if (!cleanBook) throw new Error('book (Buch-Id) ist Pflicht bei store:"record".');
          if (!cleanName) throw new Error('name (Record-Id) ist Pflicht bei store:"record".');
          if (!ballerinaEnabled && isBallerinaBook(cleanBook)) throw ballerinaOff();
          const ref = refOf(cleanBook, cleanName);
          switch (action) {
            case "create": {
              if (!aspect.trim())
                throw new Error(`aspect ist Pflicht für record.create. Bekannte Facetten: ${listAspects().join(", ")}.`);
              if (!content.trim()) throw new Error("content ist Pflicht für record.create.");
              const { record, bookCreated } = createRecord({
                book: cleanBook,
                id: cleanName,
                aspect,
                keys: splitKeys(keys),
                content,
                ...(scope === "image" || scope === "video" || scope === "both" ? { scope } : {}),
              });
              const newRef = refOf(record.book, record.id);
              return json({
                success: true,
                store,
                action,
                record,
                book_created: bookCreated,
                ...stack(),
                message:
                  `Record "${newRef}" erstellt${bookCreated ? ` (Buch "${record.book}" neu angelegt)` : ""}. ` +
                  `Aktivieren: inclination_prompt_manage({store:"record", action:"activate", book:"${record.book}", name:"${record.id}"}).`,
              });
            }
            case "update": {
              const hasAspect = aspect.trim().length > 0;
              const hasKeys = keys.trim().length > 0;
              const hasContent = content.trim().length > 0;
              const hasScope = scope === "image" || scope === "video" || scope === "both";
              if (!hasAspect && !hasKeys && !hasContent && !hasScope)
                throw new Error("Für record.update mindestens aspect, keys, content oder scope mitgeben.");
              const updated = updateRecord(cleanBook, cleanName, {
                ...(hasAspect ? { aspect } : {}),
                ...(hasKeys ? { keys: splitKeys(keys) } : {}),
                ...(hasContent ? { content } : {}),
                ...(hasScope ? { scope } : {}),
              });
              return json({ success: true, store, action, record: updated, ...stack(), message: `Record "${refOf(updated.book, updated.id)}" aktualisiert.` });
            }
            case "delete": {
              deleteRecord(cleanBook, cleanName);
              return json({ success: true, store, action, deleted: ref, ...stack(), message: `Record "${ref}" gelöscht.` });
            }
            case "get": {
              const found = getRecordById(cleanBook, cleanName);
              if (!found) throw recordNotFound(ref);
              return json({
                success: true,
                store,
                action,
                record: { ref: refOf(found.book, found.id), ...found },
                is_active: getActiveRecordRefs().includes(refOf(found.book, found.id)),
                scope: stack().scope,
              });
            }
            case "activate": {
              const { record, alreadyActive } = addActiveRecord(cleanBook, cleanName);
              if (alreadyActive) {
                return json({ success: true, store, action, already_active: true, ...stack(), message: `Record "${ref}" ist bereits aktiv — keine Änderung.` });
              }
              return json({
                success: true,
                store,
                action,
                activated: { ref: refOf(record.book, record.id), book: record.book, id: record.id, aspect: record.aspect, scope: record.scope ?? "image" },
                estimated_words: words(record.content),
                ...stack(),
                message: `Record "${ref}" aktiviert (${words(record.content)} Wörter). ${
                  (record.scope ?? "image") === "video"
                    ? "Wirkt im VIDEO-Block bei generate_video motion/cuts."
                    : (record.scope ?? "image") === "both"
                      ? "Wirkt in beiden Blöcken (Standbild + Video)."
                      : "Wird indirekt bei generate_image/image_edit verwebt."
                }`,
              });
            }
            case "deactivate": {
              const found = getRecordById(cleanBook, cleanName);
              if (!found) throw recordNotFound(ref);
              if (!removeActiveRecord(cleanBook, cleanName)) {
                return json({ success: true, store, action, already_inactive: true, ...stack(), message: `Record "${ref}" war nicht aktiv — keine Änderung.` });
              }
              return json({ success: true, store, action, deactivated: ref, ...stack(), message: `Record "${ref}" deaktiviert.` });
            }
            default:
              throw new Error(`Unbekannter action "${action}".`);
          }
        }
      ),
    }),

    tool({
      name: "inclination_prompt_library",
      description: text`
        Nachschlagewerk für Technik-/Stil-Records — Bücher "skillset" (A01–A33), "lorebook" (Masken, Reiche, Töne, Filter) und "ballerina" (Positionen, Drehungen, Sprünge, Spitze; experimentell, per enableBallerinaLorebook schaltbar) plus eigene Bücher – einheitlicher Prefix inclination_prompt_. READ-ONLY, verändert nichts.

        - query "" → kompakter Katalog (ref, id, book, aspect, keys) + facets + books.
        - query = exakte id ('A08', 'realm-combos', 'tone-rage') oder Keyword ('impact', 'aftercare') → voller Record.
        - query = Wortteil → Trefferliste (greift auf id, keys, aspect, content).
        - book / aspect filtern (z.B. book:"lorebook", aspect:"realm").

        Der Record-Inhalt ist STAGING-GUIDANCE FÜR DICH: indirekt in den nächsten
        generate_image/image_edit-Prompt weben, nicht wörtlich als Präfix kopieren.
        On-demand, nicht injiziert. Dauerhafter Style = in den Stack heben:
        inclination_prompt_manage({store:"record", action:"activate", …}).
        Gesamtübersicht (Profile, Bücher, aktive Stacks) → inclination_prompt_list.
      `,
      parameters: {
        query: z.string().default("").describe("Record-Id, Keyword oder Wortteil; '' = kompakter Katalog."),
        book: z.string().default("").describe("Optional: nur dieses Buch (z.B. 'skillset', 'lorebook' oder eigene Buch-Id)."),
        aspect: z.string().default("").describe("Optional: nur diese Facette (session, role, positions, bondage, sensation, play, training, tones, aftercare, spaces, safety, realm, technique)."),
      },
      implementation: safe("inclination_prompt_library", async ({ query = "", book = "", aspect = "" }) => {
        const cleanBook = book.trim().toLowerCase();
        if (!ballerinaEnabled && cleanBook && isBallerinaBook(cleanBook)) throw ballerinaOff();
        const all = ballerinaEnabled
          ? getAllRecords()
          : getAllRecords().filter((r) => !isBallerinaBook(r.book));
        const books = ballerinaEnabled
          ? getAllBooks()
          : getAllBooks().filter((b) => !isBallerinaBook(b.id));
        const activeRefs = getActiveRecordRefs();
        const cleanAspect = aspect.trim().toLowerCase();
        const res = lookupLibrary(all, { query, book, aspect });

        const compact = (r: (typeof all)[number]) => ({
          ref: refOf(r.book, r.id),
          id: r.id,
          book: r.book,
          aspect: r.aspect,
          keys: r.keys,
          scope: r.scope ?? "image",
          is_active: activeRefs.includes(refOf(r.book, r.id)),
        });

        const scoped = all.filter(
          (r) => (!cleanBook || r.book === cleanBook) && (!cleanAspect || r.aspect === cleanAspect)
        );
        const facetCounts = new Map<string, number>();
        for (const r of scoped) facetCounts.set(r.aspect, (facetCounts.get(r.aspect) ?? 0) + 1);
        const facets = Array.from(facetCounts.entries())
          .map(([a, count]) => ({ aspect: a, count }))
          .sort((x, y) => x.aspect.localeCompare(y.aspect));
        const bookList = books.map((b) => ({
          id: b.id,
          description: b.description,
          source: b.source,
          readonly: b.readonly,
          record_count: all.filter((r) => r.book === b.id).length,
        }));

        if (res.mode === "catalog") {
          return json({
            mode: "catalog",
            query: query.trim() || "(all)",
            book: cleanBook || "(all)",
            aspect: cleanAspect || "(all)",
            count: res.records.length,
            records: res.records.map(compact),
            facets,
            books: bookList,
            usage: "Exakte id oder Keyword in query liefern den Volltext eines Records.",
          });
        }

        if (res.mode === "record") {
          const r = res.records[0];
          return json({
            mode: "record",
            record: { ref: refOf(r.book, r.id), id: r.id, book: r.book, aspect: r.aspect, keys: r.keys, content: r.content, source: r.source, scope: r.scope ?? "image" },
            is_active: activeRefs.includes(refOf(r.book, r.id)),
            usage:
              (r.scope === "video" || r.scope === "both"
                ? "Video-Choreo: als reine Bewegungsbeschreibung in generate_video motion/cuts weben. "
                : "Staging-Guidance: indirekt in den nächsten generate_image/image_edit-Prompt einweben (nicht wörtlich präfixen). ") +
              "On-demand, nicht injiziert — dauerhaft aktiv über " +
              `inclination_prompt_manage({store:"record", action:"activate", book:"${r.book}", name:"${r.id}"}).`,
          });
        }

        if (res.records.length === 0) {
          throw new Error(
            `Keine Treffer für "${query.trim()}"${cleanBook ? ` in Buch "${cleanBook}"` : ""}${cleanAspect ? ` (aspect "${cleanAspect}")` : ""}. ` +
              `Mit query:"" für den Katalog. Facetten: ${facets.map((f) => `${f.aspect}(${f.count})`).join(", ") || listAspects().join(", ")}. ` +
              `Bücher: ${bookList.map((b) => `${b.id}(${b.record_count})`).join(", ")}.`
          );
        }

        const sameId = res.records.every((r) => r.id === res.records[0].id);
        return json({
          mode: "matches",
          query: query.trim(),
          count: res.records.length,
          matches: res.records.map(compact),
          facets,
          usage: sameId
            ? `Die id existiert in mehreren Büchern — mit book einschränken (Treffer: ${res.records.map((r) => r.book).join(", ")}).`
            : `Mehrere Treffer — wähle eine exakte ref, z.B. inclination_prompt_library({query:"${res.records[0].id}"}).`,
        });
      }),
    }),

  ];

  if (!inclinationsEnabled || !videoEnabled) {
    // Config-Schalter aus: Neigungsprompt-Tools bzw. generate_video nicht
    // registrieren (Injektion läuft separat über promptPreprocessor).
    // list_models source='video' bleibt zum Stöbern (kostenlos, kein Render).
    return tools.filter(
      (t) =>
        (inclinationsEnabled || !t.name.startsWith("inclination_prompt_")) &&
        (videoEnabled || t.name !== "generate_video")
    );
  }

  return tools;
};
