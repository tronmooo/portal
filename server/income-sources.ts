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
  incomeStatus,
  isVariableIncome,
  perPaymentAmount,
  skippedIncomeDays,
  withIncomeLinks,
  incomeLinkIds,
  withIncomeTerms,
  withSkippedDay,
  type IncomeKind,
} from "@shared/income-status";
import { incomeLedgerForMonth, paycheckBelongsTo } from "@shared/income-ledger";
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
 * Which pay day "I received my paycheck" means when no day was named: the
 * most recent one that is due and not yet received (overdue, or today), else
 * the next one within three days, else today (money that came with no
 * schedule).
 */
function payDayToConfirm(income: Income, paychecks: any[], today: string): string {
  const ym = today.slice(0, 7);
  const prev = (() => { const d = new Date(`${ym}-01T00:00:00Z`); d.setUTCMonth(d.getUTCMonth() - 1); return d.toISOString().slice(0, 7); })();
  const rows = [...incomeLedgerForMonth([income as any], paychecks, prev, today), ...incomeLedgerForMonth([income as any], paychecks, ym, today)]
    .filter((r) => r.sourceId === income.id && r.kind === "scheduled" && r.day);
  const due = rows.filter((r) => r.status === "overdue" || (r.status === "expected" && r.day === today));
  if (due.length) return due[due.length - 1].day!;
  const soon = rows.find((r) => r.status === "expected" && r.day! > today && daysBetween(today, r.day!) <= 3);
  return soon?.day ?? today;
}

function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
}

/**
 * A payment from this source arrived. It CONFIRMS the pay day it covers — a
 * paycheck under the source (`notes: income:<id>`), received on the day it
 * landed — so the source's page lists that day as Received and every income
 * total counts it once (shared/income-ledger matches it to the pay day). The
 * same pay day reported again with the same amount answers the one on file
 * (`already`); with another amount it is an EDIT of that payment (`edited`),
 * never a second one. An expected paycheck someone typed for that day is the
 * one confirmed. A skipped day that turns out to have been paid is unskipped.
 */
export async function recordIncomeReceived(
  storage: IncomeStorage,
  id: string,
  input: { day?: unknown; amount?: unknown; receivedDay?: unknown; note?: string },
  today: string,
): Promise<OpResult<{ paycheck: any; already: boolean; edited?: boolean; day: string; income: Income }>> {
  const income = await readIncome(storage, id);
  if (!income) return { ok: false, status: 404, error: "Income source not found" };
  const paychecks = await storage.getPaychecks();
  const day = input.day == null || input.day === "" ? payDayToConfirm(income, paychecks, today) : String(input.day);
  if (!DAY.test(day)) return { ok: false, status: 400, error: "day must be YYYY-MM-DD" };
  const got = input.receivedDay == null || input.receivedDay === "" ? (day <= today ? day : today) : String(input.receivedDay);
  if (!DAY.test(got)) return { ok: false, status: 400, error: "receivedDay must be YYYY-MM-DD" };
  const amount = input.amount == null || input.amount === "" ? Number(income.amount) : Number(input.amount);
  if (!Number.isFinite(amount) || amount <= 0) return { ok: false, status: 400, error: "amount must be a positive number" };
  const forDay = paychecks.filter((p) => paycheckBelongsTo(p, income) && String(p.expected_date || "").slice(0, 10) === day);
  const confirmed = forDay.find((p) => p.confirmed === true);
  if (skippedIncomeDays(income).has(day)) await setIncomePaymentMark(storage, id, day, false);
  if (confirmed) {
    const same = Math.abs(Number(confirmed.actual_amount ?? confirmed.amount) - amount) < 0.005;
    if (same && String(confirmed.received_date || "").slice(0, 10) === got) return { ok: true, row: { paycheck: confirmed, already: true, day, income } };
    const edited = await storage.confirmPaycheck(confirmed.id, amount, got);
    return { ok: true, row: { paycheck: edited, already: false, edited: true, day, income } };
  }
  const waiting = forDay.find((p) => p.confirmed !== true);
  const row = waiting ?? await storage.createPaycheck({ source: income.description, amount: Number(income.amount) || amount, expected_date: day, notes: [`income:${income.id}`, input.note].filter(Boolean).join(" ") });
  const done = await storage.confirmPaycheck(row.id, amount, got);
  return { ok: true, row: { paycheck: done, already: false, day, income } };
}

