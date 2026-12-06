// A recurring charge the bank shows is one of the person's BILLS: linked to the
// one they have, added complete, or set aside (owner, 2026-12-06: "Save as
// subscription" made an Anytime Fitness card with "No balance set · No due
// date" and could not be linked to an existing liability).
import { describe, it, expect } from "vitest";
import { normalizeMerchant, type RecurringGroup } from "../shared/finance-calc";
import {
  applyRecurringChoice, billDraftFromCharge, billNeedsDetails, chargeStatus, detailsToFill, merchantOfKey,
  merchantsByBill, nextChargeDate, amountFits, serializeRecurringLinks, parseRecurringLinks, sameMerchant, suggestBillsForCharge, EMPTY_RECURRING_LINKS,
  BANK_RECURRING_PREF_KEY,
} from "../shared/bank-recurring";
import { matchBillCharge } from "../shared/bank-sync";
import { RecurringError, repairDetectedBills, resolveRecurringCharge, linkedMerchantsByBill } from "../server/bank-recurring";

const charge = (over: Partial<RecurringGroup> = {}): RecurringGroup => ({
  key: "anytime fitness|usd|out", merchantName: "Anytime Fitness", typicalAmount: 4299, currency: "usd",
  intervalDays: 30, cadence: "monthly", occurrences: 4, lastDate: "2026-11-20", nextExpectedDate: "2026-12-20",
  direction: "expense", transactionIds: ["t1", "t2", "t3", "t4"], confidence: 0.9, ...over,
});
const TODAY = "2026-12-06";

describe("the bill a bank charge makes", () => {
  it("carries its amount, how often and the next date — never an empty shell", () => {
    expect(billDraftFromCharge(charge(), TODAY)).toEqual({ name: "Anytime Fitness", amount: 42.99, frequency: "monthly", nextDueDate: "2026-12-20" });
  });

  it("a charge last seen long ago is next due on or after today, stepped by its own interval", () => {
    const d = nextChargeDate({ lastDate: "2026-08-01", intervalDays: 30, nextExpectedDate: "2026-08-31" }, TODAY);
    expect(d >= TODAY).toBe(true);
    expect(d).toBe("2026-12-29");
  });

  it("an irregular cadence is filed monthly, and a missing date falls back to today", () => {
    expect(billDraftFromCharge(charge({ cadence: "irregular" }), TODAY).frequency).toBe("monthly");
    expect(nextChargeDate({ lastDate: "", intervalDays: 30, nextExpectedDate: null }, TODAY)).toBe(TODAY);
  });
});

