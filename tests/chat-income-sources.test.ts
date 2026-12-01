// Chat manages income sources through the same operations as the income
// page (server/income-sources.ts) — owner, 2026-12-01, with these examples:
// "I make $85,000 a year and get paid every two weeks", "I make around $200
// a day doing deliveries, but it varies", "Jane makes $4,000 a month",
// "I received my paycheck today", "My salary increased to $95,000",
// "I no longer work at that company". No second source for the same name.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { annualSalaryOf, incomeStatus, isVariableIncome } from "../shared/income-status";

const h = vi.hoisted(() => ({ db: { profiles: [] as any[], incomes: [] as any[], paychecks: [] as any[], seq: 0 } }));

vi.mock("../server/storage", () => {
  const db = h.db;
  const explicit: Record<string, any> = {
    getProfiles: async () => db.profiles,
    getSelfProfile: async () => db.profiles.find((p) => p.type === "self"),
    getIncomes: async () => db.incomes,
    createIncome: async (data: any) => {
      const { __allowDuplicate, __requestId, __operationId, ...rest } = data;
      const row = { id: `inc-${++db.seq}`, tags: [], linkedProfiles: [], ...rest };
      db.incomes.push(row);
      return row;
    },
    updateIncome: async (id: string, patch: any) => {
      const r = db.incomes.find((i) => i.id === id);
      if (!r) return undefined;
      const { expectedUpdatedAt, ...rest } = patch;
      Object.assign(r, rest);
      return { ...r };
    },
    linkProfileTo: async () => undefined,
    getPaychecks: async () => db.paychecks,
    createPaycheck: async (p: any) => { const row = { id: `pc-${++db.seq}`, confirmed: false, ...p }; db.paychecks.push(row); return row; },
    confirmPaycheck: async (id: string, actual?: number, day?: string) => {
      const r = db.paychecks.find((p) => p.id === id);
      Object.assign(r, { confirmed: true, received_date: day || "2026-12-01" }, actual != null ? { actual_amount: actual } : {});
      return { ...r };
    },
  };
  const storage = new Proxy(explicit, { get: (t, k: string) => (k in t ? t[k] : k === "then" ? undefined : async () => []) });
  return { storage };
});
vi.mock("@anthropic-ai/sdk", () => ({ default: class { messages = { create: async () => ({ content: [] }) }; } }));

let executeTool: (name: string, input: any, userId?: string) => Promise<any>;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-01T18:00:00Z"));
  h.db.profiles = [{ id: "p-self", name: "Pat", type: "self" }, { id: "p-jane", name: "Jane", type: "person" }];
  h.db.incomes = []; h.db.paychecks = []; h.db.seq = 0;
  ({ executeTool } = await import("../server/ai-engine") as any);
});
afterEach(() => { vi.useRealTimers(); });

describe("chat: income sources", () => {
  it("'I make $85,000 a year and get paid every two weeks' is one salary, $3,269.23 a payment", async () => {
    const r = await executeTool("log_income", { source: "Acme Corp", annualAmount: 85000, frequency: "biweekly", category: "salary" }, "u1");
    expect(r.error).toBeUndefined();
    expect(h.db.incomes).toHaveLength(1);
    expect(h.db.incomes[0]).toMatchObject({ amount: 3269.23, frequency: "biweekly" });
    expect(annualSalaryOf(h.db.incomes[0])).toBe(85000);
  });

  it("a yearly salary with no schedule is paid every two weeks, not once a year", async () => {
    await executeTool("log_income", { source: "Acme Corp", annualAmount: 78000 }, "u1");
    expect(h.db.incomes[0]).toMatchObject({ frequency: "biweekly", amount: 3000 });
  });

  it("'around $200 a day doing deliveries, but it varies' is a daily estimate", async () => {
    await executeTool("log_income", { source: "Deliveries", amount: 200, frequency: "daily", variable: true, kind: "gig" }, "u1");
    expect(h.db.incomes[0]).toMatchObject({ amount: 200, frequency: "daily" });
    expect(isVariableIncome(h.db.incomes[0])).toBe(true);
  });

  it("'Jane makes $4,000 a month' is Jane's", async () => {
    await executeTool("log_income", { source: "Jane's salary", amount: 4000, frequency: "monthly", forProfile: "Jane" }, "u1");
    expect(h.db.incomes[0].linkedProfiles).toEqual(["p-jane"]);
  });

  it("stating the same salary again changes it rather than adding a second source", async () => {
    await executeTool("log_income", { source: "Acme Corp", annualAmount: 85000, frequency: "biweekly" }, "u1");
    const r = await executeTool("log_income", { source: "acme corp", annualAmount: 95000, frequency: "biweekly" }, "u1");
    expect(h.db.incomes).toHaveLength(1);
    expect(r.updatedExisting).toBe(true);
    expect(annualSalaryOf(h.db.incomes[0])).toBe(95000);
  });

  it("'my salary increased to $95,000' re-cuts each payment and answers from the stored row", async () => {
    await executeTool("log_income", { source: "Acme Corp", annualAmount: 85000, frequency: "biweekly" }, "u1");
    const r = await executeTool("update_income", { description: "Acme", changes: { annualAmount: 95000 } }, "u1");
    expect(h.db.incomes[0].amount).toBe(3653.85);
    expect(r.saved).toMatchObject({ yearly: 95000, perPayment: 3653.85, status: "active" });
  });

  it("'I no longer work at that company' ends it today; payments already received stay", async () => {
    await executeTool("log_income", { source: "Acme Corp", annualAmount: 85000, frequency: "biweekly", date: "2026-11-06" }, "u1");
    await executeTool("confirm_paycheck_received", { source: "Acme" }, "u1");
    const r = await executeTool("update_income", { description: "Acme", changes: { status: "ended" } }, "u1");
    expect(r.saved).toMatchObject({ status: "active", stopDay: "2026-12-01" }); // in force from tomorrow
    expect(incomeStatus(h.db.incomes[0], "2026-12-02")).toBe("ended");
    expect(h.db.paychecks.filter((p) => p.confirmed)).toHaveLength(1);
  });

  it("'I received my paycheck today' records it against the one salary, once", async () => {
    await executeTool("log_income", { source: "Acme Corp", annualAmount: 85000, frequency: "biweekly", date: "2026-11-06" }, "u1");
    const r = await executeTool("confirm_paycheck_received", {}, "u1");
    expect(r.error).toBeUndefined();
    // Arrived today; it confirms the pay day still due (Nov 20, two weeks
    // after Nov 6) rather than inventing a payment for today (owner,
    // 2026-12-01: payments are matched to their scheduled dates).
    expect(r.saved).toMatchObject({ source: "Acme Corp", amount: 3269.23, day: "2026-12-01", forPayDay: "2026-11-20" });
    const again = await executeTool("confirm_paycheck_received", {}, "u1");
    expect(again.already).toBe(true);
    expect(h.db.paychecks).toHaveLength(1);
  });

  it("with two active salaries and no name, it asks which", async () => {
    await executeTool("log_income", { source: "Acme Corp", amount: 2000, frequency: "biweekly", category: "salary" }, "u1");
    await executeTool("log_income", { source: "Night Job", amount: 500, frequency: "weekly", category: "salary" }, "u1");
    const r = await executeTool("confirm_paycheck_received", {}, "u1");
    expect(r.error).toMatch(/Which income/);
    expect(h.db.paychecks).toHaveLength(0);
  });
});
