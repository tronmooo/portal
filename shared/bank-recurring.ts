/**
 * A recurring charge the bank shows, and the bill it belongs to.
 *
 * Owner, 2026-12-06 (a screenshot: an "Anytime Fitness" card reading "No
 * balance set · No due date" after the bank's charge was saved): "connecting a
 * bank account changes where the information comes from, not how the
 * application works". A charge the bank repeats is not a new kind of record:
 * it is a BILL — one the person already has (link it), one they do not (add
 * it, complete), or not a bill at all (set it aside). These are the rules for
 * that choice; `server/bank-recurring.ts` applies them.
 *
 * Pure: no I/O, no clock of its own.
 */
import { normalizeMerchant, type RecurringGroup } from "./finance-calc";

/** One preferences row: which bank merchant is which bill, and what was set aside. */
export const BANK_RECURRING_PREF_KEY = "bank_recurring_links";
/** A bill's amount fits a charge when it is within this share of it. */
export const CHARGE_AMOUNT_TOLERANCE = 0.15;
const MAX_LINKS = 400;

export interface RecurringLink { billId: string; merchant: string }
export interface RecurringLinks {
  /** By the charge's key (`<merchant>|<currency>|<direction>`). */
  links: Record<string, RecurringLink>;
  /** Keys the person said are not a bill. */
  excluded: string[];
}

export const EMPTY_RECURRING_LINKS: RecurringLinks = { links: {}, excluded: [] };

/** Anything not understood is dropped, never guessed (a broken row links nothing). */
export function parseRecurringLinks(raw: unknown): RecurringLinks {
  let v: any = raw;
  if (typeof raw === "string") {
    try { v = JSON.parse(raw); } catch { return { links: {}, excluded: [] }; }
  }
  if (!v || typeof v !== "object") return { links: {}, excluded: [] };
  const links: Record<string, RecurringLink> = {};
  if (v.links && typeof v.links === "object" && !Array.isArray(v.links)) {
    for (const [key, l] of Object.entries(v.links as Record<string, any>).slice(0, MAX_LINKS)) {
      if (!key || !l || typeof l.billId !== "string" || !l.billId) continue;
      links[key] = { billId: l.billId, merchant: typeof l.merchant === "string" ? l.merchant.slice(0, 120) : "" };
    }
  }
  const excluded = Array.isArray(v.excluded)
    ? Array.from(new Set((v.excluded as unknown[]).filter((k): k is string => typeof k === "string" && !!k && !links[k]))).slice(0, MAX_LINKS)
    : [];
  return { links, excluded };
}

export function serializeRecurringLinks(v: RecurringLinks): string {
  return JSON.stringify(parseRecurringLinks(v));
}

/** The merchant part of a charge's key: what a bank row's text is compared with. */
export function merchantOfKey(key: string): string {
  return String(key || "").split("|")[0] || "";
}

export type RecurringChoice =
  | { action: "link"; billId: string }
  | { action: "create" }
  | { action: "exclude" }
  | { action: "reopen" };

/** The row after a choice. A charge is linked, set aside, or open — never two of them. */
export function applyRecurringChoice(prev: RecurringLinks, key: string, merchant: string, choice: RecurringChoice & { billId?: string }): RecurringLinks {
  const links = { ...prev.links };
  let excluded = prev.excluded.filter((k) => k !== key);
  delete links[key];
  if ((choice.action === "link" || choice.action === "create") && choice.billId) links[key] = { billId: choice.billId, merchant };
  if (choice.action === "exclude") excluded = [...excluded, key];
  return parseRecurringLinks({ links, excluded });
}

// ── The bill a charge would make ────────────────────────────────────────────

export interface BillDraft { name: string; amount: number; frequency: string; nextDueDate: string }

