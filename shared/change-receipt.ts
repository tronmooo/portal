// What an update actually stored, judged from the record itself.
//
// Every chat `update_*` tool takes a `changes` object and answers "updated".
// Twice that answer was false for part of the request: a key the storage
// layer does not write is silently ignored, and the reply then confirmed it
// ("through November 29, 2028" for an end date stored nowhere — owner,
// 2026-11-29). This compares the record BEFORE and AFTER the write against
// what was asked, for every tool at once, so a tool cannot report a change the
// record does not show.
//
// A key counts as stored when the record now holds the requested value, or
// when that key's value moved at all (tools normalise: "tomorrow" becomes a
// date). A key is NOT stored when the record holds it unchanged with another
// value, or does not hold it and nothing else on the record moved either. A
// key the record lacks while other parts moved is left alone: the tool may
// have written it under another name, and a guess would be a false alarm.

const IGNORED_ROW_KEYS = new Set(["updatedAt", "updated_at"]);

function isScalar(v: unknown): boolean {
  return v === null || v === undefined || typeof v === "string" || typeof v === "number" || typeof v === "boolean";
}

function isBlank(v: unknown): boolean {
  return v === null || v === undefined || v === "";
}

const DAY_RE = /^\d{4}-\d{2}-\d{2}/;

/** Equal for the purpose of "is this what was asked for". */
export function looselyEqual(a: unknown, b: unknown): boolean {
  if (isBlank(a) && isBlank(b)) return true;
  if (isBlank(a) || isBlank(b)) return false;
  if (!isScalar(a) || !isScalar(b)) {
    try { return JSON.stringify(a) === JSON.stringify(b); } catch { return false; }
  }
  if (typeof a === "boolean" || typeof b === "boolean") return String(a).toLowerCase() === String(b).toLowerCase();
  const sa = String(a).trim(), sb = String(b).trim();
  if (sa !== "" && sb !== "" && isFinite(Number(sa)) && isFinite(Number(sb))) return Number(sa) === Number(sb);
  if (DAY_RE.test(sa) && DAY_RE.test(sb)) return sa.slice(0, 10) === sb.slice(0, 10);
  return sa.toLowerCase() === sb.toLowerCase();
}

function comparable(row: any): string {
  if (!row || typeof row !== "object") return "";
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(row).sort()) if (!IGNORED_ROW_KEYS.has(k)) out[k] = row[k];
  try { return JSON.stringify(out); } catch { return ""; }
}

export interface ChangeReceipt {
  /** Requested keys the record now reflects. */
  stored: string[];
  /** Requested keys the record does not reflect. */
  notStored: string[];
  /** What the record holds now for each key in `notStored` that it has. */
  holds: Record<string, unknown>;
  /** The record reads the same before and after (ignoring its timestamp). */
  recordUnchanged: boolean;
}

/**
 * Judge `changes` against the record before and after the write. Returns null
 * when there is nothing to judge (no scalar changes, or no after row).
 */
export function changeReceipt(
  changes: Record<string, unknown> | null | undefined,
  before: Record<string, any> | null | undefined,
  after: Record<string, any> | null | undefined,
): ChangeReceipt | null {
  if (!changes || typeof changes !== "object" || Array.isArray(changes)) return null;
  if (!after || typeof after !== "object") return null;
  const keys = Object.keys(changes).filter((k) => !k.startsWith("_") && isScalar((changes as any)[k]));
  if (keys.length === 0) return null;
  const recordUnchanged = !!before && comparable(before) === comparable(after);
  const stored: string[] = [];
  const notStored: string[] = [];
  const holds: Record<string, unknown> = {};
  for (const k of keys) {
    const want = (changes as any)[k];
    const has = Object.prototype.hasOwnProperty.call(after, k) && after[k] !== undefined;
    if (has) {
      if (looselyEqual(after[k], want)) { stored.push(k); continue; }
      // Without a before row there is no way to tell a normalised write from
      // an ignored one: say nothing rather than guess.
      if (!before) continue;
      if (!looselyEqual(before[k], after[k])) { stored.push(k); continue; }
      notStored.push(k);
      holds[k] = after[k];
      continue;
    }
    // Asked to clear something the record does not carry: that is the result.
    if (isBlank(want)) { stored.push(k); continue; }
    if (recordUnchanged) notStored.push(k);
  }
  return { stored, notStored, holds, recordUnchanged };
}
