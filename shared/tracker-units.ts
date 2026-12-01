// shared/tracker-units.ts
import { describeCount } from "./field-label";
// =============================================================================
// THE single source of truth for "what unit does this tracker/field display in?"
// =============================================================================
//
// WHY THIS FILE EXISTS
// Units used to be guessed independently in ≥5 places — inferUnit + UNIT_BY_FIELD
// (client trackers page), guessUnit (tracker-presentation), a DIFFERENT guessUnit
// (ai-engine), an inline `f.type === "duration" ? "min"` (profile detail), etc.
// Each used slightly different rules ("lb" vs "lbs", "cal" vs "kcal", water→oz in
// one and nothing in another), so the SAME tracker could show one unit in the
// history tab, another on its card, and another on the dashboard. That is the
// root cause of "the unit isn't the same every time" — not any single tracker.
//
// THE RULE
// Every view — history, tracker card, chart, overview, dashboard, profile
// detail, AI-generated chart — MUST get its unit from resolveTrackerUnit() and
// from NOWHERE else. There is exactly one precedence ladder and one lookup
// table. A contract test (tests/smoke/contracts/no-inline-unit-guessing.test.ts)
// fails the build if any other file reintroduces unit guessing, so units can
// never silently diverge again across views or over time.
//
// Pure + unit-tested.
// =============================================================================

export interface UnitTrackerLike {
  name?: string | null;
  category?: string | null;
  unit?: string | null;
  fields?: Array<{ name: string; type?: string; unit?: string | null; isPrimary?: boolean }>;
}

