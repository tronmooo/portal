// What ONE income source looks like on its own page and in the Income
// Sources list (owner, 2026-12-01): its schedule in words, the amount per
// payment and per year, its next expected payment, and every pay day so far
// marked Received (a paycheck confirmed against it) or Assumed (the day
// passed; nothing confirmed it — A2's rule for bills, applied to income).
//
// Every figure here is read from the shared engines: pay days are
// `incomeOccurrenceDaysInMonth`, the monthly equivalent `toMonthlyAmount`,
// pause / end `shared/income-status`. Nothing is stored.
//
// A received paycheck belongs to a source when its `source` names the
// source (same words, case and spacing aside) — the one link the paychecks
// table has always had. `POST /api/incomes/:id/received` writes it that way.

import {
  canonicalIncomeFrequency,
  incomeOccurrenceDaysInMonth,
  isReceivedPaycheck,
  paycheckAmount,
  paycheckReceivedDay,
  toMonthlyAmount,
  type ReceivedPaycheckInput,
} from "./obligation-windows";
import { incomeLedgerForMonth, paycheckBelongsTo, type IncomePayment, type IncomePaymentStatus } from "./income-ledger";
import {
  incomeAccountId,
  incomeLinkIds,
  annualSalaryOf,
  hourlyTermsOf,
  incomeKindOf,
  incomeStatus,
  incomeStop,
  isVariableIncome,
  paysPerYear,
  INCOME_KIND_LABELS,
  type IncomeKind,
  type IncomeStatus,
} from "./income-status";

export interface IncomeSourceInput {
  id: string;
  description: string;
  amount: number | string;
  frequency?: string | null;
  category?: string | null;
  date?: string | null;
  tags?: ReadonlyArray<unknown> | null;
  linkedProfiles?: ReadonlyArray<string> | null;
}

export interface SourcePaycheck extends ReceivedPaycheckInput {
  id?: string | null;
  source?: string | null;
}

export type PayDayState = IncomePaymentStatus;

/** One payment of the source, as the ledger reads it. */
export type PayDay = IncomePayment;

export interface IncomeSourceView {
  id: string;
  name: string;
  kind: IncomeKind;
  kindLabel: string;
  status: IncomeStatus;
  /** "Every 2 weeks", "Monthly", "Once" … */
  scheduleLabel: string;
  perPayment: number;
  monthly: number;
  yearly: number | null;
  annualSalary: number | null;
  hourly: { rate: number; hoursPerWeek: number } | null;
  variable: boolean;
  startDay: string | null;
  stopDay: string | null;
  nextPayDay: string | null;
  accountId: string | null;
  linkIds: string[];
  /** Past and current payments, newest first (at most 36). */
  history: PayDay[];
  /** The next payments still expected (at most 3). */
  upcoming: PayDay[];
  /** Money received from it — this month, this year, ever. */
  received: { month: number; year: number; allTime: number };
  /** Kept for older readers: received / not confirmed this year. */
  yearToDate: { received: number; assumed: number };
  /** Payments confirmed against it that fell on no scheduled day. */
  extraPayments: { id?: string | null; day: string; amount: number }[];
}

const SCHEDULE_LABELS: Record<string, string> = {
  once: "One time", daily: "Daily", weekly: "Weekly", biweekly: "Every 2 weeks",
  semimonthly: "Twice a month", monthly: "Monthly", bimonthly: "Every 2 months",
  quarterly: "Quarterly", semiannual: "Twice a year", yearly: "Yearly", custom: "Custom",
};

export function incomeScheduleLabel(frequency: unknown): string {
  const f = canonicalIncomeFrequency(frequency);
  return f ? SCHEDULE_LABELS[f] ?? "Monthly" : "Monthly";
}

const norm = (s: unknown) => String(s ?? "").trim().toLowerCase().replace(/\s+/g, " ");

/** The received paychecks that belong to this source. */
export function paychecksForSource(
  income: Pick<IncomeSourceInput, "description"> & { id?: string },
  paychecks: ReadonlyArray<SourcePaycheck> | null | undefined,
): SourcePaycheck[] {
  return (paychecks || []).filter((p) => isReceivedPaycheck(p) && paycheckBelongsTo(p as any, { id: income.id, description: income.description }));
}