describe("which bill a charge is", () => {
  const gym = { id: "b1", name: "Gym", amount: 42.99, nextDueDate: "2026-12-20" };
  const anytime = { id: "b2", name: "Anytime Fitness", amount: 40, nextDueDate: "2026-12-18" };
  const spotify = { id: "b3", name: "Spotify Premium", amount: 10.99, nextDueDate: "2026-12-10" };

  it("the same payee by name, whichever is longer", () => {
    expect(sameMerchant("ANYTIME FITNESS #4471", "Anytime Fitness")).toBe(true);
    expect(sameMerchant("Spotify", "Spotify Premium")).toBe(true);
    expect(sameMerchant("Anytime Fitness", "Gym")).toBe(false);
    expect(sameMerchant("AB", "AB")).toBe(false);
  });

  it("an amount fits within 15% of the bill's, and nothing fits a bill with no amount", () => {
    expect(amountFits(42.99, 40)).toBe(true);
    expect(amountFits(46.01, 40)).toBe(false);
    expect(amountFits(34, 40)).toBe(true);
    expect(amountFits(33.9, 40)).toBe(false);
    expect(amountFits(40, 0)).toBe(false);
    expect(amountFits(0, 40)).toBe(false);
  });

  it("suggests the named bill first, then one of the same amount", () => {
    expect(suggestBillsForCharge(charge(), [spotify, gym, anytime]).map((b) => b.id)).toEqual(["b2", "b1"]);
  });

  it("is open with suggestions when no bill carries its name", () => {
    const st = chargeStatus(charge(), EMPTY_RECURRING_LINKS, [gym, spotify]);
    expect(st).toMatchObject({ state: "open" });
    expect((st as any).suggestions.map((b: any) => b.id)).toEqual(["b1"]);
  });

  it("is already the person's bill when exactly one bill has its name", () => {
    expect(chargeStatus(charge(), EMPTY_RECURRING_LINKS, [anytime, spotify])).toMatchObject({ state: "linked", by: "name", bill: { id: "b2" }, needsDetails: false });
  });

  it("the person's choice wins over the name, and a link to a deleted bill is no link", () => {
    const saved = applyRecurringChoice(EMPTY_RECURRING_LINKS, charge().key, "Anytime Fitness", { action: "link", billId: "b1" });
    expect(chargeStatus(charge(), saved, [gym, anytime])).toMatchObject({ state: "linked", by: "choice", bill: { id: "b1" } });
    expect(chargeStatus(charge(), saved, [spotify])).toMatchObject({ state: "open" });
  });

  it("the shell the old button left (no amount, no date) is named as needing its details", () => {
    const shell = { id: "b9", name: "Anytime Fitness", amount: 0, nextDueDate: null };
    expect(billNeedsDetails(shell)).toBe(true);
    expect(chargeStatus(charge(), EMPTY_RECURRING_LINKS, [shell])).toMatchObject({ state: "linked", needsDetails: true });
  });

  it("set aside is neither linked nor open, and reopening clears it", () => {
    const aside = applyRecurringChoice(EMPTY_RECURRING_LINKS, charge().key, "Anytime Fitness", { action: "exclude" });
    expect(chargeStatus(charge(), aside, [gym])).toEqual({ state: "excluded" });
    const again = applyRecurringChoice(aside, charge().key, "Anytime Fitness", { action: "reopen" });
    expect(again).toEqual({ links: {}, excluded: [] });
  });

  it("linking after setting aside removes the set-aside mark (never both)", () => {
    const aside = applyRecurringChoice(EMPTY_RECURRING_LINKS, charge().key, "x", { action: "exclude" });
    const linked = applyRecurringChoice(aside, charge().key, "x", { action: "link", billId: "b1" });
    expect(linked.excluded).toEqual([]);
    expect(linked.links[charge().key].billId).toBe("b1");
  });
});

describe("what linking fills in", () => {
  const draft = billDraftFromCharge(charge(), TODAY);
  it("only what the bill lacks: a priced, dated bill keeps its own figures", () => {
    expect(detailsToFill({ id: "b", name: "Gym", amount: 40, nextDueDate: "2026-12-18" }, draft)).toEqual({});
  });
  it("an empty shell gets the amount, the frequency and the next date", () => {
    expect(detailsToFill({ id: "b", name: "Gym", amount: 0, nextDueDate: null }, draft)).toEqual({ amount: 42.99, frequency: "monthly", nextDueDate: "2026-12-20" });
  });
  it("a bill with an amount but no date gets only the date", () => {
    expect(detailsToFill({ id: "b", name: "Gym", amount: 40, nextDueDate: "" }, draft)).toEqual({ nextDueDate: "2026-12-20" });
  });
});

describe("the stored row", () => {
  it("reads nothing from a broken or foreign value", () => {
    expect(parseRecurringLinks("{not json")).toEqual({ links: {}, excluded: [] });
    expect(parseRecurringLinks(null)).toEqual({ links: {}, excluded: [] });
    expect(parseRecurringLinks({ links: { a: { billId: 7 }, b: { billId: "x", merchant: "M" } }, excluded: ["b", "c", "c", 4] }))
      .toEqual({ links: { b: { billId: "x", merchant: "M" } }, excluded: ["c"] });
  });
  it("names the merchants each bill answers to", () => {
    const saved = parseRecurringLinks({ links: { "abc anytime fit|usd|out": { billId: "b1", merchant: "ABC*ANYTIME FIT" }, "planet|usd|out": { billId: "b1", merchant: "Planet" } } });
    expect(merchantsByBill(saved).get("b1")).toEqual(["abc anytime fit", "planet"]);
    expect(merchantOfKey("abc anytime fit|usd|out")).toBe("abc anytime fit");
  });
  it("writes back only what it would read", () => {
    expect(JSON.parse(serializeRecurringLinks({ links: { a: { billId: "x", merchant: "M" } }, excluded: ["a", "b"] })))
      .toEqual({ links: { a: { billId: "x", merchant: "M" } }, excluded: ["b"] });
  });
  it("has one reserved preference key", () => {
    expect(BANK_RECURRING_PREF_KEY).toBe("bank_recurring_links");
  });
});

