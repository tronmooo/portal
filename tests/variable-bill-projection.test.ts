// Variable bills (owner, 2026-12-01): "Variable liabilities should support
// estimated amounts, actual billed amounts, historical averages, and upcoming
// payment projections"; "My electricity bill varies between $80 and $150 per
// month." An unrecorded month of a variable bill costs the average of its real
// bills, else the middle of its stated range, else its amount — in the
// schedule, the calendar, the bills list and payment alike
// (periodBaseAmount, shared/liability-billing).
import { describe, it, expect, beforeEach, vi } from "vitest";
import { variableBillProjection, periodBaseAmount, resolveOccurrenceAmount } from "../shared/liability-billing";
import { generateSchedule } from "../shared/liability-schedule";
import { isRecurringBillProfile } from "../shared/liability-types";

const electric = (occurrences: Record<string, any> = {}, extra: Record<string, any> = {}) => ({
  amount: 100, monthlyAmount: 100, frequency: "monthly", dueDate: "2026-09-15", firstPaymentDate: "2026-09-15",
  billingModel: "variable", occurrences, ...extra,
});

describe("what an unrecorded month is expected to cost", () => {
  it("the average of the real bills, newest six", () => {
    const f = electric({
      "2026-09-15": { status: "paid", actualAmount: 72 },
      "2026-10-15": { status: "paid", actualAmount: 91 },
      "2026-11-15": { status: "paid", actualAmount: 84 },
    });
    const p = variableBillProjection(f, 100);
    expect(p).toMatchObject({ basis: "history", expected: 82.33, average: 82.33 });
    expect(p.history.map((h) => h.date)).toEqual(["2026-11-15", "2026-10-15", "2026-09-15"]);
  });

  it("a payment Auto Pay assumed is not evidence of what the bill was", () => {
    const f = electric({
      "2026-10-15": { status: "paid", actualAmount: 100, verification: "assumed" },
      "2026-11-15": { status: "paid", actualAmount: 140 },
    });
    expect(variableBillProjection(f, 100)).toMatchObject({ basis: "history", expected: 140 });
  });

  it("with no bills yet, the middle of the stated range; else the amount", () => {
    expect(variableBillProjection(electric({}, { amountLow: 80, amountHigh: 150 }), 100)).toMatchObject({ basis: "range", expected: 115, low: 80, high: 150 });
    expect(variableBillProjection(electric(), 100)).toMatchObject({ basis: "definition", expected: 100 });
    // A range that is not one (high below low) is ignored.
    expect(variableBillProjection(electric({}, { amountLow: 150, amountHigh: 80 }), 100).basis).toBe("definition");
  });

  it("only a VARIABLE bill is projected; history before the period only", () => {
    const f = electric({ "2026-09-15": { status: "paid", actualAmount: 60 }, "2026-11-15": { status: "paid", actualAmount: 120 } });
    expect(periodBaseAmount(100, f, "fixed")).toBe(100);
    expect(periodBaseAmount(100, f, "variable", "2026-10-15")).toBe(60);
    expect(periodBaseAmount(100, f, "variable", "2026-12-15")).toBe(90);
  });

  it("a month's own estimate or actual still wins", () => {
    expect(resolveOccurrenceAmount(90, { estimatedAmount: 130 }, "variable").current).toBe(130);
    expect(resolveOccurrenceAmount(90, { actualAmount: 77 }, "variable").current).toBe(77);
  });
});

describe("the schedule projects future months from history, and never moves the past", () => {
  it("December and January read the average; recorded months keep their own amounts", () => {
    const f = electric({
      "2026-09-15": { status: "paid", actualAmount: 72 },
      "2026-10-15": { status: "paid", actualAmount: 91 },
      "2026-11-15": { status: "paid", actualAmount: 84 },
    });
    const occ = generateSchedule({ id: "bill-e", fields: f }, [], {
      todayISO: "2026-12-01", windowStart: "2026-09-01", windowEnd: "2027-01-31", billingModel: "variable",
    });
    const byDate = Object.fromEntries(occ.map((o) => [o.date, o.amount]));
    expect(byDate).toMatchObject({ "2026-09-15": 72, "2026-10-15": 91, "2026-11-15": 84, "2026-12-15": 82.33, "2027-01-15": 82.33 });
  });
});

// ── Chat: "My electricity bill varies between $80 and $150 per month" ──────
const h = vi.hoisted(() => ({ db: { profiles: [] as any[] } }));
vi.mock("../server/storage", () => {
  const db = h.db;
  const find = (id: string) => db.profiles.find((p) => p.id === id);
  const toObligation = (p: any) => ({ id: p.id, name: p.name, amount: p.fields.amount, frequency: p.fields.frequency, nextDueDate: p.fields.dueDate, autopay: false, linkedProfiles: [] });
  const explicit: Record<string, any> = {
    getProfiles: async () => db.profiles,
    getProfile: async (id: string) => find(id),
    getSelfProfile: async () => find("p-self"),
    getObligations: async () => db.profiles.filter((p) => isRecurringBillProfile(p)).map(toObligation),
    getObligation: async (id: string) => { const p = find(id); return p ? toObligation(p) : undefined; },
    // Mirrors the storage contract: a range is two fields, and a billing model.
    updateObligation: async (id: string, data: any) => {
      const p = find(id);
      if (!p) return undefined;
      for (const k of ["amountLow", "amountHigh", "billingModel", "amount"]) if (data[k] !== undefined) p.fields[k] = data[k];
      return toObligation(p);
    },
    getTasks: async () => [],
  };
  const storage = new Proxy(explicit, { get: (t, k: string) => (k in t ? t[k] : k === "then" ? undefined : async () => []) });
  return { storage };
});
vi.mock("@anthropic-ai/sdk", () => ({ default: class { messages = { create: async () => ({ content: [] }) }; } }));

describe("chat: a stated range", () => {
  let executeTool: (name: string, input: any, userId?: string) => Promise<any>;
  beforeEach(async () => {
    h.db.profiles = [
      { id: "p-self", name: "Tester", type: "self", fields: {} },
      { id: "bill-e", name: "Electricity", type: "liability", type_key: "utility", fields: { amount: 100, frequency: "monthly", dueDate: "2026-12-15" } },
    ];
    ({ executeTool } = await import("../server/ai-engine") as any);
  });

  it("'my electricity bill varies between $80 and $150' stores the range and makes it variable", async () => {
    const r = await executeTool("update_obligation", { name: "Electricity", changes: { amountLow: 80, amountHigh: 150 } }, "u1");
    expect(r.error).toBeUndefined();
    const f = h.db.profiles[1].fields;
    expect(f).toMatchObject({ amountLow: 80, amountHigh: 150, billingModel: "variable" });
    expect(r.saved).toMatchObject({ billingModel: "variable", range: { low: 80, high: 150 } });
  });

  it("a backwards range is refused and nothing is written", async () => {
    const r = await executeTool("update_obligation", { name: "Electricity", changes: { amountLow: 150, amountHigh: 80 } }, "u1");
    expect(r.error).toMatch(/range/);
    expect(h.db.profiles[1].fields.amountLow).toBeUndefined();
  });
});
