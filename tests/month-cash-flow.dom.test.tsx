// @vitest-environment jsdom
//
// The Finance tab's money, everything ON ITS DAY (owner, 2026-12-02: "expected
// paychecks should only take in consideration the cash flow of the month …
// only be accounted for when the month comes and they get the paycheck or if
// it's due on the 29th I want to show up on the 29th the assumed income";
// "a 30 / 90 / 1 year cash flow … that filter for the finance tab in general
// and all time"; "I put $2000 down on the motorcycle … yes, spending this
// month"). This replaces 2026-12-01's rule ("the month's EXPECTED income
// against its whole outflow"), which counted a $2,000 paycheck due Dec 9 on
// Dec 1 and showed it with no source to explain it.
//
// One computation (shared/cash-flow-period) feeds the server's snapshot
// (shared/month-cash-flow reads it) and every period on the Finance tab.
import React from "react";
import { describe, it, expect, afterEach, vi } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import { cashFlowForPeriod, cashFlowSummary, periodStart } from "../shared/cash-flow-period";
import { monthCashFlow } from "../shared/month-cash-flow";
import { MoneyOverview } from "../client/src/components/finance/MoneyOverview";
import { SavingsRatePopup } from "../client/src/components/finance/MoneyPopups";

vi.mock("wouter", () => ({ Link: ({ children }: any) => <>{children}</>, useLocation: () => ["/", vi.fn()] }));
class RO { observe() {} unobserve() {} disconnect() {} }
(globalThis as any).ResizeObserver = (globalThis as any).ResizeObserver || RO;
afterEach(cleanup);

// The owner's account on Dec 2: no income sources, one expected paycheck
// "Monthly Income" $2,000 due Dec 9, entered in August.
const strayPaycheck = { id: "pc-1", source: "Monthly Income", amount: 2000, expected_date: "2026-12-09", confirmed: false };
const salary = { id: "inc-1", description: "Acme", amount: 3000, frequency: "monthly", date: "2026-10-29", tags: [] };
const base = { incomes: [] as any[], paychecks: [] as any[], expenses: [] as any[], obligations: [] as any[] };

describe("income counts on its day", () => {
  it("a paycheck due Dec 9 is not income on Dec 2: it is listed as still to come", () => {
    const c = cashFlowForPeriod("month", { ...base, paychecks: [strayPaycheck], today: "2026-12-02" });
    expect(c.in).toBe(0);
    expect(c.comingInTotal).toBe(2000);
    expect(c.comingIn.map((r) => r.sourceName)).toEqual(["Monthly Income"]);
  });

  it("on Dec 9 it is income, assumed received; deleting it takes it away", () => {
    const c = cashFlowForPeriod("month", { ...base, paychecks: [strayPaycheck], today: "2026-12-09" });
    expect(c).toMatchObject({ in: 2000, assumedIn: 2000, received: 0, comingInTotal: 0 });
    expect(c.incomeRows[0]).toMatchObject({ status: "assumed", countsOn: "2026-12-09", paycheckId: "pc-1" });
    expect(cashFlowForPeriod("month", { ...base, today: "2026-12-09" }).in).toBe(0);
  });

  it("a salary due the 29th shows up on the 29th, not on the 28th", () => {
    expect(cashFlowForPeriod("month", { ...base, incomes: [salary], today: "2026-12-28" }).in).toBe(0);
    const on29 = cashFlowForPeriod("month", { ...base, incomes: [salary], today: "2026-12-29" });
    expect(on29).toMatchObject({ in: 3000, assumedIn: 3000 });
  });

  it("a confirmed payment counts once, at what arrived", () => {
    const got = { id: "pc-2", source: "Acme", amount: 3000, actual_amount: 2950, expected_date: "2026-11-29", received_date: "2026-11-30", confirmed: true, notes: "income:inc-1" };
    const c = cashFlowForPeriod("month", { ...base, incomes: [salary], paychecks: [got], today: "2026-11-30" });
    expect(c).toMatchObject({ in: 2950, received: 2950, assumedIn: 0 });
  });
});

