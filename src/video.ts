/**
 * Pollinations-Video (Phase 1 von generate_video, HF folgt in Phase 3).
 *
 * Ablauf pro Clip: Still liegt lokal vor (generate_image/compose_images-
 * Ergebnis oder Datei) → Upload auf media.pollinations.ai → GET
 * /video/{motion} mit der Media-URL als Startframe → MP4-Download → Ablage
 * in ~/images. Oeffentliche URLs als Startframe brauchen keinen Upload und
 * werden direkt durchgereicht.
 *
 * Alle Modell-Limits (Dauer, Resolution, Aspect, Audio, Endframe) werden VOR
 * dem Call gegen den Live-Katalog (/video/models) validiert, mit den
 * statischen Tabellen unten als Offline-Fallback. Harte Fehler werfen
 * (fail fast statt abgerechnetem Fehlcall), weiche werden als Note gemeldet.
 */

export type VideoTier = "draft" | "standard" | "final";

/**
 * HF-Default (I2V-nativ, live verifiziert: fal-ai/replicate/wavespeed).
 * Video-LoRAs: serverseitig noch ohne verifizierten Provider-Pfad
 * (das SDK liesse Extra-Params durch, aber kein bezahlter Call hat es je
 * bestaetigt) — deshalb kein lora_id am Tool, Follow-up mit Live-Call.
 */
export const HF_DEFAULT_VIDEO_MODEL = "Wan-AI/Wan2.2-TI2V-5B";

/**
 * Tier → Modell (kanonische IDs aus GET /video/models, keine Aliase).
 * Draft = billigste Exploration, Standard = Sweet Spot mit Audio,
 * Final = toleranteste Filter. Explizite model_id gewinnt immer.
 */
export const VIDEO_TIER_MODELS: Record<VideoTier, string> = {
  draft: "bytedance/seedance-1-pro-fast",
  standard: "minimax/minimax-h3-max-turbo",
  final: "x-ai/grok-imagine-video",
};

interface KnownDurations {
  min: number;
  max: number;
  /** Nur diese Werte sind gueltig, alles andere scheitert serverseitig. */
  allowed?: number[];
  /** Dauer muss ein Vielfaches sein (nova-reel: 6er-Schritte). */
  step?: number;
}

/**
 * Offline-Fallback fuer die Dauer-Validierung: aus dem Live-Katalog
 * (GET /video/models) generiert, Stand 04/2026 — 30 von 32 Katalogeinträgen
 * mit Dauerangabe (die zwei heygen-avatar-Modelle melden keine, sie laufen
 * als Passthrough).
 *
 * WICHTIG: Diese Tabelle ist nur der Fallback, wenn /video/models nicht
 * erreichbar ist. Der Live-Katalog gewinnt pro Feld. Sie trotzdem aktuell zu
 * halten ist Pflicht: eine veraltete Tabelle blockiert gueltige Calls
 * (fail fast) bzw. laesst ungueltige durch — und der Fehler faellt erst auf,
 * wenn der Katalog offline ist.
 *
 * Unbekannte Modelle: passthrough.
 */
