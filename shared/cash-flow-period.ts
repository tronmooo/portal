// THE cash flow of a period — this month, 30 days, 90 days, 1 year or all
// time — for every Finance figure (owner, 2026-12-02: "expected paychecks
// should only take in consideration the cash flow of the month … only be
// accounted for when the month comes and they get the paycheck or if it's due
// on the 29th I want to show up on the 29th the assumed income"; "a 30 / 90 /
// 1 year cash flow … that filter for the finance tab in general and all time").
//
// Everything counts ON ITS DAY, from the period's first day through today:
//  IN  = confirmed income received in the period + pay days that have come
//        and nobody confirmed (assumed received on that day). A pay day still
//        ahead is NOT counted; it is listed as still to come.
//  OUT = expenses dated in the period (spending, down payments, paid bills,
//        Auto Pay) + bill dates that have come and nobody recorded (assumed
//        paid, A7). A bill that was paid or settled is its expense, never both.
// Pure: the server's finance snapshot (this month) and the Finance tab (any
// period) call this one function, so they cannot disagree (Rule 1).
import { incomeLedgerForMonth, type IncomePayment, type LedgerIncome, type LedgerPaycheck } from "./income-ledger";
import { buildBillsTimeline, type BillsTimelineObligation, type BillTimelineRow } from "./bills-timeline";
import { sumExpenses, type LedgerExpenseLike } from "./expense-ledger";
import { spendByCategory as spendByCategoryOf } from "./budget-ledger";
import { debtPaymentLiabilityIds, withEffectiveCategories } from "./expense-effective-category";

