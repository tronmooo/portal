// ── Net worth over time ──────────────────────────────────────────────────────
// Pure, no I/O. The ONE source of every net-worth-over-time figure: the graph,
// the "this month" change on the dashboard, Finance and the Net Worth popup,
// each range's $ and % change, and chat's query_net_worth_history.
//
// Why it is rebuilt from the records instead of read from the daily snapshot
// rows: a snapshot row is "what was entered in the app that day". Comparing
// two rows mixes real changes with bookkeeping — a house owned since 2015 and
// entered today, a duplicate deleted, a balance corrected — and read
// "▼75% this month" on an account whose holdings had not moved (2026-11-30).
// The rows stay in `net_worth_snapshots` as an audit log
// (GET /api/net-worth/history?source=recorded).
//
// The model (owner, 2026-12-01):
//   • An item is on the balance sheet from the day it was ACQUIRED (purchase,
//     closing, origination), not the day it was entered. Unknown acquisition →
//     it was there all along. So a previously owned item entered later is
//     present at both ends of a comparison, a deleted duplicate is absent at
//     both, and a corrected figure applies retroactively.
//   • An asset's value at a day is its last recorded valuation on or before
//     that day; before its first observation the next one is carried back
//     ("assumed"). Its current value stands from its last observation on.
//   • A debt's balance at a day is today's balance plus the principal of every
//     payment dated after that day (the ledger walks it back), never below 0.
//   • A cash/manual account has no history: today's balance, carried back.
//   • The ownership share at a day is today's share with every later recorded
//     change walked back.
//   • Each figure carries its evidence: "known" (on or after the record was
//     entered, or covered by a valuation / payment on record), "assumed"
//     (carried back past what was ever recorded) or "not-owned".
//   • A comparison whose starting balance sheet is more than half assumed
//     says "Insufficient history" — no percentage, no dollar figure. A real
//     change is shown in full however large: a purchase dated inside the
//     period, a valuation that doubled, a new loan.

import { netWorthFromTotals } from "./net-worth";

export type NetWorthItemKind = "asset" | "liability" | "account";
export type NetWorthEvidence = "known" | "assumed" | "not-owned";
export type NetWorthChangeStatus = "ok" | "insufficient-history";

export interface NetWorthItem {
  /** Unique per balance-sheet line: a profile can be both an asset and a debt. */
  id: string;
  profileId?: string;
  name: string;
  kind: NetWorthItemKind;
  /** +1 asset side, −1 debt side. */
  sign: 1 | -1;
  /** Today's gross value / balance — the figure the live balance sheet uses. */
  grossNow: number;
  /** Today's ownership share for the scope, 0–100. */
  shareNow: number;
  /**
   * Recorded ownership changes: `shareBefore` is the share that applied up to
   * (not including) the day `at`. Any order.
   */
  shareHistory?: ReadonlyArray<{ at: string; shareBefore: number }> | null;
  /** The day it was acquired / originated; before it the item is not owned. */
  acquiredOn?: string | null;
  /** The day it was entered in the app (YYYY-MM-DD). */
  createdAt?: string | null;
  /** Recorded valuations (gross), any order. */
  valuePoints?: ReadonlyArray<{ date: string; value: number }> | null;
  /** The price paid on `acquiredOn`, when both are known. */
  purchasePrice?: number | null;
  /** Payments that moved the balance: `principal` is the amount it fell by (a reversal is negative). */
  payments?: ReadonlyArray<{ date: string; principal: number }> | null;
  /**
   * An account's recorded balance changes (fields.balanceHistory, read through
   * shared/finance-accounts balanceHistory): each is an observation of the
   * real balance on its day — a deposit, a payment debit, an import. Any order;
   * same-day entries keep their given order.
   */
  balancePoints?: ReadonlyArray<{ date: string; previousBalance: number; newBalance: number }> | null;
}

/** A change that could not be computed because a read failed (Rule 7): shown as "Couldn't load", never as a zero. */
export interface NetWorthChangeError { status: "error"; message?: string }