const KNOWN_DURATIONS: Record<string, KnownDurations> = {
  "kwaivgi/kling-v4.0-flash": { min: 3, max: 20 },
  "bytedance/seedance-2.5-flash": { min: 4, max: 30 },
  "kwaivgi/kling-v3.0-pro": { min: 3, max: 15 },
  "lightricks/ltx-2.5-fast": { min: 6, max: 20, allowed: [6, 8, 10, 12, 14, 16, 18, 20] },
  "lightricks/ltx-2.5-pro": { min: 6, max: 10, allowed: [6, 8, 10] },
  "google/gemini-omni-1.2-flash": { min: 3, max: 15 },
  "black-forest-labs/flux-3-max": { min: 5, max: 20 },
  "mirelo/sfx-2.0": { min: 1, max: 120 },
  "kandinskylab/kandinsky-6.0-lite": { min: 5, max: 5 },
  "x-ai/grok-imagine-video-1.5-lite": { min: 1, max: 15 },
  "heygen/heygen-video-1": { min: 5, max: 15 },
  "minimax/minimax-h3-max": { min: 5, max: 15, allowed: [5, 10, 15] },
  "kwaivgi/kling-v3.0-std": { min: 3, max: 15 },
  "minimax/minimax-h3-max-turbo": { min: 5, max: 15, allowed: [5, 10, 15] },
  "google/gemini-omni-1.1-flash": { min: 3, max: 10 },
  "alibaba/wan-3.0": { min: 2, max: 15 },
  "bytedance/seedance-2.0-fast": { min: 4, max: 5 },
  "bytedance/seedance-2.0-mini": { min: 4, max: 10 },
  "minimax/minimax-h3": { min: 5, max: 5 },
  "bytedance/seedance-2.5": { min: 4, max: 4 },
  "x-ai/grok-imagine-video-1.5": { min: 1, max: 15 },
  "alibaba/happyhorse-1.1": { min: 3, max: 15 },
  "alibaba/wan-2.7": { min: 2, max: 15 },
  "bytedance/seedance-2.0": { min: 4, max: 15 },
  "alibaba/wan-2.2-fast": { min: 5, max: 5 },
  "x-ai/grok-imagine-video": { min: 1, max: 15 },
  "prunaai/p-video": { min: 1, max: 10 },
  "alibaba/wan-2.6": { min: 5, max: 15, allowed: [5, 10, 15] },
  "bytedance/seedance-1-pro-fast": { min: 2, max: 10 },
  "google/veo-3.1-fast": { min: 4, max: 8, allowed: [4, 6, 8] },
};

/** resolutions[] aus dem Live-Katalog (Stand 04/2026). Fehlt das Modell → passthrough. */
const KNOWN_RESOLUTIONS: Record<string, string[]> = {
  "kwaivgi/kling-v4.0-flash": ["720p"],
  "heygen/heygen-avatar-6": ["1080p", "2k"],
  "heygen/heygen-avatar-6-turbo": ["1080p", "2k"],
  "bytedance/seedance-2.5-flash": ["480p", "720p"],
  "kwaivgi/kling-v3.0-pro": ["1080p"],
  "lightricks/ltx-2.5-fast": ["720p", "1080p", "2k", "4k"],
  "lightricks/ltx-2.5-pro": ["720p", "1080p"],
  "google/gemini-omni-1.2-flash": ["720p", "360p", "1080p", "4k"],
  "black-forest-labs/flux-3-max": ["720p", "1080p"],
  "mirelo/sfx-2.0": ["source"],
  "kandinskylab/kandinsky-6.0-lite": ["480p"],
  "x-ai/grok-imagine-video-1.5-lite": ["720p", "480p", "1080p"],
  "heygen/heygen-video-1": ["480p", "768p"],
  "minimax/minimax-h3-max": ["480p", "768p", "1080p"],
  "kwaivgi/kling-v3.0-std": ["720p"],
  "minimax/minimax-h3-max-turbo": ["480p", "768p", "1080p"],
  "google/gemini-omni-1.1-flash": ["720p", "360p", "1080p", "4k"],
  "alibaba/wan-3.0": ["480p", "720p", "1080p"],
  "bytedance/seedance-2.0-fast": ["480p"],
  "bytedance/seedance-2.0-mini": ["720p", "480p"],
  "minimax/minimax-h3": ["480p", "768p", "2k"],
  "bytedance/seedance-2.5": ["480p", "720p"],
  "x-ai/grok-imagine-video-1.5": ["720p", "480p", "1080p"],
  "alibaba/happyhorse-1.1": ["720p"],
  "alibaba/wan-2.7": ["720p", "1080p"],
  "bytedance/seedance-2.0": ["720p"],
  "alibaba/wan-2.2-fast": ["480p"],
  "x-ai/grok-imagine-video": ["720p"],
  "prunaai/p-video": ["720p", "1080p"],
  "alibaba/wan-2.6": ["720p"],
  "bytedance/seedance-1-pro-fast": ["720p", "480p", "1080p"],
  "google/veo-3.1-fast": ["720p", "1080p"],
};

/** Aspect-Ratios aus den Docs (der Katalog liefert keine — nur diese sind belegt, Rest Passthrough). */
const KNOWN_ASPECTS: Record<string, string[]> = {
  "minimax/minimax-h3-max-turbo": ["16:9", "9:16", "21:9", "4:3", "1:1", "3:4"],
  "minimax/minimax-h3": ["16:9"],
};

