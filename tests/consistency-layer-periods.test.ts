// Consistency layer — financial periods, test data (req. tests 10, 11, 18).
import { describe, expect, it } from "vitest";
import {
  periodTotals, monthPeriodOf, currentMonthActual, ledgerItemFromExpense, ledgerBucketOf,
  dataEnvironmentOf,
} from "../shared/domain";

const today = "2026-09-22";
const items = [
  ledgerItemFromExpense({ description: "Groceries", amount: 120, date: "2026-09-10" }),
  ledgerItemFromExpense({ description: "Internet Bill", amount: 80, date: "2026-10-12" }),
  ledgerItemFromExpense({ description: "Phone Bill", amount: 65, date: "2026-09-28" }),
  { date: "2026-09-25", amount: 912.4, status: "scheduled" as const },
  { date: "2026-09-30", amount: 200, status: "projected" as const },
  { date: "2026-09-20", amount: 40, status: "pending" as const },
];

describe("10. Future expenses are excluded from current-month actual spending", () => {
  it("an Internet bill dated Oct 12 does not count toward September, and a future-dated September row is not actual", () => {
    const t = periodTotals(items, { todayISO: today, period: monthPeriodOf(today) });
    expect(t.actual).toBe(120);
    expect(t.pending).toBe(40);
    expect(currentMonthActual(items, today)).toBe(120);
    expect(ledgerBucketOf({ date: "2026-09-28", amount: 65 }, today)).toBe("scheduled");
  });
});

describe("11. Future scheduled expenses appear only in forecast totals", () => {
  it("scheduled and forecast are separate from actual and never merged silently", () => {
    const t = periodTotals(items, { todayISO: today, period: monthPeriodOf(today) });
    expect(t.scheduled).toBe(912.4 + 65);
    expect(t.forecast).toBe(200);
    expect(t.committed).toBe(160);
    expect(t.projected).toBe(160 + 912.4 + 65 + 200);
    expect(t.counts).toEqual({ actual: 1, pending: 1, scheduled: 2, forecast: 1 });
  });
});

describe("18. Test data is structural: an account, or a row's data_environment — never a name", () => {
  it("only the explicit column makes a row test data; a name, a tag or a flag does not", () => {
    expect(dataEnvironmentOf({ name: "Phone Bill", data_environment: "test" })).toBe("test");
    expect(dataEnvironmentOf({ name: "Phone Bill", data_environment: "production" })).toBe("production");
    // A row read before the column existed has none: production.
    expect(dataEnvironmentOf({ name: "Phone Bill" })).toBe("production");
    // What a row is CALLED never decides (2026-12-01: "not naming conventions
    // or string matching"). These were all "test" under the old heuristic.
    expect(dataEnvironmentOf({ name: "QA Phone Bill" })).toBe("production");
    expect(dataEnvironmentOf({ name: "SMOKE_House" })).toBe("production");
    expect(dataEnvironmentOf({ name: "Phone Bill", tags: ["env:test"] })).toBe("production");
    expect(dataEnvironmentOf({ name: "Phone Bill", isTestData: true })).toBe("production");
  });
  it("a period total counts every row it is given (the storage layer already left marked rows out)", () => {
    const ledger = [
      { date: "2026-09-10", amount: 65 },
      { date: "2026-09-15", amount: 999 },
    ];
    expect(periodTotals(ledger, { todayISO: today, period: monthPeriodOf(today) }).actual).toBe(1064);
  });
});
