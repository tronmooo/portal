// The client queue every screen taps through (client/src/lib/habit-checkin-queue.ts).
// Owner, 2026-12-01: checking both occurrences of a twice-daily habit and
// unchecking them left the screens disagreeing. Quick taps run in order, a
// refetch landing between taps does not wipe a tap still on its way, an
// un-check of a check-in still being saved removes it once it lands, and the
// ring is the occurrence rollup. (Routes: tests/habit-check-uncheck-sync.test.ts.)
import { describe, it, expect, beforeEach, vi } from "vitest";
import { habitDayProgress } from "../shared/habit-progress";

const DAY = "2026-12-01";
const twice = (checkins: any[] = []) => ({ id: "h1", name: "Walk the Dog", frequency: "daily", targetPerDay: 2, currentStreak: 0, checkins });
const calls: Array<{ method: string; url: string; body: any }> = [];
let server: any;
vi.mock("../client/src/lib/queryClient", () => ({
  apiRequest: async (method: string, url: string, body: any) => {
    calls.push({ method, url, body });
    const res = await server(method, url, body);
    if (res.status >= 400) throw new Error(`${res.status}: ${JSON.stringify(res.body)}`);
    return { json: async () => res.body } as any;
  },
}));
const invalidated: string[] = [];
vi.mock("../client/src/lib/cache-bus", () => ({ invalidateDomain: async (d: string) => { invalidated.push(d); } }));

import { QueryClient } from "@tanstack/react-query";
import { checkInHabit, uncheckHabit, __resetHabitQueueForTests } from "../client/src/lib/habit-checkin-queue";

describe("the client queue every screen uses", () => {
  const KEY = ["/api/habits", "everyone"];
  const STATS = ["/api/stats", "everyone"];
  let qc: QueryClient;
  let stored: any;
  let release: Array<() => void>;
  let n: number;

  beforeEach(() => {
    __resetHabitQueueForTests();
    calls.length = 0; invalidated.length = 0; release = []; n = 0;
    stored = twice();
    qc = new QueryClient();
    qc.setQueryData(KEY, [structuredClone(stored)]);
    qc.setQueryData(STATS, { habitCompletionRate: 0 });
    // A server that answers only when the test lets it.
    server = (method: string, url: string, body: any) => new Promise((resolve) => {
      release.push(() => {
        if (url.endsWith("/checkin") && method === "POST") {
          const day = stored.checkins.filter((c: any) => c.date === body.date);
          if (day.length < 2) stored.checkins.push({ id: `srv${++n}`, date: body.date, timestamp: new Date(Date.now() + n).toISOString() });
          resolve({ status: 201, body: { ...structuredClone(stored), completion: {} } });
        } else if (url.endsWith("/uncheck")) {
          const day = stored.checkins.filter((c: any) => c.date === body.date);
          const target = body.checkinId ? day.find((c: any) => c.id === body.checkinId) : day[day.length - 1];
          if (!target) return resolve({ status: 404, body: { error: "Checkin not found" } });
          stored.checkins = stored.checkins.filter((c: any) => c !== target);
          resolve({ status: 200, body: { ...structuredClone(stored), success: true } });
        }
      });
    });
  });

  const onScreen = () => habitDayProgress((qc.getQueryData<any[]>(KEY) || [])[0], DAY).completed;
  const answerNext = async () => { while (release.length === 0) await new Promise((r) => setTimeout(r, 0)); release.shift()!(); await new Promise((r) => setTimeout(r, 0)); };

  it("check, check, uncheck, uncheck tapped fast: the screen reads 1, 2, 1, 0 at once and the server ends where the screen does", async () => {
    const seen: number[] = [];
    const p1 = checkInHabit(qc, "h1", DAY); seen.push(onScreen());
    const p2 = checkInHabit(qc, "h1", DAY); seen.push(onScreen());
    expect((qc.getQueryData<any>(STATS)).habitCompletionRate).toBe(100);
    const first = (qc.getQueryData<any[]>(KEY) || [])[0].checkins[0].id;
    const p3 = uncheckHabit(qc, "h1", DAY, first); seen.push(onScreen());
    const p4 = uncheckHabit(qc, "h1", DAY); seen.push(onScreen());
    expect(seen).toEqual([1, 2, 1, 0]);
    expect((qc.getQueryData<any>(STATS)).habitCompletionRate).toBe(0);
    // Only ONE request is in the air at a time: taps run in order.
    for (let i = 0; i < 4; i++) { expect(release.length).toBeLessThanOrEqual(1); await answerNext(); }
    await Promise.all([p1, p2, p3, p4]);
    expect(stored.checkins).toHaveLength(0);
    expect(onScreen()).toBe(0);
    // A tap on a check-in still being saved was sent as "the day's latest".
    expect(calls[2]).toMatchObject({ url: "/api/habits/h1/uncheck", body: { date: DAY } });
    expect(calls.map((c) => c.url)).toEqual([
      "/api/habits/h1/checkin", "/api/habits/h1/checkin", "/api/habits/h1/uncheck", "/api/habits/h1/uncheck",
    ]);
    // Everything the habit feeds is read again once — after the LAST tap.
    expect(invalidated).toEqual(["habits"]);
  });

  it("a refetch that lands between taps does not wipe the tap still on its way", async () => {
    const p1 = checkInHabit(qc, "h1", DAY);
    const p2 = checkInHabit(qc, "h1", DAY);
    await answerNext(); // first answered: the server has 1
    // The manifest's background refetch answers with the server's 1 of 2.
    qc.setQueryData(KEY, [structuredClone(stored)]);
    await new Promise((r) => setTimeout(r, 0));
    expect(onScreen()).toBe(2);
    await answerNext();
    await Promise.all([p1, p2]);
    expect(onScreen()).toBe(2);
    expect(stored.checkins).toHaveLength(2);
  });

  it("a failed tap leaves the screen to the server's answer, never a made-up state", async () => {
    server = () => Promise.resolve({ status: 500, body: { error: "down" } });
    await expect(checkInHabit(qc, "h1", DAY)).rejects.toThrow(/500/);
    expect(invalidated).toEqual(["habits"]);
  });
});

