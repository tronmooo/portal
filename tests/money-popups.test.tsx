// @vitest-environment jsdom
//
// Render tests for the per-card Money drill-down popups (MoneyPopups.tsx).
// Each KPI card on the Finance/Money overview opens its OWN popup now; these
// mounts prove each popup renders its bespoke layout from real props and that
// the interactive bits (Pay) fire their callbacks.
import React from "react";
import { describe, it, expect, afterEach, vi } from "vitest";
import { render, screen, cleanup, fireEvent } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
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
  // Owner, 2026-12-02 (replacing 2026-12-01's "expected against bills still
  // due"): money in and money out each count ON THEIR DAY — received plus pay
  // days that came (assumed), against spending plus bill dates that came
  // (assumed paid). Nothing still ahead is counted.
  it("CashFlowWaterfallPopup counts what came in and went out, each on its day", () => {
    const ledger = [
      { key: "a", sourceId: "i1", sourceName: "Acme", day: "2026-12-01", receivedDay: "2026-12-01", expected: 3000, actual: 3000, status: "received", paycheckId: "p1", variable: false, kind: "scheduled", profileIds: [] },
      { key: "b", sourceId: null, sourceName: "Monthly Income", day: "2026-12-02", receivedDay: null, expected: 2000, actual: null, status: "assumed", paycheckId: "p2", variable: false, kind: "unscheduled", profileIds: [] },
      { key: "c", sourceId: "i1", sourceName: "Acme", day: "2026-12-29", receivedDay: null, expected: 3000, actual: null, status: "expected", paycheckId: null, variable: false, kind: "scheduled", profileIds: [] },
    ] as any;
    render(<CashFlowWaterfallPopup open onOpenChange={noop} monthLabel="DEC"
      cashIn={5000} expectedIn={5000} spendMtd={2050} recurringOut={80} ledger={ledger}
      incomes={[]} spendByCategory={{ vehicle: 2000, food: 50 }} />);
    const el = screen.getByTestId("popup-cashflow-waterfall");
    expect(el.textContent).toContain("+$2,870");
    expect(el.textContent).toContain("$3,000 received · $2,000 assumed on its pay day");
    expect(el.textContent).toContain("$2,050 spent · $80 bills assumed paid on their day");
    // The Dec 29 pay day is ahead: not in the list of what came in.
    expect(screen.getByTestId("cashflow-income-payments").textContent).not.toContain("29");
    expect(screen.getByTestId("cashflow-so-far").textContent).toContain("nothing still ahead is counted");
  });

  it("CashFlowWaterfallPopup renders the waterfall with in / bills / spent / net", () => {
    render(<CashFlowWaterfallPopup open onOpenChange={noop} monthLabel="JUL"
      cashIn={35500} spendMtd={789} recurringOut={6822}
      incomes={[{ id: "i1", name: "Salary", amount: 30000, frequency: "monthly" }]}
      spendByCategory={{ food: 434 }} />);
    const el = screen.getByTestId("popup-cashflow-waterfall");
    expect(el.textContent).toContain("Cash Flow · JUL");
    // net = 35500 - (789 + 6822) = 27889
    expect(el.textContent).toContain("+$27,889");
    expect(el.textContent).toContain("BILLS");
    expect(el.textContent).toContain("SPENT");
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

  // Owner, 2026-12-02: "I deleted all the income sources however it still
  // says $2000 … I have no idea where that came from." The figure, the
  // counts and every row are the same payments (shared/cash-flow-period); a
  // payment entered on its own says so and is deleted where it is shown.
  it("IncomePopup: the figure, its counts and its rows are the same payments", () => {
    const ledger = [
      { key: "paycheck:p2", sourceId: null, sourceName: "Monthly Income", day: "2026-12-09", receivedDay: null, expected: 2000, actual: null, status: "assumed", paycheckId: "p2", variable: false, kind: "unscheduled", profileIds: [], countsOn: "2026-12-09" },
      { key: "i1:2026-12-29", sourceId: "i1", sourceName: "Salary", day: "2026-12-29", receivedDay: null, expected: 3000, actual: null, status: "expected", paycheckId: null, variable: false, kind: "scheduled", profileIds: [] },
    ] as any;
    const onDeleteIncome = vi.fn();
    const onDeletePaycheck = vi.fn();
    const onEditIncome = vi.fn();
    render(<QueryClientProvider client={new QueryClient()}>
      <IncomePopup open onOpenChange={noop} monthlyIncome={2000} receivedIncome={0} assumedIncome={2000} comingIncome={3000}
        ledger={ledger}
        incomes={[{ id: "i1", description: "Salary", amount: 3000, frequency: "monthly", date: "2026-11-29" }]}
        paychecks={[{ id: "p2", source: "Monthly Income", amount: 2000, expected_date: "2026-12-09", confirmed: false }]}
        onDeleteIncome={onDeleteIncome} onDeletePaycheck={onDeletePaycheck} onEditIncome={onEditIncome} />
    </QueryClientProvider>);
    const el = screen.getByTestId("popup-income");
    expect(el.textContent).toContain("$2,000");
    expect(screen.getByTestId("income-assumed").textContent).toContain("$2,000");
    expect(screen.getByTestId("income-coming").textContent).toContain("$3,000");
    expect(screen.getByTestId("income-tile-payments").textContent).toContain("1");
    expect(screen.getByTestId("income-tile-from").textContent).toContain("1 source");
    expect(screen.getByTestId("income-ledger").textContent).toContain("Monthly Income");
    expect(screen.getByTestId("income-ledger").textContent).toContain("Entered on its own");
    expect(screen.getByTestId("income-coming-list").textContent).toContain("Salary");
    // Deleting the stray paycheck takes two taps.
    fireEvent.click(screen.getByTestId("income-payment-delete-paycheck:p2"));
    expect(onDeletePaycheck).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("income-payment-delete-paycheck:p2"));
    expect(onDeletePaycheck).toHaveBeenCalledWith(expect.objectContaining({ id: "p2" }));
    fireEvent.click(screen.getByTestId("income-popup-edit-i1"));
    expect(onEditIncome).toHaveBeenCalledWith(expect.objectContaining({ id: "i1" }));
    fireEvent.click(screen.getByTestId("income-popup-delete-i1"));
    expect(onDeleteIncome).toHaveBeenCalledWith(expect.objectContaining({ id: "i1" }));
  });

  it("IncomePopup with nothing that came in says so, and never contradicts its figure", () => {
    render(<QueryClientProvider client={new QueryClient()}>
      <IncomePopup open onOpenChange={noop} monthlyIncome={0} ledger={[]} incomes={[]} />
    </QueryClientProvider>);
    expect(screen.getByTestId("income-none").textContent).toContain("Nothing came in");
    expect(screen.getByTestId("income-tile-payments").textContent).toContain("0");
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
