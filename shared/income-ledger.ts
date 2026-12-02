// THE income ledger: every payment of every income source, with its status,
// for a month (owner, 2026-12-01: "If I create a recurring income source, the
// app must automatically generate expected payments for the appropriate
// dates … Confirmed payments must be included in actual cash flow based on
// when they were received … Make all income totals clickable so I can see
// exactly which payments contributed … Prevent duplicate income").
//
// Every income figure in the app is a sum over these rows (`incomeTotals`):
// the month's EXPECTED income (what the month should bring: received amounts
// where a payment was confirmed, the schedule's amount where it was not,
// nothing for a skipped one) and its RECEIVED income (confirmed money, in the
// month it arrived). A screen that shows a total lists the rows behind it.
//
// A payment's status:
//   received   a confirmed paycheck for that pay day, at least the amount due
//   partial    confirmed for less than was due
//   skipped    the person skipped that one pay day (`income-skip:<day>`)
//   overdue    its day has passed and nothing confirmed it
//   expected   still ahead (today included)
// One payment can never count twice: a confirmed paycheck is matched to the
// pay day it covers (by the source — `notes: income:<id>` or the source's
// name — and its expected day, else the same day and amount), and an
// unmatched confirmed paycheck is its own row. A one-time income is a record
// of money that came in: received on its date (expected if dated ahead).

import {
  canonicalIncomeFrequency,
  incomeOccurrenceDaysInMonth,
  isReceivedPaycheck,
  isSatisfiedExpectedPaycheck,
  paycheckAmount,
  paycheckReceivedDay,
  toMonthlyAmount,
} from "./obligation-windows";
import { incomeRunsInMonth, isVariableIncome, skippedIncomeDays } from "./income-status";
import { getUserCurrentMonth, getUserToday } from "./timezone";

/**
 * expected — the pay day is still ahead (not counted yet);
 * assumed  — the pay day has come and nobody confirmed it: counted as income ON
 *            that day (owner, 2026-12-02: "if it's due on the 29th I want it to
 *            show up on the 29th the assumed income"), until confirmed, edited,
 *            skipped or deleted;
 * received / partial — confirmed; skipped — not coming.
 */
export type IncomePaymentStatus = "expected" | "received" | "partial" | "assumed" | "skipped";

export interface LedgerIncome {
  id?: string | null;
  description?: string | null;
  amount?: number | string | null;
  frequency?: string | null;
  date?: string | null;
  category?: string | null;
  tags?: ReadonlyArray<unknown> | null;
  linkedProfiles?: ReadonlyArray<string> | null;
}

export interface LedgerPaycheck {
  id?: string | null;
  source?: string | null;
  amount?: number | string | null;
  actual_amount?: number | string | null;
  actualAmount?: number | string | null;
  expected_date?: string | null;
  expectedDate?: string | null;
  received_date?: string | null;
  receivedDate?: string | null;
  confirmed?: boolean | null;
  notes?: string | null;
}

export interface IncomePayment {
  /** Stable: `<sourceId>:<day>`, `paycheck:<id>`, `once:<sourceId>`, `undated:<sourceId>`. */
  key: string;
  sourceId: string | null;
  sourceName: string;
  /** The scheduled pay day (an unscheduled paycheck: the day it arrived). */
  day: string | null;
  /** The day the money arrived, when it did. */
  receivedDay: string | null;
  /** What was due (null for money that came with no schedule). */
  expected: number | null;
  /** What arrived (null until confirmed). */
  actual: number | null;
  status: IncomePaymentStatus;
  /** The confirming paycheck, for edit / reopen. */
  paycheckId: string | null;
  /** The source's amount is an estimate. */
  variable: boolean;
  /** A recurring source with no first pay day: its monthly equivalent. */
  undated?: boolean;
  kind: "scheduled" | "one-time" | "unscheduled" | "undated";
  /** Money that arrived this month for a pay day of ANOTHER month: received
   *  here, expected there (so neither month counts it twice). */
  lateFor?: string;
  profileIds: string[];
}

const DAY = /^\d{4}-\d{2}-\d{2}/;
const day10 = (v: unknown) => (typeof v === "string" && DAY.test(v) ? v.slice(0, 10) : null);
const norm = (s: unknown) => String(s ?? "").trim().toLowerCase().replace(/\s+/g, " ");
const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
const expectedDayOf = (p: LedgerPaycheck) => day10(p.expected_date ?? p.expectedDate);

