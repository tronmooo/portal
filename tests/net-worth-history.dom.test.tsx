// @vitest-environment jsdom
//
// The Net Worth popup and the Finance Net Worth card draw the server's ONE
// net-worth history (shared/net-worth-history): "Insufficient history" with
// no percentage when the month's start cannot be measured; otherwise the %,
// the $ change and what moved it; the graph's last point is the headline.
import React from "react";
import { describe, it, expect, beforeEach, vi } from "vitest";
import { render, screen, cleanup, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const { apiRequest, payloads } = vi.hoisted(() => ({
  payloads: {} as Record<string, any>,
  apiRequest: vi.fn(),
}));
vi.mock("@/lib/queryClient", async () => {
  const { QueryClient } = await import("@tanstack/react-query");
  return { queryClient: new QueryClient(), apiRequest, BROWSER_TIMEZONE: "America/Los_Angeles" };
});
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("wouter", () => ({ Link: ({ children }: any) => <>{children}</>, useLocation: () => ["/", vi.fn()] }));

class ResizeObserverStub { observe() {} unobserve() {} disconnect() {} }
(globalThis as any).ResizeObserver = (globalThis as any).ResizeObserver || ResizeObserverStub;

import { NetWorthPopup } from "../client/src/components/dashboard/HeroKPIPopups";
import { MoneyOverview } from "../client/src/components/finance/MoneyOverview";

const ok = (body: any) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

const breakdown0 = { valuation: 0, debtPaydown: 0, newAssets: 0, newDebt: 0, ownership: 0 };
const insufficient = (start: string) => ({ start, end: "2026-11-20", startNetWorth: 350_000, endNetWorth: 350_000, delta: null, pct: null, status: "insufficient-history", label: "Insufficient history", breakdown: breakdown0, assumedShare: 0.9 });
const okChange = (start: string, startNW: number, label: string, b = breakdown0) => ({
  start, end: "2026-11-20", startNetWorth: startNW, endNetWorth: 350_000, delta: 350_000 - startNW,
  pct: ((350_000 - startNW) / startNW) * 100, status: "ok", label, breakdown: b, assumedShare: 0,
});

function snapshot(netWorthChange: any) {
  return {
    financeSnapshot: {
      totalAssetValue: 360_000, totalLiabilities: 10_000,
      assetBreakdown: [{ id: "h", name: "House", type: "property", grossValue: 360_000, share: 100, value: 360_000 }],
      liabilityBreakdown: [{ id: "l", name: "Loan", type: "liability", grossValue: 10_000, share: 100, value: 10_000 }],
      netWorthChange,
    },
  };
}

function mount() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <NetWorthPopup open onOpenChange={() => {}} filterMode="everyone" filterIds={[]} />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  cleanup();
  apiRequest.mockReset();
  apiRequest.mockImplementation(async (_m: string, url: string) => {
    if (url.startsWith("/api/net-worth/history")) return ok(payloads.history);
    if (url.startsWith("/api/dashboard-enhanced")) return ok(payloads.enhanced);
    if (url.startsWith("/api/profiles")) return ok([]);
    return ok([]);
  });
});

