/**
 * "How many trackers" has one answer (Rule 1).
 *
 * 2026-11-27, production: GET /api/stats said 9 trackers while GET /api/trackers
 * listed 1 — eight legacy finance-category trackers were counted but hidden
 * from the list. The count is now the list's.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { MemStorage } from "../server/storage";
import { isTrackerCategoryVisible } from "../shared/hidden-tracker-categories";

describe("stats.totalTrackers counts the trackers the list shows", () => {
  it("a hidden-category tracker is in neither", async () => {
    const s = new MemStorage();
    const before = (await s.getStats()).totalTrackers;
    await s.createTracker({ name: "Running", category: "fitness", fields: [] } as any);
    // Legacy rows predate the create-time refusal: write one straight in.
    const legacy = await s.createTracker({ name: "Old Budget Log", category: "custom", fields: [] } as any);
    (legacy as any).category = "finance";
    const listed = (await s.getTrackers()).filter((t: any) => isTrackerCategoryVisible(t.category));
    const stats = await s.getStats();
    expect(stats.totalTrackers - before).toBe(1);
    expect(stats.totalTrackers).toBe(listed.length);
  });

  it("the production storage applies the same rule", () => {
    const src = readFileSync(new URL("../server/supabase-storage.ts", import.meta.url), "utf8");
    expect(src).toMatch(/totalTrackers: trackers\.filter\(\(t: any\) => isTrackerCategoryVisible\(t\.category\)\)\.length/);
    expect(src).not.toMatch(/totalTrackers: trackers\.length/);
  });
});