function addDays(day: string, n: number): string {
  const t = new Date(`${day}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * The next date the charge is expected ON OR AFTER today: the bank's last
 * charge stepped by its own interval. A bill is never born with a date that
 * has already passed (it would read as months of assumed payments, A7).
 */
export function nextChargeDate(g: Pick<RecurringGroup, "lastDate" | "intervalDays" | "nextExpectedDate">, today: string): string {
  const step = Math.max(1, Math.round(Number(g.intervalDays) || 30));
  let d = DAY.test(String(g.nextExpectedDate || "")) ? String(g.nextExpectedDate) : (DAY.test(String(g.lastDate || "")) ? addDays(g.lastDate, step) : today);
  for (let i = 0; i < 500 && d < today; i++) d = addDays(d, step);
  return d < today ? today : d;
}

/** A complete bill: its amount, how often, and when it is next due. */
export function billDraftFromCharge(g: RecurringGroup, today: string): BillDraft {
  return {
    name: String(g.merchantName || "").trim().slice(0, 120) || "Recurring charge",
    amount: Math.round(Number(g.typicalAmount) || 0) / 100,
    frequency: g.cadence === "irregular" ? "monthly" : g.cadence,
    nextDueDate: nextChargeDate(g, today),
  };
}

// ── Which bill is it? ───────────────────────────────────────────────────────

export interface BillForMatch { id: string; name: string; amount: number; frequency?: string | null; nextDueDate?: string | null; status?: string | null }

function words(s: string): string[] {
  return normalizeMerchant(String(s || "")).split(" ").filter((w) => w.length >= 3);
}

/** Do the two names mean the same payee? One contains the other, or they share their leading word. */
export function sameMerchant(chargeName: string, billName: string): boolean {
  const a = normalizeMerchant(String(chargeName || "")), b = normalizeMerchant(String(billName || ""));
  if (a.length < 3 || b.length < 3) return false;
  if (a === b || a.includes(b) || b.includes(a)) return true;
  const wa = words(a), wb = words(b);
  return !!wa[0] && wa[0].length >= 4 && wa[0] === wb[0];
}

export function amountFits(chargeAmount: number, billAmount: number): boolean {
  return chargeAmount > 0 && billAmount > 0 && Math.abs(chargeAmount - billAmount) <= billAmount * CHARGE_AMOUNT_TOLERANCE;
}

/**
 * The person's bills this charge could be, best first: the same payee, then
 * (only as a weaker hint) a bill of the same amount. Never chosen for the
 * person — the list is what "Link to…" offers first.
 */
export function suggestBillsForCharge(g: RecurringGroup, bills: readonly BillForMatch[]): BillForMatch[] {
  const amount = Math.round(Number(g.typicalAmount) || 0) / 100;
  const scored = bills
    .map((b) => {
      const named = sameMerchant(g.merchantName, b.name);
      const fits = amountFits(amount, Number(b.amount) || 0);
      return { b, score: (named ? 2 : 0) + (fits ? 1 : 0) };
    })
    .filter((x) => x.score > 0);
  return scored.sort((x, y) => y.score - x.score || x.b.name.localeCompare(y.b.name)).map((x) => x.b);
}

export type ChargeStatus =
  | { state: "linked"; bill: BillForMatch; by: "choice" | "name"; needsDetails: boolean }
  | { state: "excluded" }
  | { state: "open"; suggestions: BillForMatch[] };

/** A bill with no amount or no date is the shell the old "Save as subscription" left. */
export function billNeedsDetails(b: BillForMatch): boolean {
  return !(Number(b.amount) > 0) || !DAY.test(String(b.nextDueDate || ""));
}

/**
 * Where a charge stands. Linked by the person's choice; else, when exactly ONE
 * bill carries the payee's name, it is that bill already (the same match the
 * ledger makes when the charge arrives); else set aside; else open.
 * A link to a bill that no longer exists is no link.
 */
export function chargeStatus(g: RecurringGroup, saved: RecurringLinks, bills: readonly BillForMatch[]): ChargeStatus {
  const link = saved.links[g.key];
  const chosen = link ? bills.find((b) => b.id === link.billId) : undefined;
  if (chosen) return { state: "linked", bill: chosen, by: "choice", needsDetails: billNeedsDetails(chosen) };
  if (saved.excluded.includes(g.key)) return { state: "excluded" };
  const named = bills.filter((b) => sameMerchant(g.merchantName, b.name));
  if (named.length === 1) return { state: "linked", bill: named[0], by: "name", needsDetails: billNeedsDetails(named[0]) };
  return { state: "open", suggestions: suggestBillsForCharge(g, bills) };
}

/**
 * What linking fills in on the bill: ONLY what the bill lacks. A bill the
 * person priced and dated keeps its own figures — the bank's charge is
 * evidence for it, not a replacement.
 */
export function detailsToFill(bill: BillForMatch, draft: BillDraft): Partial<Pick<BillDraft, "amount" | "frequency" | "nextDueDate">> {
  const out: Partial<Pick<BillDraft, "amount" | "frequency" | "nextDueDate">> = {};
  const noAmount = !(Number(bill.amount) > 0);
  if (noAmount && draft.amount > 0) { out.amount = draft.amount; out.frequency = draft.frequency; }
  if (!DAY.test(String(bill.nextDueDate || ""))) out.nextDueDate = draft.nextDueDate;
  return out;
}

/** Bill id → the bank merchants (normalized) the person linked to it. */
export function merchantsByBill(saved: RecurringLinks): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const [key, l] of Object.entries(saved.links)) {
    const m = merchantOfKey(key);
    if (!m) continue;
    out.set(l.billId, [...(out.get(l.billId) || []), m]);
  }
  return out;
}
