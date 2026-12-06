// The Finance tab's two data-aware cards (owner, 2026-12-06: "dynamic that it
// knows your data and what your link data"): what the bank has confirmed of
// this month's money out, and what is safe to spend before the next pay day.
import { describe, it, expect } from "vitest";
import {
  safeToSpend, verifiedOutlook, isBankBacked, CHARGE_GRACE_DAYS, DEFAULT_HORIZON_DAYS, MAX_HORIZON_DAYS,
  USUAL_SPEND_MIN_DAYS, USUAL_SPEND_WINDOW_DAYS, BANK_BACKED_TAG_PREFIX,
} from "../shared/finance-outlook";

const TODAY = "2026-12-10";
const exp = (date: string, amount: number, tags: string[] = [], description = "x") => ({ id: `${date}-${amount}-${tags.join()}`, date, amount, tags, description, category: "general" });
const bank = (date: string, amount: number) => exp(date, amount, [`${BANK_BACKED_TAG_PREFIX}claude_plaid:bank:${date}-${amount}`]);
const bill = (id: string, name: string, amount: number, nextDueDate: string) => ({ id, name, amount, frequency: "monthly", nextDueDate, status: "active", payments: [], kind: "bill", category: "general" });
const base = { incomes: [] as any[], paychecks: [] as any[], profiles: [] as any[], today: TODAY };

describe("confirmed by your bank", () => {
  it("has no card when no bank row has ever reached the ledger (0% would read as a problem that is not one)", () => {
    expect(verifiedOutlook({ ...base, expenses: [exp("2026-12-02", 50)], obligations: [] })).toBeNull();
  });

  it("has no card while a list is still loading", () => {
    expect(verifiedOutlook({ ...base, expenses: undefined as any, obligations: [] })).toBeNull();
    expect(verifiedOutlook({ ...base, expenses: [bank("2026-12-02", 50)], obligations: undefined as any })).toBeNull();
  });

  it("splits this month's money out into confirmed, entered by hand and assumed — and they add up to it", () => {
    const v = verifiedOutlook({
      ...base,
      expenses: [bank("2026-12-02", 300), bank("2026-12-05", 100), exp("2026-12-06", 60), bank("2026-11-20", 999)],
      obligations: [bill("b1", "Electric", 40, "2026-12-03")],
    })!;
    expect(v).toMatchObject({ start: "2026-12-01", end: TODAY, confirmed: 400, manual: 60, assumed: 40, out: 500, pct: 80 });
    expect(v.confirmed + v.manual + v.assumed).toBe(v.out);
  });

  it("names a bill assumed paid with no charge, and gives a fresh one time to post", () => {
    const v = verifiedOutlook({
      ...base, expenses: [bank("2026-12-02", 10)],
      obligations: [bill("old", "Electric", 40, "2026-12-03"), bill("new", "Water", 20, "2026-12-09")],
    })!;
    expect(v.unconfirmedBills).toEqual([
      { billId: "old", name: "Electric", amount: 40, date: "2026-12-03", noChargeFound: true },
      { billId: "new", name: "Water", amount: 20, date: "2026-12-09", noChargeFound: false },
    ]);
    expect(CHARGE_GRACE_DAYS).toBe(3);
  });

  it("a bank row from months ago does not make this a bank-backed account today", () => {
    expect(verifiedOutlook({ ...base, expenses: [bank("2026-06-01", 10), exp("2026-12-02", 50)], obligations: [] })).toBeNull();
    expect(USUAL_SPEND_WINDOW_DAYS).toBe(90);
  });

  it("nothing out this month: no percent is invented", () => {
    expect(verifiedOutlook({ ...base, expenses: [bank("2026-11-28", 10)], obligations: [] })).toMatchObject({ out: 0, pct: null });
  });

  it("knows a bank-backed row by its tag only", () => {
    expect(isBankBacked({ tags: ["import-uid:abc"] })).toBe(true);
    expect(isBankBacked({ tags: ["payment:1"] })).toBe(false);
    expect(isBankBacked({})).toBe(false);
  });
});

const account = (id: string, name: string, subtype: string, balance: number, over: Record<string, any> = {}) => ({ id, name, type: "account", type_key: subtype, fields: { accountType: subtype, balance, ...over } });
const salary = (day: string) => ({ id: "inc1", description: "Acme pay", amount: 2000, frequency: "biweekly", date: day, tags: [] });