/** Does this paycheck belong to this source? */
export function paycheckBelongsTo(p: LedgerPaycheck, income: { id?: string | null; description?: string | null }): boolean {
  if (String(p.notes || "").includes(`income:${income.id}`)) return true;
  const n = norm(income.description);
  return !!n && norm(p.source) === n;
}

/**
 * Every payment in month `ym` ("YYYY-MM"), for the given sources and
 * paychecks, as of `today`. Sorted by day.
 */
export function incomeLedgerForMonth(
  incomes: ReadonlyArray<LedgerIncome> | null | undefined,
  paychecks: ReadonlyArray<LedgerPaycheck> | null | undefined,
  ym: string,
  today: string,
): IncomePayment[] {
  const rows: IncomePayment[] = [];
  const all = (paychecks || []).filter(Boolean);
  const confirmed = all.filter((p) => isReceivedPaycheck(p as any));
  const used = new Set<LedgerPaycheck>();

  for (const [idx, src] of (incomes || []).entries()) {
    if (!src) continue;
    // A row with no id (an older caller's literal) is still income.
    const i = { ...src, id: src.id || `income-${idx}` } as LedgerIncome & { id: string };
    const amount = Number(i.amount) || 0;
    const name = String(i.description || "Income");
    const profileIds = Array.isArray(i.linkedProfiles) ? [...i.linkedProfiles] : [];
    const variable = isVariableIncome(i);
    const freq = canonicalIncomeFrequency(i.frequency);
    const anchor = day10(i.date);

    if (freq === "once") {
      if (!anchor || anchor.slice(0, 7) !== ym) continue;
      rows.push({
        key: `once:${i.id}`, sourceId: i.id, sourceName: name, day: anchor,
        receivedDay: anchor <= today ? anchor : null, expected: amount,
        actual: anchor <= today ? amount : null, status: anchor <= today ? "received" : "expected",
        paycheckId: null, variable, kind: "one-time", profileIds,
      });
      continue;
    }

    if (!anchor) {
      // No pay day on record: it cannot be placed inside the month, so it
      // keeps its monthly equivalent as one expected row (never received).
      if (!incomeRunsInMonth(i, ym)) continue;
      rows.push({
        key: `undated:${i.id}`, sourceId: i.id, sourceName: name, day: null, receivedDay: null,
        expected: round2(toMonthlyAmount(amount, i.frequency)), actual: null, status: "expected",
        paycheckId: null, variable, undated: true, kind: "undated", profileIds,
      });
      continue;
    }

    const skipped = skippedIncomeDays(i);
    for (const d of incomeOccurrenceDaysInMonth(i, ym)) {
      const match = confirmed.find((p) => !used.has(p) && paycheckBelongsTo(p, i) && expectedDayOf(p) === d)
        // A legacy twin: a confirmed paycheck for the same day and amount.
        ?? confirmed.find((p) => !used.has(p) && expectedDayOf(p) === d && Math.abs(paycheckAmount(p as any) - amount) < 0.005);
      if (match) used.add(match);
      const actual = match ? round2(paycheckAmount(match as any)) : null;
      const status: IncomePaymentStatus = match
        ? (actual! + 0.005 < amount && !variable ? "partial" : "received")
        : skipped.has(d) ? "skipped" : d <= today ? "assumed" : "expected";
      rows.push({
        key: `${i.id}:${d}`, sourceId: i.id, sourceName: name, day: d,
        receivedDay: match ? paycheckReceivedDay(match as any) : null,
        expected: amount, actual, status, paycheckId: match?.id ?? null, variable, kind: "scheduled", profileIds,
      });
    }
  }

  // A confirmed paycheck that covers no pay day of this month is money of
  // its own: in the month it ARRIVED. (One matched to a pay day of another
  // month is that month's row; it is not repeated here.)
  for (const p of confirmed) {
    if (used.has(p)) continue;
    const got = paycheckReceivedDay(p as any);
    if (!got || got.slice(0, 7) !== ym) continue;
    // Matched to one of its source's pay days in ANOTHER month: that month
    // expects it; this month only RECEIVED it.
    const owner = (incomes || []).find((i) => paycheckBelongsTo(p, i as any));
    const exp = expectedDayOf(p);
    const lateFor = owner && exp && exp.slice(0, 7) !== ym && incomeOccurrenceDaysInMonth(owner, exp.slice(0, 7)).includes(exp) ? exp : undefined;
    rows.push({
      ...(lateFor ? { lateFor } : {}),
      key: `paycheck:${p.id ?? got}`, sourceId: owner?.id ?? null, sourceName: String(p.source || owner?.description || "Paycheck"),
      day: got, receivedDay: got, expected: null, actual: round2(paycheckAmount(p as any)), status: "received",
      paycheckId: p.id ?? null, variable: false, kind: "unscheduled",
      profileIds: owner && Array.isArray(owner.linkedProfiles) ? [...owner.linkedProfiles] : [],
    });
  }

  // An expected paycheck someone entered by hand, not yet received, not
  // covered by a received twin, and not one of a source's own pay days.
  for (const p of all) {
    if (isReceivedPaycheck(p as any) || isSatisfiedExpectedPaycheck(p as any, all as any)) continue;
    const exp = expectedDayOf(p);
    if (!exp || exp.slice(0, 7) !== ym) continue;
    if (rows.some((r) => r.kind === "scheduled" && r.day === exp && (r.sourceName && norm(r.sourceName) === norm(p.source)))) continue;
    rows.push({
      key: `paycheck:${p.id ?? exp}`, sourceId: null, sourceName: String(p.source || "Paycheck"), day: exp, receivedDay: null,
      expected: round2(Number(p.amount) || 0), actual: null, status: exp <= today ? "assumed" : "expected",
      paycheckId: p.id ?? null, variable: false, kind: "unscheduled", profileIds: [],
    });
  }

  return rows.sort((a, b) => String(a.day ?? "").localeCompare(String(b.day ?? "")) || a.sourceName.localeCompare(b.sourceName));
}