const norm = (s: unknown) => String(s ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");

// Supplement/medication name detector — the ONLY copy in the codebase.
const SUPPLEMENT_NAME =
  /(fishoil|omega|multivitamin|vitamin|creatine|magnesium|zinc|melatonin|probiotic|biotin|collagen|glucosamine|turmeric|ashwagandha|supplement|softgel|capsule|lozenge|gummy)/;

/**
 * Is this a medication/supplement (adherence) tracker? Adherence trackers track
 * "did I take it?", not a physical quantity, so they must NEVER carry a guessed
 * unit. This is the single definition; tracker-presentation imports it.
 */
export function isAdherenceTracker(t: UnitTrackerLike): boolean {
  const cat = norm(t.category);
  if (["medication", "prescription", "supplement"].includes(cat)) return true;
  const fns = (t.fields || []).map((f) => norm(f.name));
  const doseShaped =
    (fns.includes("dosage") || fns.includes("dose")) &&
    (fns.includes("taken") || fns.includes("adherence") || fns.includes("drug") || fns.includes("drugname"));
  if (doseShaped) return true;
  return SUPPLEMENT_NAME.test(norm(t.name));
}

// Canonical FIELD-NAME → unit. ONE table, with ONE chosen spelling per unit
// ("lbs" not "lb", "kcal" not "cal") so a field can never show two spellings in
// two views. Order matters: specific before generic.
const FIELD_UNIT: Array<[RegExp, string]> = [
  [/(systolic|diastolic|mmhg)/, "mmHg"],
  [/(heartrate|^hr$|bpm|pulse|restingheartrate)/, "bpm"],
  [/(glucose|bloodsugar|bloodglucose|a1c)/, "mg/dL"],
  [/(spo2|oxygen|saturation)/, "%"],
  // Milligram nutrients first: they are stored in mg (NUTRIENT_UNITS,
  // shared/nutrition-enrichment). "480 g" of sodium was shown for 480 mg.
  [/(sodium|cholesterol|caffeine)/, "mg"],
  [/(carb|protein|^fat$|sugar|fiber)/, "g"],
  [/(calorie|kcal|^cal$|caloriesburned)/, "kcal"],
  [/(mile|distance)/, "mi"],
  [/(^km$|kilometer)/, "km"],
  [/(step)/, "steps"],
  [/(ounce|^oz$|water|hydrat|fluid)/, "oz"],
  [/(^cup$|^cups$)/, "cups"],
  [/(^ml$|millilit)/, "ml"],
  [/(weight|bodyweight|^lbs?$|^pounds?$)/, "lbs"],
  [/(^kg$|kilogram)/, "kg"],
  [/(^reps?$)/, "reps"],
  [/(^sets?$)/, "sets"],
  [/(^laps?$)/, "laps"],
  [/(pace)/, "min/mi"],
  [/(minute|duration|^mins?$|^time$)/, "min"],
  [/(hour|sleep|^hrs?$)/, "hr"],
  [/(page)/, "pages"],
  [/(percent|^pct$|bodyfat)/, "%"],
  [/(temperature|^temp$)/, "°F"],
];

function unitByFieldName(field: string): string {
  const f = norm(field);
  if (!f) return "";
  for (const [re, u] of FIELD_UNIT) if (re.test(f)) return u;
  return "";
}

// Last-resort fallback from the tracker NAME, used only when the field name is
// generic ("activity"/"value") and nothing else resolved. Health/fitness/
// lifestyle activities ONLY — strictly NO cross-domain guesses (a bare "oil"
// must never imply motor-oil quarts on a Fish Oil supplement).
const NAME_UNIT: Array<[RegExp, string]> = [
  [/(guitar|piano|instrument|meditat|yoga|mindful|gam(e|ing)?|practice|\bread\b|reading|book)/, "min"],
  [/(walk|step)/, "steps"],
  [/(hydrat|water|drink)/, "oz"],
  [/(\brun\b|running|jog|bike|biking|cycl)/, "mi"],
  [/(calorie)/, "kcal"],
  [/(sleep)/, "hr"],
  [/(bench ?press|shoulder ?press|leg ?press|chest ?press|overhead ?press|squat|deadlift|bodyweight|body weight|scale weight|^weight$)/, "lbs"],
  [/(tire ?pressure|\bpsi\b)/, "PSI"],
  [/(blood ?pressure)/, "mmHg"],
  [/(fuel|gas mileage|\bmpg\b)/, "mpg"],
  [/(charge|battery)/, "%"],
  [/(odometer|mileage)/, "mi"],
  [/(oil change|motor oil|engine oil)/, "qt"],
];

function unitByTrackerName(name: string): string {
  const n = String(name ?? "").toLowerCase();
  for (const [re, u] of NAME_UNIT) if (re.test(n)) return u;
  return "";
}

function primaryFieldName(t: UnitTrackerLike): string | null {
  const fs = t.fields || [];
  return fs.find((f) => f.isPrimary)?.name ?? fs.find((f) => f.type === "number")?.name ?? fs[0]?.name ?? null;
}

/**
 * Resolve the display unit for a tracker field. Deterministic precedence — the
 * SAME (tracker, field) always returns the SAME string, in every view:
 *
 *   1. the field's own declared unit (a stored fact — always wins)
 *   2. adherence tracker → "" (never a guessed physical unit)
 *   3. the tracker's declared unit (for its primary metric)
 *   4. canonical field-name → unit table
 *   5. tracker-name fallback (primary metric only; no cross-domain guesses)
 *   6. ""  (render the bare number rather than guess wrong)
 *
 * @param fieldName  which field's unit to resolve; omitted → the primary field.
 */
/** A field that counts how many times something happened — its unit is the
 *  occurrence itself, never a measurement guessed from the tracker's name. */
const OCCURRENCE_COUNT_FIELD = /^(count|times|occurrences?|completions?|sessions?|tally)$/;
const MG_NUTRIENT_FIELD = /^(sodium|cholesterol|caffeine)$/;

export function resolveTrackerUnit(t: UnitTrackerLike, fieldName?: string): string {
  const fields = t.fields || [];
  const primary = primaryFieldName(t);
  const targetName = fieldName ?? primary ?? "";
  const field = fields.find((f) => norm(f.name) === norm(targetName));
  const isPrimary = !targetName || !primary || norm(targetName) === norm(primary);

  // 1. Declared field unit — authoritative, except the one known-wrong
  // declaration: the chat path declared sodium / cholesterol / caffeine as "g"
  // while every value written is in mg (corrected 2026-12-01).
  const declared = (field?.unit ?? "").trim();
  if (declared === "g" && MG_NUTRIENT_FIELD.test(norm(targetName))) return "mg";
  if (declared) return declared;

  // 2. Adherence: no physical unit, ever.
  if (isAdherenceTracker(t)) return "";

  // 3. Declared tracker unit applies to the primary metric.
  const trackerUnit = String(t.unit ?? "").trim();
  if (trackerUnit && isPrimary) return trackerUnit;

  // 4. Canonical field-name → unit.
  const byField = unitByFieldName(targetName);
  if (byField) return byField;

  // 5. Primary metric: last-resort name fallback — never for a field that
  // counts occurrences. "Walk the Dog" logged { count: 1 } and read "1 steps":
  // one walk is not one step (owner, 2026-12-01).
  if (isPrimary && !OCCURRENCE_COUNT_FIELD.test(norm(targetName))) {
    const byName = unitByTrackerName(t.name || "");
    if (byName) return byName;
    if (trackerUnit) return trackerUnit;
  }
  return "";
}

// ─── Logged values, spoken with their unit ────────────────────────────────────
//
// "Weight: 181.2 weight", "181.2 weight", "hours 6.5" — the chat recap, the
// action card and Recent Activity all printed the FIELD NAME where the unit
// belongs (QA 2026-09-18 F-41/F-43). One formatter, resolving the unit through
// resolveTrackerUnit like every other view, so a logged value reads "181.2 lbs"
// everywhere and a field name never leaks as if it were a unit.

/** Keys whose string value is the thing itself — "Chicken Sandwich", "blunt". */
const LABEL_KEY = /^(item|meal|food|exercise|activity|activity_?type|type|method|name|title|drug|drug_?name|container_?type)$/i;
/** Reserved / metadata keys that are never a logged value. */
const META_KEY = /^_|^(notes?|timestamp|source)$/i;

function humanKey(key: string): string {
  return String(key)
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim()
    .toLowerCase();
}

function fmtValue(n: number): string {
  if (Math.abs(n) >= 1000 && Number.isInteger(n)) return n.toLocaleString("en-US");
  return Number.isInteger(n) ? String(n) : String(Math.round(n * 100) / 100);
}

/**
 * Each logged value as a short phrase: numbers carry their unit ("181.2 lbs",
 * "6.5 hr", "40 oz"), a number with no known unit keeps a human field name
 * ("1 count"), a labelling string stands alone ("Chicken Sandwich"), and any
 * other string keeps its field name for context ("quality fair").
 *
 * `tracker` may be the full tracker (declared field units win) or just
 * `{ name }` when only the tracker's name is known (the chat recap).
 */
const NUTRITION_SUMMARY_ORDER: Array<[key: string, label: string, unit: string]> = [
  ["calories", "", "kcal"], ["protein", "protein", "g"], ["carbs", "carbs", "g"], ["fat", "fat", "g"],
  ["sugar", "sugar", "g"], ["sodium", "sodium", "mg"], ["caffeine", "caffeine", "mg"], ["fiber", "fiber", "g"],
];
function nutritionSummary(values: Record<string, any> | null | undefined, max: number): string[] | null {
  const v = values || {};
  const cal = typeof v.calories === "number" ? v.calories : (typeof v.calories === "string" && v.calories.trim() !== "" && !isNaN(Number(v.calories)) ? Number(v.calories) : null);
  if (cal == null) return null;
  // The food's name leads, as it always did (F-41), then the energy.
  const out: string[] = [];
  for (const k of ["item", "food", "meal", "name"]) {
    const label = v[k];
    if (typeof label === "string" && label.trim()) { out.push(label.trim()); break; }
  }
  out.push(`${fmtValue(cal)} kcal`);
  const read = (k: string): number | null => { const r = v[k]; const n = typeof r === "number" ? r : (typeof r === "string" && r.trim() !== "" && !isNaN(Number(r)) ? Number(r) : null); return n != null && Number.isFinite(n) ? n : null; };
  // Macros first; zeros are kept only when nothing else says more.
  const rest = NUTRITION_SUMMARY_ORDER.slice(1).map(([k, label, unit]) => ({ k, label, unit, n: read(k) })).filter((x) => x.n != null) as Array<{ k: string; label: string; unit: string; n: number }>;
  const nonZero = rest.filter((x) => x.n > 0);
  const chosen = (nonZero.length > 0 ? nonZero : rest.slice(0, 3)).slice(0, Math.max(0, max - out.length));
  for (const x of chosen) out.push(`${x.label} ${fmtValue(x.n)} ${x.unit}`);
  return out;
}

export function formatLoggedValues(
  values: Record<string, any> | null | undefined,
  tracker: UnitTrackerLike | string | null | undefined,
  opts: { max?: number } = {},
): string[] {
  const t: UnitTrackerLike = typeof tracker === "string" ? { name: tracker } : (tracker || {});
  const max = opts.max ?? 4;
  const out: string[] = [];
  // A nutrition entry reads by nutrient, the ones that are actually there: a
  // Coke Zero is "0 kcal · sodium 40 mg · caffeine 34 mg", not four zeros.
  const nutrition = nutritionSummary(values, max);
  if (nutrition) return nutrition;
  for (const [key, raw] of Object.entries(values || {})) {
    if (out.length >= max) break;
    if (META_KEY.test(key) || raw == null || raw === "" || typeof raw === "object") continue;
    if (typeof raw === "boolean") { if (raw) out.push(humanKey(key)); continue; }
    const n = typeof raw === "number" ? raw : (typeof raw === "string" && raw.trim() !== "" && !isNaN(Number(raw)) ? Number(raw) : null);
    if (n != null && Number.isFinite(n)) {
      const unit = resolveTrackerUnit(t, key);
      // No unit: the noun agrees with the count ("1 completion", "2 completions").
      out.push(unit ? `${fmtValue(n)} ${unit}` : describeCount(n, key));
      continue;
    }
    const s = String(raw).trim();
    out.push(LABEL_KEY.test(key) ? s : `${humanKey(key)} ${s}`);
  }
  return out;
}

// ─── Dimensions: may two units describe the same metric? ─────────────────────
//
// Tracker matching has always compared NAMES. That is right as the primary
// gate — "Height" and "Weight" are different metrics however similar their
// numbers — but it is not sufficient: a value in miles must never be appended
// to a series kept in dollars just because both trackers happen to be called
// "Value". A dimension is the second gate, and only ever a VETO layered on top
// of name identity; it never matches two trackers that names kept apart.
//
// This table lives here because this is the one file allowed to know about
// units (see the contract test named at the top).

export type UnitDimension =
  | "mass" | "length" | "distance" | "temperature" | "pressure" | "rate"
  | "percent" | "money" | "volume" | "time" | "energy" | "concentration" | "count";

/** Longest-first, so "mg/dl" is read as a concentration before "mg" is read as a mass. */
const DIMENSION_TABLE: ReadonlyArray<readonly [RegExp, UnitDimension]> = [
  [/^(mg\/dl|mmol\/l|miu\/l|mcg\/dl|ng\/ml|g\/dl|meq\/l|iu\/l|mg\/l)$/, "concentration"],
  [/^(breaths?\/min|bpm|rpm|steps?\/min|\/min)$/, "rate"],
  [/^(mmhg|psi|bar|kpa)$/, "pressure"],
  [/^(kg|kgs|kilogram|kilograms|lb|lbs|pound|pounds|g|grams|oz|ounce|ounces|mg|mcg)$/, "mass"],
  [/^(cm|centimeter|centimeters|in|inch|inches|ft|feet|foot|m|meter|meters|mm)$/, "length"],
  [/^(mi|mile|miles|km|kilometer|kilometers|yd|yard|yards)$/, "distance"],
  [/^(f|c|°f|°c|fahrenheit|celsius)$/, "temperature"],
  [/^(%|percent|percentage|pct)$/, "percent"],
  [/^(\$|usd|eur|gbp|cad|aud|dollars?)$/, "money"],
  [/^(ml|l|liter|liters|fl oz|floz|gal|gallon|gallons|cup|cups|qt|quart)$/, "volume"],
  [/^(min|mins|minute|minutes|hr|hrs|hour|hours|sec|secs|second|seconds|days?)$/, "time"],
  [/^(cal|kcal|calorie|calories|kj)$/, "energy"],
  [/^(count|reps?|steps?|times?|x)$/, "count"],
];

/**
 * What KIND of quantity this unit measures, or null when the unit is absent or
 * one we have no dimension for. Never throws — an unknown unit is a reason to
 * stay permissive, not to block a legitimate append.
 */
export function unitDimension(unit: string | null | undefined): UnitDimension | null {
  const u = String(unit ?? "").trim().toLowerCase().replace(/\s+/g, " ");
  if (!u) return null;
  for (const [re, dim] of DIMENSION_TABLE) {
    if (re.test(u)) return dim;
  }
  return null;
}

/**
 * May a value recorded in unit `a` join a series kept in unit `b`?
 *
 * Permissive by default: when either side declares no unit, or carries one this
 * table does not know, the answer is yes — blocking an append because nobody
 * wrote down a unit would lose real data. Two KNOWN units must agree on
 * dimension: lbs ≡ kg (conversion happens at write time in
 * server/tracker-normalize), in ≢ lbs, mi ≢ $.
 */
export function unitsCompatible(
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  const da = unitDimension(a);
  const db = unitDimension(b);
  if (da === null || db === null) return true;
  return da === db;
}

/**
 * Canonical DISPLAY spelling for a unit that is already known.
 *
 * This is unit→unit, the same category as `canonUnit` in
 * server/tracker-normalize: it never guesses a unit from a field name, it only
 * settles on one spelling for the one a tracker already declared, so "lbs" and
 * "pounds" read as "lb" everywhere instead of per-surface. An unrecognized unit
 * passes through untouched — a unit we don't know is still the user's unit.
 */
export function displayUnit(unit: string | null | undefined): string {
  const u = norm(unit);
  if (!u) return "";
  const CANON: Record<string, string> = {
    lb: "lb", lbs: "lb", pound: "lb", pounds: "lb",
    kg: "kg", kgs: "kg", kilogram: "kg", kilograms: "kg",
    oz: "oz", ounce: "oz", ounces: "oz", floz: "oz",
    min: "min", mins: "min", minute: "min", minutes: "min",
    hr: "hr", hrs: "hr", hour: "hr", hours: "hr",
    mi: "mi", mile: "mi", miles: "mi",
    km: "km", kilometer: "km", kilometers: "km",
  };
  return CANON[u] || String(unit);
}
