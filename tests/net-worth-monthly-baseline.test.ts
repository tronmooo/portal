// The net-worth tile's "this month" change (shared/net-worth-change).
//
// 2026-11-30 production review: the smoke account's tile read "▼75.0% this
// month". The baseline was a rolling "row on or before 30 days ago", so it
// moved every day and became whatever one day's snapshot said. It is now the
// previous month's last row.
//
// Known limit (not fixed here): a record deleted and entered again after the
// month-end row is counted twice until the next month-end row — the smoke
// account's −75% was exactly that (house, car and mortgage re-created after an
// Oct 31 row that held them: $700,000 baseline against $175,000). Profiles are
// hard-deleted, and the row's totals cannot tell "deleted" from "its value
// changed", so no offset is applied (Scenarios A and B below).
import { describe, it, expect } from "vitest";
import {
  netWorthChange, monthlyNetWorthBaseline, netWorthBaselineItems, previousMonthEnd, monthStartOf,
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

// The server's path: the finance snapshot's breakdown rows → items →
// monthlyNetWorthBaseline over the stored rows (getDashboardEnhanced).
function serverBaseline(opts: {
  today: string;
  rows: Array<{ snapshotDate: string; netWorth: number }>;
  assets: Array<{ id: string; value: number; createdAt: string; fields?: any }>;
  debts: Array<{ id: string; value: number; createdAt: string; fields?: any }>;
  histories?: Record<string, Array<{ valuedAt: string; value: number | null }>>;
}) {
  const profiles = [...opts.assets, ...opts.debts].map((r) => ({ id: r.id, createdAt: r.createdAt, fields: r.fields ?? {} }));
  const items = netWorthBaselineItems(
    opts.assets.map((a) => ({ id: a.id, value: a.value, share: 100 })),
    opts.debts.map((d) => ({ id: d.id, value: d.value })),
    profiles, opts.histories ?? {},
  );
  return monthlyNetWorthBaseline(items, opts.rows, opts.today);
}

describe("ordinary monthly changes are not mistaken for deletions", () => {
  it("Scenario A: checking fell $10k → $5k and an old car was added; change −$5k", () => {
    const rows = [{ snapshotDate: "2026-10-31", netWorth: 10_000 }];
    const b = serverBaseline({
      today: "2026-11-25", rows,
      assets: [
        { id: "checking", value: 5_000, createdAt: "2026-09-01T00:00:00Z" },
        { id: "car", value: 30_000, createdAt: "2026-11-10T00:00:00Z", fields: { purchaseDate: "2020-04-01" } },
      ],
      debts: [],
    })!;
    expect(b).toEqual({ date: "2026-10-31", netWorth: 40_000, reconstructed: true });
    const c = netWorthChange(rows, 35_000, "2026-11-25", b)!;
    expect(c.monthly).toBe(true);
    expect(c.delta).toBe(-5_000);
    expect(c.pct).toBeCloseTo(-12.5, 6);
  });

  it("Scenario B: mortgage paid $300k → $290k and an old $8k card was added; change +$10k", () => {
    const rows = [{ snapshotDate: "2026-10-31", netWorth: 100_000 }];
    const b = serverBaseline({
      today: "2026-11-25", rows,
      assets: [{ id: "house", value: 400_000, createdAt: "2026-01-01T00:00:00Z" }],
      debts: [
        { id: "mortgage", value: 290_000, createdAt: "2026-01-01T00:00:00Z" },
        { id: "card", value: 8_000, createdAt: "2026-11-10T00:00:00Z" },
      ],
    })!;
    expect(b.netWorth).toBe(92_000);
    const c = netWorthChange(rows, 400_000 - 290_000 - 8_000, "2026-11-25", b)!;
    expect(c.delta).toBe(10_000);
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
  const assets = [{ id: "house", value: 500_000, createdAt: "2026-06-01T00:00:00Z" }];
  const debts = [{ id: "mortgage", value: 325_000, createdAt: "2026-06-01T00:00:00Z" }];

  it("Dec 10 compares with Nov 30, not the Nov 10 spike 30 days back (server path)", () => {
    const b = serverBaseline({ today: "2026-12-10", rows, assets, debts })!;
    expect(b.date).toBe("2026-11-30");
    const c = netWorthChange(rows, 175_000, "2026-12-10", b)!;
    expect(c.pct).toBe(0);
    expect(c.monthly).toBe(true);
    expect(c.label).toBe("this month");
  });

  it("Nov 25 compares with Oct 31, not the spike (client fallback)", () => {
    const c = netWorthChange(rows.slice(0, 4), 175_000, "2026-11-25")!;
    expect(c.baselineDate).toBe("2026-10-31");
    expect(c.pct).toBe(0);
  });

  it("the last row before the month is used when the month end itself has none", () => {
    const b = serverBaseline({ today: "2026-12-10", rows: [rows[0], { snapshotDate: "2026-12-05", netWorth: 900_000 }], assets, debts })!;
    expect(b.date).toBe("2026-10-31");
    expect(b.netWorth).toBe(175_000);
  });
});

describe("no row before this month", () => {
  it("the server rebuilds the month end from the items (no half-filled row this month)", () => {
    const b = serverBaseline({
      today: "2026-12-10",
      rows: [{ snapshotDate: "2026-12-03", netWorth: 9_000 }],
      assets: [{ id: "house", value: 500_000, createdAt: "2026-12-02T00:00:00Z" }],
      debts: [],
    })!;
    expect(b).toEqual({ date: "2026-11-30", netWorth: 500_000, reconstructed: true });
    expect(netWorthChange([], 500_000, "2026-12-10", b)!.pct).toBe(0);
  });

  it("the client measures from the earliest row this month, labelled by its date, with no percentage", () => {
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

describe("the smoke account on Dec 1 (production shapes)", () => {
  it("measures from the Nov 30 row and reads 0%", () => {
    const rows = [
      { snapshotDate: "2026-10-31", netWorth: 525_000 },
      { snapshotDate: "2026-11-30", netWorth: 175_000 },
    ];
    const b = serverBaseline({
      today: "2026-12-01", rows,
      assets: [
        { id: "house", value: 500_000, createdAt: "2026-11-28T09:00:00Z" },
        { id: "car", value: 25_000, createdAt: "2026-11-28T09:00:01Z" },
      ],
      debts: [{ id: "mortgage", value: 350_000, createdAt: "2026-11-28T09:00:02Z" }],
    })!;
    expect(b).toEqual({ date: "2026-11-30", netWorth: 175_000, reconstructed: false });
    expect(netWorthChange(rows, 175_000, "2026-12-01", b)!.pct).toBe(0);
  });
});
