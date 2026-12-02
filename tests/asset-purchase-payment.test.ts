// The cash paid when an asset was bought (owner, 2026-12-02: "I put $2000
// down on the motorcycle. I obviously spent $2000 but there's no … expense for
// $2000"; "yes, spending this month"). server/asset-purchase over the real
// routes: the suggestion is price − what its loans financed, recording writes
// ONE expense that counts as spending on its day, and the same request twice
// is one expense.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { startHarness, type Harness } from "./helpers/route-harness";
import { cashFlowForPeriod } from "../shared/cash-flow-period";


describe("recording a down payment", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness({
      profiles: [
        { id: "moto", name: "Used Motorcycle", type: "vehicle", type_key: "vehicle", fields: { purchasePrice: 8500 } },
        { id: "loan", name: "Motorcycle Auto Loan", type: "liability", type_key: "auto_loan", parentProfileId: "moto", fields: { balance: 6500, originalBalance: 6500 } },
        { id: "p-self", name: "Pat", type: "self", fields: {} },
      ],
      expenses: [],
    } as any);
  });
  afterAll(async () => { await h.close(); });

  it("suggests price − financed: $8,500 − $6,500 = $2,000, not yet recorded", async () => {
    const r = await h.api("GET", "/api/assets/moto/purchase-payment");
    expect(r.status).toBe(200);
    expect(r.data).toMatchObject({ purchasePrice: 8500, financed: 6500, suggested: 2000, recorded: null });
  });

  it("records ONE expense linked to the asset; it is spending on its day", async () => {
    // No day given: today in the person's zone (the server's).
    const r = await h.api("POST", "/api/assets/moto/purchase-payment", { amount: 2000, kind: "down_payment" });
    expect(r.status).toBe(201);
    const e = h.db.expenses.find((x: any) => (x.tags || []).includes("asset-purchase:moto:down_payment"));
    expect(e).toMatchObject({ amount: 2000, category: "vehicle", linkedProfiles: ["moto"], description: "Down payment — Used Motorcycle" });
    expect(cashFlowForPeriod("month", { incomes: [], paychecks: [], expenses: h.db.expenses, obligations: [], today: e.date }).spent).toBe(2000);
    // Asked again: the same expense, nothing new.
    const again = await h.api("POST", "/api/assets/moto/purchase-payment", { amount: 2000, kind: "down_payment" });
    expect(again.status).toBe(200);
    expect(again.data.existing).toBe(true);
    expect(h.db.expenses.filter((x: any) => (x.tags || []).some((t: string) => t.startsWith("asset-purchase:moto:")))).toHaveLength(1);
    expect((await h.api("GET", "/api/assets/moto/purchase-payment")).data.recorded).toMatchObject({ amount: 2000 });
  });

  it("refuses what is not an asset, a non-positive amount and a future day", async () => {
    expect((await h.api("POST", "/api/assets/p-self/purchase-payment", { amount: 5 })).status).toBe(404);
    expect((await h.api("POST", "/api/assets/moto/purchase-payment", { amount: 0, kind: "cash_purchase" })).status).toBe(400);
    expect((await h.api("POST", "/api/assets/moto/purchase-payment", { amount: 5, kind: "cash_purchase", date: "2999-01-01" })).status).toBe(400);
  });
});
