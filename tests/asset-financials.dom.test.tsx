// @vitest-environment jsdom
//
// The asset page's Financials → Income section draws the server's financial
// profile (GET /api/assets/financials) — never its own sums (Rule 1) — and a
// failed read is an error with a retry, never zeros (Rule 7). Its share of an
// income linked to several assets is changed on the stored income.
import React from "react";
import { describe, it, expect, afterEach, vi } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { computeAssetFinancials } from "../shared/asset-financials";

const TODAY = new Date().toLocaleDateString("en-CA");
const ym = TODAY.slice(0, 7);
const income = { id: "inc-del", description: "Deliveries", amount: 1000, frequency: "monthly", date: `${ym}-01`, tags: ["income-link:car", "income-link:van"] };
const paycheck = { id: "pc", source: "Deliveries", amount: 1000, actual_amount: 1000, expected_date: `${ym}-01`, received_date: `${ym}-01`, confirmed: true, notes: "income:inc-del" };
const fin = computeAssetFinancials({
  assets: [{ id: "car", name: "Honda CR-V", currentValue: 18000, purchasePrice: 24000 }, { id: "van", name: "Van", currentValue: null, purchasePrice: null }],
  incomes: [income], paychecks: [paycheck], expenses: [{ amount: 100, date: TODAY, linkedProfiles: ["car"] }], today: TODAY,
}).get("car")!;

const h = vi.hoisted(() => ({ calls: [] as Array<[string, string, any]>, failFin: false }));
vi.mock("@/lib/queryClient", () => {
  const { QueryClient } = require("@tanstack/react-query");
  return {
    queryClient: new QueryClient(),
    apiRequest: vi.fn(async (method: string, url: string, body?: any) => {
      h.calls.push([method, url, body]);
      if (url.startsWith("/api/assets/financials")) {
        if (h.failFin) throw new Error("500: boom");
        return { json: async () => fin };
      }
      if (url === "/api/incomes") return { json: async () => [income] };
      if (url === "/api/paychecks") return { json: async () => [paycheck] };
      return { json: async () => ({ ok: true }) };
    }),
  };
});
vi.mock("wouter", () => ({ Link: ({ children }: any) => <>{children}</>, useLocation: () => ["/", vi.fn()] }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));

import { AssetIncomeSection } from "../client/src/components/asset/AssetIncomeSection";

afterEach(() => { cleanup(); h.calls = []; h.failFin = false; });
const wrap = (ui: React.ReactElement) => render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{ui}</QueryClientProvider>);

describe("asset Financials: the income section", () => {
  it("shows the server's figures: income by share, costs, net, value change, ROI, cost of ownership", async () => {
    wrap(<AssetIncomeSection assetId="car" assetName="Honda CR-V" />);
    await screen.findByTestId("asset-financials");
    expect(screen.getByTestId("fin-revenue-year").textContent).toContain("$500");
    expect(screen.getByTestId("fin-costs-year").textContent).toContain("$100");
    expect(screen.getByTestId("fin-net-year").textContent).toContain("$400");
    expect(screen.getByTestId("fin-value-change").textContent).toContain("−$6,000");
    expect(screen.getByTestId("fin-roi").textContent).toContain(`${fin.roiPct}%`);
    expect(screen.getByTestId("fin-tco").textContent).toContain("$6,100");
    expect(screen.getByTestId("asset-income-share-inc-del").textContent).toContain("50%");
  });

  it("changing the share writes it on the income, for this asset only", async () => {
    wrap(<AssetIncomeSection assetId="car" assetName="Honda CR-V" />);
    fireEvent.click(await screen.findByTestId("asset-income-share-inc-del"));
    fireEvent.change(screen.getByTestId("asset-income-share-input-inc-del"), { target: { value: "70" } });
    fireEvent.click(screen.getByTestId("asset-income-share-save-inc-del"));
    await waitFor(() => expect(h.calls.some(([m, u]) => m === "POST" && u === "/api/incomes/inc-del/links")).toBe(true));
    expect(h.calls.find(([m, u]) => m === "POST" && u === "/api/incomes/inc-del/links")![2]).toEqual({ shares: { car: 70 } });
  });

  it("a failed read is an error with a retry, never zeros", async () => {
    h.failFin = true;
    wrap(<AssetIncomeSection assetId="car" assetName="Honda CR-V" />);
    await screen.findByText(/Couldn't load this asset's income/);
    expect(screen.queryByTestId("asset-financials")).toBeNull();
  });
});