export interface ItemValue { value: number; evidence: NetWorthEvidence }

export interface NetWorthPoint {
  snapshotDate: string;
  netWorth: number;
  assetsTotal: number;
  liabilitiesTotal: number;
  /** Fraction (0–1) of the gross balance sheet that day that is carried back, not recorded. */
  assumedShare: number;
  status: NetWorthChangeStatus;
}

export interface NetWorthBreakdown {
  /** Value moves of assets held at both ends. */
  valuation: number;
  /** Balance moves of cash / manual accounts held at both ends (deposits, payment debits). */
  accounts: number;
  /** Debt balance changes of debts held at both ends; positive = paid down. */
  debtPaydown: number;
  /** Assets acquired inside the period, at their value at the end. */
  newAssets: number;
  /** Debts taken on inside the period (negative). */
  newDebt: number;
  /** The effect of ownership-share changes. */
  ownership: number;
}

export interface NetWorthChangeResult {
  start: string;
  end: string;
  startNetWorth: number;
  endNetWorth: number;
  /** End − start. Null when the history is insufficient. */
  delta: number | null;
  /** Percent change, or null (insufficient history, trivial or sign-flipping start). */
  pct: number | null;
  status: NetWorthChangeStatus;
  /** "this month", "since Sep 3", or "Insufficient history". */
  label: string;
  /** Sums exactly (to the cent) to `delta`; zeros when insufficient. */
  breakdown: NetWorthBreakdown;
  /** Fraction of the starting balance sheet that is assumed. */
  assumedShare: number;
}

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
export const INSUFFICIENT_HISTORY_LABEL = "Insufficient history";
/** More than this fraction assumed at the start → "Insufficient history". */
export const MAX_ASSUMED_SHARE = 0.5;

const dayOf = (v: unknown): string | null => {
  const d = String(v ?? "").slice(0, 10);
  return DAY_RE.test(d) ? d : null;
};
const cents = (n: number): number => Math.round((Number(n) || 0) * 100) / 100;
const fin = (n: unknown): number => { const x = Number(n); return Number.isFinite(x) ? x : 0; };

/** Add `days` to a YYYY-MM-DD (UTC arithmetic; a calendar day has no zone). */
export function shiftDay(day: string, days: number): string {
  const [y, m, d] = day.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d) + days * 86_400_000);
  return t.toISOString().slice(0, 10);
}

/** The last day of the month before `today`'s. */
export function monthEndBefore(today: string): string {
  return shiftDay(`${today.slice(0, 7)}-01`, -1);
}

interface Observation { date: string; value: number; purchase: boolean }
interface BalanceObs { date: string; previousBalance: number; newBalance: number }

/** Everything about an item that does not depend on the day, normalized once. */
interface Prepared {
  acquired: string | null;
  created: string | null;
  now: number;
  obs: Observation[];
  balances: BalanceObs[];
  /** Payments sorted by day, with the principal of every payment dated AFTER index i in `after[i]`. */
  payDays: string[];
  payAfter: number[];
  /** Share changes, newest first. */
  shares: Array<{ at: string; shareBefore: number }>;
}
const PREPARED = new WeakMap<NetWorthItem, Prepared>();