describe("money out counts on its day", () => {
  const bill = { id: "b1", name: "Phone", amount: 80, frequency: "monthly", nextDueDate: "2026-12-15", status: "active" };
  it("a down payment is spending that day", () => {
    const down = { id: "e1", amount: 2000, date: "2026-12-01", category: "vehicle", tags: ["asset-purchase:moto:down_payment"] };
    const c = cashFlowForPeriod("month", { ...base, expenses: [down], today: "2026-12-02" });
    expect(c).toMatchObject({ spent: 2000, out: 2000 });
    expect(c.spendByCategory.vehicle).toBe(2000);
  });
  it("a bill nobody recorded is assumed paid ON its date, not before", () => {
    expect(cashFlowForPeriod("month", { ...base, obligations: [bill], today: "2026-12-10" }).out).toBe(0);
    expect(cashFlowForPeriod("month", { ...base, obligations: [bill], today: "2026-12-16" })).toMatchObject({ assumedBills: 80, out: 80 });
  });
  it("a bill that was paid is its expense, never also assumed", () => {
    const paid = { ...bill, settledDates: ["2026-12-15"] };
    const exp = { id: "e2", amount: 80, date: "2026-12-15", category: "utilities", tags: ["payment:b1"] };
    expect(cashFlowForPeriod("month", { ...base, obligations: [paid], expenses: [exp], today: "2026-12-16" })).toMatchObject({ spent: 80, assumedBills: 0, out: 80 });
  });
});

describe("periods", () => {
  it("30 days, 90 days, 1 year and all time reach back from today", () => {
    expect(periodStart("month", "2026-12-02")).toBe("2026-12-01");
    expect(periodStart("30d", "2026-12-02")).toBe("2026-11-03");
    expect(periodStart("90d", "2026-12-02")).toBe("2026-09-04");
    expect(periodStart("1y", "2026-12-02")).toBe("2025-12-03");
    const inp = { ...base, incomes: [salary], expenses: [{ id: "old", amount: 10, date: "2024-05-01" }], today: "2026-12-02" };
    expect(cashFlowForPeriod("all", inp).start).toBe("2024-05-01");
    // Oct 29 and Nov 29 pay days, both assumed: 90 days has both, 30 days one, the month none.
    expect(cashFlowForPeriod("90d", inp).in).toBe(6000);
    expect(cashFlowForPeriod("30d", inp).in).toBe(3000);
    expect(cashFlowForPeriod("month", inp).in).toBe(0);
  });
});

describe("the snapshot and the Finance cards read the same figures", () => {
  const snap = {
    cashFlow: cashFlowSummary(cashFlowForPeriod("month", {
      ...base, paychecks: [strayPaycheck], incomes: [salary],
      expenses: [{ id: "e1", amount: 2000, date: "2026-12-01", category: "vehicle" }], today: "2026-12-09",
    })),
  };
  it("month figures: $2,000 assumed in, $2,000 spent, salary still to come", () => {
    expect(monthCashFlow(snap)).toEqual({
      receivedIn: 0, assumedIn: 2000, incomeIn: 2000, comingIn: 3000,
      spent: 2000, assumedBills: 0, out: 2000, net: 0, savingsRatePct: 0,
    });
  });
  it("no income is no savings rate; an older snapshot without cashFlow still reads", () => {
    expect(monthCashFlow({ totalMonthlySpend: 50 }).savingsRatePct).toBeNull();
    expect(monthCashFlow({ monthlyIncome: 500, totalMonthlySpend: 100 })).toMatchObject({ incomeIn: 500, out: 100, net: 400 });
  });
  it("the cards and the savings popup show them", () => {
    const cf = monthCashFlow({ cashFlow: { ...snap.cashFlow, net: 1500, in: 3500, received: 1500, assumedIn: 2000, out: 2000, savingsRatePct: 43 } });
    render(<MoneyOverview netWorth={0} assets={0} liabilities={0} momPct={null} nwSeries={[]}
      cashIn={cf.incomeIn} cashOut={cf.out} spendMtd={cf.spent} incomeMtd={cf.incomeIn}
      savingsRatePct={cf.savingsRatePct} incomeParts="$1,500 received · $2,000 assumed on its pay day"
      budgets={[]} assetBreakdown={[]} liabilityBreakdown={[]} monthLabel="DEC" />);
    expect(screen.getByTestId("money-income").textContent).toContain("$3,500");
    expect(screen.getByTestId("money-savings").textContent).toContain("43%");
    cleanup();
    render(<SavingsRatePopup open onOpenChange={() => {}} incomeMtd={cf.incomeIn} spendMtd={cf.out} />);
    expect(screen.getByTestId("popup-savings").textContent).toContain("43%");
  });
});
