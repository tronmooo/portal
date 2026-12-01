// Net worth over time, rebuilt from the records (shared/net-worth-history).
// Owner, 2026-12-01: "Distinguish actual changes in net worth from changes
// caused by adding previously owned assets, correcting balances, deleting
// duplicate records or importing historical information … Do not
// artificially eliminate large percentage changes when they are legitimate."
import { describe, it, expect } from "vitest";
import {
  valueAt, shareAt, netWorthAt, series, change, rangeChanges, buildNetWorthHistory,
  seriesDays, earliestMeasurableDay, breakdownParts, monthEndBefore, shiftDay,
  type NetWorthItem, type NetWorthBreakdown,
} from "@shared/net-worth-history";

const TODAY = "2026-11-20";
const MONTH_START = "2026-10-31"; // the end of the previous month
let n = 0;
const asset = (over: Partial<NetWorthItem> = {}): NetWorthItem => ({ id: `a${++n}`, name: "asset", kind: "asset", sign: 1, grossNow: 0, shareNow: 100, ...over });
const debt = (over: Partial<NetWorthItem> = {}): NetWorthItem => ({ id: `l${++n}`, name: "debt", kind: "liability", sign: -1, grossNow: 0, shareNow: 100, ...over });
const account = (over: Partial<NetWorthItem> = {}): NetWorthItem => ({ id: `c${++n}`, name: "account", kind: "account", sign: 1, grossNow: 0, shareNow: 100, ...over });

const sumCents = (b: NetWorthBreakdown) => Object.values(b).reduce((t, v) => t + Math.round(v * 100), 0);

/** A long-held checking account: known since January, so a month's start is measurable. */
const checking = () => account({ grossNow: 200_000, createdAt: "2026-01-05" });

describe("bookkeeping never moves net worth", () => {
  it("a house owned since 2015 and entered today is there at both ends — no jump", () => {
    const house = asset({ grossNow: 150_000, acquiredOn: "2015-06-01", purchasePrice: 90_000, createdAt: TODAY });
    const c = change([checking(), house], MONTH_START, TODAY);
    expect(c.status).toBe("ok");
    expect(c.delta).toBe(0);
    expect(c.pct).toBe(0);
    expect(c.startNetWorth).toBe(350_000);
    // The start rests partly on a figure carried back — and says so.
    expect(c.assumedShare).toBeCloseTo(150 / 350, 3);
  });

  it("…and when that house is most of the balance sheet, the answer is Insufficient history, not a figure", () => {
    const house = asset({ grossNow: 500_000, acquiredOn: "2015-06-01", purchasePrice: 300_000, createdAt: TODAY });
    const c = change([checking(), house], MONTH_START, TODAY, { label: "this month" });
    expect(c.status).toBe("insufficient-history");
    expect(c.label).toBe("Insufficient history");
    expect(c.pct).toBeNull();
    expect(c.delta).toBeNull();
  });

  it("a deleted duplicate is absent at both ends (the stored row that counted it twice is not consulted)", () => {
    // Oct 31's snapshot row held house + duplicate house + mortgage = $700k;
    // the duplicate is gone now. The rebuilt history has only what exists.
    const house = asset({ grossNow: 350_000, createdAt: "2026-03-01" });
    const mortgage = debt({ grossNow: 175_000, createdAt: "2026-03-01" });
    const c = change([house, mortgage], MONTH_START, TODAY);
    expect(c.status).toBe("ok");
    expect(c.startNetWorth).toBe(175_000);
    expect(c.delta).toBe(0);
    expect(c.pct).toBe(0);
  });

  it("a corrected loan balance applies retroactively", () => {
    // Entered in January at the wrong figure, corrected today to $290,000.
    // No payment was recorded: the balance was always the corrected one.
    const loan = debt({ grossNow: 290_000, createdAt: "2026-01-10" });
    const c = change([checking(), loan], MONTH_START, TODAY);
    expect(c.startNetWorth).toBe(200_000 - 290_000);
    expect(c.delta).toBe(0);
  });

  it("importing past payments makes a debt's history known, not a jump", () => {
    const loan = debt({
      grossNow: 9_000, createdAt: TODAY,
      payments: [{ date: "2026-09-05", principal: 500 }, { date: "2026-10-05", principal: 500 }, { date: "2026-11-05", principal: 500 }],
    });
    expect(valueAt(loan, MONTH_START)).toEqual({ value: 9_500, evidence: "known" });
    expect(valueAt(loan, "2026-08-31")).toEqual({ value: 10_500, evidence: "assumed" });
    const c = change([checking(), loan], MONTH_START, TODAY);
    expect(c.delta).toBe(500);
    expect(c.breakdown.debtPaydown).toBe(500);
  });
});

