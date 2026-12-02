// @vitest-environment jsdom
//
// "Make all income totals clickable so I can see exactly which payments
// contributed to the calculation" and "record, edit, skip, or confirm
// individual payments without modifying the entire recurring income source"
// (owner, 2026-12-01). The Income breakdown lists the ledger rows its figure
// is the sum of; a payment's buttons send THAT payment's action.
import React from "react";
import { describe, it, expect, afterEach, vi } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const h = vi.hoisted(() => ({ calls: [] as Array<[string, string, any]> }));
vi.mock("@/lib/queryClient", () => {
  const { QueryClient } = require("@tanstack/react-query");
  return {
    queryClient: new QueryClient(),
    apiRequest: vi.fn(async (method: string, url: string, body?: any) => {
      h.calls.push([method, url, body]);
      return { json: async () => ({ ok: true }) };
    }),
  };
});
vi.mock("wouter", () => ({ Link: ({ children }: any) => <>{children}</>, useLocation: () => ["/", vi.fn()] }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
class RO { observe() {} unobserve() {} disconnect() {} }
(globalThis as any).ResizeObserver = (globalThis as any).ResizeObserver || RO;

import { IncomePopup } from "../client/src/components/finance/MoneyPopups";
import { IncomePaymentRow } from "../client/src/components/finance/IncomePayments";
import { monthIncome } from "../shared/income-ledger";

afterEach(() => { cleanup(); h.calls = []; });

const wrap = (ui: React.ReactElement) => render(<QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>);
const acme = { id: "inc-acme", description: "Acme Corp", amount: 2000, frequency: "biweekly", date: "2026-11-06", tags: [] };
const { rows, totals } = monthIncome([acme], [
  { id: "pc-1", source: "Acme Corp", amount: 2000, actual_amount: 2000, expected_date: "2026-12-04", received_date: "2026-12-04", confirmed: true, notes: "income:inc-acme" },
], "2026-12", "2026-12-10");

describe("the Income breakdown lists the payments behind its figure", () => {
  it("every payment, its status, and the totals they add up to", () => {
    const open = vi.fn();
    // Owner, 2026-12-02: what came in and what is still to come are two
    // lists; only the first is in the figure.
    wrap(<IncomePopup open onOpenChange={() => {}} incomes={[acme]} paychecks={[]} monthlyIncome={totals.arrived}
      receivedIncome={totals.received} comingIncome={totals.upcoming} ledger={rows} onOpenSource={open} />);
    expect(screen.getByTestId("income-ledger").textContent).toContain("Came in (1)");
    expect(screen.getByTestId("income-coming").textContent).toContain("$2,000");
    expect(screen.getByTestId("income-payment-status-inc-acme:2026-12-04").textContent).toBe("Received");
    expect(screen.getByTestId("income-payment-status-inc-acme:2026-12-18").textContent).toBe("Expected");
    fireEvent.click(screen.getAllByText("Acme Corp")[0]);
    expect(open).toHaveBeenCalledWith("inc-acme");
  });
});

describe("a payment's own actions", () => {
  it("Received and Skip post to that one pay day; Reopen takes two taps", async () => {
    const upcoming = rows.find((r) => r.day === "2026-12-18")!;
    wrap(<ul><IncomePaymentRow row={upcoming} /></ul>);
    fireEvent.click(screen.getByTestId("income-payment-skip-inc-acme:2026-12-18"));
    await waitFor(() => expect(h.calls).toContainEqual(["POST", "/api/incomes/inc-acme/payments/2026-12-18", { action: "skip" }]));
    cleanup(); h.calls = [];
    const received = rows.find((r) => r.day === "2026-12-04")!;
    wrap(<ul><IncomePaymentRow row={received} /></ul>);
    fireEvent.click(screen.getByTestId("income-payment-reopen-inc-acme:2026-12-04"));
    expect(h.calls).toHaveLength(0);
    fireEvent.click(screen.getByTestId("income-payment-reopen-inc-acme:2026-12-04"));
    await waitFor(() => expect(h.calls).toContainEqual(["POST", "/api/incomes/inc-acme/payments/2026-12-04", { action: "reopen" }]));
  });

  it("a different amount is recorded for that payment only", async () => {
    const upcoming = rows.find((r) => r.day === "2026-12-18")!;
    wrap(<ul><IncomePaymentRow row={upcoming} /></ul>);
    fireEvent.click(screen.getByTestId("income-payment-edit-inc-acme:2026-12-18"));
    fireEvent.change(screen.getByTestId("income-payment-amount-inc-acme:2026-12-18"), { target: { value: "2150" } });
    fireEvent.click(screen.getByTestId("income-payment-save-inc-acme:2026-12-18"));
    await waitFor(() => expect(h.calls[0]?.[2]).toMatchObject({ action: "received", amount: 2150 }));
  });
});

// Owner, 2026-12-02: "let me add an income source manually" — the form's only
// button was at the bottom of a long page. It opens from the top of Finance
// (under the tiles) and from the Income popup.
import { MoneyOverview } from "../client/src/components/finance/MoneyOverview";

describe("Add income source is at the top of Finance", () => {
  it("the button under the tiles and the one in the Income popup both open the form", () => {
    const add = vi.fn();
    wrap(<MoneyOverview netWorth={0} assets={0} liabilities={0} momPct={null} nwSeries={[]} cashIn={0} cashOut={0} spendMtd={0} spendTrendPct={null} budgets={[]} assetBreakdown={[]} liabilityBreakdown={[]} monthLabel="Dec" onAddIncome={add} {...({} as any)} />);
    fireEvent.click(screen.getByTestId("money-add-income"));
    cleanup();
    wrap(<IncomePopup open onOpenChange={() => {}} incomes={[]} paychecks={[]} monthlyIncome={0} onAddIncome={add} />);
    fireEvent.click(screen.getByTestId("income-popup-add"));
    expect(add).toHaveBeenCalledTimes(2);
  });
});
