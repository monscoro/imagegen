/**
 * Bild-Kosten aus dem Pollinations-Live-Katalog (/image/models).
 *
 * Gegenstueck zu videoCost.ts: die Tariflogik ist die einzige Stelle, an der
 * das LLM ein Geldversprechen fuer generate_image/image_edit bekommt
 * ("~0.06 pollen"), und sie muss dafuer testbar sein (scripts/check-image-costs.js).
 *
 * Warum nicht nur die flache Basisrate: der Katalog traegt bei einigen Modellen
 * eine Qualitaets-/Groessenstaffel (grok-imagine-image-2.0: Low·1K 0.04,
 * Low·2K 0.06, Medium·2K 0.08) und eine Input-Image-Rate (promptImageTokens).
 * Eine flache "~0.06"-Angabe war fuer die empfohlene Einstellung
 * (quality: medium) rund 30% daneben — und genau dort rechnet das LLM.
 *
 * Datenquelle ist ausschliesslich der Katalogeintrag. Nicht-numerische Tarife
 * (token-basierte Modelle wie gpt-image-2) bleiben als Naeherung der
 * Basisrate stehen und bekommen keinen Input-Image-Zuschlag aufgeschlagen:
 * dessen Multiplikatorsemantik gilt dort pro Token, nicht pro Bild.
 */

import type { PollinationsEditModelCapabilities } from "./pollinations";
import { parsePollenRate } from "./videoCost";

export interface ImageCostOptions {
  /**
   * quality-Parameter des Aufrufs (low|medium|high|hd). Ohne Angabe gilt der
   * Server-Default medium (so dokumentiert) — fuer die Schaetzung wird er
   * gleich mitgerechnet, sonst stnde der flache Basistarif im Result.
   */
  quality?: string;
  /** Anzahl mitgeschickter Referenzbilder (image_edit/compose_images). */
  referenceImages?: number;
}

interface RatePoint {
  label: string;
  /** quality-Wort aus dem Varianten-Label ("Low · 1K" -> "low"), sonst null. */
  quality: string | null;
  rate: number;
}

/** Historisches Bild-Tarifformat (identisch zu costCache): "~0.0600 pollen". */
export function formatImageRate(rate: number): string {
  if (rate === 0) return "free";
  if (rate < 0.001) return `~${rate.toExponential(1)} pollen`;
  return `~${rate.toFixed(4)} pollen`;
}

/** "0.0400–0.0600 pollen" statt "~0.0400 pollen–~0.0600 pollen". */
function formatRange(min: number, max: number): string {
  const strip = (r: number) => formatImageRate(r).replace(/^~/, "").replace(/ pollen$/, "");
  return `~${strip(min)}–${strip(max)} pollen`;
}

/**
 * Alle Tarifpunkte: pricing_variants zuerst (sie sind die konkreten
 * Einstellungen), die Basisrate als Fallback ohne Label. Die Varianten-Labels
 * tragen das quality-Wort ("Medium · 2K") — der Groessen-Anteil fliesst bewusst
 * nicht ein: 1K/2K haengt an width/height, und fuer die Auswahl genuegt die
 * Qualitaet (bei low nennt die Range beide Groessen).
 */
function ratePoints(cap: PollinationsEditModelCapabilities): RatePoint[] {
  const points: RatePoint[] = [];
  for (const v of cap.pricing_variants ?? []) {
    const rate = parsePollenRate(v.pricing?.completionImageTokens);
    const label = (v.label ?? v.name ?? "").trim();
    if (rate === undefined || !label) continue;
    const quality = label.match(/\b(low|medium|high|hd)\b/i)?.[1]?.toLowerCase() ?? null;
    points.push({ label, quality, rate });
  }
  return points;
}

/**
 * Preiszeile fuer list_models: Staffel bei Varianten (wie auf der Video-
 * Seite), sonst die flache Basisrate im historischen Format.
 */
export function formatImagePricing(cap: PollinationsEditModelCapabilities): string | undefined {
  const variants = ratePoints(cap);
  if (variants.length === 0) {
    const base = parsePollenRate(cap.pricing?.completionImageTokens);
    return base === undefined ? undefined : formatImageRate(base);
  }
  const rates = variants.map((p) => p.rate);
  const detail = variants
    .map((p) => `${p.label} ${formatImageRate(p.rate).replace(/^~/, "").replace(/ pollen$/, "")}`)
    .join(", ");
  return `${formatRange(Math.min(...rates), Math.max(...rates))} (${detail})`;
}

/**
 * Kostenschaetzung fuer EINEN Pollinations-Bildaufruf: Tarif der gewaehlten
 * Qualitaet, sonst die Staffel, sonst die Basisrate. Zusatzlich der
 * Input-Image-Zuschlag (promptImageTokens) fuer Referenzbilder — als eigener
 * Summand, damit sichtbar bleibt, woher die Zahl kommt.
 *
 * Gibt undefined zurueck, wenn der Katalogeintrag keinen numerischen Tarif
 * traegt — der Aufrufer faellt dann auf die kuratierte Tabelle zurueck.
 */
export function estimateImageCostFor(
  cap: PollinationsEditModelCapabilities | undefined,
  opts: ImageCostOptions = {}
): string | undefined {
  if (!cap) return undefined;
  const variants = ratePoints(cap);
  const base = parsePollenRate(cap.pricing?.completionImageTokens);
  const wanted = (opts.quality ?? "medium").trim().toLowerCase();

  let head: string | undefined;
  if (variants.length > 0) {
    const matches = variants.filter((p) => p.quality === wanted);
    if (matches.length === 1) {
      head = `${formatImageRate(matches[0].rate)} (${matches[0].label})`;
    } else if (matches.length > 1) {
      const rates = matches.map((p) => p.rate);
      head = `${formatRange(Math.min(...rates), Math.max(...rates))} (${matches
        .map((p) => p.label)
        .join(", ")})`;
    } else {
      // Gewuenschte Qualitaet hat keine eigene Variante: nicht raten, die
      // ganze Staffel nennen.
      const rates = variants.map((p) => p.rate);
      head = `${formatRange(Math.min(...rates), Math.max(...rates))} (${variants
        .map((p) => p.label)
        .join(", ")})`;
    }
  } else if (base !== undefined) {
    head = formatImageRate(base);
  }
  if (head === undefined) return undefined;

  // Input-Image-Zuschlag: nur bei Flat-Rate-Modellen und mitgeschickten
  // Referenzen. Ob der Katalog-Anteil pro Referenzbild oder pauschal pro
  // Request verrechnet wird, ist aus den /image/models-Feldern nicht
  // ableitbar (das Upstream-Billing rechnet rate × usage; wie usage pro
  // Referenzbild zaehlt, sagt der Katalog nicht). Deshalb als OBERE GRENZE
  // ausgewiesen, nicht als feste Summe — sonst stnde eine geratene Zahl als
  // Geldversprechen im Result. Bei token-basierten Modellen gilt der Faktor
  // pro Token, nicht pro Bild: dort bleibt es bei der Basis-Naeherung.
  const refs = opts.referenceImages ?? 0;
  const promptRate = parsePollenRate(cap.pricing?.promptImageTokens);
  if (refs > 0 && cap.flat_rate === true && promptRate !== undefined && promptRate > 0) {
    return `${head} + up to ${refs} × ${formatImageRate(promptRate)} for input images`;
  }
  return head;
}
