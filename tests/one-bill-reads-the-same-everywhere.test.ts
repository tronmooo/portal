/**
 * One bill reads the same on chat, Finance and Executive (A7, Rule 1, Rule 4).
 *
 * 2026-12-01 review on production: the smoke account's $75/month internet bill
 * (stored due date June 15) was "overdue since June 15" in chat (fixed by
 * `billDueForChat`), "Bills due: 1, $75 upcoming" on Finance, and "Nothing due
 * in the next 30 days" on the Executive Money card.
 *
 * The readers, fed ONE bill:
 *   chat            billDueForChat (server/ai-engine.ts)
 *   Finance / Money card   financeSnapshot.billsTimeline.upcoming (buildBillsTimeline)
 *   snapshot list   financeSnapshot.upcomingBills — Needs Attention, the chat
 *                   home's "Bills Due", the dashboard counts
 * Each must name the same next date and agree on the 30-day window. The
 * snapshot list used to filter with `isUpcomingBill` (server clock vs. UTC
 * midnight of the due date), so on the user's evening west of UTC a bill 31
 * days out was in it and not on the Money card.
 */
import { describe, it, expect, afterEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { billDueForChat } from "../server/ai-engine";
import { buildBillsTimeline, upcomingBillDate } from "../shared/bills-timeline";
import { passesProfileFilter } from "../shared/profile-filter";
import { MemStorage, requestStorageContext } from "../server/storage";

const INTERNET = { name: "Internet", amount: 75, frequency: "monthly", status: "active", nextDueDate: "2026-06-15", autopay: false, category: "utilities" };

/** The snapshot as the server builds it, at a given instant (the user is in Los Angeles). */
async function snapshotAt(instant: string, bill: Record<string, any>, scope?: "self" | "other") {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(instant));
  const storage = new MemStorage();
  return requestStorageContext.run(storage as any, async () => {
    const self = await storage.createProfile({ type: "self", name: "Me", fields: {} } as any);
    const other = await storage.createProfile({ type: "person", name: "Jordan", fields: {} } as any);
    const ob = await storage.createObligation(bill as any);
    // A bill nobody owns (no parent, no party): the account holder's.
    (storage as any).obligations.get(ob.id).linkedProfiles = [];
    const ids = scope === "self" ? [self.id] : scope === "other" ? [other.id] : undefined;
    const snap: any = await storage.getDashboardEnhanced(undefined, ids);
    return { snap, ob };
  });
}

/** What each reader says about the bill: its date, or null when it is not in the 30-day list. */
function readersOf(snap: any, bill: Record<string, any>, today: string) {
  const fin = snap.financeSnapshot;
  return {
    chat: billDueForChat(bill, today),
    financeAndMoneyCard: fin.billsTimeline.upcoming.find((r: any) => r.name === bill.name)?.date ?? null,
    snapshotList: fin.upcomingBills.find((b: any) => b.name === bill.name)?.dueDate ?? null,
    snapshotDaysUntil: fin.upcomingBills.find((b: any) => b.name === bill.name)?.daysUntil ?? null,
    timelineDaysUntil: fin.billsTimeline.upcoming.find((r: any) => r.name === bill.name)?.daysUntil ?? null,
    shared: upcomingBillDate(bill as any, today),
  };
}

afterEach(() => { vi.useRealTimers(); });

describe("one $75 monthly bill, stored due June 15, read on December 1", () => {
  it("chat, Finance, the Money card and the snapshot list all name December 15, 14 days out", async () => {
    const { snap } = await snapshotAt("2026-12-01T20:00:00Z", INTERNET);
    const r = readersOf(snap, INTERNET, "2026-12-01");
    expect(r).toEqual({
      chat: "2026-12-15", financeAndMoneyCard: "2026-12-15", snapshotList: "2026-12-15",
      snapshotDaysUntil: 14, timelineDaysUntil: 14, shared: "2026-12-15",
    });
  });

  it("…late in the user's evening too (the server's clock is already on December 2)", async () => {
    const { snap } = await snapshotAt("2026-12-02T07:30:00Z", INTERNET);
    const r = readersOf(snap, INTERNET, "2026-12-01");
    expect([r.chat, r.financeAndMoneyCard, r.snapshotList]).toEqual(["2026-12-15", "2026-12-15", "2026-12-15"]);
    expect(r.snapshotDaysUntil).toBe(r.timelineDaysUntil);
  });
});