/**
 * Modelle mit end_frame in video_capabilities (Live-Katalog, Stand 04/2026 —
 * 18 von 32 Modellen). Nur Fallback, wenn der Katalog das Feld nicht liefert.
 */
const END_FRAME_MODELS = new Set([
  "bytedance/seedance-2.5-flash",
  "kwaivgi/kling-v3.0-pro",
  "lightricks/ltx-2.5-fast",
  "lightricks/ltx-2.5-pro",
  "google/gemini-omni-1.2-flash",
  "black-forest-labs/flux-3-max",
  "minimax/minimax-h3-max",
  "kwaivgi/kling-v3.0-std",
  "minimax/minimax-h3-max-turbo",
  "google/gemini-omni-1.1-flash",
  "alibaba/wan-3.0",
  "bytedance/seedance-2.0-fast",
  "bytedance/seedance-2.0-mini",
  "bytedance/seedance-2.5",
  "alibaba/wan-2.7",
  "bytedance/seedance-2.0",
  "alibaba/wan-2.2-fast",
  "google/veo-3.1-fast",
]);

/**
 * Modelle mit audio_output in video_capabilities (Live-Katalog, Stand 04/2026 —
 * 26 von 32 Modellen). Nur Fallback, wenn der Katalog das Feld nicht liefert.
 */
const AUDIO_CAPABLE_MODELS = new Set([
  "kwaivgi/kling-v4.0-flash",
  "heygen/heygen-avatar-6",
  "heygen/heygen-avatar-6-turbo",
  "bytedance/seedance-2.5-flash",
  "kwaivgi/kling-v3.0-pro",
  "lightricks/ltx-2.5-fast",
  "lightricks/ltx-2.5-pro",
  "google/gemini-omni-1.2-flash",
  "black-forest-labs/flux-3-max",
  "mirelo/sfx-2.0",
  "kandinskylab/kandinsky-6.0-lite",
  "heygen/heygen-video-1",
  "minimax/minimax-h3-max",
  "kwaivgi/kling-v3.0-std",
  "minimax/minimax-h3-max-turbo",
  "google/gemini-omni-1.1-flash",
  "alibaba/wan-3.0",
  "bytedance/seedance-2.0-fast",
  "bytedance/seedance-2.0-mini",
  "minimax/minimax-h3",
  "bytedance/seedance-2.5",
  "x-ai/grok-imagine-video-1.5",
  "alibaba/wan-2.7",
  "bytedance/seedance-2.0",
  "alibaba/wan-2.6",
  "google/veo-3.1-fast",
]);

export interface VideoTargetInput {
  modelId: string;
  tier: VideoTier;
  duration: number;
  resolution: string;
  aspectRatio: string;
  audio: boolean;
  wantEndFrame: boolean;
}

export interface ResolvedVideoTarget {
  model: string;
  duration: number;
  resolution: string;
  aspectRatio: string;
  audio: boolean;
  sendEndFrame: boolean;
  notes: string[];
}

import type { PollinationsVideoModelCapabilities } from "./pollinations";
import { videoRatePoints } from "./videoCost";

/**
 * Leeres `resolution` -> guenstigste unterstuetzte Aufloesung des Modells.
 *
 * Reihenfolge: guenstigster Tarif aus dem Katalog (live), dann der
 * Katalog-Default (pricing_default_label), dann die kleinste Aufloesung der
 * Leiter (480p < 720p < 1080p < 2k < 4k — die Leiter ist auch eine
 * Preisleiter). Ohne Katalog (Offline) greift die Leiter, damit derselbe
 * Aufruf online wie offline dasselbe billige Ergebnis bekommt.
 *
 * Bewusst NICHT "480p": das ist bei seedance richtig, aber bei
 * grok-imagine-video (nur 720p) ein Fehler, und ein fixer Default laege
 * genau an der Stelle, an der das LLM denkt, es sei alles in Ordnung.
 */
function defaultResolution(
  cap: PollinationsVideoModelCapabilities | undefined,
  resolutions: string[] | undefined
): string {
  if (!resolutions || resolutions.length === 0) return "";
  if (cap) {
    const cheapest = videoRatePoints(cap)
      .filter((p) => resolutions.includes(p.label))
      .sort((a, b) => a.rate - b.rate)[0];
    if (cheapest) return cheapest.label;
    const label = cap.pricing_default_label;
    if (label && resolutions.includes(label)) return label;
  }
  return [...resolutions].sort((a, b) => resolutionWeight(a) - resolutionWeight(b))[0] ?? "";
}