function prepare(item: NetWorthItem): Prepared {
  const hit = PREPARED.get(item);
  if (hit) return hit;
  const created = dayOf(item.createdAt);
  const acquired = dayOf(item.acquiredOn);
  const obs: Observation[] = [];
  for (const p of item.valuePoints || []) {
    const date = dayOf(p?.date);
    const value = fin(p?.value);
    if (date && value > 0) obs.push({ date, value, purchase: false });
  }
  // Entering the record is an observation of today's value — unless a
  // valuation on or after that day already says what it was worth.
  if (created && !obs.some((o) => o.date >= created)) obs.push({ date: created, value: fin(item.grossNow), purchase: false });
  if (acquired && fin(item.purchasePrice) > 0) obs.push({ date: acquired, value: fin(item.purchasePrice), purchase: true });
  // Same day: a market observation wins over the purchase price.
  obs.sort((a, b) => a.date.localeCompare(b.date) || (a.purchase === b.purchase ? 0 : a.purchase ? -1 : 1));
  const balances: BalanceObs[] = [];
  (item.balancePoints || []).forEach((b) => {
    const date = dayOf(b?.date);
    if (date) balances.push({ date, previousBalance: fin(b.previousBalance), newBalance: fin(b.newBalance) });
  });
  // Stable: same-day entries keep the order they were written in.
  const indexed = balances.map((b, i) => ({ b, i })).sort((x, y) => x.b.date.localeCompare(y.b.date) || x.i - y.i).map((x) => x.b);
  const pays = (item.payments || [])
    .map((p) => ({ date: dayOf(p?.date), principal: fin(p?.principal) }))
    .filter((p): p is { date: string; principal: number } => !!p.date)
    .sort((a, b) => a.date.localeCompare(b.date));
  const payAfter = new Array<number>(pays.length + 1).fill(0);
  for (let i = pays.length - 1; i >= 0; i--) payAfter[i] = payAfter[i + 1] + pays[i].principal;
  const shares = (item.shareHistory || [])
    .map((h) => ({ at: dayOf(h?.at), shareBefore: fin(h?.shareBefore) }))
    .filter((h): h is { at: string; shareBefore: number } => !!h.at)
    .sort((x, y) => y.at.localeCompare(x.at));
  const out: Prepared = {
    acquired, created, now: Math.max(0, fin(item.grossNow)), obs, balances: indexed,
    payDays: pays.map((p) => p.date), payAfter, shares,
  };
  PREPARED.set(item, out);
  return out;
}

/** The number of entries in a sorted day list dated on or before `d`. */
function countOnOrBefore(days: ReadonlyArray<{ date: string }> | ReadonlyArray<string>, d: string): number {
  let lo = 0, hi = days.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const v = days[mid] as any;
    if ((typeof v === "string" ? v : v.date) <= d) lo = mid + 1; else hi = mid;
  }
  return lo;
}

/** The gross value of one item on day `d`, with what it rests on. */
export function valueAt(item: NetWorthItem, d: string): ItemValue {
  const p = prepare(item);
  if (p.acquired && p.acquired > d) return { value: 0, evidence: "not-owned" };
  const enteredBy = !!p.created && d >= p.created;
  const now = p.now;

  if (item.kind === "liability") {
    const onOrBefore = countOnOrBefore(p.payDays, d);
    const bal = now + p.payAfter[onOrBefore];
    return { value: Math.max(0, bal), evidence: enteredBy || onOrBefore > 0 ? "known" : "assumed" };
  }

  if (item.kind === "account") {
    const b = p.balances;
    if (b.length === 0) return { value: now, evidence: enteredBy ? "known" : "assumed" };
    const k = countOnOrBefore(b, d);
    // Before the first recorded change: the balance it changed FROM.
    if (k === 0) return { value: Math.max(0, b[0].previousBalance), evidence: enteredBy ? "known" : "assumed" };
    // From the last recorded change on, today's balance stands (an edit made
    // without a history entry applies back to it).
    if (k === b.length) return { value: now, evidence: "known" };
    return { value: Math.max(0, b[k - 1].newBalance), evidence: "known" };
  }

  const obs = p.obs;
  const a = countOnOrBefore(obs, d) - 1;
  if (a < 0) {
    // Before any value was recorded: the earliest one carried back — known
    // once the record existed (that is the value it was entered at).
    return { value: obs.length > 0 ? obs[0].value : now, evidence: enteredBy ? "known" : "assumed" };
  }
  if (a === obs.length - 1) return { value: now, evidence: "known" };
  const at = obs[a];
  if (at.purchase && at.date !== d) {
    // Between the purchase and the first value on record, nothing says how it
    // moved: the next recorded value is carried back.
    return { value: obs[a + 1].value, evidence: enteredBy ? "known" : "assumed" };
  }
  return { value: at.value, evidence: "known" };
}