describe("real changes are shown in full", () => {
  it("a purchase dated inside the period is new money at its value", () => {
    const car = asset({ grossNow: 25_000, acquiredOn: "2026-11-10", purchasePrice: 26_000, createdAt: "2026-11-12" });
    const c = change([checking(), car], MONTH_START, TODAY);
    expect(c.status).toBe("ok");
    expect(c.delta).toBe(25_000);
    expect(c.breakdown.newAssets).toBe(25_000);
    expect(c.pct).toBeCloseTo(12.5, 6);
    // Bought on Nov 10 at its price; carried back from the next value after.
    expect(valueAt(car, "2026-11-10")).toEqual({ value: 26_000, evidence: "known" });
    expect(valueAt(car, "2026-11-11")).toEqual({ value: 25_000, evidence: "assumed" });
    expect(valueAt(car, "2026-11-09")).toEqual({ value: 0, evidence: "not-owned" });
  });

  it("a valuation that fell 30% reads −30%", () => {
    const house = asset({
      grossNow: 280_000, createdAt: "2026-01-01",
      valuePoints: [{ date: "2026-10-01", value: 400_000 }, { date: "2026-11-15", value: 280_000 }],
    });
    const c = change([house], MONTH_START, TODAY);
    expect(c.startNetWorth).toBe(400_000);
    expect(c.delta).toBe(-120_000);
    expect(c.pct).toBeCloseTo(-30, 9);
    expect(c.breakdown.valuation).toBe(-120_000);
  });

  it("a valuation that doubled reads +100% — a large change is not trimmed", () => {
    const art = asset({ grossNow: 20_000, createdAt: "2026-02-01", valuePoints: [{ date: "2026-02-01", value: 10_000 }, { date: "2026-11-18", value: 20_000 }] });
    const c = change([art], MONTH_START, TODAY);
    expect(c.pct).toBeCloseTo(100, 9);
  });

  it("a house and its mortgage bought this month: +600% on a $10k start, stated as it is", () => {
    const cash = account({ grossNow: 10_000, createdAt: "2026-02-01" });
    const house = asset({ grossNow: 300_000, acquiredOn: "2026-11-05", createdAt: "2026-11-05" });
    const mortgage = debt({ grossNow: 240_000, acquiredOn: "2026-11-05", createdAt: "2026-11-05" });
    const c = change([cash, house, mortgage], MONTH_START, TODAY);
    expect(c.status).toBe("ok");
    expect(c.delta).toBe(60_000);
    expect(c.pct).toBeCloseTo(600, 9);
    expect(c.breakdown).toEqual({ valuation: 0, accounts: 0, debtPaydown: 0, newAssets: 300_000, newDebt: -240_000, ownership: 0 });
  });

  it("paying a debt down is a positive change", () => {
    const loan = debt({ grossNow: 9_000, createdAt: "2026-01-01", payments: [{ date: "2026-11-05", principal: 1_000 }] });
    const c = change([checking(), loan], MONTH_START, TODAY);
    expect(c.delta).toBe(1_000);
    expect(c.breakdown.debtPaydown).toBe(1_000);
    expect(c.pct).toBeCloseTo((1_000 / 190_000) * 100, 9);
  });

  it("a new loan is new debt", () => {
    const loan = debt({ grossNow: 15_000, acquiredOn: "2026-11-02", createdAt: "2026-11-02" });
    const c = change([checking(), loan], MONTH_START, TODAY);
    expect(c.breakdown.newDebt).toBe(-15_000);
    expect(c.delta).toBe(-15_000);
  });

  it("ownership 100% → 50% mid-period halves the item's part", () => {
    const house = asset({ grossNow: 400_000, createdAt: "2026-01-01", shareNow: 50, shareHistory: [{ at: "2026-11-10", shareBefore: 100 }] });
    expect(shareAt(house, "2026-11-09")).toBe(100);
    expect(shareAt(house, "2026-11-10")).toBe(50);
    const c = change([checking(), house], MONTH_START, TODAY);
    expect(c.startNetWorth).toBe(600_000);
    expect(c.endNetWorth).toBe(400_000);
    expect(c.breakdown.ownership).toBe(-200_000);
    expect(c.pct).toBeCloseTo(-33.333333, 4);
  });
});

