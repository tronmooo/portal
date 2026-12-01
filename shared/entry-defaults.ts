// A logged entry fills in the details the person did not type, from their own
// last entry on that tracker.
//
// Owner, 2026-12-01 ("Walk the Dog"): the first walk was logged with Count 1,
// Distance 0.5, Activity Type walk and Calories Burned 43; the next one, a
// "+10 min" quick-log chip, was stored as "10 min" and nothing else. "When I
// press quick log, it should automatically add the other stuff, even though I
// didn't type it in."
//
// ONE rule, applied where every entry is written (logEntry in both storages),
// so the quick-log chips, the Add Entry form, the AI chat and MCP logging all
// store the same entry for the same input:
//   - a DESCRIPTOR the last entry had (a short word or phrase: "walk",
//     "left arm", a yes/no) is carried over;
//   - a COUNT of occurrences ("count", "times", "sessions") is carried over;
//   - a figure that grows with the tracker's primary amount (calories, distance,
//     steps) is SCALED from the latest entry that has both, by the primary's
//     ratio: 0.5 mi and 43 cal in 10 min → 1 mi and 86 cal in 20 min.
// Nothing the caller sent is ever replaced, and nothing is invented: a key no
// earlier entry had stays empty, a reading (weight, heart rate, a rating) is
// never copied, and free text (notes, descriptions, a food's name) never is.
// The entry records what was filled (`computed.defaults`), so a later edit of
// the primary rescales a scaled figure the person left alone
// (`rescaleDefaultsOnEdit`) — the same contract as Rule 11b.

import { classifyTrackerPresentation } from "./tracker-presentation";
import { isNutritionTrackerLike } from "./nutrition-enrichment";

export interface EntryDefaultsTracker {
  name?: string | null;
  category?: string | null;
  unit?: string | null;
  fields?: Array<{ name: string; type?: string; unit?: string | null; isPrimary?: boolean }> | null;
}

export interface EntryDefaultsHistoryEntry {
  id?: string;
  values?: Record<string, any> | null;
  timestamp?: string | null;
  profileId?: string | null;
}

export interface EntryDefaultsProvenance {
  /** Keys copied from the last entry (descriptors and counts). */
  carried: string[];
  /** Keys scaled from an earlier entry by the primary amount. */
  scaled: string[];
  /** The primary field the scaled keys were scaled by. */
  basis: string | null;
}

export interface EntryDefaultsResult {
  values: Record<string, any>;
  defaults: EntryDefaultsProvenance | null;
}

/** Never carried or scaled: free text, the engine's own keys, a food's name. */
const NEVER = /note|comment|descr|detail|memo|journal|enrich|summary|item|food|meal|title|^name$|photo|image|url|link|source|^id$|_id$|Id$/i;
/** A figure that grows with the primary amount (a longer walk burns more). */
const PROPORTIONAL = /calor|kcal|burn|distance|mile|^mi$|^km$|kilomet|steps?$|^meters?$/i;
/** A count of occurrences (one walk is one walk however long it lasted). */
const COUNT = /^(count|times|sessions?|occurrences?|walks?|outings?)$/i;
/** Descriptors are short: a word or a phrase, never a sentence. */
const MAX_DESCRIPTOR_WORDS = 4;
const MAX_DESCRIPTOR_CHARS = 40;
/** How many recent entries name the figures worth filling. */
const RECENT = 5;

const blank = (v: unknown) => v === undefined || v === null || (typeof v === "string" && v.trim() === "");
const num = (v: unknown): number => (typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN);

function isDescriptor(v: unknown): boolean {
  if (typeof v === "boolean") return true;
  if (typeof v !== "string") return false;
  const s = v.trim();
  if (!s || s.length > MAX_DESCRIPTOR_CHARS) return false;
  if (Number.isFinite(Number(s))) return false; // a number stored as text is a reading
  return s.split(/\s+/).length <= MAX_DESCRIPTOR_WORDS;
}

function roundLike(key: string, value: number, sample: number): number {
  if (/steps?$|calor|kcal|burn/i.test(key)) return Math.round(value);
  // Keep the precision the person used, at least two decimals for distances.
  const decimals = Math.max(2, (String(sample).split(".")[1] || "").length);
  const f = 10 ** Math.min(decimals, 3);
  return Math.round(value * f) / f;
}

/** The trackers this applies to: what the quick-log chips serve. */
export function entryDefaultsApply(tracker: EntryDefaultsTracker): { primary: string; additive: boolean } | null {
  if (!tracker || isNutritionTrackerLike(tracker as any)) return null;
  const pres = classifyTrackerPresentation(tracker as any);
  if (!pres.primaryField) return null;
  if (pres.metricKind !== "additive" && pres.metricKind !== "categorical") return null;
  return { primary: pres.primaryField, additive: pres.metricKind === "additive" };
}

