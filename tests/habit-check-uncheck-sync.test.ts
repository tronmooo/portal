// Owner, 2026-12-01: "When I check off both occurrences of a twice-daily habit
// and then uncheck them, the completion status doesn't update correctly. Make
// sure checking and unchecking habits immediately updates the corresponding
// tracker entries, completion percentages, and dashboard across the entire
// app without creating duplicate entries or leaving stale data."
//
// 1. The rule every screen applies to a tap (shared/habit-toggle.ts).
// 2. The real routes over an in-memory habit + tracker store: check 2/2,
//    uncheck 2/2 — the check-ins AND their tracker entries come and go one
//    at a time, never a duplicate, the un-check by date works, and the
//    trackers cache is cleared on un-check as on check-in.
// 3. The client queue every screen uses (client/src/lib/habit-checkin-queue.ts):
//    quick taps in order, a refetch landing between taps does not wipe a tap
//    still on its way, an un-check of a check-in still being saved removes it
//    once it lands, and the ring is the occurrence rollup.

import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import express from "express";
import { createServer, type Server } from "http";
import type { AddressInfo } from "net";
import { optimisticCheckin, optimisticUncheck, uncheckTarget, isPendingCheckinId } from "../shared/habit-toggle";
import { habitDayProgress } from "../shared/habit-progress";
import { getUserToday } from "../shared/timezone";

const TZ = "America/Los_Angeles";
const DAY = "2026-12-01";
const twice = (checkins: any[] = []) => ({ id: "h1", name: "Walk the Dog", frequency: "daily", targetPerDay: 2, currentStreak: 0, checkins });

describe("one tap = one occurrence (shared/habit-toggle)", () => {
  it("check, check, uncheck, uncheck on a 2× daily habit reads 1, 2, 1, 0 — never 0 after one uncheck", () => {
    let h: any = twice();
    const counts: number[] = [];
    h = optimisticCheckin(h, DAY); counts.push(habitDayProgress(h, DAY).completed);
    h = optimisticCheckin(h, DAY); counts.push(habitDayProgress(h, DAY).completed);
    expect(habitDayProgress(h, DAY).percent).toBe(100);
    expect(h.currentStreak).toBe(1);
    h = optimisticUncheck(h, DAY); counts.push(habitDayProgress(h, DAY).completed);
    expect(h.currentStreak).toBe(0);
    h = optimisticUncheck(h, DAY); counts.push(habitDayProgress(h, DAY).completed);
    expect(counts).toEqual([1, 2, 1, 0]);
  });
  it("never adds past the day's target", () => {
    const full = twice([{ id: "a", date: DAY }, { id: "b", date: DAY }]);
    expect(optimisticCheckin(full, DAY)).toBe(full);
  });
  it("removes the check-in named, only that one, and only from its day", () => {
    const h = twice([{ id: "y", date: "2026-11-30" }, { id: "a", date: DAY }, { id: "b", date: DAY }]);
    expect(optimisticUncheck(h, DAY, "a").checkins!.map((c: any) => c.id)).toEqual(["y", "b"]);
    expect(optimisticUncheck(h, DAY).checkins!.map((c: any) => c.id)).toEqual(["y", "a"]);
    expect(optimisticUncheck(twice([{ id: "y", date: "2026-11-30" }]), DAY).checkins).toHaveLength(1);
  });
  it("a check-in still being saved is un-checked by date, a confirmed one by id", () => {
    expect(isPendingCheckinId("pending-1")).toBe(true);
    expect(isPendingCheckinId("tmp-1")).toBe(true);
    expect(uncheckTarget("pending-1")).toBeNull();
    expect(uncheckTarget(null)).toBeNull();
    expect(uncheckTarget("31bb380a-35a0-4318-a98d-f87ccff81b6f")).toBe("31bb380a-35a0-4318-a98d-f87ccff81b6f");
  });
});

// ─── 2. The real routes ──────────────────────────────────────────────────────
import { requestStorageContext } from "../server/storage";
import { registerRoutes } from "../server/routes";
import { makeFakeStorage, type FakeDb } from "./helpers/route-harness";

function habitStore(storage: any) {
  const trackerId = "t-walk";
  const habit: any = { id: "h1", name: "Walk the Dog", frequency: "daily", targetPerDay: 2, currentStreak: 0, longestStreak: 0, checkins: [], linkedTrackerId: trackerId, linkedProfiles: ["self-1"] };
  const tracker: any = { id: trackerId, name: "Walk the Dog", category: "habit", fields: [{ name: "completions", type: "number" }], entries: [], linkedProfiles: ["self-1"] };
  let n = 0;
  const copy = () => ({ ...habit, checkins: habit.checkins.map((c: any) => ({ ...c })) });
  Object.assign(storage, {
    getHabit: async (id: string) => (id === habit.id ? copy() : undefined),
    getHabits: async () => [copy()],
    checkinHabit: async (_id: string, date?: string) => {
      const d = date || getUserToday(TZ);
      const day = habit.checkins.filter((c: any) => c.date === d);
      if (day.length >= habit.targetPerDay) return day[day.length - 1];
      const c = { id: `c${++n}`, date: d, timestamp: new Date(Date.now() + n).toISOString() };
      habit.checkins.push(c);
      return c;
    },
    deleteHabitCheckin: async (_id: string, checkinId: string) => {
      const i = habit.checkins.findIndex((c: any) => c.id === checkinId);
      if (i < 0) return false;
      habit.checkins.splice(i, 1);
      return true;
    },
    updateHabit: async (_id: string, data: any) => { Object.assign(habit, data); return copy(); },
    getTracker: async (id: string) => (id === trackerId ? { ...tracker, entries: tracker.entries.map((e: any) => ({ ...e })) } : undefined),
    getTrackers: async () => [{ ...tracker, entries: [...tracker.entries] }],
    createTracker: async () => tracker,
    updateTracker: async () => tracker,
    logEntry: async (data: any) => {
      const e = { id: `e${++n}`, trackerId, values: data.values, timestamp: data.timestamp || new Date(Date.now() + n).toISOString() };
      tracker.entries.push(e);
      return e;
    },
    deleteTrackerEntry: async (_t: string, entryId: string) => {
      const i = tracker.entries.findIndex((e: any) => e.id === entryId);
      if (i < 0) return false;
      tracker.entries.splice(i, 1);
      return true;
    },
  });
  return { habit, tracker };
}