describe("insufficient history", () => {
  it("everything entered this month with no dates: Insufficient history, no % and no $", () => {
    const items = [asset({ grossNow: 500_000, createdAt: "2026-11-16" }), debt({ grossNow: 300_000, createdAt: "2026-11-16" })];
    const c = change(items, MONTH_START, TODAY);
    expect(c.status).toBe("insufficient-history");
    expect(c.pct).toBeNull();
    expect(c.delta).toBeNull();
    expect(c.breakdown).toEqual({ valuation: 0, accounts: 0, debtPaydown: 0, newAssets: 0, newDebt: 0, ownership: 0 });
  });

  it("an empty balance sheet has no history", () => {
    expect(change([], MONTH_START, TODAY).status).toBe("insufficient-history");
  });

  it("a start of $0 (everything bought in the period) is measurable but has no %", () => {
    const c = change([asset({ grossNow: 5_000, acquiredOn: "2026-11-03", createdAt: "2026-11-03" })], MONTH_START, TODAY);
    expect(c.status).toBe("ok");
    expect(c.delta).toBe(5_000);
    expect(c.pct).toBeNull();
  });

  it("a sign-flipping start states the $ change but no %", () => {
    const cash = account({ grossNow: 1_000, createdAt: "2026-01-01" });
    const loan = debt({ grossNow: 500, createdAt: "2026-01-01", payments: [{ date: "2026-11-05", principal: 1_500 }] });
    const c = change([cash, loan], MONTH_START, TODAY);
    expect(c.startNetWorth).toBe(-1_000);
    expect(c.endNetWorth).toBe(500);
    expect(c.delta).toBe(1_500);
    expect(c.pct).toBeNull();
  });
});

