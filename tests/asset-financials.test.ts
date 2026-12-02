// An asset's financial profile (owner, 2026-12-01: "asset financial profiles
// … gross revenue, net cash flow, ROI, total cost of ownership … income
// across multiple assets with explicit allocation … nested assets rolled up";
// "Which assets are costing me more than they're making?"). One computation
// (shared/asset-financials), served by GET /api/assets/financials.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { computeAssetFinancials } from "../shared/asset-financials";
import { incomeLinkShares, withIncomeLinks, isIncomeMarkTag } from "../shared/income-status";
import { startHarness, type Harness } from "./helpers/route-harness";

const TODAY = "2026-12-10";
const deliveries = (tags: string[]) => ({ id: "inc-del", description: "Deliveries", amount: 1000, frequency: "monthly", date: "2026-01-05", tags });
const got = (day: string, amount: number) => ({ id: `pc-${day}`, source: "Deliveries", amount: 1000, actual_amount: amount, expected_date: day, received_date: day, confirmed: true, notes: "income:inc-del" });
const paid = ["2026-10-05", "2026-11-05", "2026-12-05"].map((d) => got(d, 1000));

describe("an income's share of each linked record", () => {
  it("is split evenly unless a share is stated; a stated share keeps the rest for the others", () => {
    expect(Object.fromEntries(incomeLinkShares({ tags: ["income-link:a", "income-link:b"] }))).toEqual({ a: 0.5, b: 0.5 });
    const tags = withIncomeLinks(["income-link:a", "income-link:b", "income-link:c"], { shares: { a: 60 } });
    expect(Object.fromEntries(incomeLinkShares({ tags }))).toEqual({ a: 0.6, b: 0.2, c: 0.2 });
  });
  it("never counts the income more than once: shares over 100% are scaled down", () => {
    const tags = withIncomeLinks(["income-link:a", "income-link:b"], { shares: { a: 90, b: 90 } });
    const s = incomeLinkShares({ tags });
    expect(s.get("a")! + s.get("b")!).toBeCloseTo(1, 10);
  });
  it("a share is a mark, not a label, and unlinking a record drops its share", () => {
    const tags = withIncomeLinks(["income-link:a", "income-link:b"], { shares: { a: 70 } });
    expect(tags.filter((t) => t.startsWith("income-share:")).every(isIncomeMarkTag)).toBe(true);
    expect(withIncomeLinks(tags, { linkIds: ["b"] }).some((t) => t.startsWith("income-share:a:"))).toBe(false);
  });
});

