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
import {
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

export type PayDayState = "received" | "assumed" | "upcoming";

export interface PayDay {
  day: string;
  expected: number;
  state: PayDayState;
  /** The paycheck that confirms it, and what actually arrived. */
  paycheckId?: string | null;
  actual?: number | null;
}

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
  /** Pay days from the start (at most the last 24), newest first. */
  history: PayDay[];
  /** Received this calendar year: confirmed and assumed, apart. */
  yearToDate: { received: number; assumed: number };
  /** Payments confirmed against it that fell on no scheduled day (a bonus, an irregular pay). */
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
  income: Pick<IncomeSourceInput, "description">,
  paychecks: ReadonlyArray<SourcePaycheck> | null | undefined,
): SourcePaycheck[] {
  const name = norm(income.description);
  if (!name) return [];
  return (paychecks || []).filter((p) => isReceivedPaycheck(p) && norm(p.source) === name);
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
  const mine = paychecksForSource(income, paychecks);
  const confirmedByDay = new Map<string, SourcePaycheck>();
  for (const p of mine) {
    const d = paycheckReceivedDay(p);
    if (d && !confirmedByDay.has(d)) confirmedByDay.set(d, p);
    const expected = typeof p.expected_date === "string" ? p.expected_date.slice(0, 10) : null;
    if (expected && !confirmedByDay.has(expected)) confirmedByDay.set(expected, p);
  }

  const used = new Set<SourcePaycheck>();
  let history: PayDay[] = [];
  if (startDay) {
    const days = payDaysBetween(income, ymOf(startDay), ymOf(today));
    history = days.map((day) => {
      const p = confirmedByDay.get(day);
      if (p) used.add(p);
      return {
        day,
        expected: perPayment,
        state: day > today ? "upcoming" : p ? "received" : "assumed",
        paycheckId: p?.id ?? null,
        actual: p ? paycheckAmount(p) : null,
      } as PayDay;
    }).filter((d) => d.state !== "upcoming").reverse().slice(0, 24);
  }
  const extraPayments = mine.filter((p) => !used.has(p))
    .map((p) => ({ id: p.id ?? null, day: paycheckReceivedDay(p) || "", amount: paycheckAmount(p) }))
    .filter((p) => p.day)
    .sort((a, b) => (a.day < b.day ? 1 : -1));

  const year = today.slice(0, 4);
  const yearToDate = { received: 0, assumed: 0 };
  for (const d of history) {
    if (!d.day.startsWith(year)) continue;
    if (d.state === "received") yearToDate.received += d.actual ?? d.expected;
    else if (d.state === "assumed") yearToDate.assumed += d.expected;
  }
  for (const p of extraPayments) if (p.day.startsWith(year)) yearToDate.received += p.amount;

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
    nextPayDay: status === "active" && !once ? nextIncomePayDay(income, today) : (once && startDay && startDay >= today ? startDay : null),
    history,
    yearToDate,
    extraPayments,
  };
}