function ymOf(day: string) { return day.slice(0, 7); }
function addMonths(ym: string, n: number): string {
  const y = Number(ym.slice(0, 4)), m = Number(ym.slice(5, 7)) - 1 + n;
  const d = new Date(Date.UTC(y, m, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

/** Every scheduled pay day from `fromYm` through `toYm` (inclusive). */
function payDaysBetween(income: IncomeSourceInput, fromYm: string, toYm: string, limit = 400): string[] {
  const out: string[] = [];
  for (let ym = fromYm; ym <= toYm && out.length < limit; ym = addMonths(ym, 1)) {
    out.push(...incomeOccurrenceDaysInMonth(income, ym));
  }
  return out;
}

/** The next day this source is expected to pay, on or after `today` (null: none in the next 13 months). */
export function nextIncomePayDay(income: IncomeSourceInput, today: string): string | null {
  const ym = ymOf(today);
  for (let k = 0; k <= 13; k++) {
    const days = incomeOccurrenceDaysInMonth(income, addMonths(ym, k)).filter((d) => d >= today);
    if (days.length) return days[0];
  }
  return null;
}

export function buildIncomeSourceView(
  income: IncomeSourceInput,
  paychecks: ReadonlyArray<SourcePaycheck> | null | undefined,
  today: string,
): IncomeSourceView {
  const perPayment = Number(income.amount) || 0;
  const freq = canonicalIncomeFrequency(income.frequency) ?? "monthly";
  const once = freq === "once";
  const startDay = typeof income.date === "string" && /^\d{4}-\d{2}-\d{2}/.test(income.date) ? income.date.slice(0, 10) : null;
  const stop = incomeStop(income);
  // Only this source's paychecks: another source's payment never lands here.
  const mine = (paychecks || []).filter((p) => paycheckBelongsTo(p as any, income));
  const thisYm = ymOf(today);
  // The ledger, month by month, from the first pay day to two months ahead.
  const firstYm = startDay ? ymOf(startDay) : thisYm;
  const rows: PayDay[] = [];
  for (let ym = firstYm < addMonths(thisYm, -60) ? addMonths(thisYm, -60) : firstYm; ym <= addMonths(thisYm, 2); ym = addMonths(ym, 1)) {
    for (const r of incomeLedgerForMonth([income], mine as any, ym, today)) {
      if (r.sourceId === income.id || r.kind === "unscheduled") rows.push(r);
    }
  }
  const past = rows.filter((r) => r.status !== "expected" || r.lateFor);
  const history = past.slice().reverse().slice(0, 36);
  const upcoming = rows.filter((r) => r.status === "expected" && !r.undated).slice(0, 3);
  const extraPayments = rows.filter((r) => r.kind === "unscheduled" && !r.lateFor)
    .map((r) => ({ id: r.paycheckId, day: r.day || "", amount: r.actual ?? 0 }))
    .sort((a, b) => (a.day < b.day ? 1 : -1));

  const received = { month: 0, year: 0, allTime: 0 };
  let notConfirmedThisYear = 0;
  for (const r of rows) {
    if (r.status === "received" || r.status === "partial") {
      const got = (r.receivedDay ?? r.day ?? "");
      const amt = r.actual ?? 0;
      received.allTime += amt;
      if (got.startsWith(today.slice(0, 4))) received.year += amt;
      if (got.slice(0, 7) === thisYm) received.month += amt;
    } else if (r.status === "assumed" && (r.day ?? "").startsWith(today.slice(0, 4))) {
      notConfirmedThisYear += r.expected ?? 0;
    }
  }
  const round = (n: number) => Math.round(n * 100) / 100;

  const status = incomeStatus(income, today);
  const n = paysPerYear(freq);
  const kind = incomeKindOf(income);
  return {
    id: income.id,
    name: income.description,
    kind,
    kindLabel: INCOME_KIND_LABELS[kind],
    status,
    scheduleLabel: incomeScheduleLabel(freq),
    perPayment,
    monthly: once || status !== "active" ? 0 : toMonthlyAmount(perPayment, freq),
    yearly: once ? null : annualSalaryOf(income) ?? (n ? perPayment * n : null),
    annualSalary: annualSalaryOf(income),
    hourly: hourlyTermsOf(income),
    variable: isVariableIncome(income),
    startDay,
    stopDay: stop?.day ?? null,
    nextPayDay: upcoming[0]?.day ?? (status === "active" && !once ? nextIncomePayDay(income, today) : null),
    accountId: incomeAccountId(income),
    linkIds: incomeLinkIds(income),
    history,
    upcoming,
    received: { month: round(received.month), year: round(received.year), allTime: round(received.allTime) },
    yearToDate: { received: round(received.year), assumed: round(notConfirmedThisYear) },
    extraPayments,
  };
}
