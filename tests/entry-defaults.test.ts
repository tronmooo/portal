// A quick log fills in the details the person did not type, from their own
// last entry (shared/entry-defaults). Owner, 2026-12-01, "Walk the Dog": the
// first walk had Count 1, Distance 0.5, Activity Type walk, Calories Burned
// 43; a "+10 min" chip then stored "10 min" and nothing else.
import { describe, it, expect, beforeEach } from "vitest";
import { MemStorage } from "../server/storage";
import { fillEntryDefaults, rescaleDefaultsOnEdit, entryDefaultsApply } from "../shared/entry-defaults";

const walkTracker = {
  name: "Walk the Dog",
  category: "custom",
  unit: "min",
  fields: [
    { name: "activityType", type: "text" },
    { name: "count", type: "number" },
    { name: "duration", type: "number", unit: "min", isPrimary: true },
    { name: "caloriesBurned", type: "number" },
    { name: "enrichment", type: "text" },
  ],
};
const firstWalk = { activityType: "walk", count: 1, distance: 0.5, duration: 10, caloriesBurned: 43 };

describe("fillEntryDefaults (the one rule)", () => {
  it("applies to the Walk the Dog tracker with duration as its amount", () => {
    expect(entryDefaultsApply(walkTracker)).toEqual({ primary: "duration", additive: true });
  });

  it("a +10 min quick log carries the activity and count and scales distance and calories", () => {
    const out = fillEntryDefaults({ tracker: walkTracker, values: { duration: 10 }, history: [{ values: firstWalk, timestamp: "2026-12-01T09:54:00Z" }] });
    expect(out.values).toEqual({ duration: 10, activityType: "walk", count: 1, distance: 0.5, caloriesBurned: 43 });
    expect(out.defaults).toEqual({ carried: ["activityType", "count"], scaled: ["caloriesBurned", "distance"], basis: "duration" });
  });

  it("a +20 min quick log doubles the scaled figures, never the count", () => {
    const out = fillEntryDefaults({ tracker: walkTracker, values: { duration: 20 }, history: [{ values: firstWalk, timestamp: "2026-12-01T09:54:00Z" }] });
    expect(out.values).toMatchObject({ count: 1, distance: 1, caloriesBurned: 86, activityType: "walk" });
  });

  it("never replaces what was sent", () => {
    const out = fillEntryDefaults({ tracker: walkTracker, values: { duration: 20, activityType: "jog", caloriesBurned: 120 }, history: [{ values: firstWalk }] });
    expect(out.values.activityType).toBe("jog");
    expect(out.values.caloriesBurned).toBe(120);
  });

  it("reads the LATEST entry, and scales from the latest one that has the figure", () => {
    const out = fillEntryDefaults({
      tracker: walkTracker,
      values: { duration: 30 },
      history: [
        { values: { ...firstWalk, activityType: "stroll" }, timestamp: "2026-11-01T10:00:00Z" },
        { values: { duration: 15, activityType: "walk", caloriesBurned: 60 }, timestamp: "2026-11-30T10:00:00Z" },
      ],
    });
    expect(out.values.activityType).toBe("walk");
    expect(out.values.caloriesBurned).toBe(120); // 60 per 15 min, from the newest
    expect(out.values.distance).toBe(1.5); // only the older entry had a distance
  });

  it("copies no free text, no engine bookkeeping, no reading, and nothing into a first entry", () => {
    const history = [{ values: { ...firstWalk, notes: "Saw the neighbour's cat and we chatted for a while", enrichment: "x", _habitId: undefined, heartRate: 92 } }];
    const out = fillEntryDefaults({ tracker: walkTracker, values: { duration: 10 }, history });
    expect(out.values.notes).toBeUndefined();
    expect(out.values.enrichment).toBeUndefined();
    expect(out.values.heartRate).toBeUndefined();
    expect(fillEntryDefaults({ tracker: walkTracker, values: { duration: 10 }, history: [] }).defaults).toBeNull();
  });

  it("reads only the owner's entries and never a habit's mirrored tick", () => {
    const history = [
      { values: { ...firstWalk, activityType: "run" }, profileId: "someone-else", timestamp: "2026-12-01T10:00:00Z" },
      { values: { duration: 1, activityType: "tick", _habitId: "h1" }, profileId: "me", timestamp: "2026-12-01T11:00:00Z" },
      { values: firstWalk, profileId: "me", timestamp: "2026-11-30T10:00:00Z" },
    ];
    const out = fillEntryDefaults({ tracker: walkTracker, values: { duration: 10 }, history, ownerId: "me" });
    expect(out.values.activityType).toBe("walk");
  });

  it("leaves food, readings and medications alone", () => {
    const food = { name: "Nutrition", category: "nutrition", fields: [{ name: "item", type: "text" }, { name: "calories", type: "number", isPrimary: true }] };
    expect(fillEntryDefaults({ tracker: food, values: { calories: 250 }, history: [{ values: { item: "banana", calories: 105 } }] }).values).toEqual({ calories: 250 });
    const weight = { name: "Weight", category: "health", unit: "lbs", fields: [{ name: "weight", type: "number", isPrimary: true }, { name: "bodyFat", type: "number" }] };
    expect(fillEntryDefaults({ tracker: weight, values: { weight: 180 }, history: [{ values: { weight: 181, bodyFat: 20 } }] }).values).toEqual({ weight: 180 });
  });
});

