/**
 * Video-Kosten aus dem Live-Katalog (/video/models).
 *
 * Eigene Datei statt Inline-Helper in toolsProvider.ts: die Tariflogik ist
 * die einzige Stelle, an der das LLM ein konkretes Geldversprechen bekommt
 * ("~0.02 pollen"), und sie muss dafür testbar sein. Der Guard-Test prüft
 * nur Quelltext — der funktionale Test (scripts/check-video-costs.js) rechnet
 * hier gegen Fixtures aus dem echten Katalog nach.
 *
 * Datenquelle ist ausschliesslich der Katalogeintrag: `pricing` (Basisrate)
 * plus `pricing_variants` (Tarif je Auflösung). Modelle ohne numerischen
 * Tarif werden ehrlich als "provider-billed" gemeldet, nie als gratis.
 */

import type { PollinationsVideoModelCapabilities } from "./pollinations";

/**
 * Pollinations liefert `pricing.completionVideoSeconds` je nach Endpunkt als
 * Zahl ODER als String ("0.01"). Ohne Ueberleitung wuerde der String-Vorrat
 * stillschweigend als "kein Preis" behandelt — die Zeile stellte sich gratis
 * dar, der Call kostet trotzdem. Deshalb: erst parse, dann entscheiden.
 */
export function parsePollenRate(raw: unknown): number | undefined {
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : undefined;
  if (typeof raw !== "string") return undefined;
  // Leerer/whitespace-String ist KEIN Preis: Number("") === 0 wuerde hier
  // "gratis" melden (0 pollen/s), obwohl einfach nichts angegeben ist — die
  // Zeile duerfte dann als guenstigste Aufloesung gewaehlt werden.
  const t = raw.trim();
  if (!t) return undefined;
  const n = Number(t);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

/** Kompakter Tarif: 0.021021 → 0.021, 0.0099225 → 0.00992. */
export function formatPollenRate(rate: number): string {
  return String(Number(rate.toPrecision(3)));
}

/**
 * Alle pollen/s-Punkte eines Video-Modells: Basisrate (Label aus
 * pricing_default_label, sonst "default") plus pricing_variants je Auflösung.
 * Dedupliziert nach Label und nach Preis sortiert, damit eine Zeile genügt.
 */
export function videoRatePoints(
  cap: PollinationsVideoModelCapabilities
): { label: string; rate: number }[] {
  const byLabel = new Map<string, { label: string; rate: number }>();
  const add = (rawLabel: unknown, rawRate: unknown) => {
    const rate = parsePollenRate(rawRate);
    const label = typeof rawLabel === "string" ? rawLabel.trim() : "";
    if (rate === undefined || !label) return;
    const key = label.toLowerCase();
    if (!byLabel.has(key)) byLabel.set(key, { label, rate });
  };
  const baseRate = parsePollenRate(cap.pricing?.completionVideoSeconds);
  // Ohne pricing_default_label aber mit genau einer Auflösung ist diese Auflösung
  // der Default — dann ist "@720p" konkreter als ein nichtssagendes "default".
  const baseLabel =
    cap.pricing_default_label ||
    (cap.resolutions?.length === 1 ? cap.resolutions[0] : "default");
  add(baseLabel, baseRate);
  for (const variant of cap.pricing_variants ?? []) {
    add(variant.label ?? variant.name, variant.pricing?.completionVideoSeconds);
  }
  return [...byLabel.values()].sort((a, b) => a.rate - b.rate);
}

/** Preiszeile für list_models: exakter Tarif oder die volle Auflösungsstaffel. */
export function formatVideoPricing(cap: PollinationsVideoModelCapabilities): string {
  const points = videoRatePoints(cap);
  if (points.length === 0) {
    const resolutions = (cap.resolutions ?? []).join("/");
    return resolutions
      ? `provider-billed (${resolutions}; no fixed pollen/s)`
      : "provider-billed (no fixed pollen/s)";
  }
  if (points.length === 1) {
    const only = points[0];
    return only.label.toLowerCase() === "default"
      ? `${formatPollenRate(only.rate)} pollen/s`
      : `${formatPollenRate(only.rate)} pollen/s @${only.label}`;
  }
  const detail = points.map((p) => `${p.label} ${formatPollenRate(p.rate)}`).join(", ");
  return `${formatPollenRate(points[0].rate)}–${formatPollenRate(points[points.length - 1].rate)} pollen/s (${detail})`;
}

/**
 * Kostenschätzung für generate_video: nutzt den Tarif der tatsächlich
 * gewählten Auflösung, sonst die Basisrate, sonst ehrlich "provider-billed".
 * Gerechnet wird nur mit erfolgreich gerenderten Clips.
 *
 * Label-Matching: die Tarif-Labels des Katalogs sind nicht immer reine
 * Aufloesungen — wan-2.7 traegt "1080p text-to-video"/"1080p image-to-video",
 * kandinsky "From text"/"From a start image". generate_video schickt immer ein
 * Startframe, der Startframe-Tarif ist also der zutreffende (Reihenfolge:
 * exakte Aufloesung -> Aufloesung+Startframe-Label -> reines Startframe-Label
 * ohne Aufloesungs-Token). Sonst faellt die Schaetzung auf die Spanne zurueck
 * statt den falschen (text-to-video-)Tarif zu nennen.
 */
export function estimateVideoCost(
  cap: PollinationsVideoModelCapabilities | undefined,
  opts: { rendered: number; requested: number; duration: number | null; resolution: string | null }
): string {
  const clipLabel =
    `${opts.rendered} clip(s)` +
    (opts.rendered < opts.requested ? ` (von ${opts.requested} angeforderten)` : "");
  const seconds = opts.duration !== null ? `${opts.duration}s` : "the clip length";
  const res = opts.resolution ? ` @${opts.resolution}` : "";
  const lookup = cap ? videoRatePoints(cap) : [];
  const wanted = opts.resolution?.toLowerCase();
  // 1) Label IST die angefragte Aufloesung ("720p").
  const exact = wanted ? lookup.find((p) => p.label.toLowerCase() === wanted) : undefined;
  // 2) Label traegt die Aufloesung UND den Startframe-Modus
  //    ("1080p image-to-video"), 3) nur den Modus ("From a start image" —
  //    ohne Aufloesungs-Token, sonst waere der 720p-Tarif ein Modell mit
  //    1080p-Request der falsche).
  const startFrame = /image-to-video|start image/;
  const hasResToken = /\d+[pk]/;
  const byMode =
    (wanted
      ? lookup.find(
          (p) => p.label.toLowerCase().includes(wanted) && startFrame.test(p.label.toLowerCase())
        )
      : undefined) ??
    lookup.find((p) => !hasResToken.test(p.label) && startFrame.test(p.label.toLowerCase()));
  // Fallback nur, wenn es GENAU einen Tarifpunkt gibt: der ungelabelte
  // Basistarif ("default") einer Mehrpunkt-Liste ist keiner bestimmten
  // Aufloesung zuzuordnen — ihn als Preis der angefragten Aufloesung zu
  // zeigen, waere ein falsches Geldversprechen. Dann lieber die Spanne.
  const fallback = lookup.length === 1 ? lookup[0] : undefined;
  const point = exact ?? byMode ?? fallback;
  if (point && opts.duration !== null) {
    const total = point.rate * opts.duration * opts.rendered;
    const at = point.label.toLowerCase() === "default" ? res : ` @${point.label}`;
    return (
      `${clipLabel} × ${seconds} × ${formatPollenRate(point.rate)} pollen/s${at} ` +
      `= ~${formatPollenRate(total)} pollen`
    );
  }
  if (lookup.length > 1 && opts.duration !== null) {
    const range =
      `${formatPollenRate(lookup[0].rate)}–${formatPollenRate(lookup[lookup.length - 1].rate)} pollen/s`;
    return (
      `${clipLabel} × ${seconds}${res} — rate depends on resolution (${range}); ` +
      "see list_models source='video'"
    );
  }
  return (
    `${clipLabel} × ${seconds}${res} — provider-billed (no fixed pollen/s); ` +
    "see list_models source='video'"
  );
}
