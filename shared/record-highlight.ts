// shared/record-highlight.ts — landing on a RECORD, not a page.
//
// A search result for a "Groceries" expense used to drop the user at the top
// of the Finance tab with no way to tell which of three Groceries rows it
// meant (QA 2026-09-18 F-52). A result now navigates with `?highlight=<type>:<id>`;
// the target page reads it, scrolls that row into view and flashes it.

/**
 * The record kinds a list page can land on. Rules 23/24 (2026-09-22): this is
 * the single deep-link mechanism for every list-routed entity — the canonical
 * route builder (shared/entity-routes) emits `?highlight=<type>:<id>` and the
 * page's useRecordHighlight hook reads it. `?focus=`, `?open=` and `?event=`
 * were emitted by three different modules and read by none.
 */
export type RecordHighlightType =
  | "expense" | "income" | "budget"
  | "task" | "habit" | "obligation" | "goal" | "journal" | "event" | "trackerEntry";

export const RECORD_HIGHLIGHT_TYPES: readonly RecordHighlightType[] = [
  "expense", "income", "budget", "task", "habit", "obligation", "goal", "journal", "event", "trackerEntry",
];

export interface RecordHighlight {
  type: RecordHighlightType | string; id: string;
  /** Which date of a repeating record (`&on=YYYY-MM-DD`): a calendar link to
   *  "Gym Workout, Dec 4" opens THAT occurrence, not the series' first. */
  on?: string;
}

export const HIGHLIGHT_PARAM = "highlight";
export const HIGHLIGHT_ON_PARAM = "on";
/** How long the landed-on row stays lit. */
export const HIGHLIGHT_MS = 2500;

/** `/dashboard/finance` + expense abc → `/dashboard/finance?highlight=expense:abc`. */
export function highlightHref(basePath: string, type: RecordHighlightType | string, id: string | number, on?: string | null): string {
  const sep = basePath.includes("?") ? "&" : "?";
  const day = on && /^\d{4}-\d{2}-\d{2}$/.test(on) ? `&${HIGHLIGHT_ON_PARAM}=${on}` : "";
  return `${basePath}${sep}${HIGHLIGHT_PARAM}=${encodeURIComponent(`${type}:${id}`)}${day}`;
}

/**
 * The highlight a hash-route carries, if any. Accepts the raw hash
 * ("#/dashboard/finance?highlight=expense:abc"), a path with query, or the
 * bare query string. Returns null for anything malformed.
 */
export function parseHighlight(hashOrQuery: string | null | undefined): RecordHighlight | null {
  const raw = String(hashOrQuery || "");
  const q = raw.includes("?") ? raw.slice(raw.indexOf("?") + 1) : raw.startsWith("#") ? "" : raw;
  if (!q) return null;
  let value: string | null = null;
  let on: string | null = null;
  try { const p = new URLSearchParams(q); value = p.get(HIGHLIGHT_PARAM); on = p.get(HIGHLIGHT_ON_PARAM); } catch { return null; }
  if (!value) return null;
  const i = value.indexOf(":");
  if (i <= 0 || i === value.length - 1) return null;
  return { type: value.slice(0, i), id: value.slice(i + 1), ...(on && /^\d{4}-\d{2}-\d{2}$/.test(on) ? { on } : {}) };
}

/** The same hash with the highlight parameter removed (and no dangling "?"). */
export function stripHighlight(hash: string): string {
  const i = hash.indexOf("?");
  if (i === -1) return hash;
  const params = new URLSearchParams(hash.slice(i + 1));
  params.delete(HIGHLIGHT_PARAM);
  params.delete(HIGHLIGHT_ON_PARAM);
  const rest = params.toString();
  return rest ? `${hash.slice(0, i)}?${rest}` : hash.slice(0, i);
}