export const CASH_FLOW_PERIODS = ["month", "30d", "90d", "1y", "all"] as const;
export type CashFlowPeriod = typeof CASH_FLOW_PERIODS[number];
export const CASH_FLOW_PERIOD_LABELS: Record<CashFlowPeriod, string> = {
  month: "This month", "30d": "30 days", "90d": "90 days", "1y": "1 year", all: "All time",
};

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
const addDays = (iso: string, n: number) => {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const addMonths = (ym: string, n: number) => {
  const [y, m] = ym.split("-").map(Number);
  const d = new Date(Date.UTC(y, m - 1 + n, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
};
const monthEnd = (ym: string) => {
  const [y, m] = ym.split("-").map(Number);
  return `${ym}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, "0")}`;
};
const dayOf = (v: unknown) => (typeof v === "string" && DAY.test(v.slice(0, 10)) ? v.slice(0, 10) : "");

/** The first day of a period ending today ("all": the earliest record, else a year back). */
export function periodStart(period: CashFlowPeriod, today: string, earliest?: string | null): string {
  switch (period) {
    case "month": return `${today.slice(0, 7)}-01`;
    case "30d": return addDays(today, -29);
    case "90d": return addDays(today, -89);
    case "1y": return addDays(today, -364);
    case "all": return earliest && DAY.test(earliest) && earliest < today ? earliest : addDays(today, -364);
  }
}

export interface PeriodIncomeRow extends IncomePayment {
  /** The day this row counts on: the day it arrived, or its pay day when assumed. */
  countsOn: string | null;
}

export interface PeriodCashFlow {
  period: CashFlowPeriod;
  start: string;
  end: string;
  /** Confirmed income that arrived in the period. */
  received: number;
  /** Pay days that came in the period with nothing confirmed: assumed received. */
  assumedIn: number;
  /** received + assumedIn — the period's income. */
  in: number;
  /** Expenses dated in the period (through today). */
  spent: number;
  /** Bill dates that came with nothing recorded: assumed paid. */
  assumedBills: number;
  /** spent + assumedBills — the period's money out. */
  out: number;
  net: number;
  /** net ÷ in, whole percent; null with no income. */
  savingsRatePct: number | null;
  /** The rows behind `in` (received + assumed), newest first. */
  incomeRows: PeriodIncomeRow[];
  /** Pay days still to come this calendar month (listed, not counted). */
  comingIn: PeriodIncomeRow[];
  comingInTotal: number;
  /** The bill dates behind `assumedBills`. */
  assumedBillRows: BillTimelineRow[];
  /** The expenses behind `spent`, newest first. */
  expenseRows: Array<LedgerExpenseLike & { date?: string | null }>;
  /** `spent` by category, keyed like the budgets (the month's snapshot map). */
  spendByCategory: Record<string, number>;
}

export interface PeriodInputs {
  incomes: ReadonlyArray<LedgerIncome> | null | undefined;
  paychecks: ReadonlyArray<LedgerPaycheck> | null | undefined;
  expenses: ReadonlyArray<LedgerExpenseLike & { date?: string | null }> | null | undefined;
  obligations: ReadonlyArray<BillsTimelineObligation> | null | undefined;
  /** For a loan payment's effective category ("debt"); optional. */
  profiles?: ReadonlyArray<any> | null;
  today: string;
}

/** The earliest dated record, for "All time". */
export function earliestRecordDay(inp: Omit<PeriodInputs, "today">): string | null {
  let min = "";
  const see = (v: unknown) => { const d = dayOf(v); if (d && (!min || d < min)) min = d; };
  for (const e of inp.expenses || []) see((e as any)?.date);
  for (const i of inp.incomes || []) see(i?.date);
  for (const p of inp.paychecks || []) { see((p as any)?.received_date ?? (p as any)?.receivedDate); see((p as any)?.expected_date ?? (p as any)?.expectedDate); }
  return min || null;
}

export function cashFlowForPeriod(period: CashFlowPeriod, inp: PeriodInputs): PeriodCashFlow {
  const today = inp.today.slice(0, 10);
  const start = periodStart(period, today, period === "all" ? earliestRecordDay(inp) : null);
  return { ...cashFlowBetween(start, today, inp), period };
}

/**
 * The same computation for any span `start`..`end` (end never after today:
 * nothing ahead is counted) — the six-month trend chart's bars, one month at
 * a time. `comingIn` is only filled when the span ends today.
 */
export function cashFlowBetween(startDay: string, endDay: string, inp: PeriodInputs): PeriodCashFlow {
  const today = inp.today.slice(0, 10);
  const start = startDay.slice(0, 10);
  const last = endDay.slice(0, 10) < today ? endDay.slice(0, 10) : today;
  const inRange = (d: string | null) => !!d && d >= start && d <= last;
  const period: CashFlowPeriod = "month";

  // ── Income: every month the period touches, each row on the day it counts ──
  const incomeRows: PeriodIncomeRow[] = [];
  const firstYm = start.slice(0, 7);
  const thisYm = today.slice(0, 7);
  const lastYm = last.slice(0, 7);
  const months: string[] = [];
  for (let ym = firstYm; ym <= lastYm && months.length < 600; ym = addMonths(ym, 1)) months.push(ym);
  let comingIn: PeriodIncomeRow[] = [];
  for (const ym of months) {
    for (const r of incomeLedgerForMonth(inp.incomes, inp.paychecks, ym, today)) {
      if (r.status === "received" || r.status === "partial") {
        const on = r.receivedDay ?? r.day;
        // A late payment is listed in the month it ARRIVED (lateFor) and again
        // as its pay day's row: count it once, by its arrival.
        if (inRange(on) && !incomeRows.some((x) => x.paycheckId && x.paycheckId === r.paycheckId)) incomeRows.push({ ...r, countsOn: on });
      } else if (r.status === "assumed") {
        if (inRange(r.day)) incomeRows.push({ ...r, countsOn: r.day });
      } else if (last === today && r.status === "expected" && ym === thisYm && r.day && r.day > today && r.day <= monthEnd(thisYm)) {
        comingIn.push({ ...r, countsOn: null });
      }
    }
  }
  incomeRows.sort((a, b) => String(b.countsOn).localeCompare(String(a.countsOn)));
  comingIn = comingIn.sort((a, b) => String(a.day).localeCompare(String(b.day)));
  const received = incomeRows.filter((r) => r.status !== "assumed").reduce((s, r) => s + (r.actual ?? 0), 0);
  const assumedIn = incomeRows.filter((r) => r.status === "assumed").reduce((s, r) => s + (r.expected ?? 0), 0);

  // ── Out: expenses on their day, and bill dates nobody recorded ──
  const expenses = (inp.expenses || []).filter((e) => inRange(dayOf((e as any)?.date)));
  const spent = sumExpenses(expenses);
  const spendByCategory = spendByCategoryOf(withEffectiveCategories(expenses as any[], debtPaymentLiabilityIds((inp.profiles || []) as any[])));
  const expenseRows = expenses.slice().sort((a, b) => dayOf((b as any).date).localeCompare(dayOf((a as any).date)));
  const pastDays = Math.max(0, Math.round((Date.parse(`${today}T12:00:00Z`) - Date.parse(`${start}T12:00:00Z`)) / 86_400_000));
  const assumedBillRows = buildBillsTimeline(inp.obligations, today, { pastDays })
    .past.filter((r) => r.state === "assumed" && inRange(r.date));
  const assumedBills = assumedBillRows.reduce((s, r) => s + (Number(r.amount) || 0), 0);

  const inTotal = received + assumedIn;
  const out = spent + assumedBills;
  const net = inTotal - out;
  return {
    period, start, end: last,
    received: round2(received), assumedIn: round2(assumedIn), in: round2(inTotal),
    spent: round2(spent), assumedBills: round2(assumedBills), out: round2(out), net: round2(net),
    savingsRatePct: inTotal > 0 ? Math.round((net / inTotal) * 100) : null,
    incomeRows, comingIn, comingInTotal: round2(comingIn.reduce((s, r) => s + (r.expected ?? 0), 0)),
    assumedBillRows, expenseRows, spendByCategory,
  };
}

/** The figures a finance snapshot carries for the month (no row lists, but
 *  the payments still to come, so a screen can say what is ahead). */
export interface CashFlowSummary {
  start: string; end: string;
  received: number; assumedIn: number; in: number;
  spent: number; assumedBills: number; out: number; net: number;
  savingsRatePct: number | null;
  comingInTotal: number;
}

export function cashFlowSummary(c: PeriodCashFlow): CashFlowSummary {
  return {
    start: c.start, end: c.end, received: c.received, assumedIn: c.assumedIn, in: c.in,
    spent: c.spent, assumedBills: c.assumedBills, out: c.out, net: c.net,
    savingsRatePct: c.savingsRatePct, comingInTotal: c.comingInTotal,
  };
}
