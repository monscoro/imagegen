import { type ModelInfo } from "./types";

/**
 * Bewaehrte, aktuelle und stabile Gegenauswahl zur Live-Liste: genau FUENF
 * Modelle pro Provider (Stand 12/2026, live gegen HF-API und Plugin-Katalog
 * geprueft). Aufnahmekriterien: Repo existiert, >=1 Provider mit status=live,
 * keine down-Health, und eine Rolle, die die Live-Liste nicht sofort sichtbar
 * macht. `curation_note` nennt den Grund — die Auswahl ist begruendet, kein
 * Superlativ.
 *
 * HF: zwei konfigurierte Defaults (Qualität) + zwei ungated Apache-Modelle
 * (künstlerische Freiheit) + ein aktueller providergetragener T2I-Zweig.
 * Modellklassen ohne eigene Rolle (Legacy-SDXL, SD3.5, reine Turbo-/Krea-Varianten)
 * liegen weiterhin in den Live-Listen — die Kuratierung ist bewusst klein.
 */
export const CURATED_MODELS: ModelInfo[] = [
  {
    id: "black-forest-labs/FLUX.1-dev",
    description:
      "FLUX.1 Dev — T2I-Default für Qualität und Prompt-Treue (12B, Guidance Distillation). " +
      "fal-ai + wavespeed live, große LoRA-Basis; Non-Commercial-Lizenz braucht Freischaltung.",
    style: "photorealistic, artistic",
    speed: "medium",
    access: "pro",
    source: "curated",
    parameters: "12B",
    license: "Non-Commercial",
    compatible_loras_count: 42672,
    curation_note:
      "Konfigurierter T2I-Default: ~16k Likes, zwei live-Provider, 42k LoRAs. " +
      "Bewährt und stabil — Qualitätsanker der Liste; Lizenz einmal akzeptieren.",
  },
  {
    id: "black-forest-labs/FLUX.2-dev",
    description:
      "FLUX.2-dev — Edit-Flaggschiff: instruction-based image-to-image, 32B. " +
      "Konfigurierter Default für image_edit; Freischaltung nötig.",
    style: "image-editing, photorealistic",
    speed: "medium",
    access: "pro",
    source: "curated",
    parameters: "32B",
    license: "Non-Commercial",
    curation_note:
      "Konfigurierter Edit-Default: I2I-Mapping per HF-API verifiziert, fal-ai + wavespeed " +
      "live, ~2.6k Likes, 2026-11 aktualisiert. Aktueller Qualitätsanker beim Editieren.",
  },
  {
    id: "Qwen/Qwen-Image-2512",
    description:
      "Qwen-Image-2512 — 20B, starke Textdarstellung und multimodales Verständnis. " +
      "Apache 2.0: kein Gate, kommerziell nutzbar.",
    style: "photorealistic, artistic, text-rendering",
    speed: "medium",
    access: "free",
    source: "curated",
    parameters: "20B",
    license: "Apache 2.0",
    curation_note:
      "Freiheits-Anker: Apache 2.0 ohne Gate, fal-ai + wavespeed live. Aktuellste " +
      "Qwen-Image auf HF mit Live-Providern (kein Qwen-Image-2 dort verfügbar).",
  },
  {
    id: "fal/FLUX.2-dev-Turbo",
    description:
      "FLUX.2-dev-Turbo — aktueller T2I-Zweig der FLUX.2-Familie, von fal-ai betrieben: " +
      "Turbo-Variante für schnelle FLUX.2-Ergebnisse mit zwei Live-Providern.",
    style: "photorealistic, artistic",
    speed: "fast",
    access: "free",
    source: "curated",
    curation_note:
      "Aktueller, aufrufbarer T2I-Zweig (fal-ai + wavespeed live, ~383 Likes, 2026-11 geprüft). " +
      "Ersetzt Z-Image-Turbo als schnelle, providergetragene Alternative ohne Gate — nicht lokal gebunden.",
  },
  {
    id: "Qwen/Qwen-Image-Edit",
    description:
      "Qwen-Image-Edit — präzise Bildbearbeitung, 20B, Apache 2.0. " +
      "Lizenzfreie Alternative zu FLUX.2-dev.",
    style: "image-editing, photorealistic",
    speed: "medium",
    access: "free",
    source: "curated",
    parameters: "20B",
    license: "Apache 2.0",
    curation_note:
      "Edit-Freiheit: einziger ungated Edit-Anker, Apache 2.0, fal-ai + wavespeed live, " +
      "~2.6k Likes, I2I verifiziert. Für Benutzer ohne FLUX-Lizenz.",
  },
];

/**
 * IDs mit verifiziertem image-to-image Mapping (nicht raten — per HF-API geprüft).
 * Quelle für list_models source='image-edit' und Doku. Bei Neuzugängen Mapping prüfen!
 */
export const EDIT_MODEL_IDS: readonly string[] = [
  "black-forest-labs/FLUX.2-dev",
  "Qwen/Qwen-Image-Edit",
];

export function getCuratedEditModels(): ModelInfo[] {
  return CURATED_MODELS.filter((m) => (EDIT_MODEL_IDS as readonly string[]).includes(m.id)).map(
    (m) => ({ ...m, source: "image-edit" as const })
  );
}
