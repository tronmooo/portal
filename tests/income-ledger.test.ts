// The income payments ledger (owner, 2026-12-01): every pay day of every
// source with its status — expected, received, partially received, overdue,
// skipped — and the ONE place every income figure comes from. Duplicates are
// impossible by construction: a confirmed paycheck is matched to the pay day
// it covers, a bank deposit confirms the pay day instead of adding income,
// and a payment that arrives late counts as received when it arrived and as
// expected in its own month — never in both as new money.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { incomeLedgerForMonth, incomeTotals, monthIncome } from "../shared/income-ledger";
import { withIncomeTerms, withSkippedDay, incomeLinkIds, incomeAccountId } from "../shared/income-status";
import { seriesFromIncomes } from "../shared/calendar-adapters";
import { matchIncomeDeposit } from "../server/income-sources";
import { computeAssetFinancials } from "../shared/asset-financials";
import { startHarness, type Harness } from "./helpers/route-harness";

const TODAY = "2026-12-10";
const acme = (tags: string[] = []) => ({
  id: "inc-acme", description: "Acme Corp", amount: 2000, frequency: "biweekly", category: "salary",
  date: "2026-11-06", tags, linkedProfiles: ["p-self"],
});
const pc = (expected: string, received: string, amount: number, extra: Record<string, any> = {}) => ({
  id: `pc-${expected}-${amount}`, source: "Acme Corp", amount: 2000, actual_amount: amount,
  expected_date: expected, received_date: received, confirmed: true, notes: "income:inc-acme", ...extra,
});

describe("statuses", () => {
  // (owner, 2026-12-02: a pay day that has come counts as income on its day, ASSUMED received until confirmed — this replaces 2026-12-01's "overdue")
  it("received, partial, assumed, expected and skipped, each on its own pay day", () => {
    // Pay days in December: the 4th and the 18th. November: 6th and 20th.
    const nov = incomeLedgerForMonth([acme()], [pc("2026-11-06", "2026-11-06", 2000), pc("2026-11-20", "2026-11-20", 1500)], "2026-11", TODAY);
    expect(nov.map((r) => [r.day, r.status, r.actual])).toEqual([["2026-11-06", "received", 2000], ["2026-11-20", "partial", 1500]]);
    const dec = incomeLedgerForMonth([acme()], [], "2026-12", TODAY);
    expect(dec.map((r) => [r.day, r.status])).toEqual([["2026-12-04", "assumed"], ["2026-12-18", "expected"]]);
    const skipped = incomeLedgerForMonth([acme(withSkippedDay([], "2026-12-04", true))], [], "2026-12", TODAY);
    expect(skipped.map((r) => [r.day, r.status])).toEqual([["2026-12-04", "skipped"], ["2026-12-18", "expected"]]);
  });

  it("a variable source is never 'partial' for coming in under its estimate", () => {
    const rows = incomeLedgerForMonth([acme(withIncomeTerms([], { variable: true }))], [pc("2026-11-06", "2026-11-06", 1500)], "2026-11", TODAY);
    expect(rows[0].status).toBe("received");
  });
});

describe("one payment is counted once", () => {
  it("a confirmed paycheck REPLACES its pay day in the month's expected income", () => {
    const t = monthIncome([acme()], [pc("2026-12-04", "2026-12-04", 2100)], "2026-12", TODAY).totals;
    // Dec 4 received $2,100 + Dec 18 expected $2,000 — never $2,000 + $2,000 + $2,100.
    expect(t).toMatchObject({ expected: 4100, received: 2100, upcoming: 2000, assumed: 0, arrived: 2100 });
  });

  it("a skipped pay day is nothing; a one-time income is received on its date", () => {
    const once = { id: "inc-bonus", description: "Bonus", amount: 500, frequency: "once", date: "2026-12-02", tags: [] };
    const t = monthIncome([acme(withSkippedDay([], "2026-12-04", true)), once], [], "2026-12", TODAY).totals;
    expect(t).toMatchObject({ expected: 2500, received: 500, skipped: 2000 });
  });

  it("a payment for Nov 20 that arrived Dec 2 is expected in November and received in December — once each", () => {
    const late = [pc("2026-11-20", "2026-12-02", 2000)];
    const nov = monthIncome([acme()], late, "2026-11", TODAY);
    const dec = monthIncome([acme()], late, "2026-12", TODAY);
    expect(nov.rows.find((r) => r.day === "2026-11-20")).toMatchObject({ status: "received", receivedDay: "2026-12-02" });
    expect(nov.totals.received).toBe(0);
    expect(nov.totals.expected).toBe(4000);
    const lateRow = dec.rows.find((r) => r.lateFor === "2026-11-20");
    expect(lateRow).toMatchObject({ status: "received", actual: 2000 });
    expect(dec.totals.received).toBe(2000);
    // December still expects its own two pay days only.
    expect(dec.totals.expected).toBe(4000);
  });

  it("a paycheck from a source not on file is its own received row; an expected one typed by hand is expected", () => {
    const rows = incomeLedgerForMonth([], [
      { id: "x1", source: "Side gig", amount: 300, expected_date: "2026-12-05", received_date: "2026-12-05", confirmed: true },
      { id: "x2", source: "Tutoring", amount: 120, expected_date: "2026-12-20", confirmed: false },
    ], "2026-12", TODAY);
    expect(rows.map((r) => [r.sourceName, r.status])).toEqual([["Side gig", "received"], ["Tutoring", "expected"]]);
    expect(incomeTotals(rows)).toMatchObject({ expected: 420, received: 300 });
  });
});