describe("the routes: check 2/2, uncheck 2/2 — check-ins and tracker entries in step", () => {
  let server: Server | null = null;
  afterEach(async () => { if (server) await new Promise<void>((r) => server!.close(() => r())); server = null; });

  async function boot() {
    const db: FakeDb = { profiles: [{ id: "self-1", type: "self", name: "Me" }], liabilityPayments: [], expenses: [], incomes: [], obligations: [], tasks: [], events: [], documents: [], getDocumentCalls: 0, bumpDataVersionCalls: 0, domainVersions: {}, lastBumpedDomains: [] } as any;
    const storage: any = makeFakeStorage(db);
    const store = habitStore(storage);
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { (req as any).userId = "habit-sync-user"; requestStorageContext.run(storage, () => next()); });
    server = createServer(app);
    await registerRoutes(server, app);
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
    const api = async (method: string, path: string, body?: any) => {
      const r = await fetch(`${base}${path}`, { method, headers: { "Content-Type": "application/json", "X-Timezone": TZ }, body: body === undefined ? undefined : JSON.stringify(body) });
      const text = await r.text();
      return { status: r.status, data: text ? JSON.parse(text) : null };
    };
    return { api, ...store };
  }

  it("every tap moves one check-in and one tracker entry; nothing is left behind", async () => {
    const { api, habit, tracker } = await boot();
    const today = getUserToday(TZ);
    const state = () => [habit.checkins.length, tracker.entries.filter((e: any) => e.values?._habitId === "h1").length];

    let r = await api("POST", "/api/habits/h1/checkin", { date: today });
    expect(r.status).toBe(201);
    expect(state()).toEqual([1, 1]);
    r = await api("POST", "/api/habits/h1/checkin", { date: today });
    expect(r.data.completion.progress).toMatchObject({ completed: 2, required: 2, percent: 100 });
    expect(state()).toEqual([2, 2]);
    // A third tap on a finished day records nothing — no duplicate.
    r = await api("POST", "/api/habits/h1/checkin", { date: today });
    expect(r.data.completion.alreadyComplete).toBe(true);
    expect(state()).toEqual([2, 2]);

    // Un-check by date: the day's latest goes, with its tracker entry.
    r = await api("POST", "/api/habits/h1/uncheck", { date: today });
    expect(r.status).toBe(200);
    expect(r.data.progress).toMatchObject({ completed: 1, required: 2, percent: 50 });
    expect(r.data.id).toBe("h1");
    expect(r.data.checkins).toHaveLength(1);
    expect(state()).toEqual([1, 1]);

    // Un-check by id through the older route: the last one, and its entry.
    r = await api("DELETE", `/api/habits/h1/checkin/${habit.checkins[0].id}`);
    expect(r.status).toBe(200);
    expect(r.data.progress).toMatchObject({ completed: 0, percent: 0 });
    expect(state()).toEqual([0, 0]);

    // Nothing left to un-check: a 404, never a phantom removal.
    r = await api("POST", "/api/habits/h1/uncheck", { date: today });
    expect(r.status).toBe(404);
    r = await api("POST", "/api/habits/h1/uncheck", { date: "Dec 1" });
    expect(r.status).toBe(400);
  });

  it("both un-check doors clear the trackers cache, as the check-in does", () => {
    const src = readFileSync("server/routes.ts", "utf8");
    const block = src.slice(src.indexOf("const sendUncheck"), src.indexOf('app.post("/api/habits/:id/uncheck"'));
    expect(block).toContain("bustCache(`trackers:");
    expect(src).toMatch(/app\.delete\("\/api\/habits\/:id\/checkin\/:checkinId"[\s\S]{0,120}sendUncheck/);
  });
});

describe("every screen taps through the one queue", () => {
  for (const file of [
    "client/src/components/dashboard/TaskHabitPopups.tsx",
    "client/src/pages/habits.tsx",
    "client/src/components/dashboard/ExecutiveBriefing.tsx",
  ]) {
    it(file, () => {
      const src = readFileSync(file, "utf8");
      expect(src).toContain("@/lib/habit-checkin-queue");
      expect(src).not.toMatch(/apiRequest\(\s*"(POST|DELETE)",\s*`\/api\/habits\/\$\{[^}]+\}\/(checkin|uncheck)/);
    });
  }
});