export interface IncomeTotals {
  /** What the month should bring: confirmed amounts, else what is due; skipped is nothing. */
  expected: number;
  /** Confirmed money that arrived in the month (one-time income included). */
  received: number;
  /** Pay day come, not confirmed: counted on its day as assumed income. */
  assumed: number;
  /** What has come in so far: received in the month + assumed. The month's
   *  income figure on every screen (shared/cash-flow-period). */
  arrived: number;
  /** Due, still ahead: not counted yet. */
  upcoming: number;
  skipped: number;
  count: number;
}

/** The month's figures, from its ledger rows (and nothing else). */
export function incomeTotals(rows: ReadonlyArray<IncomePayment>, ym?: string): IncomeTotals {
  const t: IncomeTotals = { expected: 0, received: 0, assumed: 0, arrived: 0, upcoming: 0, skipped: 0, count: rows.length };
  for (const r of rows) {
    if (r.status === "skipped") { t.skipped += r.expected ?? 0; continue; }
    if (r.status === "received" || r.status === "partial") {
      if (!r.lateFor) t.expected += r.actual ?? 0;
      if (!ym || (r.receivedDay ?? r.day ?? "").slice(0, 7) === ym) t.received += r.actual ?? 0;
      continue;
    }
    t.expected += r.expected ?? 0;
    if (r.status === "assumed") t.assumed += r.expected ?? 0;
    else t.upcoming += r.expected ?? 0;
  }
  t.arrived = t.received + t.assumed;
  for (const k of ["expected", "received", "assumed", "arrived", "upcoming", "skipped"] as const) t[k] = round2(t[k]);
  return t;
}

/** Ledger and totals for a month in one call. */
export function monthIncome(
  incomes: ReadonlyArray<LedgerIncome> | null | undefined,
  paychecks: ReadonlyArray<LedgerPaycheck> | null | undefined,
  ym: string,
  today: string,
): { rows: IncomePayment[]; totals: IncomeTotals } {
  const rows = incomeLedgerForMonth(incomes, paychecks, ym, today);
  return { rows, totals: incomeTotals(rows, ym) };
}

export const INCOME_STATUS_LABELS: Record<IncomePaymentStatus, string> = {
  expected: "Expected",
  received: "Received",
  partial: "Partly received",
  assumed: "Assumed received",
  skipped: "Skipped",
};

/** This month's income so far in the user's zone (received + assumed on its
 *  pay day — the headline figure), for a screen that has the lists but no
 *  finance snapshot yet. */
export function incomeArrivedNow(
  incomes: ReadonlyArray<LedgerIncome> | null | undefined,
  paychecks: ReadonlyArray<LedgerPaycheck> | null | undefined,
  timezone: string,
): number {
  return monthIncome(incomes, paychecks, getUserCurrentMonth(timezone), getUserToday(timezone)).totals.arrived;
}
