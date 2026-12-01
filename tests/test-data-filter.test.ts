// Rule 27 — test data is STRUCTURAL (owner mandate, 2026-12-01): a row is
// test data when it is flagged (`is_test` / `isTest`), never because of its
// name. Pinned here; the "no name matching anywhere" half is
// tests/architecture-guards.test.ts.
import { describe, it, expect } from "vitest";
import * as testData from "../shared/test-data";
import { isTestEntity, excludeTestData, TEST_FLAG_COLUMN } from "../shared/test-data";
import { dataEnvironmentOf, forEnvironment } from "../shared/domain";
import { financialSnapshot } from "../server/ai-financial-snapshot";

describe("isTestEntity reads the flag, never the name", () => {
  it("a flagged row is test data under either spelling", () => {
    expect(TEST_FLAG_COLUMN).toBe("is_test");
    expect(isTestEntity({ is_test: true })).toBe(true);
    expect(isTestEntity({ isTest: true })).toBe(true);
  });

  it("a test-looking NAME is not test data (the old pattern list is gone)", () => {
    for (const name of ["AUDIT4C9B25_Bob_exp", "QA_TEST_Coffee", "__qa_e2e__ shared expense", "Test Habit QA", "QA Manager salary"]) {
      expect(isTestEntity({ name, description: name } as any), name).toBe(false);
      expect(dataEnvironmentOf({ name, title: name, tags: ["qa"] } as any), name).toBe("production");
    }
    expect((testData as any).isTestDataRow).toBeUndefined();
  });

  it("is null/undefined safe and false for an unflagged row", () => {
    expect(isTestEntity(null)).toBe(false);
    expect(isTestEntity(undefined)).toBe(false);
    expect(isTestEntity({ is_test: false })).toBe(false);
    expect(isTestEntity({})).toBe(false);
  });
});

describe("excludeTestData / forEnvironment drop flagged rows only", () => {
  const rows = [
    { id: "a", description: "Groceries", amount: 40 },
    { id: "b", description: "QA_TEST_Coffee", amount: 5 },
    { id: "c", description: "Lunch", amount: 9, is_test: true },
  ];
  it("keeps a test-named row and drops the flagged one", () => {
    expect(excludeTestData(rows).map((r) => r.id)).toEqual(["a", "b"]);
    expect(forEnvironment(rows as any).map((r: any) => r.id)).toEqual(["a", "b"]);
    expect(forEnvironment(rows as any, { includeTest: true }).map((r: any) => r.id)).toEqual(["a", "b", "c"]);
  });
  it("returns the same array when nothing is flagged, and [] for nothing", () => {
    const clean = rows.slice(0, 2);
    expect(excludeTestData(clean)).toBe(clean);
    expect(excludeTestData(null)).toEqual([]);
  });
});

describe("the AI's financial snapshot counts what every screen counts", () => {
  it("a test-NAMED subscription and expense are real until flagged; the net worth matches the profiles it was given", () => {
    const ym = new Date().toISOString().slice(0, 7);
    const snap = financialSnapshot({
      allProfiles: [
        { id: "self", type: "self", name: "Me", fields: {} },
        { id: "bike", type: "asset", name: "QA0918 Commuter Bicycle", fields: { currentValue: 500 }, linkedProfiles: ["self"] },
      ],
      obligations: [
        { name: "Netflix", amount: 12, frequency: "monthly", status: "active" },
        { name: "QA Test Subscription", amount: 100, frequency: "monthly", status: "active" },
      ],
      expenses: [
        { description: "Groceries", amount: 40, date: `${ym}-02` },
        { description: "__qa_e2e__ shared expense", amount: 500, date: `${ym}-03` },
      ],
      timezone: "UTC",
    } as any);
    expect(snap.monthlySubs).toBe(112);
    expect(snap.thisMonthSpend).toBe(540);
    expect(snap.assets).toBe(500);
  });
});
