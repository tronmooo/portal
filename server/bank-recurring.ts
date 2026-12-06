/**
 * A recurring bank charge becomes part of the person's bills: linked to the
 * bill it already is, added as a complete new bill, or set aside.
 * The rules are `shared/bank-recurring.ts`; bills are written only through
 * the storage layer's own create / update (one bill = one record, L1).
 */
import type { RecurringGroup } from "@shared/finance-calc";
import {
  BANK_RECURRING_PREF_KEY, applyRecurringChoice, billDraftFromCharge, billNeedsDetails, detailsToFill,
  parseRecurringLinks, sameMerchant, serializeRecurringLinks, merchantsByBill,
  type BillForMatch, type RecurringChoice, type RecurringLinks,
} from "@shared/bank-recurring";
import { CONNECTED_BANK_SOURCE } from "@shared/bank-sync";

export interface RecurringStore {
  getObligations(): Promise<any[]>;
  getObligation(id: string): Promise<any | undefined>;
  createObligation(data: any): Promise<any>;
  updateObligation(id: string, data: any): Promise<any | undefined>;
  getProfile?(id: string): Promise<any | undefined>;
  getPreferenceStrict(key: string): Promise<string | null>;
  setPreference(key: string, value: string): Promise<void>;
  acquireUserLock?(name: string, ttlMs: number): Promise<boolean>;
  releaseUserLock?(name: string): Promise<void>;
}

export class RecurringError extends Error {
  constructor(public code: "charge_not_found" | "bill_not_found" | "busy" | "bill_not_saved", message: string) { super(message); }
}

const LOCK = "bank-recurring";

async function withLock<T>(store: RecurringStore, fn: () => Promise<T>): Promise<T> {
  if (!store.acquireUserLock) return fn();
  const deadline = Date.now() + 8_000;
  while (!(await store.acquireUserLock(LOCK, 20_000))) {
    if (Date.now() > deadline) throw new RecurringError("busy", "Another change to your bank links is in progress. Try again in a moment.");
    await new Promise((r) => setTimeout(r, 120));
  }
  try { return await fn(); } finally { await store.releaseUserLock?.(LOCK).catch(() => undefined); }
}

/** A failed read throws (never an empty row written back — Rules 6, 7). */
export async function readRecurringLinks(store: RecurringStore): Promise<RecurringLinks> {
  return parseRecurringLinks(await store.getPreferenceStrict(BANK_RECURRING_PREF_KEY));
}

const asBill = (o: any): BillForMatch => ({
  id: o.id, name: o.name, amount: Number(o.amount) || 0, frequency: o.frequency ?? null,
  nextDueDate: o.nextDueDate || null, status: o.status ?? null,
});

export interface ResolveResult {
  links: RecurringLinks;
  bill: BillForMatch | null;
  created: boolean;
  /** What linking filled in on a bill that lacked it. */
  filled: string[];
}

/**
 * Apply the person's choice for one charge. `groups` is what the bank's rows
 * show NOW: the bill's figures come from there, never from the request.
 */
export async function resolveRecurringCharge(
  store: RecurringStore, groups: readonly RecurringGroup[], key: string, choice: RecurringChoice, today: string,
): Promise<ResolveResult> {
  const g = groups.find((x) => x.key === key);
  if (!g && choice.action !== "reopen" && choice.action !== "exclude") {
    throw new RecurringError("charge_not_found", "That recurring charge is no longer in your bank data.");
  }
  return withLock(store, async () => {
    const saved = await readRecurringLinks(store);
    const merchant = g?.merchantName ?? saved.links[key]?.merchant ?? "";
    let bill: any | undefined;
    let created = false;
    const filled: string[] = [];

    if (choice.action === "link" && g) {
      bill = await store.getObligation(choice.billId);
      if (!bill) throw new RecurringError("bill_not_found", "That bill no longer exists.");
      const fill = detailsToFill(asBill(bill), billDraftFromCharge(g, today));
      if (Object.keys(fill).length) {
        bill = (await store.updateObligation(bill.id, fill)) ?? bill;
        filled.push(...Object.keys(fill));
      }
    }
    if (choice.action === "create" && g) {
      const draft = billDraftFromCharge(g, today);
      const before = new Set(((await store.getObligations()) || []).map((o: any) => o.id));
      bill = await store.createObligation({
        ...draft, category: "subscriptions", kind: "subscription",
        notes: `From your bank: ${g.cadence} charge, ${g.occurrences} seen.`,
      });
      if (!bill?.id) throw new RecurringError("bill_not_saved", "The bill could not be saved.");
      created = !before.has(bill.id);
      // The storage layer reuses a same-named bill (L1). When that bill was an
      // empty shell, the create has just completed it; when it had figures of
      // its own, they are the person's and stay.
      const fill = detailsToFill(asBill(bill), draft);
      if (Object.keys(fill).length) { bill = (await store.updateObligation(bill.id, fill)) ?? bill; filled.push(...Object.keys(fill)); }
    }

    const next = applyRecurringChoice(saved, key, merchant, { ...choice, billId: bill?.id } as any);
    await store.setPreference(BANK_RECURRING_PREF_KEY, serializeRecurringLinks(next));
    return { links: next, bill: bill ? asBill(bill) : null, created, filled };
  });
}

/**
 * The shells the first "Save as subscription" left (2026-12-06: a bill with no
 * amount and no date) are completed from the bank's own charge: a bill THAT
 * button created (`fields.source`), still lacking its amount or date, whose
 * name is one charge's payee. Nothing else is touched; a bill with figures
 * keeps them.
 */
export async function repairDetectedBills(store: RecurringStore, groups: readonly RecurringGroup[], today: string): Promise<number> {
  if (!store.getProfile) return 0;
  const charges = groups.filter((g) => g.direction === "expense");
  if (!charges.length) return 0;
  let repaired = 0;
  for (const o of (await store.getObligations()) || []) {
    const bill = asBill(o);
    if (!billNeedsDetails(bill)) continue;
    const named = charges.filter((g) => sameMerchant(g.merchantName, bill.name));
    if (named.length !== 1) continue;
    const profile = await store.getProfile(bill.id);
    if (profile?.fields?.source !== CONNECTED_BANK_SOURCE) continue;
    const fill = detailsToFill(bill, billDraftFromCharge(named[0], today));
    if (!Object.keys(fill).length) continue;
    if (await store.updateObligation(bill.id, fill)) repaired++;
  }
  return repaired;
}

/** Bill id → linked bank merchants, for the charge-settles-its-bill match. A failed read links nothing. */
export async function linkedMerchantsByBill(store: Pick<RecurringStore, "getPreferenceStrict">): Promise<Map<string, string[]>> {
  try {
    return merchantsByBill(parseRecurringLinks(await store.getPreferenceStrict(BANK_RECURRING_PREF_KEY)));
  } catch { return new Map(); }
}
