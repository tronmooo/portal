// Cross-feature agreement (owner mandate 2026-12-01, §6): what the bills
// cost a month is ONE number — the dashboard tile (getStats), the Finance
// cash flow (getDashboardEnhanced) and chat's summary. Before, chat summed
// the raw amounts (a weekly $10 bill counted $10, a paused one counted), and
// the stats tile counted only monthly/biweekly/weekly bills at face value.
import { describe, it, expect } from "vitest";
import { requestStorageContext, MemStorage } from "../server/storage";
import { executeTool } from "../server/ai-engine";
import { monthlyObligationsTotal } from "../shared/obligation-windows";

const run = <T,>(s: MemStorage, fn: () => Promise<T>) =>
  new Promise<T>((resolve, reject) => requestStorageContext.run(s, () => fn().then(resolve, reject)));

describe("the monthly cost of the bills agrees on every surface", () => {
  it("tile, Finance and chat show the same figure; paused bills cost nothing; cadence is converted", async () => {
    const s = new MemStorage();
    (s as any)._timezone = "UTC";
    const due = "2026-12-15";
    await s.createObligation({ name: "Rent", amount: 1200, frequency: "monthly", category: "housing", nextDueDate: due } as any);
    await s.createObligation({ name: "Dog walker", amount: 30, frequency: "weekly", category: "other", nextDueDate: due } as any);
    await s.createObligation({ name: "Insurance", amount: 600, frequency: "yearly", category: "insurance", nextDueDate: due } as any);
    const gym = await s.createObligation({ name: "Paused gym", amount: 50, frequency: "monthly", category: "health", nextDueDate: due } as any);
    await s.updateObligation(gym.id, { status: "paused" } as any);
    expect((await s.getObligations()).find((o: any) => o.id === gym.id)?.status).toBe("paused");

    const expected = 1200 + 30 * 52 / 12 + 600 / 12;
    expect(monthlyObligationsTotal(await s.getObligations())).toBeCloseTo(expected, 6);

    const stats: any = await run(s, () => s.getStats());
    const enhanced: any = await run(s, () => s.getDashboardEnhanced());
    const summary: any = await run(s, () => executeTool("get_summary", { entity_type: "obligations" }, "u-1"));

    expect(stats.monthlyObligationTotal).toBeCloseTo(expected, 6);
    expect(enhanced.financeSnapshot.monthlyObligationTotal).toBe(Math.round(expected));
    expect(summary.obligations.monthlyTotal).toBeCloseTo(expected, 6);
  });
});