describe("a linked merchant settles its bill, whatever either is called", () => {
  const rows = [
    { billId: "gym", name: "Gym", amount: 42.99, date: "2026-11-20", merchants: [normalizeMerchant("SQ ANYTIME FIT 44718")] },
    { billId: "net", name: "Internet", amount: 60, date: "2026-11-21" },
  ];
  it("matches by the link when the names share nothing", () => {
    expect(matchBillCharge(rows, { amount: 42.99, date: "2026-11-21", description: "SQ ANYTIME FIT 90211" })?.billId).toBe("gym");
  });
  it("without the link the same charge is left as its own expense", () => {
    expect(matchBillCharge(rows.map((r) => ({ ...r, merchants: [] })), { amount: 42.99, date: "2026-11-21", description: "SQ ANYTIME FIT 90211" })).toBeNull();
  });
  it("a link does not override the date or the amount", () => {
    expect(matchBillCharge(rows, { amount: 42.99, date: "2026-10-01", description: "SQ ANYTIME FIT" })).toBeNull();
    expect(matchBillCharge(rows, { amount: 99, date: "2026-11-20", description: "SQ ANYTIME FIT" })).toBeNull();
  });
});

// ── The operations, over a store that behaves like the real one ─────────────

function fakeStore(bills: any[] = [], profiles: Record<string, any> = {}) {
  const prefs = new Map<string, string>();
  const calls: string[] = [];
  let n = 0;
  const store = {
    prefs, calls, bills,
    failPrefs: false,
    async getObligations() { return bills.map((b) => ({ ...b })); },
    async getObligation(id: string) { const b = bills.find((x) => x.id === id); return b ? { ...b } : undefined; },
    async createObligation(d: any) {
      calls.push("create");
      const same = bills.find((b) => b.name.toLowerCase() === String(d.name).toLowerCase());
      if (same) return { ...same }; // the storage layer reuses a same-named bill (L1)
      const b = { id: `new-${++n}`, name: d.name, amount: d.amount, frequency: d.frequency, nextDueDate: d.nextDueDate, category: d.category };
      bills.push(b);
      return { ...b };
    },
    async updateObligation(id: string, d: any) {
      calls.push(`update:${Object.keys(d).sort().join(",")}`);
      const b = bills.find((x) => x.id === id);
      if (!b) return undefined;
      Object.assign(b, d);
      return { ...b };
    },
    async getProfile(id: string) { return profiles[id]; },
    async getPreferenceStrict(key: string) { if (store.failPrefs) throw new Error("db down"); return prefs.get(key) ?? null; },
    async setPreference(key: string, value: string) { calls.push("pref"); prefs.set(key, value); },
  };
  return store;
}