/** The ownership share (0–100) on day `d`. */
export function shareAt(item: NetWorthItem, d: string): number {
  let share = fin(item.shareNow);
  for (const h of prepare(item).shares) {
    if (h.at > d) share = h.shareBefore;
    else break;
  }
  return Math.max(0, Math.min(100, share));
}

interface Contribution { gross: number; share: number; value: number; evidence: NetWorthEvidence }

function contribution(item: NetWorthItem, d: string): Contribution {
  const v = valueAt(item, d);
  const share = shareAt(item, d);
  return { gross: v.value, share, value: v.value * share / 100, evidence: v.evidence };
}

export interface NetWorthAt {
  netWorth: number;
  assetsTotal: number;
  liabilitiesTotal: number;
  assumedShare: number;
  /** Some item rests on recorded evidence that day (known, or known not to be owned yet). */
  hasEvidence: boolean;
}

/** The balance sheet on day `d`, rebuilt from the items. Unrounded. */
export function netWorthAt(items: ReadonlyArray<NetWorthItem>, d: string): NetWorthAt {
  let assets = 0, liabilities = 0, gross = 0, assumed = 0;
  let hasEvidence = false;
  for (const item of items) {
    const c = contribution(item, d);
    if (item.sign === -1) liabilities += c.value; else assets += c.value;
    gross += Math.abs(c.value);
    if (c.evidence === "assumed") assumed += Math.abs(c.value);
    else hasEvidence = true;
  }
  return {
    netWorth: netWorthFromTotals(assets, liabilities),
    assetsTotal: assets,
    liabilitiesTotal: liabilities,
    assumedShare: gross > 0 ? assumed / gross : 0,
    hasEvidence,
  };
}

function statusOf(at: NetWorthAt, items: ReadonlyArray<NetWorthItem>): NetWorthChangeStatus {
  if (items.length === 0 || !at.hasEvidence) return "insufficient-history";
  return at.assumedShare > MAX_ASSUMED_SHARE ? "insufficient-history" : "ok";
}