describe("computeAssetFinancials", () => {
  const car = { id: "car", name: "Honda CR-V", currentValue: 18000, purchasePrice: 24000 };
  const van = { id: "van", name: "Van", currentValue: 9000, purchasePrice: 10000 };

  it("revenue is received money by share; costs are linked expenses; net, ROI and cost of ownership follow", () => {
    const m = computeAssetFinancials({
      assets: [car, van],
      incomes: [deliveries(withIncomeLinks(["income-link:car", "income-link:van"], { shares: { car: 75 } }))],
      paychecks: paid,
      expenses: [
        { id: "gas", amount: 200, date: "2026-11-12", linkedProfiles: ["car"] },
        { id: "ins", amount: 1200, date: "2026-03-01", linkedProfiles: ["car"] },
        { id: "old", amount: 500, date: "2025-08-01", linkedProfiles: ["car"] },
      ],
      today: TODAY,
    });
    const c = m.get("car")!;
    expect(c.own.revenueYear).toBe(2250);           // 3 × $1,000 × 75%
    expect(c.own.costsYear).toBe(1400);
    expect(c.own.netYear).toBe(850);
    expect(c.own.costsAllTime).toBe(1900);
    expect(c.own.expectedMonthlyIncome).toBe(750);
    expect(c.valueChange).toBe(-6000);
    // (net all time 2,250 − 1,900 = 350, + value change −6,000) ÷ 24,000
    expect(c.roiPct).toBe(-23.54);
    expect(c.totalCostOfOwnership).toBe(24000 + 1900 - 18000);
    expect(c.verdict).toBe("earning");
    // The van has the other 25% — the income is counted once across both.
    expect(m.get("van")!.own.revenueYear).toBe(750);
    // The month it arrived, in the last 12 months.
    expect(c.own.months.at(-1)).toMatchObject({ month: "2026-12", revenue: 750 });
    expect(c.own.months).toHaveLength(12);
    expect(c.own.months.find((x) => x.month === "2026-11")).toMatchObject({ revenue: 750, costs: 200, net: 550 });
  });

  it("an asset with costs and no income is costing more than it makes", () => {
    const m = computeAssetFinancials({ assets: [van], incomes: [], paychecks: [], expenses: [{ amount: 300, date: "2026-05-01", linkedProfiles: ["van"] }], today: TODAY });
    expect(m.get("van")!.verdict).toBe("costing");
    expect(m.get("van")!.own.projectedNext12).toBe(-300);
  });

  it("nested assets roll up into their parent, and an expense on both counts once, on the deepest", () => {
    const house = { id: "house", name: "Rental", currentValue: 300000, purchasePrice: 250000 };
    const unit = { id: "unit", name: "Unit A", parentProfileId: "house", currentValue: null, purchasePrice: null };
    const rent = { id: "inc-rent", description: "Rent A", amount: 2500, frequency: "monthly", date: "2026-01-01", tags: ["income-link:unit"] };
    const m = computeAssetFinancials({
      assets: [house, unit],
      incomes: [rent],
      paychecks: [{ id: "r", source: "Rent A", amount: 2500, actual_amount: 2500, expected_date: "2026-12-01", received_date: "2026-12-01", confirmed: true, notes: "income:inc-rent" }],
      expenses: [
        { id: "roof", amount: 5000, date: "2026-04-01", linkedProfiles: ["house"] },
        { id: "paint", amount: 800, date: "2026-06-01", linkedProfiles: ["house", "unit"] },
      ],
      today: TODAY,
    });
    expect(m.get("unit")!.own).toMatchObject({ revenueYear: 2500, costsYear: 800 });
    expect(m.get("house")!.own).toMatchObject({ revenueYear: 0, costsYear: 5000 });
    expect(m.get("house")!.total).toMatchObject({ revenueYear: 2500, costsYear: 5800, netYear: -3300 });
    expect(m.get("house")!.childIds).toEqual(["unit"]);
  });
});

describe("routes", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness({
      profiles: [
        { id: "car", name: "Honda CR-V", type: "vehicle", fields: { purchasePrice: 24000, currentValue: 18000 } },
        { id: "van", name: "Van", type: "vehicle", fields: {} },
        { id: "p-self", name: "Pat", type: "self", fields: {} },
      ],
      incomes: [deliveries(["income-link:car", "income-link:van"])],
      expenses: [{ id: "gas", amount: 200, date: "2026-11-12", linkedProfiles: ["car"], description: "Gas", category: "transportation", tags: [] }],
      paychecks: paid,
    } as any);
  });
  afterAll(async () => { await h.close(); });

  it("GET /api/assets/financials answers every asset, or one by id", async () => {
    const all = await h.api("GET", "/api/assets/financials");
    expect(all.status).toBe(200);
    expect(all.data.rows.map((r: any) => r.name).sort()).toEqual(["Honda CR-V", "Van"]);
    const one = await h.api("GET", "/api/assets/financials?id=car");
    expect(one.data).toMatchObject({ name: "Honda CR-V", purchasePrice: 24000, currentValue: 18000 });
    expect(one.data.incomes[0].share).toBe(0.5);
    expect((await h.api("GET", "/api/assets/financials?id=p-self")).status).toBe(404);
  });

  it("a share is set on the stored income, only for a linked record, from 0 to 100", async () => {
    expect((await h.api("POST", "/api/incomes/inc-del/links", { shares: { car: 80 } })).status).toBe(200);
    expect(h.db.incomes[0].tags).toContain("income-share:car:80");
    expect((await h.api("GET", "/api/assets/financials?id=car")).data.incomes[0].share).toBe(0.8);
    expect((await h.api("POST", "/api/incomes/inc-del/links", { shares: { car: 120 } })).status).toBe(400);
    expect((await h.api("POST", "/api/incomes/inc-del/links", { shares: { "p-self": 10 } })).status).toBe(400);
    expect((await h.api("POST", "/api/incomes/inc-del/links", { shares: { car: null } })).status).toBe(200);
    expect(h.db.incomes[0].tags.some((t: string) => t.startsWith("income-share:"))).toBe(false);
  });
});