describe("links and the calendar", () => {
  it("a source carries its destination account and the records it comes from", () => {
    const tags = withIncomeTerms([], {});
    const linked = { tags: [...tags, "income-account:acct-1", "income-link:car-1", "income-link:car-1"] };
    expect(incomeAccountId(linked)).toBe("acct-1");
    expect(incomeLinkIds(linked)).toEqual(["car-1"]);
  });

  it("the calendar marks a confirmed pay day done at what arrived, a skipped one skipped, and stops at an end", () => {
    const src = acme([...withSkippedDay([], "2026-12-18", true), ...withIncomeTerms([], { stop: { status: "ended", day: "2027-01-10" } })]);
    const [ser] = seriesFromIncomes([src], [pc("2026-12-04", "2026-12-05", 2100)]);
    expect(ser.completedDates).toEqual(["2026-12-04"]);
    expect(ser.amountByDate).toEqual({ "2026-12-04": 2100 });
    expect(ser.skippedDates).toEqual(["2026-12-18"]);
    expect(ser.recurrenceEnd).toBe("2027-01-10");
  });

  it("an asset's income: expected a month, received this year, its costs, its net", () => {
    const rent = { id: "inc-rent", description: "Rent from Oak St", amount: 2500, frequency: "monthly", date: "2026-01-01", tags: ["income-link:house-1"] };
    const got = [{ id: "r1", source: "Rent from Oak St", amount: 2500, expected_date: "2026-11-01", received_date: "2026-11-02", confirmed: true, notes: "income:inc-rent" }];
    // (The asset page's figures are the server's computation since 2026-12-02: shared/asset-financials.)
    const f = computeAssetFinancials({
      assets: [{ id: "house-1", name: "Oak St", currentValue: null, purchasePrice: null }],
      incomes: [rent, acme()], paychecks: got,
      expenses: [{ amount: 400, date: "2026-06-10", linkedProfiles: ["house-1"] }, { amount: 99, date: "2025-06-10", linkedProfiles: ["house-1"] }],
      today: TODAY,
    }).get("house-1")!;
    expect(f.incomes.map((v) => v.name)).toEqual(["Rent from Oak St"]);
    expect(f.own).toMatchObject({ expectedMonthlyIncome: 2500, revenueYear: 2500, costsYear: 400, netYear: 2100 });
  });
});

