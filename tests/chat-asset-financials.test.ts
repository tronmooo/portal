// Chat answers asset-profitability questions from the same computation as the
// asset page (shared/asset-financials), and links an income to several assets
// with the split the person states (owner, 2026-12-01: "How profitable is my
// delivery business after vehicle expenses?", "How much income does each of
// my assets generate?", "Which assets are costing me more than they're
// making?", "income across multiple assets with explicit allocation").
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

const h = vi.hoisted(() => ({ db: { profiles: [] as any[], incomes: [] as any[], paychecks: [] as any[], expenses: [] as any[], seq: 0 } }));

vi.mock("../server/storage", () => {
  const db = h.db;
  const explicit: Record<string, any> = {
    getProfiles: async () => db.profiles,
    getSelfProfile: async () => db.profiles.find((p) => p.type === "self"),
    getIncomes: async () => db.incomes,
    getExpenses: async () => db.expenses,
    getPaychecks: async () => db.paychecks,
    listAssetValuations: async () => ({}),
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
  };
  const storage = new Proxy(explicit, { get: (t, k: string) => (k in t ? t[k] : k === "then" ? undefined : async () => []) });
  return { storage };
});
vi.mock("@anthropic-ai/sdk", () => ({ default: class { messages = { create: async () => ({ content: [] }) }; } }));

let executeTool: (name: string, input: any, userId?: string) => Promise<any>;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-10T18:00:00Z"));
  h.db.profiles = [
    { id: "p-self", name: "Pat", type: "self", fields: {} },
    { id: "car", name: "Honda CR-V", type: "vehicle", fields: { purchasePrice: 24000, currentValue: 18000 } },
    { id: "boat", name: "Boat", type: "vehicle", fields: { purchasePrice: 15000, currentValue: 12000 } },
    { id: "van", name: "Work Van", type: "vehicle", fields: {} },
  ];
  h.db.incomes = [{ id: "inc-del", description: "Deliveries", amount: 1000, frequency: "monthly", date: "2026-01-05", tags: ["income-link:car"] }];
  h.db.paychecks = ["2026-11-05", "2026-12-05"].map((d) => ({ id: `pc-${d}`, source: "Deliveries", amount: 1000, actual_amount: 1000, expected_date: d, received_date: d, confirmed: true, notes: "income:inc-del" }));
  h.db.expenses = [
    { id: "gas", amount: 300, date: "2026-11-20", linkedProfiles: ["car"], tags: [] },
    { id: "slip", amount: 900, date: "2026-06-01", linkedProfiles: ["boat"], tags: [] },
  ];
  h.db.seq = 0;
  ({ executeTool } = await import("../server/ai-engine") as any);
});
afterEach(() => { vi.useRealTimers(); });

describe("chat: get_asset_financials", () => {
  it("'How profitable is my delivery business after vehicle expenses?' — the car's income less its costs", async () => {
    const r = await executeTool("get_asset_financials", { assetName: "Honda CR-V" }, "u1");
    expect(r.error).toBeUndefined();
    expect(r.assets).toHaveLength(1);
    expect(r.assets[0]).toMatchObject({ name: "Honda CR-V", incomeThisYear: 2000, costsThisYear: 300, netThisYear: 1700, valueChange: -6000 });
    expect(r.assets[0].months).toHaveLength(12);
  });

  it("'Which assets are costing me more than they're making?' names them; a question writes nothing", async () => {
    const before = JSON.stringify(h.db);
    const r = await executeTool("get_asset_financials", {}, "u1");
    expect(r.costingMoreThanTheyMake).toEqual(["Boat"]);
    expect(r.assets.map((a: any) => a.name).sort()).toEqual(["Boat", "Honda CR-V", "Work Van"]);
    expect(JSON.stringify(h.db)).toBe(before);
  });

  it("an asset that is not on file is said, with the ones that are", async () => {
    const r = await executeTool("get_asset_financials", { assetName: "Yacht" }, "u1");
    expect(r.error).toMatch(/Yacht/);
    expect(r.assets).toContain("Boat");
  });

  it("'60% from the Honda, 40% from the van' links both with that split", async () => {
    const r = await executeTool("update_income", { description: "Deliveries", changes: { linkTo: ["Work Van"], linkShares: [40] } }, "u1");
    expect(r.error).toBeUndefined();
    expect(h.db.incomes[0].tags).toEqual(expect.arrayContaining(["income-link:car", "income-link:van", "income-share:van:40"]));
    const fin = await executeTool("get_asset_financials", {}, "u1");
    const car = fin.assets.find((a: any) => a.name === "Honda CR-V");
    const van = fin.assets.find((a: any) => a.name === "Work Van");
    expect(car.incomeThisYear + van.incomeThisYear).toBe(2000);
    expect(van.incomeThisYear).toBe(800);
  });
});