/**
 * The values to store for a new entry: what was sent, plus the details the
 * person's last entry on this tracker had and this one left blank.
 */
export function fillEntryDefaults(input: {
  tracker: EntryDefaultsTracker;
  values: Record<string, any>;
  history: EntryDefaultsHistoryEntry[];
  /** The entry's owner: only that person's entries are read. */
  ownerId?: string | null;
}): EntryDefaultsResult {
  const values = { ...(input.values || {}) };
  const applies = entryDefaultsApply(input.tracker);
  if (!applies) return { values, defaults: null };
  const { primary, additive } = applies;
  const amount = num(values[primary]);
  if (!Number.isFinite(amount) || amount <= 0) return { values, defaults: null };

  const owner = input.ownerId || null;
  const prior = (input.history || [])
    .filter((e) => e && e.values && typeof e.values === "object")
    // A habit's mirrored tick is not a logged outing.
    .filter((e) => !(e.values as any)._habitId)
    .filter((e) => !owner || !e.profileId || e.profileId === owner)
    .sort((a, b) => (Date.parse(String(b.timestamp || "")) || 0) - (Date.parse(String(a.timestamp || "")) || 0));
  if (prior.length === 0) return { values, defaults: null };

  const last = prior[0].values as Record<string, any>;
  const keys = new Set<string>();
  for (const f of input.tracker.fields || []) if (f?.name) keys.add(f.name);
  // A figure the person logged on any of their last few entries.
  for (const e of prior.slice(0, RECENT)) for (const k of Object.keys(e.values!)) keys.add(k);

  const carried: string[] = [];
  const scaled: string[] = [];
  for (const key of keys) {
    if (key === primary || key.startsWith("_") || NEVER.test(key)) continue;
    if (!blank(values[key])) continue;
    if (additive && PROPORTIONAL.test(key)) {
      // The latest entry that has both this figure and the primary amount.
      const basis = prior.find((e) => {
        const p = num(e.values![primary]);
        const v = num(e.values![key]);
        return Number.isFinite(p) && p > 0 && Number.isFinite(v) && v > 0;
      });
      if (!basis) continue;
      const p = num(basis.values![primary]);
      const v = num(basis.values![key]);
      values[key] = roundLike(key, (v * amount) / p, v);
      scaled.push(key);
      continue;
    }
    const lv = last[key];
    if (blank(lv)) continue;
    if (COUNT.test(key)) {
      const n = num(lv);
      if (Number.isInteger(n) && n > 0) { values[key] = n; carried.push(key); }
      continue;
    }
    if (isDescriptor(lv)) { values[key] = typeof lv === "string" ? lv.trim() : lv; carried.push(key); }
  }
  if (carried.length === 0 && scaled.length === 0) return { values, defaults: null };
  return { values, defaults: { carried, scaled, basis: scaled.length ? primary : null } };
}

/**
 * An edit of an entry whose figures were filled by `fillEntryDefaults`: a
 * scaled figure the edit left alone follows a changed primary amount; one the
 * person changed (or removed) is theirs from then on. Returns the merged
 * values and the provenance to keep, or null when nothing applies.
 */
export function rescaleDefaultsOnEdit(input: {
  storedValues: Record<string, any>;
  mergedValues: Record<string, any>;
  patchValues?: Record<string, any> | null;
  valuesToDelete?: string[] | null;
  defaults?: EntryDefaultsProvenance | null;
}): { values: Record<string, any>; defaults: EntryDefaultsProvenance } | null {
  const d = input.defaults;
  if (!d || typeof d !== "object") return null;
  const patch = input.patchValues || {};
  const removed = new Set(input.valuesToDelete || []);
  const touched = (k: string) => removed.has(k) || (Object.prototype.hasOwnProperty.call(patch, k) && String(patch[k]) !== String(input.storedValues[k]));
  const values = { ...input.mergedValues };
  const keep: EntryDefaultsProvenance = {
    carried: (d.carried || []).filter((k) => !touched(k)),
    scaled: (d.scaled || []).filter((k) => !touched(k)),
    basis: d.basis ?? null,
  };
  const basis = d.basis;
  if (basis && keep.scaled.length && touched(basis)) {
    const before = num(input.storedValues[basis]);
    const after = num(values[basis]);
    if (Number.isFinite(before) && before > 0 && Number.isFinite(after) && after > 0) {
      for (const k of keep.scaled) {
        const v = num(input.storedValues[k]);
        if (Number.isFinite(v)) values[k] = roundLike(k, (v * after) / before, v);
      }
    } else {
      // The amount was cleared: a figure scaled from it no longer stands.
      for (const k of keep.scaled) delete values[k];
      keep.scaled = [];
    }
  }
  if (!keep.scaled.length) keep.basis = null;
  return { values, defaults: keep };
}
