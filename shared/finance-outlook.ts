/**
 * What the Finance tab can say once it looks at WHAT THE PERSON HAS: which of
 * this month's money out the bank has confirmed, and what is safe to spend
 * before the next pay day.
 *
 * Owner, 2026-12-06: "The finance tab should be dynamic that it knows your
 * data and what your link data" — with the direction "separate what's known
 * from what's assumed, then look forward". Nothing here is a new figure of
 * its own (Rule 1): money out is the period cash flow's (`cashFlowBetween`),
 * what is due is the bills timeline every screen lists, pay days are the
 * income ledger's, balances are the account records'. A card exists only when
 * the records behind it do; a list still loading gives no card (Rule 7).
 *
 * Pure: no I/O, no clock of its own.
 */
import { cashFlowBetween, type PeriodInputs } from "./cash-flow-period";
import { incomeLedgerForMonth } from "./income-ledger";
import type { BillTimelineRow } from "./bills-timeline";
import { accountViews } from "./finance-accounts";

/** The tag a ledger row carries when a bank row is behind it (I14, BS6). */
export const BANK_BACKED_TAG_PREFIX = "import-uid:";
/** A bill date this many days old with no bank charge is worth a look. */
export const CHARGE_GRACE_DAYS = 3;
/** With no pay day known, "safe to spend" looks this far ahead. */
export const DEFAULT_HORIZON_DAYS = 14;
/** Never further than this, whatever the next pay day. */
export const MAX_HORIZON_DAYS = 31;
/** Usual daily spending is read over this many days… */
export const USUAL_SPEND_WINDOW_DAYS = 90;
/** …and needs at least this many days of history to be stated. */
export const USUAL_SPEND_MIN_DAYS = 14;

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const dayOf = (v: unknown) => { const s = String(v ?? "").slice(0, 10); return DAY.test(s) ? s : ""; };
function addDays(d: string, n: number): string {
  const t = new Date(`${d}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
}
function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
}
const tagsOf = (e: any): string[] => (Array.isArray(e?.tags) ? e.tags.map(String) : []);

/** Is a bank row behind this expense? */
export function isBankBacked(e: unknown): boolean {
  return tagsOf(e).some((t) => t.startsWith(BANK_BACKED_TAG_PREFIX));
}
/** A bill's or loan's recorded payment: counted under "bills", never as everyday spending. */
function isPaymentExpense(e: unknown): boolean {
  return tagsOf(e).some((t) => t.startsWith("payment:") || t.startsWith("payment-cost:"));
}

// ── Confirmed by the bank ───────────────────────────────────────────────────

export interface UnconfirmedBill { billId: string; name: string; amount: number; date: string; /** Old enough that a charge should have shown. */ noChargeFound: boolean }

export interface VerifiedOutlook {
  start: string; end: string;
  /** This month's money out: expenses on their day + bill dates assumed paid. */
  out: number;
  /** The part with a bank row behind it. */
  confirmed: number;
  /** Entered by hand (or chat, or a document): real, but not seen at the bank. */
  manual: number;
  /** Bill dates assumed paid with nothing recorded. */
  assumed: number;
  /** confirmed ÷ out, whole percent; null with nothing out. */
  pct: number | null;
  unconfirmedBills: UnconfirmedBill[];
}

/**
 * This month's money out, split by what stands behind it. Null when no bank
 * row has reached the ledger in the last `USUAL_SPEND_WINDOW_DAYS`: with no
 * bank there is nothing to confirm against, and "0% confirmed" would read as
 * a problem that is not one.
 */
export function verifiedOutlook(inp: PeriodInputs): VerifiedOutlook | null {
  const today = dayOf(inp.today);
  if (!today || !Array.isArray(inp.expenses) || !Array.isArray(inp.obligations)) return null;
  const since = addDays(today, -USUAL_SPEND_WINDOW_DAYS);
  const bankSeen = inp.expenses.some((e) => isBankBacked(e) && dayOf((e as any).date) >= since);
  if (!bankSeen) return null;
  const c = cashFlowBetween(`${today.slice(0, 7)}-01`, today, inp);
  const confirmed = round2(c.expenseRows.filter(isBankBacked).reduce((s, e) => s + (Number((e as any).amount) || 0), 0));
  const manual = round2(c.spent - confirmed);
  const cutoff = addDays(today, -CHARGE_GRACE_DAYS);
  return {
    start: c.start, end: c.end, out: c.out, confirmed, manual: manual < 0 ? 0 : manual, assumed: c.assumedBills,
    pct: c.out > 0 ? Math.round((confirmed / c.out) * 100) : null,
    unconfirmedBills: c.assumedBillRows
      .map((r: BillTimelineRow) => ({ billId: r.linkedLiabilityId || r.billId, name: r.name, amount: Number(r.amount) || 0, date: r.date, noChargeFound: r.date <= cutoff }))
      .sort((a, b) => a.date.localeCompare(b.date)),
  };
}

// ── Safe to spend ───────────────────────────────────────────────────────────

export interface SafeToSpendInputs extends PeriodInputs {
  /** The bills timeline's upcoming rows (bills and loan payments), as every screen lists them. */
  upcoming: ReadonlyArray<Pick<BillTimelineRow, "billId" | "name" | "amount" | "date">> | null | undefined;
}

export interface SafeToSpend {
  /** Checking, savings and cash on the books today. */
  cash: number;
  accounts: Array<{ id: string; name: string; balance: number; asOf: string | null }>;
  /** The next pay day after today, if one is scheduled. */
  nextPayDay: string | null;
  nextPayName: string | null;
  /** Looked ahead through this day (the day before pay day, else the default horizon). */
  through: string;
  days: number;
  bills: Array<{ billId: string; name: string; amount: number; date: string }>;
  billsTotal: number;
  /** Everyday spending per day (no bill or loan payments), from the last 90 days; null without enough history. */
  usualPerDay: number | null;
  usualDaysOfHistory: number;
  usualTotal: number;
  /** cash − billsTotal − usualTotal. May be negative: that is the point. */
  amount: number;
}

/**
 * Cash today, less what is due before the next pay day, less the usual
 * spending for those days. Null when the person keeps no cash account: a
 * figure built on a missing balance would be a guess.
 */
export function safeToSpend(inp: SafeToSpendInputs): SafeToSpend | null {
  const today = dayOf(inp.today);
  if (!today || !Array.isArray(inp.profiles) || !Array.isArray(inp.expenses) || !Array.isArray(inp.incomes) || !Array.isArray(inp.upcoming)) return null;
  const accounts = accountViews(inp.profiles as any[]).filter((a) => a.group === "cash" && !a.excluded)
    .map((a) => ({ id: a.id, name: a.name, balance: round2(a.signedBalance), asOf: a.balanceAsOf }));
  if (!accounts.length) return null;
  const cash = round2(accounts.reduce((s, a) => s + a.balance, 0));

  // The next pay day: this month's and next month's ledger, first expected day after today.
  const ym = today.slice(0, 7);
  const [y, m] = ym.split("-").map(Number);
  const nextYm = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`;
  const ahead = [ym, nextYm]
    .flatMap((mm) => incomeLedgerForMonth(inp.incomes, inp.paychecks, mm, today))
    .filter((r) => r.status === "expected" && !!r.day && r.day > today && (r.expected ?? 0) > 0)
    .sort((a, b) => String(a.day).localeCompare(String(b.day)));
  const pay = ahead[0] ?? null;
  const limit = addDays(today, MAX_HORIZON_DAYS);
  const through = pay?.day
    ? (addDays(pay.day, -1) > limit ? limit : addDays(pay.day, -1))
    : addDays(today, DEFAULT_HORIZON_DAYS);
  const days = Math.max(0, daysBetween(today, through));

  const bills = inp.upcoming
    .filter((r) => dayOf(r.date) >= today && dayOf(r.date) <= through && Number(r.amount) > 0)
    .map((r) => ({ billId: r.billId, name: r.name, amount: round2(Number(r.amount)), date: dayOf(r.date) }))
    .sort((a, b) => a.date.localeCompare(b.date));
  const billsTotal = round2(bills.reduce((s, b) => s + b.amount, 0));

  // Usual everyday spending: the last 90 days, bills and loan payments left out
  // (they are counted by their own dates above), over the days there is history for.
  const since = addDays(today, -USUAL_SPEND_WINDOW_DAYS);
  const everyday = inp.expenses.filter((e) => { const d = dayOf((e as any).date); return d && d >= since && d < today && !isPaymentExpense(e); });
  const first = everyday.reduce((min, e) => { const d = dayOf((e as any).date); return !min || d < min ? d : min; }, "");
  const history = first ? daysBetween(first, today) : 0;
  const usualPerDay = history >= USUAL_SPEND_MIN_DAYS
    ? round2(everyday.reduce((s, e) => s + (Number((e as any).amount) || 0), 0) / history)
    : null;
  const usualTotal = usualPerDay == null ? 0 : round2(usualPerDay * days);

  return {
    cash, accounts, nextPayDay: pay?.day ?? null, nextPayName: pay?.sourceName || null,
    through, days, bills, billsTotal, usualPerDay, usualDaysOfHistory: history, usualTotal,
    amount: round2(cash - billsTotal - usualTotal),
  };
}
