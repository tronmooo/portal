// THE month's cash flow, for every surface that shows one (owner,
// 2026-12-01: "cash flow and income should not be zeros because there's an
// income source … why is the savings rate zero, there's an income").
//
// OUT has always been the month's whole outflow — what was spent plus every
// bill still due before the month ends (`unpaidBillsThisMonth`, a
// projection). IN was only what had ARRIVED so far (`monthlyIncome`), so on
// the 1st every screen read "In $0 · Out $1,346 · Net −$1,346" and a savings
// rate of "—" with $9,750 a month of income set up. Like is now compared with
// like: the month's EXPECTED income (`projectedIncome`, which already counts
// what arrived) against the month's outflow. What was received and spent so
// far stays its own, labelled figure — expected is never shown as received.
//
// Read it from the finance snapshot; never recompute these on a screen.

export interface FinanceSnapshotLike {
  monthlyIncome?: number | string | null;
  projectedIncome?: number | string | null;
  totalMonthlySpend?: number | string | null;
  unpaidBillsThisMonth?: number | string | null;
  monthlyObligationTotal?: number | string | null;
}

export interface MonthCashFlow {
  /** Income that has arrived this month. */
  receivedIn: number;
  /** Income expected this month, received included. */
  expectedIn: number;
  /** Expected but not yet arrived. */
  stillExpectedIn: number;
  /** Logged spending this month. */
  spent: number;
  /** Bills still due before the month ends. */
  billsDue: number;
  /** The month's whole outflow: spent + bills still due. */
  out: number;
  /** expectedIn − out. */
  net: number;
  /** Share of the month's income kept: net ÷ expectedIn, whole percent; null with no income. */
  savingsRatePct: number | null;
}

const n = (v: unknown): number => {
  const x = Number(v);
  return Number.isFinite(x) ? x : 0;
};

export function monthCashFlow(snap: FinanceSnapshotLike | null | undefined): MonthCashFlow {
  const receivedIn = n(snap?.monthlyIncome);
  const projected = snap?.projectedIncome == null ? null : n(snap.projectedIncome);
  const expectedIn = projected == null ? receivedIn : Math.max(receivedIn, projected);
  const spent = n(snap?.totalMonthlySpend);
  const billsDue = n(snap?.unpaidBillsThisMonth ?? snap?.monthlyObligationTotal);
  const out = spent + billsDue;
  const net = expectedIn - out;
  return {
    receivedIn,
    expectedIn,
    stillExpectedIn: Math.max(0, expectedIn - receivedIn),
    spent,
    billsDue,
    out,
    net,
    savingsRatePct: expectedIn > 0 ? Math.round((net / expectedIn) * 100) : null,
  };
}
