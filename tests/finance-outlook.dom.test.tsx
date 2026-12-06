// @vitest-environment jsdom
//
// The Finance tab's data-aware cards (FinanceOutlook): a card exists only when
// the person's records support it, each opens its explanation (Breakdown,
// Sources, Calculation), and nothing is drawn from a list still loading.
import React from "react";
import { describe, it, expect, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent } from "@testing-library/react";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { FinanceOutlook, type FinanceOutlookProps } from "../client/src/components/finance/FinanceOutlook";

afterEach(cleanup);
const TODAY = "2026-12-10";
const bankExp = (date: string, amount: number) => ({ id: `${date}${amount}`, date, amount, tags: [`import-uid:bank:${date}${amount}`], description: "x", category: "general" });
const checking = { id: "acct", name: "Everyday Checking", type: "account", type_key: "checking", fields: { accountType: "checking", balance: 3000 } };
const electric = { id: "bill-e", name: "Electric", amount: 40, frequency: "monthly", nextDueDate: "2026-12-03", status: "active", payments: [], kind: "bill", category: "utilities" };
const draw = (over: Partial<FinanceOutlookProps>) => render(
  <Router hook={memoryLocation({ path: "/finance" }).hook}>
    <FinanceOutlook today={TODAY} expenses={[]} obligations={[]} incomes={[]} paychecks={[]} profiles={[]} upcoming={[]} {...over} />
  </Router>,
);

describe("Finance outlook cards", () => {
  it("with no cash account and no bank rows there is nothing to show", () => {
    draw({ expenses: [{ id: "m", date: "2026-12-02", amount: 50, tags: [], description: "x" }] });
    expect(screen.queryByTestId("finance-outlook")).toBeNull();
  });

  it("draws nothing from a list that is still loading", () => {
    draw({ expenses: undefined, profiles: [checking] });
    expect(screen.queryByTestId("finance-outlook")).toBeNull();
  });

  it("a manual account alone gets Safe to spend, and no bank card", () => {
    draw({ profiles: [checking], upcoming: [{ billId: "rent", name: "Rent", amount: 1200, date: "2026-12-15" }] });
    expect(screen.getByTestId("safe-amount").textContent).toBe("$1,800.00");
    expect(screen.getByTestId("card-safe-to-spend").textContent).toMatch(/for the next 14 days · after 1 bill \(\$1,200\.00\)/);
    expect(screen.queryByTestId("card-verified")).toBeNull();
  });

  it("the explanation names every part and the sum that makes the figure", () => {
    draw({ profiles: [checking], upcoming: [{ billId: "rent", name: "Rent", amount: 1200, date: "2026-12-15" }] });
    fireEvent.click(screen.getByTestId("card-safe-to-spend"));
    const box = screen.getByTestId("safe-explain");
    for (const part of ["Breakdown", "Sources", "Calculation"]) expect(box.textContent).toContain(part);
    expect(box.textContent).toContain("Everyday Checking");
    expect(box.querySelector('a[href="/profiles/acct"]')).toBeTruthy();
    expect(box.querySelector('a[href="/profiles/rent"]')).toBeTruthy();
    expect(screen.getByTestId("safe-calculation").textContent).toBe("$3,000.00 − $1,200.00 due − $0.00 usual spending = $1,800.00");
    expect(box.textContent).toMatch(/Not enough spending history yet/);
  });

  it("once bank rows are in the ledger: the share confirmed, and the bill with no charge found", () => {
    draw({ expenses: [bankExp("2026-12-02", 360)], obligations: [electric] });
    expect(screen.getByTestId("verified-pct").textContent).toBe("90%");
    expect(screen.getByTestId("card-verified").textContent).toContain("$360.00 of $400.00 out this month");
    expect(screen.getByTestId("verified-late").textContent).toMatch(/1 bill assumed paid with no bank charge found/);
    fireEvent.click(screen.getByTestId("card-verified"));
    const box = screen.getByTestId("verified-explain");
    for (const part of ["Breakdown", "Sources", "Calculation"]) expect(box.textContent).toContain(part);
    expect(screen.getByTestId("verified-unconfirmed").textContent).toMatch(/Electric · assumed paid Dec 3 · no bank charge found/);
    expect(box.querySelector('a[href="/profiles/bill-e"]')).toBeTruthy();
  });

  it("a negative figure is shown as it is", () => {
    draw({ profiles: [{ ...checking, fields: { accountType: "checking", balance: 100 } }], upcoming: [{ billId: "rent", name: "Rent", amount: 1200, date: "2026-12-15" }] });
    expect(screen.getByTestId("safe-amount").textContent).toBe("-$1,100.00");
  });
});
