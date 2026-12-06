/**
 * Which pile a tracker sits in on the Trackers page.
 *
 * "Active Today" is every tracker with an entry dated today (the user's own
 * calendar day), whatever else is true of it: a reading that is out of range
 * or trending the wrong way is still something the person logged today, and
 * an entry whose values the card cannot draw as a headline (a workout with
 * sets but no minutes, a habit-style tick) is still an entry. (2026-12-06:
 * several trackers filled from Claude through MCP were missing from Active
 * Today — some were filed under Needs Attention, others hidden behind
 * "No Data" because the card had no headline figure.)
 *
 * "empty" is a tracker with NO entries at all — never one whose entries the
 * card cannot summarise.
 */
export type TrackerBucket = "active" | "recent" | "attention" | "earlier" | "empty";

export const SEVEN_DAYS_MS = 7 * 86400000;

/** The calendar day (YYYY-MM-DD) of a moment in the viewer's own zone. */
export function localDayKey(ms: number): string {
  return new Date(ms).toLocaleDateString("en-CA");
}

export function bucketForTracker(input: {
  entryTimestamps: Array<string | number | Date | null | undefined>;
  needsAttention: () => boolean;
  now?: number;
}): TrackerBucket {
  const now = input.now ?? Date.now();
  let lastTs = -Infinity;
  for (const raw of input.entryTimestamps) {
    if (raw == null) continue;
    const ms = raw instanceof Date ? raw.getTime() : typeof raw === "number" ? raw : Date.parse(raw);
    if (Number.isFinite(ms) && ms > lastTs) lastTs = ms;
  }
  if (!Number.isFinite(lastTs)) return "empty";
  if (localDayKey(lastTs) === localDayKey(now)) return "active";
  if (input.needsAttention()) return "attention";
  if (now - lastTs <= SEVEN_DAYS_MS) return "recent";
  return "earlier";
}