/** Skip one pay day (or take the skip back). The source is not touched. */
async function setIncomePaymentMark(storage: IncomeStorage, id: string, day: string, skipped: boolean): Promise<OpResult<Income>> {
  return writeFromStoredRow<Income, Partial<Income>>({
    read: () => readIncome(storage, id),
    compute: (row) => ({ patch: { tags: withSkippedDay(row.tags, day, skipped) } }),
    write: (patch) => storage.updateIncome(id, { tags: patch.tags }),
  });
}

/**
 * One payment's own action, never the source's schedule (owner, 2026-12-01:
 * "record, edit, skip, or confirm individual payments without modifying the
 * entire recurring income source"):
 *   received  — confirm / record / edit it (amount, the day it arrived)
 *   skip      — that pay day will not come (nothing is counted for it)
 *   unskip    — it will after all
 *   reopen    — take a confirmation back (the paycheck that confirmed it is removed)
 */
export async function setIncomePayment(
  storage: IncomeStorage & { deletePaycheck(id: string): Promise<boolean> },
  id: string,
  day: string,
  input: { action?: unknown; amount?: unknown; receivedDay?: unknown },
  today: string,
): Promise<OpResult<any>> {
  if (!DAY.test(day)) return { ok: false, status: 400, error: "day must be YYYY-MM-DD" };
  const action = String(input.action || "");
  if (action === "received") return recordIncomeReceived(storage, id, { day, amount: input.amount, receivedDay: input.receivedDay }, today);
  const income = await readIncome(storage, id);
  if (!income) return { ok: false, status: 404, error: "Income source not found" };
  const confirmed = (await storage.getPaychecks()).filter((p) => p.confirmed === true && paycheckBelongsTo(p, income) && String(p.expected_date || "").slice(0, 10) === day);
  if (action === "skip") {
    if (confirmed.length) return { ok: false, status: 409, error: "That payment was received. Reopen it first if it did not come." };
    return setIncomePaymentMark(storage, id, day, true);
  }
  if (action === "unskip") return setIncomePaymentMark(storage, id, day, false);
  if (action === "reopen") {
    if (!confirmed.length) return { ok: false, status: 404, error: "No received payment on that day to reopen." };
    for (const p of confirmed) await storage.deletePaycheck(p.id);
    return { ok: true, row: { reopened: confirmed.length, day } };
  }
  return { ok: false, status: 400, error: 'action must be "received", "skip", "unskip" or "reopen"' };
}

/** Where the pay lands, and the assets / employers / businesses it comes from. */
export async function setIncomeLinks(
  storage: IncomeStorage & { getProfiles(): Promise<any[]> },
  id: string,
  input: { accountId?: unknown; linkIds?: unknown; shares?: unknown },
): Promise<OpResult<Income>> {
  const profiles = await storage.getProfiles();
  const known = new Set(profiles.map((p: any) => p.id));
  let accountId: string | null | undefined;
  if (input.accountId !== undefined) {
    if (input.accountId === null || input.accountId === "") accountId = null;
    else {
      const acct = profiles.find((p: any) => p.id === String(input.accountId));
      if (!acct || acct.type !== "account") return { ok: false, status: 400, error: "accountId must be one of your accounts" };
      accountId = acct.id;
    }
  }
  let linkIds: string[] | undefined;
  if (input.linkIds !== undefined) {
    if (!Array.isArray(input.linkIds)) return { ok: false, status: 400, error: "linkIds must be a list" };
    linkIds = input.linkIds.map(String);
    const missing = linkIds.filter((l) => !known.has(l));
    if (missing.length) return { ok: false, status: 400, error: "linkIds must name your own records" };
  }
  // A linked record's share of the income, in percent (null: an even split).
  let shares: Record<string, number | null> | undefined;
  if (input.shares !== undefined && input.shares !== null) {
    if (typeof input.shares !== "object" || Array.isArray(input.shares)) return { ok: false, status: 400, error: "shares must map a linked record to a percent" };
    shares = {};
    for (const [k, v] of Object.entries(input.shares as Record<string, unknown>)) {
      if (!known.has(k)) return { ok: false, status: 400, error: "shares must name your own records" };
      if (v === null || v === "") { shares[k] = null; continue; }
      const n = Number(v);
      if (!Number.isFinite(n) || n < 0 || n > 100) return { ok: false, status: 400, error: "a share is a percent from 0 to 100" };
      shares[k] = n;
    }
  }
  return writeFromStoredRow<Income, Partial<Income>>({
    read: () => readIncome(storage, id),
    compute: (row) => {
      if (shares) {
        const linked = new Set(linkIds ?? incomeLinkIds(row));
        const notLinked = Object.keys(shares).filter((k) => !linked.has(k));
        if (notLinked.length) return { status: 400, error: "a share must be for a record the income is linked to" };
      }
      return { patch: { tags: withIncomeLinks(row.tags, { accountId, linkIds, shares }) } };
    },
    write: (patch) => storage.updateIncome(id, { tags: patch.tags }),
  });
}