/** Groessenordnung einer Aufloesung fuer den Vergleich: 480p < 720p < 2k < 4k. */
function resolutionWeight(label: string): number {
  const p = label.match(/^(\d+)p$/i);
  if (p) return Number(p[1]);
  const k = label.match(/^(\d+)k$/i);
  if (k) return Number(k[1]) * 1000;
  // Ohne Groessenangabe ("source") ans Ende der Leiter.
  return Number.MAX_SAFE_INTEGER;
}

/**
 * Einstiegspunkt der Modell-Aufloesung: Tier → Modell, dann alle Limits.
 * Harte Fehler werfen (fail fast vor jedem bezahlten Call), weiche landen
 * in notes. Mit Live-Katalog (Phase 2) gelten dessen Werte, sonst die
 * statischen Tabellen unten (Offline-Fallback). Unbekannte Modelle laufen
 * im Passthrough.
 */
export function resolveVideoTarget(
  input: VideoTargetInput,
  live?: Map<string, PollinationsVideoModelCapabilities>
): ResolvedVideoTarget {
  const notes: string[] = [];
  const key = input.modelId.trim().toLowerCase();

  let model: string;
  if (key) {
    model = input.modelId.trim();
  } else {
    model = VIDEO_TIER_MODELS[input.tier];
    notes.push(
      `tier '${input.tier}' picked '${model}' (draft = cheapest exploration, ` +
      `standard = sweet spot with audio, final = most tolerant filters). ` +
      `Override any time with model_id.`
    );
  }
  const lookup = model.toLowerCase();

  // Live-Katalog schlaegt statische Tabellen — aber NUR pro Feld, das der
  // Katalog tatsaechlich liefert (nicht-leer). Ein sparsamer Eintrag darf
  // nicht strenger sein als gar keiner: fehlende Felder fallen auf die
  // statischen Tabellen zurueck, voellig unbekannte Modelle laufen durch.
  // (Alias-Keys sind in der Map enthalten, deshalb findet auch eine Alias-ID
  // ihren Eintrag.) Aspect-Ratios liefert der Katalog nicht — die bleiben
  // statisch/Doku-Stand.
  const liveEntry = live?.get(lookup);
  const nonEmpty = <T>(v: T[] | undefined): v is T[] => Array.isArray(v) && v.length > 0;
  const staticDur = KNOWN_DURATIONS[lookup];
  const liveDur = liveEntry &&
    (liveEntry.min_duration !== undefined ||
      liveEntry.max_duration !== undefined ||
      nonEmpty(liveEntry.allowed_durations))
    ? {
        min: liveEntry.min_duration ?? staticDur?.min ?? 1,
        max: liveEntry.max_duration ?? staticDur?.max ?? 120,
        allowed: nonEmpty(liveEntry.allowed_durations) ? liveEntry.allowed_durations : staticDur?.allowed,
        step: liveEntry.duration_step ?? staticDur?.step,
      }
    : staticDur;
  const dur: KnownDurations | undefined = liveDur;
  const resolutions: string[] | undefined = nonEmpty(liveEntry?.resolutions)
    ? liveEntry.resolutions
    : KNOWN_RESOLUTIONS[lookup];
  // Leeres capabilities-Array liefert nichts — dann gilt die statische Tabelle.
  // (Nicht-leer ohne end_frame heisst dagegen wirklich: kein Endframe.)
  const liveCaps = liveEntry?.video_capabilities;
  const caps = nonEmpty(liveCaps) ? liveCaps : undefined;
  const endCapable = caps
    ? caps.includes("end_frame")
    : END_FRAME_MODELS.has(lookup);
  const audioCapable = caps
    ? caps.includes("audio_output")
    : AUDIO_CAPABLE_MODELS.has(lookup);
  // generate_video schickt IMMER ein Startframe: ein Modell ohne
  // start_frame-Faehigkeit kann diesen Call nicht ausfuehren, der Aufruf waere
  // eine bezahlte Fehlbitte (z.B. mirelo/sfx-2.0, minimax/minimax-h3). Fail
  // fast wie bei Dauer/Aufloesung; die Zeilen in list_models nennen es ebenfalls.
  if (caps && !caps.includes("start_frame")) {
    throw new Error(
      `'${model}' has no start_frame capability and cannot be used with generate_video ` +
        "(it always sends a start frame). Pick a row with video_task='image-to-video' " +
        "from list_models source='video'."
    );
  }
  const known = liveDur !== undefined || resolutions !== undefined || caps !== undefined;

  if (dur) {
    // Range zuerst: bei inkonsistentem Katalog (allowed ausserhalb min/max)
    // meldet die Range die gueltige Spanne, nicht die Liste.
    if (input.duration < dur.min || input.duration > dur.max) {
      throw new Error(
        `Duration ${input.duration}s is outside '${model}' range (${dur.min}–${dur.max}s).`
      );
    }
    if (dur.allowed && !dur.allowed.includes(input.duration)) {
      throw new Error(
        `Duration ${input.duration}s is not supported by '${model}'. ` +
        `Valid durations: ${dur.allowed.join(", ")}.`
      );
    }
    if (dur.step && input.duration % dur.step !== 0) {
      throw new Error(
        `Duration ${input.duration}s is not supported by '${model}'. ` +
        `Duration must be a multiple of ${dur.step} (range ${dur.min}–${dur.max}s).`
      );
    }
  }

  let resolution = input.resolution.trim();
  if (!resolution) {
    // Leer = guenstigste unterstuetzte Aufloesung (Default fuer Exploration):
    // seedance kostet 480p 0.00992, 720p 0.021 und 1080p 0.0486 pollen/s, und
    // grok-imagine-video kann nur 720p. Ein fester Default ("480p") auf
    // Modellebene waere deshalb genau fuer das final-Tier ein toter Fehler —
    // deshalb wird hier nichts geraten, sondern der guenstigste Punkt des
    // Modellkatalogs gewaehlt. Explizit gesetzte Aufloesungen bleiben hart
    // validiert (fail fast), sie werden NICHT still ersetzt.
    resolution = defaultResolution(liveEntry, resolutions);
    if (!resolution) {
      // Weder Live-Katalog noch statische Tabelle kennen das Modell: die
      // Tool-Zusage "blank = cheapest" ist dann nicht einloesbar. Der Provider
      // setzt seinen Default — der ist nicht zwingend der guenstigste.
      notes.push(
        `'${model}' is not in the video catalog - resolution was left to the provider default ` +
          "(not necessarily the cheapest). Check list_models source='video' for known models."
      );
    }
  }
  if (resolution && resolutions && !resolutions.includes(resolution)) {
    throw new Error(
      `Resolution '${resolution}' is not supported by '${model}'. ` +
      `Valid tiers: ${resolutions.join(", ")}.`
    );
  }

  let aspectRatio = input.aspectRatio.trim();
  if (aspectRatio) {
    // Nur Modelle mit explizitem Aspect-Wissen werden geprueft — der Katalog
    // liefert keine Aspect-Daten, und raten duerfen wir nicht: Unbekanntes
    // laeuft durch (Server entscheidet), statt hard zu scheitern.
    const valid = KNOWN_ASPECTS[lookup];
    if (valid && !valid.includes(aspectRatio)) {
      throw new Error(
        `Aspect ratio '${aspectRatio}' is not supported by '${model}'. ` +
        `Valid: ${valid.join(", ")}.`
      );
    }
  }

  let audio = input.audio;
  if (audio && known && !audioCapable) {
    audio = false;
    notes.push(`audio=true is not supported by '${model}' and was ignored.`);
  }

  let sendEndFrame = input.wantEndFrame;
  if (sendEndFrame && known && !endCapable) {
    sendEndFrame = false;
    notes.push(`'${model}' has no end_frame capability — end_image was ignored (start frame only).`);
  }

  return { model, duration: input.duration, resolution, aspectRatio, audio, sendEndFrame, notes };
}

