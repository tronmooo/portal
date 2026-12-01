// The income-source operations: pause / resume / end, the pay terms
// ("$85,000 a year, every two weeks"), and "I received my paycheck". The
// screens (routes.ts) and chat (ai-engine.ts) both come here, so a change
// made in either place is the same change (Rule 1, I19). Each one is applied
// to the STORED row's tags (Rule 6, I6), never to a list the caller sent.

import type { Income } from "@shared/schema";
import {
  canonicalIncomeFrequency,
} from "@shared/obligation-windows";
import {
  INCOME_KINDS,
  perPaymentAmount,
  withIncomeTerms,
  type IncomeKind,
} from "@shared/income-status";
import { paychecksForSource } from "@shared/income-sources";
import { writeFromStoredRow } from "./stored-row-write";

type IncomeStorage = {
  getIncomes(): Promise<Income[]>;
  updateIncome(id: string, data: Partial<Income>): Promise<Income | undefined>;
  getPaychecks(): Promise<any[]>;
  createPaycheck(p: { source: string; amount: number; expected_date: string; notes?: string }): Promise<any>;
  confirmPaycheck(id: string, actual_amount?: number, received_date?: string): Promise<any>;
};

export type OpResult<T> = { ok: true; row: T } | { ok: false; status: number; error: string };

const DAY = /^\d{4}-\d{2}-\d{2}$/;

async function readIncome(storage: IncomeStorage, id: string): Promise<Income | undefined> {
  return (await storage.getIncomes()).find((i) => i.id === id);
}

/** Pause (from a day), resume, or end (on a day) an income source. */
export async function setIncomeStatus(
  storage: IncomeStorage,
  id: string,
  status: unknown,
  day: unknown,
  today: string,
): Promise<OpResult<Income>> {
  if (status !== "active" && status !== "paused" && status !== "ended") {
    return { ok: false, status: 400, error: 'status must be "active", "paused" or "ended"' };
  }
  const on = day == null || day === "" ? today : String(day);
  if (!DAY.test(on)) return { ok: false, status: 400, error: "day must be YYYY-MM-DD" };
  return writeFromStoredRow<Income, Partial<Income>>({
    read: () => readIncome(storage, id),
    compute: (row) => ({
      patch: { tags: withIncomeTerms(row.tags, { stop: status === "active" ? null : { status, day: on } }) },
    }),
    write: (patch) => storage.updateIncome(id, { tags: patch.tags }),
  });
}

export interface IncomeTermsInput {
  /** Per year, before tax. */
  annual?: number | null;
  hourlyRate?: number | null;
  hoursPerWeek?: number | null;
  frequency?: string | null;
  variable?: boolean | null;
  kind?: string | null;
}

/**
 * The pay terms as the person states them. An annual salary or an hourly
 * rate sets the amount of each payment from the schedule; the statement is
 * kept so the page can show it ("$95,000 a year · every 2 weeks").
 */