describe("the 30-day window is one window", () => {
  // A quarterly bill whose next date is 31 days away: in no list.
  const QUARTERLY = { ...INTERNET, name: "Water", frequency: "quarterly", nextDueDate: "2026-07-01" };
  // A yearly bill whose next date is exactly 30 days away: in every list.
  const YEARLY = { ...INTERNET, name: "Domain", frequency: "yearly", nextDueDate: "2025-12-31" };

  it("a bill 31 days out is in neither list, at any hour of the user's day", async () => {
    for (const instant of ["2026-12-01T16:00:00Z", "2026-12-02T07:30:00Z"]) {
      const { snap } = await snapshotAt(instant, QUARTERLY);
      const r = readersOf(snap, QUARTERLY, "2026-12-01");
      expect(r.chat).toBe("2027-01-01");
      expect({ at: instant, fin: r.financeAndMoneyCard, list: r.snapshotList, shared: r.shared })
        .toEqual({ at: instant, fin: null, list: null, shared: null });
      vi.useRealTimers();
    }
  });

  it("a bill exactly 30 days out is in both lists, at any hour of the user's day", async () => {
    for (const instant of ["2026-12-01T16:00:00Z", "2026-12-02T07:30:00Z"]) {
      const { snap } = await snapshotAt(instant, YEARLY);
      const r = readersOf(snap, YEARLY, "2026-12-01");
      expect([r.chat, r.financeAndMoneyCard, r.snapshotList, r.shared])
        .toEqual(["2026-12-31", "2026-12-31", "2026-12-31", "2026-12-31"]);
      expect(r.snapshotDaysUntil).toBe(30);
      vi.useRealTimers();
    }
  });

  it("buildBillsTimeline and upcomingBillDate agree for every kind of bill, every day of a year", () => {
    const bills = [
      INTERNET, QUARTERLY, YEARLY,
      { ...INTERNET, name: "Gym", frequency: "weekly", nextDueDate: "2026-03-03" },
      { ...INTERNET, name: "Paper", frequency: "biweekly", nextDueDate: "2026-01-09" },
      { ...INTERNET, name: "Rent", frequency: "monthly", nextDueDate: "2026-01-31" },
      { ...INTERNET, name: "Fee", frequency: "once", nextDueDate: "2026-12-20" },
      { ...INTERNET, name: "Ended", frequency: "monthly", nextDueDate: "2026-02-10", recurrenceEnd: "2026-09-30" },
      { ...INTERNET, name: "Paused", status: "paused" },
      { ...INTERNET, name: "Settled", nextDueDate: "2026-11-05", settledDates: ["2026-12-05"] },
    ].map((b, i) => ({ ...b, id: `b${i}` }));
    for (let d = 0; d < 365; d++) {
      const today = new Date(Date.UTC(2026, 0, 1 + d)).toISOString().slice(0, 10);
      const timeline = buildBillsTimeline(bills as any, today).upcoming;
      for (const b of bills) {
        const shared = upcomingBillDate(b as any, today);
        const row = timeline.find((r) => r.billId === b.id)?.date ?? null;
        expect({ today, bill: b.name, row }).toEqual({ today, bill: b.name, row: shared });
        // Whatever is listed, chat names the same day.
        if (shared) expect(billDueForChat(b, today)).toBe(shared);
      }
    }
  });
});

describe("a bill nobody owns, under a profile scope", () => {
  it("is the account holder's: listed by both lists with Self selected", async () => {
    const { snap } = await snapshotAt("2026-12-01T20:00:00Z", INTERNET, "self");
    const r = readersOf(snap, INTERNET, "2026-12-01");
    expect([r.financeAndMoneyCard, r.snapshotList]).toEqual(["2026-12-15", "2026-12-15"]);
    // Production's scope rule says the same (getDashboardEnhanced filters with it).
    const selfCtx = { selectedIds: ["self-1"], allProfiles: [{ id: "self-1", type: "self" }, { id: "p-2", type: "person" }] as any };
    expect(passesProfileFilter([], selfCtx)).toBe(true);
  });

  it("is hidden from BOTH lists with another person selected — and the Money card says a filter is on", async () => {
    const { snap } = await snapshotAt("2026-12-01T20:00:00Z", INTERNET, "other");
    const r = readersOf(snap, INTERNET, "2026-12-01");
    expect([r.financeAndMoneyCard, r.snapshotList]).toEqual([null, null]);
    expect(passesProfileFilter([], { selectedIds: ["p-2"], allProfiles: [{ id: "self-1", type: "self" }, { id: "p-2", type: "person" }] as any })).toBe(false);
    const exec = readFileSync(resolve(__dirname, "../client/src/components/dashboard/ExecutiveBriefing.tsx"), "utf8");
    const i = exec.indexOf('data-testid="exec-money-bills-empty"');
    expect(i).toBeGreaterThan(0);
    const block = exec.slice(i, i + 900);
    expect(block).toMatch(/mode === "selected" && ids\.length > 0/);
    expect(block).toMatch(/A profile filter is on/);
  });
});

describe("production's readers use the one rule", () => {
  const supa = readFileSync(resolve(__dirname, "../server/supabase-storage.ts"), "utf8");
  it("the snapshot list and the stats count filter by upcomingBillDate, not the instant-based isUpcomingBill", () => {
    expect(supa).toContain("rolledObligations.filter(o => upcomingBillDate(o as any, today) != null)");
    expect(supa).toContain("obligations.filter(o => upcomingBillDate(o as any, todayStr2) != null)");
    expect(supa).not.toMatch(/isUpcomingBill\(/);
    expect(supa).toContain("billsTimeline: mergeBillsTimelines(buildBillsTimeline(allObligations as any[], today), debtTimelineEnh)");
  });
  it("buildBillsTimeline's upcoming row is upcomingBillDate's answer", () => {
    const src = readFileSync(resolve(__dirname, "../shared/bills-timeline.ts"), "utf8");
    expect(src).toMatch(/const next = upcomingBillDate\(o, today, opts\.upcomingDays \?\? UPCOMING_BILL_WINDOW_DAYS\);/);
  });
});