describe("safe to spend", () => {
  const history = Array.from({ length: 30 }, (_, i) => exp(`2026-11-${String(i + 1).padStart(2, "0")}`, 30));

  it("has no card with no cash account (a figure on a missing balance would be a guess), or while a list loads", () => {
    expect(safeToSpend({ ...base, expenses: [], obligations: [], upcoming: [] })).toBeNull();
    expect(safeToSpend({ ...base, profiles: [account("a", "Checking", "checking", 100)], expenses: [], obligations: [], upcoming: undefined })).toBeNull();
    expect(safeToSpend({ ...base, profiles: undefined as any, expenses: [], obligations: [], upcoming: [] })).toBeNull();
  });

  it("is cash, less what is due before pay day, less the usual spending for those days", () => {
    const s = safeToSpend({
      ...base, incomes: [salary("2026-12-04")],
      profiles: [account("a", "Checking", "checking", 3000), account("s", "Savings", "savings", 500), account("cc", "Visa", "credit_card", 900)],
      expenses: history, obligations: [],
      upcoming: [
        { billId: "rent", name: "Rent", amount: 1200, date: "2026-12-15" },
        { billId: "late", name: "After pay day", amount: 700, date: "2026-12-20" },
      ],
    })!;
    expect(s.nextPayDay).toBe("2026-12-18");
    expect(s.nextPayName).toBe("Acme pay");
    expect(s.through).toBe("2026-12-17");
    expect(s.days).toBe(7);
    expect(s.cash).toBe(3500); // the card is debt, not cash
    expect(s.bills.map((b) => b.billId)).toEqual(["rent"]);
    expect(s.usualPerDay).toBeCloseTo(900 / 39, 2); // 30 days of $30 over the 39 days since the first
    expect(s.amount).toBeCloseTo(3500 - 1200 - s.usualTotal, 2);
    expect(s.cash - s.billsTotal - s.usualTotal).toBeCloseTo(s.amount, 2);
  });

  it("with no pay day scheduled it looks two weeks ahead, and says so by having none", () => {
    const s = safeToSpend({ ...base, profiles: [account("a", "Checking", "checking", 1000)], expenses: [], obligations: [], upcoming: [] })!;
    expect(s.nextPayDay).toBeNull();
    expect(s.days).toBe(DEFAULT_HORIZON_DAYS);
    expect(s.amount).toBe(1000);
  });

  it("without two weeks of spending history it subtracts no estimate rather than a thin one", () => {
    const s = safeToSpend({ ...base, profiles: [account("a", "Checking", "checking", 1000)], expenses: [exp("2026-12-05", 400)], obligations: [], upcoming: [] })!;
    expect(s.usualPerDay).toBeNull();
    expect(s.usualTotal).toBe(0);
    expect(s.usualDaysOfHistory).toBeLessThan(USUAL_SPEND_MIN_DAYS);
  });

  it("a bill's or a loan's own payment is not everyday spending (it is counted on its date)", () => {
    const withPayments = [...history, exp("2026-11-15", 1200, ["payment:rent"]), exp("2026-11-16", 80, ["payment-cost:loan"])];
    const a = safeToSpend({ ...base, profiles: [account("a", "Checking", "checking", 1000)], expenses: history, obligations: [], upcoming: [] })!;
    const b = safeToSpend({ ...base, profiles: [account("a", "Checking", "checking", 1000)], expenses: withPayments, obligations: [], upcoming: [] })!;
    expect(b.usualPerDay).toBe(a.usualPerDay);
  });

  it("can be negative, and never looks further than a month", () => {
    const far = safeToSpend({
      ...base, incomes: [{ id: "y", description: "Bonus", amount: 5000, frequency: "yearly", date: "2026-03-01", tags: [] }],
      profiles: [account("a", "Checking", "checking", 100)], expenses: [], obligations: [],
      upcoming: [{ billId: "rent", name: "Rent", amount: 1200, date: "2026-12-15" }],
    })!;
    expect(far.amount).toBe(-1100);
    expect(far.days).toBeLessThanOrEqual(MAX_HORIZON_DAYS);
  });

  it("an account left out of totals, or closed, is left out here too", () => {
    const s = safeToSpend({ ...base, profiles: [account("a", "Checking", "checking", 1000), account("x", "Old", "checking", 500, { includeInNetWorth: false }), account("c", "Closed", "savings", 70, { status: "closed" })], expenses: [], obligations: [], upcoming: [] })!;
    expect(s.accounts.map((a) => a.id)).toEqual(["a"]);
    expect(s.cash).toBe(1000);
  });
});
