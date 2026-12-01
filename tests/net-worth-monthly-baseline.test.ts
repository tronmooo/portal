// The net-worth tile's "this month" change (shared/net-worth-change).
//
// 2026-11-30 production review: the smoke account's tile read "▼75.0% this
// month". Read back from production: net worth $175,000 (house $500k + car
// $25k − mortgage $350k), the Oct 31 snapshot row $525,000 (assets $875,000,
// liabilities $350,000), and the server's baseline $700,000 — the row PLUS
// the house, car and mortgage again, because they had been deleted and
// re-created after Oct 31 and every item entered after a row was added on top
// of it. 175,000 / 700,000 − 1 = −75%.
//
// The baseline is now the previous month's last row (not a rolling 30-days-ago
// row that moved with every day's valuation), and a row that counted more than
// the items it knew about is not topped up again by the items re-entered later.
import { describe, it, expect } from "vitest";
import {
  netWorthChange, reconstructNetWorthBaseline, previousMonthEnd, monthStartOf, type BaselineItem,
} from "@shared/net-worth-change";

describe("the month-end baseline day", () => {
  it("is the last day of the previous month", () => {
    expect(monthStartOf("2026-12-01")).toBe("2026-12-01");
    expect(previousMonthEnd("2026-12-01")).toBe("2026-11-30");
    expect(previousMonthEnd("2026-11-30")).toBe("2026-10-31");
    expect(previousMonthEnd("2026-03-15")).toBe("2026-02-28");
    expect(previousMonthEnd("2026-01-10")).toBe("2025-12-31");
  });
});

describe("re-created records are not counted on top of the row that held them (production, 2026-11-30)", () => {
  // Shapes exactly as read from production for the smoke account.
  const octRow = { snapshotDate: "2026-10-31", netWorth: 525_000, assetsTotal: 875_000, liabilitiesTotal: 350_000 };
  const recreated: BaselineItem[] = [
    { value: 500_000, sign: 1, createdAt: "2026-11-28T09:00:00Z" },   // Smoke House
    { value: 25_000, sign: 1, createdAt: "2026-11-28T09:00:01Z" },    // Smoke Car
    { value: 350_000, sign: -1, createdAt: "2026-11-28T09:00:02Z" },  // Smoke Mortgage
  ];

  it("the Oct 31 baseline is the row itself, not $700,000", () => {
    const b = reconstructNetWorthBaseline(recreated, previousMonthEnd("2026-11-30"), octRow)!;
    expect(b.date).toBe("2026-10-31");
    expect(b.netWorth).toBe(525_000);
    expect(b.reconstructed).toBe(false);
    const c = netWorthChange([octRow], 175_000, "2026-11-30", b)!;
    // The stored history genuinely said $525,000 then; never the −75% of a
    // double count.
    expect(c.pct).not.toBeCloseTo(-75, 1);
    expect(c.pct).toBeCloseTo(((175_000 - 525_000) / 525_000) * 100, 6);
  });

  it("on Dec 1 the change is measured from Nov 30 and reads 0%", () => {
    const novRow = { snapshotDate: "2026-11-30", netWorth: 175_000, assetsTotal: 525_000, liabilitiesTotal: 350_000 };
    const b = reconstructNetWorthBaseline(recreated, previousMonthEnd("2026-12-01"), novRow)!;
    expect(b).toEqual({ date: "2026-11-30", netWorth: 175_000, reconstructed: false });
    const c = netWorthChange([octRow, novRow], 175_000, "2026-12-01", b)!;
    expect(c.monthly).toBe(true);
    expect(c.pct).toBe(0);
    expect(c.label).toBe("this month");
  });

  it("an item genuinely new since the row is still added", () => {
    // The row knew a $100k house; a $40k car bought before the row was entered later.
    const row = { snapshotDate: "2026-10-31", netWorth: 100_000, assetsTotal: 100_000, liabilitiesTotal: 0 };
    const items: BaselineItem[] = [
      { value: 100_000, createdAt: "2026-09-01T00:00:00Z" },
      { value: 40_000, createdAt: "2026-11-10T00:00:00Z", acquiredOn: "2024-01-01" },
    ];
    expect(reconstructNetWorthBaseline(items, "2026-10-31", row)).toEqual({ date: "2026-10-31", netWorth: 140_000, reconstructed: true });
  });
});

describe("an intra-month valuation spike is never the baseline", () => {
  // The house estimate jumped on Nov 10 and came back by Nov 20.
  const rows = [
    { snapshotDate: "2026-10-31", netWorth: 175_000 },
    { snapshotDate: "2026-11-10", netWorth: 525_000 },
    { snapshotDate: "2026-11-19", netWorth: 525_000 },
    { snapshotDate: "2026-11-20", netWorth: 175_000 },
    { snapshotDate: "2026-11-30", netWorth: 175_000 },
  ];

  it("Dec 10 compares with Nov 30, not the Nov 10 spike 30 days back", () => {
    const c = netWorthChange(rows, 175_000, "2026-12-10")!;
    expect(c.baselineDate).toBe("2026-11-30");
    expect(c.pct).toBe(0);
    expect(c.monthly).toBe(true);
  });

  it("Nov 25 compares with Oct 31, not the spike", () => {
    const c = netWorthChange(rows.slice(0, 4), 175_000, "2026-11-25")!;
    expect(c.baselineDate).toBe("2026-10-31");
    expect(c.pct).toBe(0);
  });
});

describe("no row before this month", () => {
  it("measures from the earliest row this month, labelled by its date, with no percentage", () => {
    const c = netWorthChange([
      { snapshotDate: "2026-12-03", netWorth: 100_000 },
      { snapshotDate: "2026-12-05", netWorth: 400_000 },   // a later spike is not the baseline
    ], 110_000, "2026-12-10")!;
    expect(c.baselineDate).toBe("2026-12-03");
    expect(c.monthly).toBe(false);
    expect(c.pct).toBeNull();
    expect(c.delta).toBe(10_000);
    expect(c.label).toBe("since Dec 3");
  });

  it("states no percentage off a zero baseline", () => {
    const c = netWorthChange([{ snapshotDate: "2026-11-30", netWorth: 0 }], 175_000, "2026-12-10")!;
    expect(c.monthly).toBe(true);
    expect(c.pct).toBeNull();
  });

  it("states nothing with no baseline at all", () => {
    expect(netWorthChange([], 175_000, "2026-12-10")).toBeNull();
    const c = netWorthChange([{ snapshotDate: "2026-12-10", netWorth: 175_000 }], 175_000, "2026-12-10")!;
    expect(c.pct).toBeNull();
    expect(c.delta).toBeNull();
  });
});

describe("the server wires the month-end baseline", () => {
  it("getDashboardEnhanced cuts off at previousMonthEnd, not 30 days back", async () => {
    const fs = await import("fs");
    const src = fs.readFileSync(new URL("../server/supabase-storage.ts", import.meta.url), "utf8");
    const block = src.slice(src.indexOf("const netWorthBaseline = await"), src.indexOf("return reconstructNetWorthBaseline(items, cutoff, storedRow)"));
    expect(block.length).toBeGreaterThan(0);
    expect(block).toContain("previousMonthEnd(today)");
    expect(block).not.toMatch(/tzAddDays\(today,\s*-30\)/);
  });
});
