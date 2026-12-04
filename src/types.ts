export type ModelSource =
  | "curated"
  | "provider"
  | "trending"
  | "downloads"
  | "pollinations"
  | "image-edit"
  | "video";

export interface LoRAInfo {
  id: string;
  downloads: number;
  likes: number;
  base_model: string;
  tags: string[];
  /** Kurzzeile fuer das LLM: Likes/Downloads + auffaelligste Tags (kein Card-Text in List-Responses). */
  description?: string;
}

export interface ModelInfo {
  id: string;
  description: string;
  style: string;
  speed: "fast" | "medium" | "slow";
  access: "free" | "pro";
  source: ModelSource;
  cost?: string;
  parameters?: string;
  license?: string;
  compatible_loras?: LoRAInfo[];
  compatible_loras_count?: number;
  /** Kann das Modell ueberhaupt /v1/images/edits? (Pollinations aus /image/models, HF aus dem Curated-Set) */
  image_edit?: boolean;
  /** Empfohlene Referenzanzahl fuer image_edit. HF = immer 1, Pollinations = Katalogwert (nur Hinweis). */
  max_reference_images?: number;
  /** Kurzlabel fuer list_models, damit Multi-Image-Faehigkeit ohne Nachrechnen sichtbar ist. */
  multi_image?: string;
  /**
   * HF-Provider mit Status live, aus dem Katalog-Cache. Nur gesetzt, wenn das
   * Modell im Katalog steht — die API-Abfrage fuer die Liste deckt nicht alle
   * Modelle ab, dann bleibt das Feld weg statt auf leere Liste zu zeigen.
   */
  hf_providers?: string[];
  /** Von Hugging Face gemessene Anfrage-Latenz des schnellsten live-Providers in ms. */
  hf_latency_ms?: number;
  /**
   * Welches Backend die Zeile bedient. Nur bei source='video' gesetzt: die
   * Video-Liste mischt Pollinations- und HF-Modelle, und ohne dieses Feld
   * kann das LLM ein HF-Modell mit dem Default-Backend 'pollinations'
   * aufrufen — der Call laeuft dann ins Leere.
   */
  backend?: "pollinations" | "hf";
  /**
   * Video-Task des Modells. generate_video ist image-to-video (Startframe
   * Pflicht) — ein text-to-video-Modell taugt dort nicht.
   */
  video_task?: "text-to-video" | "image-to-video";
  /**
   * Nur bei den bewusst kuratierten Zeilen: WARUM das Modell in der
   * Stabil-Auswahl steht (Rolle, Provider-/Nutzungsnachweis, Lizenz, Zweck).
   * Die Live-Listen fuellen das Feld nicht — dort gelten die aktuellen
   * Katalogdaten statt einer handbegruendeten Auswahl.
   */
  curation_note?: string;
}

export interface ModelListResult {
  source: ModelSource;
  models: ModelInfo[];
  current_default_model: string;
  note?: string;
}

/**
 * Ergebnis einer Video-Modellliste (HF-Haelfte von list_models source='video').
 *
 * `incompleteTags` nennt die Task-Seiten, die beim Abruf ausfielen. Ohne diese
 * Info sieht eine halbe Liste vollstaendig aus — das LLM wuerde schliessen,
 * es gebe kein image-to-video-Modell auf HF.
 */
export interface VideoModelList {
  rows: ModelInfo[];
  incompleteTags: string[];
}

export interface LoRAListResult {
  query: string;
  base_model_filter?: string;
  results: LoRAInfo[];
  count: number;
  usage: string;
  note?: string;
}

export type DirectiveSource = "curated" | "user";

/** Wirkungsbereich: "image" = Standbilder (Default), "video" = nur Motion/Choreo, "both" = beides. */
export type InclinationScope = "image" | "video" | "both";

/**
 * Einzige Quelle fuer die Scope-Werte. Die Gueltigkeitspruefung steht hier
 * bewusst neben dem Typ: der Typ lebt nur im Compiler, die Stores validieren
 * aber fremdes JSON (directives.json / library.json), wo jeder String stehen
 * kann. Beides muss zusammenpassen, also an einem Ort.
 */
export const INCLINATION_SCOPES: readonly InclinationScope[] = ["image", "video", "both"];

/** Liest einen fremden Scope-Wert; None-Str und Unbekanntes werden verworfen. */
export function sanitizeInclinationScope(raw: unknown): InclinationScope | undefined {
  if (typeof raw !== "string") return undefined;
  const v = raw.trim().toLowerCase();
  return (INCLINATION_SCOPES as readonly string[]).includes(v) ? (v as InclinationScope) : undefined;
}

export interface ImageDirective {
  id: string;
  description: string;
  prompt: string;
  source: DirectiveSource;
  readonly: boolean;
  scope?: InclinationScope;
}