describe("the arithmetic", () => {
  it("the breakdown sums exactly to the delta", () => {
    const items = [
      checking(),
      asset({ grossNow: 333_333.33, createdAt: "2026-01-01", valuePoints: [{ date: "2026-10-01", value: 310_000.17 }], shareNow: 33.33, shareHistory: [{ at: "2026-11-12", shareBefore: 66.67 }] }),
      asset({ grossNow: 12_345.67, acquiredOn: "2026-11-03", createdAt: "2026-11-03" }),
      debt({ grossNow: 98_765.43, createdAt: "2026-01-01", payments: [{ date: "2026-11-01", principal: 1_234.56 }, { date: "2026-11-15", principal: -100.01 }] }),
      debt({ grossNow: 7_777.77, acquiredOn: "2026-11-11", createdAt: "2026-11-11" }),
    ];
    const c = change(items, MONTH_START, TODAY);
    expect(c.status).toBe("ok");
    expect(sumCents(c.breakdown)).toBe(Math.round(c.delta! * 100));
    expect(Math.round((c.endNetWorth - c.startNetWorth) * 100)).toBe(Math.round(c.delta! * 100));
  });

  it("a debt's balance walks back through the ledger, a reversal adds back, never below zero", () => {
    const loan = debt({ grossNow: 100, createdAt: "2026-01-01", payments: [{ date: "2026-11-01", principal: 300 }, { date: "2026-11-02", principal: -50 }] });
    expect(valueAt(loan, "2026-10-31").value).toBe(350);
    expect(valueAt(loan, "2026-11-01").value).toBe(50);
    const paidOff = debt({ grossNow: 0, createdAt: "2026-01-01", payments: [{ date: "2026-11-01", principal: -500 }] });
    expect(valueAt(paidOff, "2026-10-31").value).toBe(0);
  });

  it("a debt is not owed before it began", () => {
    const loan = debt({ grossNow: 20_000, acquiredOn: "2026-06-01", createdAt: "2026-06-01" });
    expect(valueAt(loan, "2026-05-31")).toEqual({ value: 0, evidence: "not-owned" });
  });

  it("an account is known from the day it was entered and assumed before", () => {
    const a = account({ grossNow: 3_000, createdAt: "2026-10-15" });
    expect(valueAt(a, "2026-10-15").evidence).toBe("known");
    expect(valueAt(a, "2026-10-14").evidence).toBe("assumed");
  });

  it("an asset's current value stands from its last valuation on", () => {
    const car = asset({ grossNow: 18_000, createdAt: "2026-01-01", valuePoints: [{ date: "2026-03-01", value: 22_000 }, { date: "2026-09-01", value: 19_000 }] });
    expect(valueAt(car, "2025-12-31")).toEqual({ value: 22_000, evidence: "assumed" });
    // Entered Jan 1: from then on the first value on record is what it was entered at.
    expect(valueAt(car, "2026-02-28")).toEqual({ value: 22_000, evidence: "known" });
    expect(valueAt(car, "2026-05-01")).toEqual({ value: 22_000, evidence: "known" });
    expect(valueAt(car, "2026-09-02")).toEqual({ value: 18_000, evidence: "known" });
  });
});

describe("one series for the graph, the % and the dashboard", () => {
  const items = () => [
    checking(),
    asset({ grossNow: 280_000, createdAt: "2026-01-01", valuePoints: [{ date: "2026-06-01", value: 300_000 }, { date: "2026-11-15", value: 280_000 }] }),
    debt({ grossNow: 9_000, createdAt: "2026-01-01", payments: [{ date: "2026-08-05", principal: 1_000 }, { date: "2026-11-05", principal: 1_000 }] }),
  ];

  it("today's point is the live net worth, and each range's first point is its starting balance", () => {
    const its = items();
    const payload = buildNetWorthHistory(its, TODAY, 400);
    const live = netWorthAt(its, TODAY).netWorth;
    expect(payload.rows[0].snapshotDate).toBe(TODAY);
    expect(payload.rows[0].netWorth).toBe(Math.round(live * 100) / 100);
    for (const k of ["month", "1m", "3m", "1y", "all"] as const) {
      const c = payload.changes[k];
      expect(c.end).toBe(TODAY);
      expect(c.endNetWorth).toBe(payload.rows[0].netWorth);
      const startRow = payload.rows.find((r) => r.snapshotDate === c.start);
      expect(startRow, `${k} starts on a drawn point`).toBeDefined();
      expect(startRow!.netWorth).toBe(c.startNetWorth);
    }
    expect(payload.changes.month.start).toBe(MONTH_START);
    expect(payload.changes.month.label).toBe("this month");
    // Rows newest first, like the stored rows always were.
    const days = payload.rows.map((r) => r.snapshotDate);
    expect([...days].sort().reverse()).toEqual(days);
  });

  it("'All' starts on the earliest measurable day", () => {
    const its = items();
    expect(earliestMeasurableDay(its, TODAY)).toBe("2026-01-01");
    expect(rangeChanges(its, TODAY).all.status).toBe("ok");
    expect(earliestMeasurableDay([asset({ grossNow: 1, createdAt: TODAY })], TODAY)).toBeNull();
  });

  it("daily points for a short window, weekly for a long one", () => {
    expect(seriesDays(TODAY, 35)).toHaveLength(36);
    const weekly = seriesDays(TODAY, 120);
    expect(weekly[0]).toBe(shiftDay(TODAY, -120));
    expect(weekly).toContain(shiftDay(TODAY, -7));
    expect(weekly).not.toContain(shiftDay(TODAY, -1));
  });

  it("series marks a day that rests mostly on carried-back figures", () => {
    const [p] = series([asset({ grossNow: 10, createdAt: TODAY })], [MONTH_START]);
    expect(p.status).toBe("insufficient-history");
    expect(p.assumedShare).toBe(1);
  });

  it("names what moved it, zeros left out", () => {
    expect(breakdownParts({ valuation: -120_000, accounts: -1_200, debtPaydown: 1_000, newAssets: 0, newDebt: 0, ownership: 0.2 }).map((p) => p.label))
      .toEqual(["Valuation", "Cash & accounts", "Debt paid"]);
    expect(monthEndBefore("2026-03-15")).toBe("2026-02-28");
  });
});