describe("resolveRecurringCharge", () => {
  it("add: the new bill has an amount, a frequency and a next due date, and the charge is linked to it", async () => {
    const s = fakeStore();
    const out = await resolveRecurringCharge(s, [charge()], charge().key, { action: "create" }, TODAY);
    expect(out.created).toBe(true);
    expect(out.bill).toMatchObject({ name: "Anytime Fitness", amount: 42.99, frequency: "monthly", nextDueDate: "2026-12-20" });
    expect(out.links.links[charge().key].billId).toBe(out.bill!.id);
    expect(s.bills).toHaveLength(1);
  });

  it("add, when a same-named empty shell exists: that shell is completed, not duplicated", async () => {
    const s = fakeStore([{ id: "shell", name: "Anytime Fitness", amount: 0, frequency: "monthly", nextDueDate: "" }]);
    const out = await resolveRecurringCharge(s, [charge()], charge().key, { action: "create" }, TODAY);
    expect(out.created).toBe(false);
    expect(s.bills).toEqual([expect.objectContaining({ id: "shell", amount: 42.99, nextDueDate: "2026-12-20" })]);
    expect(out.filled.sort()).toEqual(["amount", "frequency", "nextDueDate"]);
  });

  it("link: an existing bill keeps its own amount and date; only the link is stored", async () => {
    const s = fakeStore([{ id: "gym", name: "Gym", amount: 40, frequency: "monthly", nextDueDate: "2026-12-18" }]);
    const out = await resolveRecurringCharge(s, [charge()], charge().key, { action: "link", billId: "gym" }, TODAY);
    expect(out.filled).toEqual([]);
    expect(s.bills[0]).toMatchObject({ amount: 40, nextDueDate: "2026-12-18" });
    expect(s.calls).toEqual(["pref"]);
    expect((await linkedMerchantsByBill(s)).get("gym")).toEqual(["anytime fitness"]);
  });

  it("link to a bill that is gone is refused and stores nothing", async () => {
    const s = fakeStore();
    await expect(resolveRecurringCharge(s, [charge()], charge().key, { action: "link", billId: "nope" }, TODAY)).rejects.toMatchObject({ code: "bill_not_found" });
    expect(s.prefs.size).toBe(0);
  });

  it("a charge the bank no longer shows cannot be linked or added — but can still be set aside or reopened", async () => {
    const s = fakeStore();
    await expect(resolveRecurringCharge(s, [], "gone|usd|out", { action: "create" }, TODAY)).rejects.toBeInstanceOf(RecurringError);
    const out = await resolveRecurringCharge(s, [], "gone|usd|out", { action: "exclude" }, TODAY);
    expect(out.links.excluded).toEqual(["gone|usd|out"]);
  });

  it("a failed read of the stored links writes nothing over them", async () => {
    const s = fakeStore([{ id: "gym", name: "Gym", amount: 40, nextDueDate: "2026-12-18" }]);
    s.failPrefs = true;
    await expect(resolveRecurringCharge(s, [charge()], charge().key, { action: "link", billId: "gym" }, TODAY)).rejects.toThrow("db down");
    expect(s.calls).toEqual([]);
  });
});

describe("repairDetectedBills (the shells the old button left)", () => {
  const shell = () => ({ id: "shell", name: "Anytime Fitness", amount: 0, frequency: "monthly", nextDueDate: "" });
  const fromBank = { shell: { fields: { source: "stripe_financial_connections", finance: { amount: 42.99 } } } };

  it("completes a bill the bank button created, from the bank's own charge", async () => {
    const s = fakeStore([shell()], fromBank);
    expect(await repairDetectedBills(s, [charge()], TODAY)).toBe(1);
    expect(s.bills[0]).toMatchObject({ amount: 42.99, frequency: "monthly", nextDueDate: "2026-12-20" });
  });

  it("leaves alone an empty bill the person made by hand", async () => {
    const s = fakeStore([shell()], { shell: { fields: {} } });
    expect(await repairDetectedBills(s, [charge()], TODAY)).toBe(0);
    expect(s.bills[0].amount).toBe(0);
  });

  it("leaves alone a bill that has its figures, and one two charges could be", async () => {
    const full = fakeStore([{ ...shell(), amount: 40, nextDueDate: "2026-12-18" }], fromBank);
    expect(await repairDetectedBills(full, [charge()], TODAY)).toBe(0);
    const two = fakeStore([shell()], fromBank);
    expect(await repairDetectedBills(two, [charge(), charge({ key: "anytime fitness 2|usd|out", merchantName: "Anytime Fitness Annual Fee" })], TODAY)).toBe(0);
  });

  it("ignores income patterns", async () => {
    const s = fakeStore([shell()], fromBank);
    expect(await repairDetectedBills(s, [charge({ direction: "income" })], TODAY)).toBe(0);
  });
});