const MEDIA_UPLOAD_URL = "https://media.pollinations.ai/upload";
const VIDEO_API_BASE = "https://gen.pollinations.ai/video";

/**
 * Still hochladen, Media-URL zurueck. Antwort ist JSON {id, url, …} —
 * gelesen wird der Body als Text (JSON-Versuch, dann Link-Header, dann
 * blanke URL), damit kein Formatwechsel den Upload kippt. Untagged =
 * unlisted, 30-Tage-Lifecycle — genug fuer einen Startframe.
 */
export async function uploadStillToPollinations(
  buffer: Buffer,
  mimeType: string,
  apiKey: string
): Promise<string> {
  const form = new FormData();
  const ext = mimeType.includes("png") ? "png"
    : mimeType.includes("webp") ? "webp"
    : mimeType.includes("gif") ? "gif"
    : "jpg";
  form.append("file", new Blob([new Uint8Array(buffer)], { type: mimeType }), `start-frame.${ext}`);
  const res = await fetch(MEDIA_UPLOAD_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}` },
    body: form,
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`Media upload failed: ${res.status} ${res.statusText} ${errText}`);
  }
  const text = await res.text().catch(() => "");
  try {
    const parsed = JSON.parse(text) as { url?: string };
    if (parsed?.url) return parsed.url;
  } catch {
    // kein JSON — Fallbacks unten
  }
  if (/^https?:\/\/\S+$/.test(text.trim())) return text.trim();
  const link = res.headers.get("Link") ?? "";
  const match = link.match(/<([^>]+)>/);
  if (match) return match[1];
  throw new Error("Media upload returned no usable URL.");
}

export interface VideoRequestOptions {
  motion: string;
  model: string;
  duration: number;
  /** z.B. "16:9" / "9:16" — leer = Server entscheidet. */
  aspectRatio: string;
  /** Tier-String wie "480p" — leer = Modell-Default. */
  resolution: string;
  audio: boolean;
  /** Startframe zuerst, optional Endframe danach (oeffentliche URLs). */
  imageUrls: string[];
}

/**
 * GET /video/{motion} — synchron, rendert serverseitig Minuten. Auth laeuft
 * ueber den Authorization-Header beim Download (kein Key in der URL).
 * Nur dokumentierte Query-Params (APIDOCS v0.3.0): private/nologo sind
 * Image-Endpoint-Gewohnheiten und stehen nicht in der Video-Doku — ein
 * strikter Endpoint wuerde unbekannte Params mit 400 quittieren, also weg
 * damit. safe=false ist dokumentiert (Default off, explizit gesetzt).
 */
export function buildVideoRequestUrl(opts: VideoRequestOptions): string {
  const url = new URL(`${VIDEO_API_BASE}/${encodeURIComponent(opts.motion)}`);
  url.searchParams.set("model", opts.model);
  url.searchParams.set("duration", String(opts.duration));
  if (opts.aspectRatio.trim()) url.searchParams.set("aspectRatio", opts.aspectRatio.trim());
  if (opts.resolution.trim()) url.searchParams.set("resolution", opts.resolution.trim());
  if (opts.audio) url.searchParams.set("audio", "true");
  url.searchParams.set("safe", "false");
  // Doku: mehrere URLs mit "|" getrennt in EINEM image-Parameter.
  if (opts.imageUrls.length > 0) url.searchParams.set("image", opts.imageUrls.join("|"));
  return url.toString();
}

/**
 * MP4 herunterladen. Video rendert Minuten — Timeout entsprechend gross.
 * Akzeptiert video/*, mp4 und octet-stream (manche Gateways typisieren um);
 * Text/JSON ist immer ein Fehlerbody und wird als Vorschau gemeldet.
 */
export async function downloadVideo(url: string, apiKey: string): Promise<Buffer> {
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${apiKey}` },
    signal: AbortSignal.timeout(900_000),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    if (res.status === 401) {
      throw new Error("Pollinations API error: 401 Unauthorized — set pollinationsApiKey in plugin config.");
    }
    if (res.status === 402 || res.status === 403) {
      throw new Error(`Pollinations API error: ${res.status} ${res.statusText} ${errText} — paid_only model or exhausted Pollen budget?`);
    }
    throw new Error(`Pollinations video error: ${res.status} ${res.statusText} ${errText}`);
  }
  const contentType = (res.headers.get("content-type") || "").toLowerCase();
  const buffer = Buffer.from(await res.arrayBuffer());
  const looksVideo =
    contentType.startsWith("video/") ||
    contentType.includes("mp4") ||
    contentType.includes("octet-stream");
  if (!looksVideo) {
    const preview = buffer.toString("utf-8").slice(0, 200);
    throw new Error(`Pollinations returned no video (content-type: ${contentType || "unknown"}): ${preview}`);
  }
  return buffer;
}