export function termsPatch(row: Pick<Income, "tags" | "frequency">, input: IncomeTermsInput): { ok: true; patch: Partial<Income> } | { ok: false; error: string } {
  const patch: Partial<Income> = {};
  const terms: Parameters<typeof withIncomeTerms>[1] = {};
  let freq = row.frequency;
  if (input.frequency != null) {
    const f = canonicalIncomeFrequency(input.frequency);
    if (!f) return { ok: false, error: `Unknown frequency "${input.frequency}"` };
    patch.frequency = f;
    freq = f;
  }
  const num = (v: unknown) => (v == null || v === "" ? null : Number(v));
  const annual = num(input.annual), rate = num(input.hourlyRate), hours = num(input.hoursPerWeek);
  for (const [n, v] of [["annual", annual], ["hourlyRate", rate], ["hoursPerWeek", hours]] as const) {
    if (v != null && (!Number.isFinite(v) || v <= 0 || v > 100_000_000)) return { ok: false, error: `${n} must be a positive number` };
  }
  if (annual != null) {
    const per = perPaymentAmount(freq, { annual });
    if (per == null) return { ok: false, error: "An annual amount needs a pay schedule (weekly, every 2 weeks, twice a month, monthly …)" };
    patch.amount = per;
    terms.annual = annual;
    terms.hourly = null;
  } else if (rate != null || hours != null) {
    if (rate == null || hours == null) return { ok: false, error: "Hourly pay needs both the rate and the hours per week" };
    const per = perPaymentAmount(freq, { hourlyRate: rate, hoursPerWeek: hours });
    if (per == null) return { ok: false, error: "Hourly pay needs a pay schedule (weekly, every 2 weeks …)" };
    patch.amount = per;
    terms.hourly = { rate, hoursPerWeek: hours };
    terms.annual = null;
  } else if (input.frequency != null) {
    // A new schedule for a salary keeps the salary: the payment is re-cut.
    const kept = readAnnual(row.tags);
    if (kept != null) {
      const per = perPaymentAmount(freq, { annual: kept });
      if (per != null) patch.amount = per;
    }
  }
  if (input.variable != null) terms.variable = !!input.variable;
  if (input.kind != null) {
    if (!(INCOME_KINDS as readonly string[]).includes(String(input.kind))) return { ok: false, error: `kind must be one of ${INCOME_KINDS.join(", ")}` };
    terms.kind = input.kind as IncomeKind;
  }
  if (Object.keys(terms).length) patch.tags = withIncomeTerms(row.tags, terms);
  return { ok: true, patch };
}

function readAnnual(tags: unknown): number | null {
  for (const t of Array.isArray(tags) ? tags : []) {
    const m = /^income-annual:(\d+(?:\.\d+)?)$/.exec(String(t));
    if (m) return Number(m[1]);
  }
  return null;
}

export async function setIncomeTerms(storage: IncomeStorage, id: string, input: IncomeTermsInput): Promise<OpResult<Income>> {
  return writeFromStoredRow<Income, Partial<Income>>({
    read: () => readIncome(storage, id),
    compute: (row) => {
      const r = termsPatch(row, input);
      return r.ok ? { patch: r.patch } : { status: 400, error: r.error };
    },
    write: (patch) => {
      const { expectedUpdatedAt: _e, ...rest } = patch as any;
      return storage.updateIncome(id, rest);
    },
  });
}

/**
 * "I received my paycheck": a confirmed paycheck under the source's name, so
 * the source's page lists it as Received and every income total counts it
 * once (`sumMonthIncomeToDate` folds a confirmed paycheck into the pay day it
 * covers). A second report for the same pay day and amount answers the one
 * already on file (`already: true`) — the same deposit is not booked twice.
 */
export async function recordIncomeReceived(
  storage: IncomeStorage,
  id: string,
  input: { day?: unknown; amount?: unknown },
  today: string,
): Promise<OpResult<{ paycheck: any; already: boolean; income: Income }>> {
  const income = await readIncome(storage, id);
  if (!income) return { ok: false, status: 404, error: "Income source not found" };
  const day = input.day == null || input.day === "" ? today : String(input.day);
  if (!DAY.test(day)) return { ok: false, status: 400, error: "day must be YYYY-MM-DD" };
  const amount = input.amount == null || input.amount === "" ? Number(income.amount) : Number(input.amount);
  if (!Number.isFinite(amount) || amount <= 0) return { ok: false, status: 400, error: "amount must be a positive number" };
  const existing = paychecksForSource(income, await storage.getPaychecks())
    .find((p) => String(p.expected_date || "").slice(0, 10) === day && Math.abs(Number(p.actual_amount ?? p.amount) - amount) < 0.005);
  if (existing) return { ok: true, row: { paycheck: existing, already: true, income } };
  const created = await storage.createPaycheck({ source: income.description, amount, expected_date: day, notes: `income:${income.id}` });
  const confirmed = await storage.confirmPaycheck(created.id, amount, day);
  return { ok: true, row: { paycheck: confirmed, already: false, income } };
}