/** One point per day in `dates` (any order in, the same order out). */
export function series(items: ReadonlyArray<NetWorthItem>, dates: ReadonlyArray<string>): NetWorthPoint[] {
  return dates.filter((d) => DAY_RE.test(d)).map((d) => {
    const at = netWorthAt(items, d);
    return {
      snapshotDate: d,
      netWorth: cents(at.netWorth),
      assetsTotal: cents(at.assetsTotal),
      liabilitiesTotal: cents(at.liabilitiesTotal),
      assumedShare: Math.round(at.assumedShare * 1000) / 1000,
      status: statusOf(at, items),
    };
  });
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** "Sep 3" (same year as `ref`) or "Sep 3, 2025". */
export function sinceLabel(day: string, ref?: string): string {
  const y = day.slice(0, 4), m = Number(day.slice(5, 7)), d = Number(day.slice(8, 10));
  const name = MONTHS[m - 1];
  if (!name) return day;
  return ref && ref.slice(0, 4) !== y ? `${name} ${d}, ${y}` : `${name} ${d}`;
}

const ZERO_BREAKDOWN: NetWorthBreakdown = { valuation: 0, accounts: 0, debtPaydown: 0, newAssets: 0, newDebt: 0, ownership: 0 };

/**
 * The change in net worth from the end of day `start` to the end of day `end`,
 * split into what moved it. The parts sum exactly to `delta`.
 */
export function change(
  items: ReadonlyArray<NetWorthItem>,
  start: string,
  end: string,
  opts: { label?: string } = {},
): NetWorthChangeResult {
  const s = netWorthAt(items, start);
  const e = netWorthAt(items, end);
  const startNetWorth = cents(s.netWorth);
  const endNetWorth = cents(e.netWorth);
  const status = statusOf(s, items);
  const assumedShare = Math.round(s.assumedShare * 1000) / 1000;
  if (status !== "ok") {
    return { start, end, startNetWorth, endNetWorth, delta: null, pct: null, status, label: INSUFFICIENT_HISTORY_LABEL, breakdown: { ...ZERO_BREAKDOWN }, assumedShare };
  }
  const raw: NetWorthBreakdown = { ...ZERO_BREAKDOWN };
  for (const item of items) {
    const c0 = contribution(item, start);
    const c1 = contribution(item, end);
    const sign = item.sign === -1 ? -1 : 1;
    if (c0.evidence === "not-owned") {
      if (c1.evidence === "not-owned") continue;
      if (sign === 1) raw.newAssets += c1.value; else raw.newDebt -= c1.value;
      continue;
    }
    // Held at both ends: the value move at the starting share, then the share move.
    const move = sign * (c1.gross - c0.gross) * c0.share / 100;
    if (item.kind === "account") raw.accounts += move;
    else if (sign === 1) raw.valuation += move; else raw.debtPaydown += move;
    raw.ownership += sign * c1.gross * (c1.share - c0.share) / 100;
  }
  const delta = cents(endNetWorth - startNetWorth);
  const breakdown: NetWorthBreakdown = {
    valuation: cents(raw.valuation), accounts: cents(raw.accounts), debtPaydown: cents(raw.debtPaydown),
    newAssets: cents(raw.newAssets), newDebt: cents(raw.newDebt), ownership: cents(raw.ownership),
  };
  // Rounding each part can leave a cent over: it goes to the largest part.
  const keys = Object.keys(breakdown) as Array<keyof NetWorthBreakdown>;
  const sumCents = keys.reduce((t, k) => t + Math.round(breakdown[k] * 100), 0);
  const residual = Math.round(delta * 100) - sumCents;
  if (residual !== 0) {
    const biggest = keys.reduce((m, k) => (Math.abs(breakdown[k]) > Math.abs(breakdown[m]) ? k : m), keys[0]);
    breakdown[biggest] = (Math.round(breakdown[biggest] * 100) + residual) / 100;
  }
  const trivial = Math.abs(startNetWorth) < 1;
  const signFlipped = (startNetWorth < 0) !== (endNetWorth < 0) && endNetWorth !== 0;
  const pct = trivial || signFlipped ? null : (delta / Math.abs(startNetWorth)) * 100;
  return {
    start, end, startNetWorth, endNetWorth, delta, pct, status,
    label: opts.label ?? `since ${sinceLabel(start, end)}`,
    breakdown, assumedShare,
  };
}

export type NetWorthRangeKey = "month" | "1m" | "3m" | "1y" | "all";
export const NET_WORTH_RANGE_DAYS: Readonly<Record<"1m" | "3m" | "1y", number>> = { "1m": 30, "3m": 90, "1y": 365 };
/** "All" never reaches further back than this. */
export const MAX_HISTORY_DAYS = 1825;

/** Every day something about the items was recorded (where evidence can begin). */
function evidenceDays(items: ReadonlyArray<NetWorthItem>): string[] {
  const out = new Set<string>();
  for (const i of items) {
    for (const v of [i.createdAt, i.acquiredOn]) { const d = dayOf(v); if (d) out.add(d); }
    for (const p of i.valuePoints || []) { const d = dayOf(p?.date); if (d) out.add(d); }
    for (const p of i.payments || []) { const d = dayOf(p?.date); if (d) out.add(d); }
    for (const h of i.shareHistory || []) { const d = dayOf(h?.at); if (d) out.add(d); }
    for (const b of i.balancePoints || []) { const d = dayOf(b?.date); if (d) out.add(d); }
  }
  return Array.from(out);
}

/**
 * Where "All" starts: the EARLIEST day the balance sheet can honestly be
 * measured from (its status is ok), within MAX_HISTORY_DAYS. Null when no day
 * before today qualifies.
 */
export function earliestMeasurableDay(items: ReadonlyArray<NetWorthItem>, today: string): string | null {
  const floor = shiftDay(today, -MAX_HISTORY_DAYS);
  const candidates = new Set<string>();
  for (const d of evidenceDays(items)) if (d >= floor && d < today) candidates.add(d);
  for (let k = 7; k <= MAX_HISTORY_DAYS; k += 7) candidates.add(shiftDay(today, -k));
  candidates.add(monthEndBefore(today));
  const sorted = Array.from(candidates).filter((d) => d >= floor && d < today).sort();
  for (const d of sorted) if (statusOf(netWorthAt(items, d), items) === "ok") return d;
  return null;
}

/** The starting day of each named range. */
export function rangeStarts(items: ReadonlyArray<NetWorthItem>, today: string): Record<NetWorthRangeKey, string> {
  const month = monthEndBefore(today);
  const all = earliestMeasurableDay(items, today) ?? month;
  return {
    month,
    "1m": shiftDay(today, -NET_WORTH_RANGE_DAYS["1m"]),
    "3m": shiftDay(today, -NET_WORTH_RANGE_DAYS["3m"]),
    "1y": shiftDay(today, -NET_WORTH_RANGE_DAYS["1y"]),
    all,
  };
}

const RANGE_LABEL: Record<Exclude<NetWorthRangeKey, "all">, string> = {
  month: "this month", "1m": "past 30 days", "3m": "past 3 months", "1y": "past year",
};

export type NetWorthChanges = Record<NetWorthRangeKey, NetWorthChangeResult>;

/** Every range's change, each from its own correct starting balance. */
export function rangeChanges(items: ReadonlyArray<NetWorthItem>, today: string): NetWorthChanges {
  const starts = rangeStarts(items, today);
  const out = {} as NetWorthChanges;
  for (const k of Object.keys(starts) as NetWorthRangeKey[]) {
    out[k] = change(items, starts[k], today, { label: k === "all" ? undefined : RANGE_LABEL[k] });
  }
  return out;
}

/**
 * The days a graph is drawn at: daily for a window of 35 days or less, weekly
 * (counted back from today) for longer, plus today and every range start
 * inside the window — so each range's first point IS its starting balance.
 */
export function seriesDays(today: string, lookbackDays: number, extra: ReadonlyArray<string> = []): string[] {
  const days = Math.max(1, Math.floor(lookbackDays));
  const from = shiftDay(today, -days);
  const step = days <= 35 ? 1 : 7;
  const out = new Set<string>([today]);
  for (let k = step; k <= days; k += step) out.add(shiftDay(today, -k));
  out.add(from);
  for (const d of extra) if (DAY_RE.test(d) && d <= today) out.add(d);
  return Array.from(out).sort();
}

export interface NetWorthHistoryPayload {
  source: "reconstructed";
  today: string;
  /** Newest first, like the stored rows always were. */
  rows: NetWorthPoint[];
  changes: NetWorthChanges;
}

/** The whole answer GET /api/net-worth/history gives. */
export function buildNetWorthHistory(items: ReadonlyArray<NetWorthItem>, today: string, lookbackDays: number): NetWorthHistoryPayload {
  const changes = rangeChanges(items, today);
  // Every range's start is a drawn point, even one older than the window, so
  // a range's first point IS its starting balance; the window is not stretched.
  const starts = Object.values(changes).map((c) => c.start);
  const rows = series(items, seriesDays(today, lookbackDays, starts)).reverse();
  return { source: "reconstructed", today, rows, changes };
}

/** A one-line account of what moved net worth: "Valuation +$X · Debt paid −$Y …" (zeros omitted). */
export function breakdownParts(b: NetWorthBreakdown | null | undefined): Array<{ key: keyof NetWorthBreakdown; label: string; amount: number }> {
  if (!b) return [];
  const labels: Record<keyof NetWorthBreakdown, string> = {
    valuation: "Valuation", accounts: "Cash & accounts", debtPaydown: "Debt paid", newAssets: "New assets", newDebt: "New debt", ownership: "Ownership",
  };
  return (Object.keys(labels) as Array<keyof NetWorthBreakdown>)
    .filter((k) => Math.abs(fin(b[k])) >= 0.5)
    .map((k) => ({ key: k, label: labels[k], amount: fin(b[k]) }));
}