describe("routes and bank deposits", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness({
      incomes: [{ ...acme(), date: "2026-11-06" }],
      profiles: [{ id: "acct-1", name: "Chase Checking", type: "account", fields: {} }, { id: "car-1", name: "Honda CR-V", type: "vehicle", fields: {} }],
      paychecks: [],
    });
  });
  afterAll(async () => { await h.close(); });

  it("one payment: received at another amount, edited, skipped, reopened — the source never changes", async () => {
    const before = JSON.stringify({ ...h.db.incomes[0], tags: undefined });
    let r = await h.api("POST", "/api/incomes/inc-acme/payments/2026-11-06", { action: "received", amount: 1900 });
    expect(r.status).toBe(200);
    r = await h.api("POST", "/api/incomes/inc-acme/payments/2026-11-06", { action: "received", amount: 1950 });
    expect(r.data.edited).toBe(true);
    expect(h.db.paychecks!.filter((p) => p.confirmed)).toHaveLength(1);
    expect(h.db.paychecks![0]).toMatchObject({ actual_amount: 1950, expected_date: "2026-11-06" });
    // A received payment cannot be skipped until it is reopened.
    expect((await h.api("POST", "/api/incomes/inc-acme/payments/2026-11-06", { action: "skip" })).status).toBe(409);
    expect((await h.api("POST", "/api/incomes/inc-acme/payments/2026-11-06", { action: "reopen" })).status).toBe(200);
    expect(h.db.paychecks!.filter((p) => p.confirmed)).toHaveLength(0);
    expect((await h.api("POST", "/api/incomes/inc-acme/payments/2026-11-20", { action: "skip" })).status).toBe(200);
    expect(h.db.incomes[0].tags).toContain("income-skip:2026-11-20");
    expect((await h.api("POST", "/api/incomes/inc-acme/payments/2026-11-20", { action: "unskip" })).status).toBe(200);
    expect(h.db.incomes[0].tags).not.toContain("income-skip:2026-11-20");
    expect(JSON.stringify({ ...h.db.incomes[0], tags: undefined })).toBe(before);
    expect((await h.api("POST", "/api/incomes/inc-acme/payments/2026-11-20", { action: "explode" })).status).toBe(400);
  });

  it("adding income by hand: a yearly salary, an hourly rate, 'varies', the account and the source it comes from, in one request", async () => {
    const r = await h.api("POST", "/api/incomes", {
      description: "Northwind Logistics", amount: 105000, frequency: "biweekly", category: "salary", date: "2026-12-04",
      terms: { annual: 105000 }, links: { accountId: "acct-1", linkIds: ["car-1"] },
    });
    expect(r.status).toBe(201);
    const row = h.db.incomes.find((i) => i.description === "Northwind Logistics");
    expect(row.amount).toBe(4038.46);
    expect(row.tags).toEqual(expect.arrayContaining(["income-annual:105000", "income-account:acct-1", "income-link:car-1"]));
    const hourly = await h.api("POST", "/api/incomes", {
      description: "Weekend shifts", amount: 25, frequency: "weekly", date: "2026-12-05", terms: { hourlyRate: 25, hoursPerWeek: 16, variable: true },
    });
    expect(hourly.status).toBe(201);
    const hrow = h.db.incomes.find((i) => i.description === "Weekend shifts");
    expect(hrow.amount).toBe(400);
    expect(hrow.tags).toEqual(expect.arrayContaining(["income-hourly:25x16", "income-variable"]));
    // A yearly salary paid "once" has no schedule to cut it by; an account that is not one is refused.
    expect((await h.api("POST", "/api/incomes", { description: "Bad", amount: 5000, frequency: "once", terms: { annual: 5000 } })).status).toBe(400);
    expect((await h.api("POST", "/api/incomes", { description: "Bad", amount: 50, frequency: "monthly", links: { accountId: "car-1" } })).status).toBe(400);
  });

  it("links: an account must be an account, a link must be a record on file", async () => {
    expect((await h.api("POST", "/api/incomes/inc-acme/links", { accountId: "car-1" })).status).toBe(400);
    expect((await h.api("POST", "/api/incomes/inc-acme/links", { linkIds: ["nope"] })).status).toBe(400);
    const ok = await h.api("POST", "/api/incomes/inc-acme/links", { accountId: "acct-1", linkIds: ["car-1"] });
    expect(ok.status).toBe(200);
    expect(incomeAccountId(h.db.incomes[0])).toBe("acct-1");
    expect(incomeLinkIds(h.db.incomes[0])).toEqual(["car-1"]);
  });

  it("a bank deposit confirms the pay day it is; the same deposit again adds nothing; an unrelated one is not matched", async () => {
    const storage = {
      getIncomes: async () => h.db.incomes,
      updateIncome: async (id: string, d: any) => { const r = h.db.incomes.find((i) => i.id === id); Object.assign(r, d); return r; },
      getPaychecks: async () => h.db.paychecks!,
      createPaycheck: async (p: any) => { const row = { id: `pc-${h.db.paychecks!.length + 1}`, confirmed: false, ...p }; h.db.paychecks!.push(row); return row; },
      confirmPaycheck: async (id: string, a?: number, d?: string) => { const r = h.db.paychecks!.find((p) => p.id === id); Object.assign(r, { confirmed: true, received_date: d, actual_amount: a }); return r; },
    };
    const before = h.db.paychecks!.length;
    const m = await matchIncomeDeposit(storage as any, { id: "uid-1", amount: 2000, date: "2026-12-05", description: "ACME CORP PAYROLL" }, TODAY);
    expect(m).toMatchObject({ matched: true, day: "2026-12-04" });
    expect(h.db.paychecks!.length).toBe(before + 1);
    const again = await matchIncomeDeposit(storage as any, { id: "uid-1", amount: 2000, date: "2026-12-05", description: "ACME CORP PAYROLL" }, TODAY);
    expect(again.matched).toBe(true);
    expect(h.db.paychecks!.length).toBe(before + 1);
    expect((await matchIncomeDeposit(storage as any, { id: "uid-2", amount: 2000, date: "2026-12-05", description: "VENMO TRANSFER" }, TODAY)).matched).toBe(false);
    expect((await matchIncomeDeposit(storage as any, { id: "uid-3", amount: 9000, date: "2026-12-18", description: "ACME CORP PAYROLL" }, TODAY)).matched).toBe(false);
  });
});
