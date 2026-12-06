import { describe, it, expect } from "vitest";
import { bucketForTracker, localDayKey } from "../client/src/lib/tracker-buckets";

// 2026-12-06 at 15:00 local time.
const NOW = new Date(2026, 11, 6, 15, 0, 0).getTime();
const at = (d: number, h: number) => new Date(2026, 11, d, h, 0, 0).toISOString();

describe("Trackers page: Active Today lists everything logged today", () => {
  it("a tracker logged today is Active Today even when it needs attention", () => {
    // Before the fix, attention was decided first and the tracker never
    // reached Active Today.
    expect(bucketForTracker({ entryTimestamps: [at(1, 9), at(6, 8)], needsAttention: () => true, now: NOW })).toBe("active");
  });

  it("an entry logged early this morning is today", () => {
    expect(bucketForTracker({ entryTimestamps: [at(6, 0)], needsAttention: () => false, now: NOW })).toBe("active");
    expect(localDayKey(Date.parse(at(6, 0)))).toBe(localDayKey(NOW));
  });

  it("entries out of order still find today's", () => {
    expect(bucketForTracker({ entryTimestamps: [at(6, 10), at(2, 9), null], needsAttention: () => false, now: NOW })).toBe("active");
  });

  it("only a tracker with no entries at all is empty", () => {
    expect(bucketForTracker({ entryTimestamps: [], needsAttention: () => true, now: NOW })).toBe("empty");
    expect(bucketForTracker({ entryTimestamps: [null, "not a date"], needsAttention: () => false, now: NOW })).toBe("empty");
  });

  it("older entries go to attention, recent or earlier", () => {
    expect(bucketForTracker({ entryTimestamps: [at(5, 9)], needsAttention: () => true, now: NOW })).toBe("attention");
    expect(bucketForTracker({ entryTimestamps: [at(3, 9)], needsAttention: () => false, now: NOW })).toBe("recent");
    expect(bucketForTracker({ entryTimestamps: [new Date(2026, 9, 1).toISOString()], needsAttention: () => false, now: NOW })).toBe("earlier");
  });
});

describe("the tracker list reads every page of entries", () => {
  it("getTrackers pages tracker_entries instead of taking the first 1,000 oldest rows", async () => {
    const fs = await import("node:fs");
    const src = fs.readFileSync("server/supabase-storage.ts", "utf8");
    const start = src.indexOf("private async _getTrackersImpl(");
    const body = src.slice(start, src.indexOf("// Group entries by tracker_id", start));
    expect(body).toContain('.from("tracker_entries")');
    expect(body).toMatch(/\.range\(from, from \+ ENTRY_PAGE - 1\)/);
  });

  it("the Trackers page buckets through bucketForTracker", async () => {
    const fs = await import("node:fs");
    const src = fs.readFileSync("client/src/pages/trackers.tsx", "utf8");
    expect(src).toContain("bucketForTracker({");
    expect(src).not.toContain("if (!ins.hasData) { buckets.empty.push(t); continue; }");
  });
});
