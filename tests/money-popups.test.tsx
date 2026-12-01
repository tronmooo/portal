// @vitest-environment jsdom
//
// Render tests for the per-card Money drill-down popups (MoneyPopups.tsx).
// Each KPI card on the Finance/Money overview opens its OWN popup now; these
// mounts prove each popup renders its bespoke layout from real props and that
// the interactive bits (Pay) fire their callbacks.
import React from "react";
import { describe, it, expect, afterEach, vi } from "vitest";
import { render, screen, cleanup, fireEvent } from "@testing-library/react";
import {
  CashFlowWaterfallPopup, SpendPopup, IncomePopup, BillsDuePopup,
  SavingsRatePopup, CashFlowOverviewPopup,
} from "../client/src/components/finance/MoneyPopups";

vi.mock("wouter", () => ({
  Link: ({ children }: any) => <>{children}</>,
  useLocation: () => ["/", vi.fn()],
}));

// recharts' ResponsiveContainer needs ResizeObserver, absent in jsdom.
class ResizeObserverStub { observe() {} unobserve() {} disconnect() {} }
(globalThis as any).ResizeObserver = (globalThis as any).ResizeObserver || ResizeObserverStub;

afterEach(cleanup);

const noop = () => {};

describe("MoneyPopups", () => {
  it("CashFlowWaterfallPopup counts the month's expected income against the bills still due (owner, 2026-12-01)", () => {
    // Dec 1: $9,750/mo of income set up, nothing received yet, $50 spent,
    // $1,296 of bills still due. It read "−$1,346" and "Money in $0".
    render(<CashFlowWaterfallPopup open onOpenChange={noop} monthLabel="DEC"
      cashIn={0} expectedIn={9750} spendMtd={50} recurringOut={1296}
      incomes={[{ id: "i1", name: "Northwind Logistics", amount: 105000, frequency: "yearly" }]}
      spendByCategory={{ shopping: 50 }} />);
    const el = screen.getByTestId("popup-cashflow-waterfall");
    expect(el.textContent).toContain("+$8,404");
    expect(el.textContent).not.toContain("−$1,346");
    expect(el.textContent).toContain("$0 received · $9,750 still expected");
    expect(el.textContent).toContain("$50 spent · $1,296 bills still due");
    expect(screen.getByTestId("cashflow-so-far").textContent).toContain("+$0 in · −$50 out");
  });

  it("CashFlowWaterfallPopup renders the waterfall with in/recurring/one-time/net", () => {
    render(<CashFlowWaterfallPopup open onOpenChange={noop} monthLabel="JUL"
      cashIn={35500} spendMtd={789} recurringOut={6822}
      incomes={[{ id: "i1", name: "Salary", amount: 30000, frequency: "monthly" }]}
      spendByCategory={{ food: 434 }} />);
    const el = screen.getByTestId("popup-cashflow-waterfall");
    expect(el.textContent).toContain("Cash Flow · JUL");
    // net = 35500 - (789 + 6822) = 27889
    expect(el.textContent).toContain("+$27,889");
    expect(el.textContent).toContain("RECURRING");
    expect(el.textContent).toContain("ONE-TIME");
    expect(el.textContent).toContain("Salary");
    expect(el.textContent).toContain("Money in");
    expect(el.textContent).toContain("Money out");
  });

  it("SpendPopup renders the heat calendar, categories and largest purchases", () => {
    const day = new Date().toISOString().slice(0, 10);
    render(<SpendPopup open onOpenChange={noop} monthLabel="JUL" spendMtd={789}
      spendTrendPct={57} spendByCategory={{ food: 434, transport: 200 }}
      monthExpenses={[
        { id: "e1", description: "Groceries run", category: "food", amount: 434, date: day },
        { id: "e2", description: "Gas", category: "transport", amount: 200, date: day },
      ]} />);
    const el = screen.getByTestId("popup-spend");
    expect(el.textContent).toContain("$789");
    expect(el.textContent).toContain("57% vs last month");
    expect(el.textContent).toContain("Spending heatmap");
    expect(el.textContent).toContain("Where it went");
    expect(el.textContent).toContain("food");
    expect(el.textContent).toContain("Largest purchases");
    expect(el.textContent).toContain("Groceries run");
  });

  it("IncomePopup renders sources with monthly amounts and shares", () => {
    render(<IncomePopup open onOpenChange={noop} monthlyIncome={35500}
      incomes={[
        { id: "i1", name: "Salary", amount: 30000, frequency: "monthly" },
        { id: "i2", source: "Freelance", amount: 2800, frequency: "monthly" },
      ]} />);
    const el = screen.getByTestId("popup-income");
    expect(el.textContent).toContain("$35,500");
    expect(el.textContent).toContain("/ year");
    expect(el.textContent).toContain("Salary");
    expect(el.textContent).toContain("Freelance");
    expect(screen.getByTestId("income-source-i1").textContent).toContain("$30,000");
    expect(el.textContent).toContain("% of income");
  });

  it("IncomePopup lists everything the month's income is made of, with actions", () => {
    // Round-2 QA: "$2,000 in Income · MTD and nothing anywhere to delete." The
    // number counted a received paycheck; the popup listed streams only.
    const onDeleteIncome = vi.fn();
    const onDeletePaycheck = vi.fn();
    render(<IncomePopup open onOpenChange={noop} monthlyIncome={3950} ym="2026-09"
      incomes={[
        { id: "i1", description: "Salary", amount: 1200, frequency: "monthly", date: "2026-01-01" },
        { id: "i2", description: "Bonus", amount: 750, frequency: "once", date: "2026-09-05" },
        { id: "i3", description: "Old gig", amount: 999, frequency: "once", date: "2026-08-22" }, // not this month
        { id: "i4", description: "Starts next month", amount: 5000, frequency: "monthly", date: "2026-10-01" },
      ]}
      paychecks={[
        { id: "p1", source: "Employer", amount: 2000, expected_date: "2026-09-09", confirmed: true, received_date: "2026-09-16" },
        { id: "p2", source: "Monthly Income", amount: 2000, expected_date: "2026-09-09", confirmed: false },
      ]}
      onDeleteIncome={onDeleteIncome} onDeletePaycheck={onDeletePaycheck} />);
    const el = screen.getByTestId("popup-income");
    expect(el.textContent).toContain("Recurring (1)");
    expect(el.textContent).toContain("One-time (1)");
    expect(el.textContent).toContain("Paychecks received (1)");
    expect(el.textContent).toContain("Employer");
    expect(el.textContent).not.toContain("Old gig");
    expect(el.textContent).not.toContain("Starts next month");
    expect(el.textContent).not.toContain("Monthly Income");   // not received → not income
    expect(el.textContent).toContain("/ year recurring");
    fireEvent.click(screen.getByTestId("income-popup-delete-p1"));
    expect(onDeletePaycheck).toHaveBeenCalledWith(expect.objectContaining({ id: "p1" }));
    fireEvent.click(screen.getByTestId("income-popup-delete-i2"));
    expect(onDeleteIncome).toHaveBeenCalledWith(expect.objectContaining({ id: "i2" }));
  });

  it("BillsDuePopup shows Upcoming and Past payments with no Pay button", () => {
    const row = (id: string, name: string, amount: number, date: string, daysUntil: number, state: string) =>
      ({ key: `${id}:${date}`, billId: id, name, amount, date, daysUntil, frequency: "monthly", category: "general", kind: "bill", autopay: false, linkedLiabilityId: id, state });
    render(<BillsDuePopup open onOpenChange={noop} timeline={{
      upcoming: [row("b2", "Electric bill", 140, "2026-07-23", 3, "upcoming"), row("b3", "Car Insurance", 350, "2026-08-01", 12, "upcoming")],
      past: [row("b1", "Rent", 2500, "2026-07-18", -2, "assumed")],
    } as any} />);
    const el = screen.getByTestId("popup-bills");
    expect(el.textContent).toContain("Upcoming Payments");
    expect(el.textContent).toContain("Past Payments");
    expect(el.textContent).toContain("Rent");
    expect(el.textContent).not.toMatch(/overdue/i);
    expect(screen.getByTestId("bill-timeline-past-b1").textContent).toContain("Past");
    expect(screen.queryAllByTestId(/^bill-pay-/)).toHaveLength(0);
  });

  it("SavingsRatePopup renders the gauge, equation and active band", () => {
    render(<SavingsRatePopup open onOpenChange={noop} incomeMtd={35500} spendMtd={789} />);
    const el = screen.getByTestId("popup-savings");
    // (35500-789)/35500 ≈ 98%
    expect(el.textContent).toContain("98%");
    expect(el.textContent).toContain("Income");
    expect(el.textContent).toContain("Kept");
    expect(el.textContent).toContain("Exceptional");
    expect(el.textContent).toContain("← you");
    // yearly projection = saved × 12
    expect(el.textContent).toContain("$416,532");
  });

  it("SavingsRatePopup shows the overspending band for a negative rate", () => {
    render(<SavingsRatePopup open onOpenChange={noop} incomeMtd={1000} spendMtd={1500} />);
    const el = screen.getByTestId("popup-savings");
    expect(el.textContent).toContain("-50%");
    expect(el.textContent).toContain("Spending more than you earn");
  });

  it("CashFlowOverviewPopup renders donut totals and the month table", () => {
    render(<CashFlowOverviewPopup open onOpenChange={noop} monthLabel="JUL"
      cashIn={35500} cashOut={7611}
      cashTrend={[
        { month: "Jun", inflow: 35500, outflow: 9000, net: 26500 },
        { month: "Jul", inflow: 35500, outflow: 7611, net: 27889 },
      ]} />);
    const el = screen.getByTestId("popup-cashflow-overview");
    expect(el.textContent).toContain("Cash Flow Overview");
    expect(el.textContent).toContain("$35,500");
    expect(el.textContent).toContain("$7,611");
    expect(el.textContent).toContain("+$27,889");
    expect(el.textContent).toContain("6-month flow");
    expect(el.textContent).toContain("Jun");
  });

  it("popups are not in the DOM when closed", () => {
    render(<SavingsRatePopup open={false} onOpenChange={noop} incomeMtd={1} spendMtd={0} />);
    expect(screen.queryByTestId("popup-savings")).toBeNull();
  });
});
