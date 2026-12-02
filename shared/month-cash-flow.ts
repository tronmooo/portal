// THE month's cash flow as every surface shows it — read from the finance
// snapshot's `cashFlow` (shared/cash-flow-period), never recomputed on a
// screen.
//
// Owner, 2026-12-02 (this replaces 2026-12-01's "expected against expected"):
// income counts ON ITS PAY DAY — "if it's due on the 29th I want it to show up
// on the 29th the assumed income" — so IN is what has come in so far
// (confirmed + pay days that came, assumed received) and OUT is what has gone
// out so far (spending + bill dates that came, assumed paid). Pay days still
// ahead are their own labelled figure ("$2,000 still to come"), never the
// headline.

import type { CashFlowSummary } from "./cash-flow-period";

export interface FinanceSnapshotLike {
  cashFlow?: Partial<CashFlowSummary> | null;
  /** Legacy fields, read only when a snapshot predates `cashFlow`. */
  monthlyIncome?: number | string | null;
  totalMonthlySpend?: number | string | null;
}

export interface MonthCashFlow {
  /** Confirmed income that arrived this month. */
  receivedIn: number;
  /** Pay days that came this month with nothing confirmed (assumed received). */
  assumedIn: number;
  /** The month's income so far: receivedIn + assumedIn. */
  incomeIn: number;
  /** Pay days still to come this month: listed, not counted. */
  comingIn: number;
  /** Spending recorded this month. */
  spent: number;
  /** Bill dates that came this month with nothing recorded (assumed paid). */
  assumedBills: number;
  /** The month's money out so far: spent + assumedBills. */
  out: number;
  /** incomeIn − out. */
  net: number;
  /** net ÷ incomeIn, whole percent; null with no income. */
  savingsRatePct: number | null;
}

const n = (v: unknown): number => {
  const x = Number(v);
  return Number.isFinite(x) ? x : 0;
};

export function monthCashFlow(snap: FinanceSnapshotLike | null | undefined): MonthCashFlow {
  const c = snap?.cashFlow;
  if (c && c.in != null) {
    const incomeIn = n(c.in), out = n(c.out), net = n(c.net ?? incomeIn - out);
    return {
      receivedIn: n(c.received), assumedIn: n(c.assumedIn), incomeIn, comingIn: n(c.comingInTotal),
      spent: n(c.spent), assumedBills: n(c.assumedBills), out, net,
      savingsRatePct: c.savingsRatePct ?? (incomeIn > 0 ? Math.round((net / incomeIn) * 100) : null),
    };
  }
  const incomeIn = n(snap?.monthlyIncome);
  const spent = n(snap?.totalMonthlySpend);
  const net = incomeIn - spent;
  return {
    receivedIn: incomeIn, assumedIn: 0, incomeIn, comingIn: 0, spent, assumedBills: 0, out: spent, net,
    savingsRatePct: incomeIn > 0 ? Math.round((net / incomeIn) * 100) : null,
  };
}
