// @vitest-environment jsdom
//
// The asset's Financials tab shows market value, financing debt, net equity,
// operating costs, income, cash flow, cost of ownership and tasks from the
// server's one computation (shared/asset-relationships via
// GET /api/assets/financials) — insurance never reduces equity (owner,
// 2026-12-02). A failed read is an error with a retry (Rule 7).
import React from "react";
import { describe, it, expect, afterEach, vi } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { computeAssetFinancials } from "../shared/asset-financials";

const fin = computeAssetFinancials({
  assets: [{ id: "moto", name: "Harley", currentValue: 12000, purchasePrice: 14000 }],
  incomes: [], paychecks: [], expenses: [],
  liabilityLinks: [
    { id: "k1", liabilityProfileId: "loan", assetProfileId: "moto", role: "financing" },
    { id: "k2", liabilityProfileId: "ins", assetProfileId: "moto", role: "collateral" },
  ],
  liabilities: [
    { id: "loan", name: "Harley Loan", type: "liability", type_key: "auto_loan", fields: { balance: 9000, interestRate: 7, _interestRateUnit: "percent", monthlyPayment: 180 } },
    { id: "ins", name: "Harley Insurance", type: "liability", type_key: "insurance", fields: { amount: 95, frequency: "monthly" } },
  ],
  today: "2026-12-02",
}).get("moto")!;

const h = vi.hoisted(() => ({ fail: false }));
vi.mock("@/lib/queryClient", () => ({
  apiRequest: vi.fn(async (_m: string, url: string) => {
    if (url.startsWith("/api/assets/financials")) {
      if (h.fail) throw new Error("500: boom");
      return { json: async () => fin };
    }
    return { json: async () => ({}) };
  }),
}));
vi.mock("wouter", () => ({ useLocation: () => ["/", vi.fn()] }));
vi.mock("@/lib/open-tasks", () => ({ openTasksPage: vi.fn() }));

import { AssetPositionSection } from "../client/src/components/asset/AssetPositionSection";

afterEach(() => { cleanup(); h.fail = false; });
const wrap = (ui: React.ReactElement) => render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{ui}</QueryClientProvider>);

describe("asset Financials: ownership & cash flow", () => {
  it("only the loan is subtracted; the insurance is an operating cost", async () => {
    wrap(<AssetPositionSection assetId="moto" assetName="Harley" tasks={[{ id: "t1", title: "Change the oil", status: "open", dueDate: "2027-03-01" }, { id: "t2", title: "Done thing", status: "done" }]} />);
    await screen.findByTestId("pos-net-equity");
    expect(screen.getByTestId("pos-market-value").textContent).toContain("$12,000");
    expect(screen.getByTestId("pos-financing-debt").textContent).toContain("$9,000");
    expect(screen.getByTestId("pos-net-equity").textContent).toContain("$3,000");
    expect(screen.getByTestId("pos-operating").textContent).toContain("$95");
    expect(screen.getByTestId("pos-cash-flow").textContent).toContain("−$275");
    expect(screen.getByTestId("pos-cost-of-ownership").textContent).toContain("$147.50");
    expect(screen.getByTestId("asset-position-link-ins").textContent).toContain("Operating cost");
    expect(screen.getByTestId("asset-position-link-loan").textContent).toContain("Financing debt");
    expect(screen.getByTestId("asset-position-task-t1").textContent).toContain("Change the oil");
    expect(screen.queryByTestId("asset-position-task-t2")).toBeNull();
  });

  it("a failed read is an error with a retry, never zeros", async () => {
    h.fail = true;
    wrap(<AssetPositionSection assetId="moto" assetName="Harley" />);
    expect((await screen.findByTestId("asset-position-retry")).textContent).toBe("Retry");
    expect(screen.queryByTestId("pos-net-equity")).toBeNull();
  });
});