describe("Net Worth popup", () => {
  it("says Insufficient history — no percentage, no dollar change — when the month cannot be measured", async () => {
    payloads.enhanced = snapshot(insufficient("2026-10-31"));
    payloads.history = {
      source: "reconstructed", today: "2026-11-20",
      rows: [
        { snapshotDate: "2026-11-20", netWorth: 350_000, assetsTotal: 360_000, liabilitiesTotal: 10_000, assumedShare: 0, status: "ok" },
        { snapshotDate: "2026-10-31", netWorth: 350_000, assetsTotal: 360_000, liabilitiesTotal: 10_000, assumedShare: 0.9, status: "insufficient-history" },
      ],
      changes: { month: insufficient("2026-10-31"), "1m": insufficient("2026-10-21"), "3m": insufficient("2026-08-22"), "1y": insufficient("2025-11-20"), all: insufficient("2026-10-31") },
    };
    mount();
    const box = await screen.findByTestId("nw-month-change");
    expect(box.textContent).toContain("Insufficient history");
    expect(box.textContent).not.toMatch(/%/);
    expect(box.textContent).not.toMatch(/\$/);
    expect(screen.queryByTestId("nw-breakdown")).toBeNull();
    expect((await screen.findByTestId("nw-range-change")).textContent).toContain("Insufficient history");
  });

  it("shows the month's % and $ change and what moved it, from the server's change", async () => {
    const month = okChange("2026-10-31", 300_000, "this month", { valuation: 45_000, debtPaydown: 5_000, newAssets: 0, newDebt: 0, ownership: 0 });
    payloads.enhanced = snapshot(month);
    payloads.history = {
      source: "reconstructed", today: "2026-11-20",
      rows: [
        { snapshotDate: "2026-11-20", netWorth: 350_000, assetsTotal: 360_000, liabilitiesTotal: 10_000, assumedShare: 0, status: "ok" },
        { snapshotDate: "2026-10-31", netWorth: 300_000, assetsTotal: 315_000, liabilitiesTotal: 15_000, assumedShare: 0, status: "ok" },
        { snapshotDate: "2026-10-21", netWorth: 280_000, assetsTotal: 295_000, liabilitiesTotal: 15_000, assumedShare: 0, status: "ok" },
      ],
      changes: { month, "1m": okChange("2026-10-21", 280_000, "past 30 days"), "3m": okChange("2026-10-21", 280_000, "past 3 months"), "1y": okChange("2026-10-21", 280_000, "past year"), all: okChange("2026-10-21", 280_000, "since Oct 21") },
    };
    mount();
    const box = await screen.findByTestId("nw-month-change");
    await waitFor(() => expect(box.textContent).toContain("16.7%"));
    expect(box.textContent).toContain("+$50,000 this month");
    expect(screen.getByTestId("nw-breakdown").textContent).toBe("Valuation +$45,000 · Debt paid +$5,000");
    // The 1M range: its own start and its own figure (25%), not the month's.
    expect((await screen.findByTestId("nw-range-change")).textContent).toBe("+$70,000 past 30 days (+25.0%)");
  });
});

describe("a change the server could not compute (Rule 7)", () => {
  it("the popup says Couldn't load with a retry, and still shows the net worth", async () => {
    payloads.enhanced = snapshot({ status: "error", message: "Couldn't load the net worth history" });
    payloads.history = { source: "reconstructed", today: "2026-11-20", rows: [], changes: null };
    mount();
    const box = await screen.findByTestId("nw-month-change-error");
    expect(box.textContent).toContain("Couldn't load");
    expect(box.querySelector("button")?.textContent).toBe("Retry");
    expect(screen.queryByText(/Insufficient history/)).toBeNull();
    expect(screen.getAllByText("$350,000").length).toBeGreaterThan(0);
  });

  it("the Finance card says Couldn't load, not a %", () => {
    render(
      <MoneyOverview netWorth={350_000} assets={360_000} liabilities={10_000} momPct={null} nwChangeFailed nwSeries={[]}
        cashIn={0} cashOut={0} spendMtd={0} spendTrendPct={null} budgets={[]} assetBreakdown={[]} liabilityBreakdown={[]} monthLabel="Nov" {...({} as any)} />,
    );
    expect(screen.getByTestId("money-networth").textContent).toContain("Couldn't load");
  });
});

describe("Finance Net Worth card", () => {
  it("reads Insufficient history instead of a month %", () => {
    render(
      <MoneyOverview netWorth={350_000} assets={360_000} liabilities={10_000} momPct={null} nwInsufficient nwSeries={[350_000, 350_000]}
        cashIn={0} cashOut={0} spendMtd={0} spendTrendPct={null} budgets={[]} assetBreakdown={[]} liabilityBreakdown={[]} monthLabel="Nov" {...({} as any)} />,
    );
    const card = screen.getByTestId("money-networth");
    expect(card.textContent).toContain("Insufficient history");
    expect(card.textContent).not.toMatch(/% mo/);
  });
});
