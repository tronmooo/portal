// @vitest-environment jsdom
//
// Owner, 2026-12-01 (Finance tab on Dec 1): "cash flow and income should not
// be zeros because there's an income source … why is the savings rate zero".
// OUT counted every bill still due this month while IN counted only income
// already received, so with $9,750 a month of income set up the tab read
// Income $0, Cash Flow −$1,346, Savings rate —. Every surface now reads the
// month through shared/month-cash-flow.
import React from "react";
import { describe, it, expect, afterEach, vi } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import { monthCashFlow } from "../shared/month-cash-flow";
import { MoneyOverview } from "../client/src/components/finance/MoneyOverview";
import { SavingsRatePopup } from "../client/src/components/finance/MoneyPopups";

vi.mock("wouter", () => ({ Link: ({ children }: any) => <>{children}</>, useLocation: () => ["/", vi.fn()] }));
class RO { observe() {} unobserve() {} disconnect() {} }
(globalThis as any).ResizeObserver = (globalThis as any).ResizeObserver || RO;
afterEach(cleanup);

// The owner's snapshot on Dec 1.
const DEC1 = { monthlyIncome: 0, projectedIncome: 9750, totalMonthlySpend: 50, unpaidBillsThisMonth: 1296 };

describe("the month's cash flow", () => {
  it("compares the month's expected income with its whole outflow", () => {
    expect(monthCashFlow(DEC1)).toEqual({
      receivedIn: 0, expectedIn: 9750, stillExpectedIn: 9750,
      spent: 50, billsDue: 1296, out: 1346, net: 8404, savingsRatePct: 86,
    });
  });

  it("received income above the projection is never lost; no income is no rate", () => {
    expect(monthCashFlow({ ...DEC1, monthlyIncome: 11000 }).expectedIn).toBe(11000);
    expect(monthCashFlow({ totalMonthlySpend: 50 }).savingsRatePct).toBeNull();
    // An older payload with no projection keeps the received figure.
    expect(monthCashFlow({ monthlyIncome: 500, totalMonthlySpend: 100 }).expectedIn).toBe(500);
  });
});

describe("the Finance tab's cards and the savings popup", () => {
  it("show the month's income, cash flow and savings rate — not zeros", () => {
    const cf = monthCashFlow(DEC1);
    render(<MoneyOverview netWorth={0} assets={0} liabilities={0} momPct={null} nwSeries={[]}
      cashIn={cf.expectedIn} cashOut={cf.out} spendMtd={cf.spent} incomeMtd={cf.expectedIn}
      savingsRatePct={cf.savingsRatePct} incomeParts="$0 received · $9,750 still expected"
      budgets={[]} assetBreakdown={[]} liabilityBreakdown={[]} monthLabel="DEC" />);
    expect(screen.getByTestId("money-income").textContent).toContain("$9,750");
    expect(screen.getByTestId("money-income").textContent).toContain("$0 received");
    expect(screen.getByTestId("money-savings").textContent).toContain("86%");
    expect(document.body.textContent).toContain("+$8,404");
  });

  it("the savings popup reads the same 86%", () => {
    const cf = monthCashFlow(DEC1);
    render(<SavingsRatePopup open onOpenChange={() => {}} incomeMtd={cf.expectedIn} spendMtd={cf.out} />);
    expect(screen.getByTestId("popup-savings").textContent).toContain("86%");
  });
});