describe("accounts move with their recorded balance history (verifier, 2026-12-01)", () => {
  it("paying a loan from checking is the interest, not a gain: −1,200 cash + 830 debt paid = −370", () => {
    // Oct 31: checking 51,200. Nov 5 and Nov 15: $600 loan payments debited
    // from checking (principal 410 and 420). Today: checking 50,000, loan 10,000.
    const chk = account({
      grossNow: 50_000, createdAt: "2026-01-05",
      balancePoints: [
        { date: "2026-11-05", previousBalance: 51_200, newBalance: 50_600 },
        { date: "2026-11-15", previousBalance: 50_600, newBalance: 50_000 },
      ],
    });
    const loan = debt({ grossNow: 10_000, createdAt: "2026-01-05", payments: [{ date: "2026-11-05", principal: 410 }, { date: "2026-11-15", principal: 420 }] });
    const c = change([chk, loan], MONTH_START, TODAY);
    expect(c.status).toBe("ok");
    expect(c.startNetWorth).toBe(51_200 - 10_830);
    expect(c.delta).toBe(-370);
    expect(c.breakdown).toEqual({ valuation: 0, accounts: -1_200, debtPaydown: 830, newAssets: 0, newDebt: 0, ownership: 0 });
    expect(sumCents(c.breakdown)).toBe(-37_000);
    expect(valueAt(chk, "2026-11-10")).toEqual({ value: 50_600, evidence: "known" });
  });

  it("a recorded deposit shows in full", () => {
    const chk = account({ grossNow: 60_000, createdAt: "2026-01-05", balancePoints: [{ date: "2026-11-10", previousBalance: 10_000, newBalance: 60_000 }] });
    const c = change([chk], MONTH_START, TODAY);
    expect(c.delta).toBe(50_000);
    expect(c.pct).toBeCloseTo(500, 9);
    expect(c.breakdown.accounts).toBe(50_000);
  });

  it("an account with no history before it was entered stays assumed", () => {
    const chk = account({ grossNow: 5_000, createdAt: "2026-11-12", balancePoints: [{ date: "2026-11-15", previousBalance: 4_000, newBalance: 5_000 }] });
    expect(valueAt(chk, MONTH_START)).toEqual({ value: 4_000, evidence: "assumed" });
    expect(change([chk], MONTH_START, TODAY).status).toBe("insufficient-history");
    expect(valueAt(account({ grossNow: 5_000, createdAt: "2026-11-12" }), MONTH_START)).toEqual({ value: 5_000, evidence: "assumed" });
  });

  it("an edit made without a history entry stands from the last recorded change on", () => {
    const chk = account({ grossNow: 7_000, createdAt: "2026-01-05", balancePoints: [{ date: "2026-10-01", previousBalance: 3_000, newBalance: 6_000 }] });
    expect(valueAt(chk, "2026-09-30").value).toBe(3_000);
    expect(valueAt(chk, "2026-10-01").value).toBe(7_000);
  });
});
