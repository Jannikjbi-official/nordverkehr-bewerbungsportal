/**
 * Bewertungsbogen: Jedes Teammitglied vergibt pro Kriterium 1–5 Punkte
 * (einzelne Kriterien dürfen offen bleiben). Angezeigt wird der Durchschnitt
 * pro Kriterium und insgesamt – als Orientierung, die Entscheidung bleibt beim Team.
 */
export const RATING_CRITERIA = [
  { key: "kommunikation", label: "Kommunikation & Auftreten", hint: "Klar, freundlich, verständlich?" },
  { key: "erfahrung", label: "Erfahrung & Wissen", hint: "Kennt sich aus, passende Vorerfahrung?" },
  { key: "szenarien", label: "Umgang mit Szenarien", hint: "Ruhig, fair, regelkonform gelöst?" },
  { key: "motivation", label: "Motivation", hint: "Will wirklich mitmachen, nicht nur den Rang?" },
  { key: "zeit", label: "Verfügbarkeit", hint: "Hat realistisch genug Zeit?" },
  { key: "teamfit", label: "Passt ins Team", hint: "Ton, Haltung, Zusammenarbeit" },
] as const;

export type CriterionKey = (typeof RATING_CRITERIA)[number]["key"];
export type Scores = Partial<Record<string, number>>;

/** Ein Kriterium des Bewertungsbogens (Standard oder pro Stelle). */
export interface Criterion {
  key: string;
  label: string;
  hint: string;
}

export const STANDARD_CRITERIA: readonly Criterion[] = RATING_CRITERIA;

const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/ä/g, "ae")
    .replace(/ö/g, "oe")
    .replace(/ü/g, "ue")
    .replace(/ß/g, "ss")
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_|_$/g, "")
    .slice(0, 40);

/**
 * Kriterien einer Stelle: eigene Zeilen „Kriterium | Hinweis“ oder der Standard.
 * Der Schlüssel hängt am Text (`p_<slug>`) – umbenennen beginnt das Kriterium neu.
 */
export function criteriaFor(position: { ratingCriteria?: string[] | null } | null | undefined): readonly Criterion[] {
  const lines = position?.ratingCriteria ?? [];
  const out: Criterion[] = [];
  const seen = new Set<string>();
  for (const line of lines) {
    const [label, ...hint] = line.split("|");
    const l = label.trim().slice(0, 80);
    const key = `p_${slug(l)}`;
    if (!l || key === "p_" || seen.has(key)) continue;
    seen.add(key);
    out.push({ key, label: l, hint: hint.join("|").trim().slice(0, 120) });
    if (out.length >= 10) break;
  }
  return out.length ? out : STANDARD_CRITERIA;
}

/**
 * Für Schnitt und Phase-2-Hürde: eigene Kriterien plus Standard-Kriterien, damit
 * Bewertungen von vor einem Wechsel auf einen eigenen Bogen weiter zählen.
 */
export function withLegacy(criteria: readonly Criterion[]): readonly Criterion[] {
  if (criteria === STANDARD_CRITERIA) return criteria;
  const keys = new Set(criteria.map((c) => c.key));
  return [...criteria, ...STANDARD_CRITERIA.filter((c) => !keys.has(c.key))];
}

/** Nur bekannte Kriterien mit ganzen Punkten 1–5 übernehmen. */
export function cleanScores(input: unknown, criteria: readonly Criterion[] = STANDARD_CRITERIA): Scores {
  const keys = new Set(criteria.map((c) => c.key));
  const out: Scores = {};
  if (!input || typeof input !== "object") return out;
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    if (keys.has(k) && typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 5) out[k] = v;
  }
  return out;
}

export interface CriterionStats {
  avg: number | null;
  count: number;
  /** Abstand zwischen höchster und niedrigster Wertung (ab 2 Prüfern, sonst null) */
  spread: number | null;
  /** Standardabweichung (ab 2 Prüfern, sonst null) */
  sd: number | null;
}

export interface RatingSummary {
  /** Anzahl Teammitglieder mit mindestens einem Punkt */
  raters: number;
  perCriterion: Record<string, CriterionStats>;
  /** Durchschnitt über alle vergebenen Punkte */
  overall: number | null;
  /** Abweichung zwischen den Prüfern: Abstand und Standardabweichung ihrer Durchschnitte (ab 2 Prüfern) */
  overallSpread: number | null;
  overallSd: number | null;
}

const round1 = (n: number) => Math.round(n * 10) / 10;

/** Standardabweichung (Grundgesamtheit) – null unter 2 Werten. */
export function stdDev(values: number[]): number | null {
  if (values.length < 2) return null;
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  return round1(Math.sqrt(values.reduce((a, v) => a + (v - mean) ** 2, 0) / values.length));
}

const spreadOf = (values: number[]) => (values.length < 2 ? null : round1(Math.max(...values) - Math.min(...values)));

export function summarizeRatings(ratings: { scores: unknown }[], criteria: readonly Criterion[] = STANDARD_CRITERIA): RatingSummary {
  const values: Record<string, number[]> = Object.fromEntries(criteria.map((c) => [c.key, []]));
  const raterAvgs: number[] = [];
  let total = 0;
  let n = 0;
  for (const r of ratings) {
    const sc = cleanScores(r.scores, criteria);
    const entries = Object.entries(sc);
    if (!entries.length) continue;
    let sum = 0;
    for (const [k, v] of entries) {
      values[k].push(v!);
      sum += v!;
      total += v!;
      n++;
    }
    raterAvgs.push(sum / entries.length);
  }
  const perCriterion: RatingSummary["perCriterion"] = {};
  for (const c of criteria) {
    const v = values[c.key];
    perCriterion[c.key] = { avg: v.length ? round1(v.reduce((a, b) => a + b, 0) / v.length) : null, count: v.length, spread: spreadOf(v), sd: stdDev(v) };
  }
  return { raters: raterAvgs.length, perCriterion, overall: n ? round1(total / n) : null, overallSpread: spreadOf(raterAvgs), overallSd: stdDev(raterAvgs) };
}

/** Kriterien, bei denen die Prüfer mindestens `threshold` Punkte auseinanderliegen. */
export function disagreements(summary: RatingSummary, threshold: number): string[] {
  return Object.entries(summary.perCriterion)
    .filter(([, c]) => c.spread !== null && c.spread >= threshold)
    .map(([k]) => k);
}

export const formatScore = (n: number | null) => (n === null ? "–" : n.toLocaleString("de-DE", { minimumFractionDigits: 1, maximumFractionDigits: 1 }));