/**
 * A bank deposit being imported: is it a payment of a source already on the
 * books? It is when ONE active recurring source's name is in the deposit's
 * description (or the other way round), and one of its pay days within five
 * days of the deposit is not yet received or skipped, for an amount within
 * 15% of what was due (any amount for a variable source). Then that pay day
 * is CONFIRMED at the bank's amount and no new income is written (owner,
 * 2026-12-01: "Prevent duplicate income when a scheduled payment is
 * confirmed, manually recorded, or imported through a bank transaction").
 */
export async function matchIncomeDeposit(
  storage: IncomeStorage,
  txn: { id: string; amount: number; date: string; description: string },
  today: string,
): Promise<{ matched: boolean; sourceName?: string; day?: string }> {
  const desc = String(txn.description || "").toLowerCase();
  if (!desc || !(txn.amount > 0) || !DAY.test(txn.date)) return { matched: false };
  const incomes = (await storage.getIncomes()).filter((i) => canonicalIncomeFrequency(i.frequency) !== "once" && incomeStatus(i, txn.date) === "active");
  const named = incomes.filter((i) => {
    const n = String(i.description || "").toLowerCase().trim();
    if (n.length < 3) return false;
    if (desc.includes(n) || n.includes(desc)) return true;
    const word = n.split(/\s+/)[0];
    return word.length >= 4 && desc.includes(word);
  });
  if (named.length !== 1) return { matched: false };
  const income = named[0];
  const paychecks = await storage.getPaychecks();
  // Already this deposit (the same import uid): nothing new.
  if (paychecks.some((p) => String(p.notes || "").includes(`import-uid:${txn.id}`))) return { matched: true, sourceName: income.description };
  const months = [txn.date.slice(0, 7), shiftYm(txn.date.slice(0, 7), -1), shiftYm(txn.date.slice(0, 7), 1)];
  const rows = months.flatMap((ym) => incomeLedgerForMonth([income as any], paychecks, ym, today))
    .filter((r) => r.kind === "scheduled" && r.day && (r.status === "overdue" || r.status === "expected") && Math.abs(daysBetween(txn.date, r.day)) <= 5);
  const due = Number(income.amount) || 0;
  const fits = rows.filter((r) => isVariableIncome(income) || (due > 0 && Math.abs(txn.amount - due) <= due * 0.15));
  if (!fits.length) return { matched: false };
  fits.sort((a, b) => Math.abs(daysBetween(txn.date, a.day!)) - Math.abs(daysBetween(txn.date, b.day!)));
  const r = await recordIncomeReceived(storage, income.id, { day: fits[0].day, amount: txn.amount, receivedDay: txn.date, note: `import-uid:${txn.id}` }, today);
  return r.ok ? { matched: true, sourceName: income.description, day: fits[0].day! } : { matched: false };
}

function shiftYm(ym: string, n: number): string {
  const d = new Date(`${ym}-01T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + n);
  return d.toISOString().slice(0, 7);
}