describe("rescaleDefaultsOnEdit", () => {
  const stored = { duration: 10, activityType: "walk", count: 1, distance: 0.5, caloriesBurned: 43 };
  const defaults = { carried: ["activityType", "count"], scaled: ["caloriesBurned", "distance"], basis: "duration" };

  it("a changed amount rescales the filled figures the edit left alone", () => {
    const out = rescaleDefaultsOnEdit({ storedValues: stored, mergedValues: { ...stored, duration: 30 }, patchValues: { ...stored, duration: 30 }, defaults });
    expect(out!.values).toMatchObject({ duration: 30, distance: 1.5, caloriesBurned: 129, count: 1 });
  });

  it("a figure the person changed is theirs from then on", () => {
    const out = rescaleDefaultsOnEdit({ storedValues: stored, mergedValues: { ...stored, duration: 30, caloriesBurned: 100 }, patchValues: { duration: 30, caloriesBurned: 100 }, defaults });
    expect(out!.values.caloriesBurned).toBe(100);
    expect(out!.values.distance).toBe(1.5);
    expect(out!.defaults.scaled).toEqual(["distance"]);
  });

  it("does nothing for an entry nothing was filled into", () => {
    expect(rescaleDefaultsOnEdit({ storedValues: stored, mergedValues: stored, defaults: null })).toBeNull();
  });
});

describe("every door stores the same entry (storage.logEntry)", () => {
  let s: MemStorage;
  let trackerId: string;
  beforeEach(async () => {
    s = new MemStorage();
    const t: any = await s.createTracker(walkTracker as any);
    trackerId = t.id;
  });

  it("the quick-log chip's body gets the details of the last walk", async () => {
    await s.logEntry({ trackerId, values: firstWalk, timestamp: "2026-12-01T09:54:00.000Z" } as any);
    const quick: any = await s.logEntry({ trackerId, values: { duration: 20 }, allowDuplicate: true } as any);
    expect(quick.values).toMatchObject({ duration: 20, activityType: "walk", count: 1, distance: 1, caloriesBurned: 86 });
    expect(quick.computed.defaults.basis).toBe("duration");

    // Editing the amount later rescales what was filled in.
    const edited: any = await s.updateTrackerEntry(trackerId, quick.id, { values: { ...quick.values, duration: 10 } });
    expect(edited.values).toMatchObject({ duration: 10, distance: 0.5, caloriesBurned: 43 });
  });

  it("a habit's mirrored tick is stored as sent", async () => {
    await s.logEntry({ trackerId, values: firstWalk, timestamp: "2026-12-01T09:54:00.000Z" } as any);
    const tick: any = await s.logEntry({ trackerId, values: { duration: 10 }, __skipDedupe: true, __skipHabitSync: true } as any);
    expect(tick.values).toEqual({ duration: 10 });
  });
});

describe("the rule lives at the one write", () => {
  it("both storages' logEntry and updateTrackerEntry call it", async () => {
    const fs = await import("node:fs");
    for (const file of ["server/supabase-storage.ts", "server/storage.ts"]) {
      const src = fs.readFileSync(file, "utf8");
      const log = src.slice(src.indexOf("async logEntry("), src.indexOf("async logEntry(") + 9000);
      expect(log, file).toContain("fillEntryDefaults(");
      const upd = src.slice(src.indexOf("async updateTrackerEntry("), src.indexOf("async updateTrackerEntry(") + 9000);
      expect(upd, file).toContain("rescaleDefaultsOnEdit(");
    }
  });
});
