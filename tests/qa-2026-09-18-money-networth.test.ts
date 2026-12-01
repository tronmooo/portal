// tests/qa-2026-09-18-money-networth.test.ts
//
// QA 2026-09-18, money findings (net worth, income, assets, expenses).
//
//   • F-10  the "this month" net-worth delta is measured against a real
//           30-day baseline rebuilt from the items themselves — an asset that
//           merely got ENTERED inside the window is not a monthly gain.
//   • F-11  an income record is the authority for its amount on the calendar;
//           an "income" recurring date typed onto the calendar no longer wins.
//   • F-13  INCOME · MTD counts a stream only once its pay day has arrived.
//   • F-14  an expected paycheck a received twin covers is satisfied, not
//           overdue, and an identical paycheck is not created twice.
import { describe, it, expect } from "vitest";
import { acquisitionDateOf } from "@shared/net-worth-change";
import { change, valueAt, type NetWorthItem } from "@shared/net-worth-history";
import { dedupeSeries, type CalendarSeries } from "@shared/calendar-occurrences";
import { seriesFromIncomes } from "@shared/calendar-adapters";
import {
  sumMonthlyIncomeForMonth, sumMonthIncome, latePaychecks, paycheckStatus, findDuplicatePaycheck, isSatisfiedExpectedPaycheck,
} from "@shared/obligation-windows";
import { detectOperation, parseTurnIntents } from "@shared/ai-intent";
import { checkToolAgainstIntent } from "@shared/ai-tool-routing";
import { formatMoneyMajor } from "@shared/money";
import { sortExpenses } from "@shared/expense-view";
import { guessExpenseCategory } from "@shared/expense-category-guess";
import { profileValueFingerprint, summaryIsStale } from "@shared/profile-summary-fingerprint";
import fs from "fs";
import path from "path";

describe("F-20 a correction updates the expense, it does not create a second one", () => {
  const msg = "wait that gas was actually $72.50";
  it("reads as an update of the record named last turn", () => {
    expect(detectOperation(msg)).toBe("update");
    expect(detectOperation("wait that gas was actually 72.50")).toBe("update");
    expect(detectOperation("oops, I meant $45 not $38")).toBe("update");
    expect(checkToolAgainstIntent("update_expense", parseTurnIntents(msg))).toBeNull();
  });
  it("refuses a create_expense for the same words", () => {
    const v = checkToolAgainstIntent("create_expense", parseTurnIntents(msg));
    expect(v?.mismatchType).toBe("update_upgraded_to_create");
    expect(v?.modelDirective).toMatch(/update_expense/);
  });
  it("still lets a genuine new expense through", () => {
    expect(detectOperation("I paid $62.50 for gas yesterday")).not.toBe("update");
    expect(checkToolAgainstIntent("create_expense", parseTurnIntents("I paid $62.50 for gas yesterday"))).toBeNull();
  });
});

describe("F-21 one money formatter, never one decimal", () => {
  it("prints cents when the value has them and none when it does not", () => {
    expect(formatMoneyMajor(184.1)).toBe("$184.10");
    expect(formatMoneyMajor(184)).toBe("$184");
    expect(formatMoneyMajor(49829.1)).toBe("$49,829.10");
    expect(formatMoneyMajor(-12.5)).toBe("-$12.50");
    expect(formatMoneyMajor("39.75")).toBe("$39.75");
    expect(formatMoneyMajor(null)).toBe("$0");
  });
});

describe("F-22 newest-first orders same-day rows by when they were entered", () => {
  const rows = [
    { id: "a", description: "Lunch", amount: 12, date: "2026-09-18", createdAt: "2026-09-18T10:00:00Z" },
    { id: "b", description: "Coffee", amount: 4, date: "2026-09-18", createdAt: "2026-09-18T15:30:00Z" },
    { id: "c", description: "Gas", amount: 60, date: "2026-09-17", createdAt: "2026-09-17T09:00:00Z" },
  ];
  it("puts the just-created expense first among today's rows", () => {
    expect(sortExpenses(rows, "date-desc").map((r) => r.id)).toEqual(["b", "a", "c"]);
    expect(sortExpenses(rows, "date-asc").map((r) => r.id)).toEqual(["c", "a", "b"]);
  });
  it("amount sorts stay stable on equal amounts", () => {
    const tie = [{ id: "x", amount: 10, date: "2026-09-01" }, { id: "y", amount: 10, date: "2026-09-02" }];
    expect(sortExpenses(tie, "amount-desc").map((r) => r.id)).toEqual(["y", "x"]);
  });
});

describe("F-23 the form suggests the category chat would pick", () => {
  it("classifies from the same keyword table", () => {
    expect(guessExpenseCategory("Dinner at Olive Garden")).toBe("food");
    expect(guessExpenseCategory("Gas", "Shell")).toBe("transport");
    expect(guessExpenseCategory("Netflix")).toBe("subscription");
    expect(guessExpenseCategory("Vet visit")).toBe("pet");
    expect(guessExpenseCategory("Misc")).toBeNull();
    expect(guessExpenseCategory("")).toBeNull();
  });
});

describe("F-56 the AI summary follows the asset's value", () => {
  const macbook = { id: "m", type: "asset", fields: { currentValue: 1330, currentValueAsOf: "2026-09-01" } };
  it("changes its fingerprint when the value changes, in either direction", () => {
    const before = profileValueFingerprint(macbook);
    const after = profileValueFingerprint({ ...macbook, fields: { ...macbook.fields, currentValue: 1150 } });
    expect(after).not.toBe(before);
    expect(profileValueFingerprint({ ...macbook, fields: { ...macbook.fields, currentValue: 1330 } })).toBe(before);
    expect(summaryIsStale({ fingerprint: before }, { ...macbook, fields: { ...macbook.fields, currentValue: 1150 } })).toBe(true);
    expect(summaryIsStale({ fingerprint: before }, macbook)).toBe(false);
    // An older cached entry without a fingerprint is not flagged client-side.
    expect(summaryIsStale({}, macbook)).toBe(false);
  });
  it("the route keys its cache on the fingerprint", () => {
    const src = fs.readFileSync(path.join(__dirname, "../server/routes.ts"), "utf8");
    expect(src).toMatch(/parsed\.fingerprint === fingerprint/);
  });
});

describe("F-65 / F-67 card figures shrink instead of truncating mid-number", () => {
  it("EntityCard steps the headline size down for long figures and gives the meta value the room", () => {
    const src = fs.readFileSync(path.join(__dirname, "../client/src/components/ui/entity-card.tsx"), "utf8");
    expect(src).toMatch(/value\.length > 12 \? "text-\[15px\]"/);
    expect(src).toMatch(/text-right truncate min-w-0 flex-1/);
  });
  it("MetricCard captions wrap under the number inside a min-w-0 column", () => {
    const src = fs.readFileSync(path.join(__dirname, "../client/src/components/ui/metric-card.tsx"), "utf8");
    expect(src).toMatch(/<div className="flex-1 min-w-0">/);
    expect(src).toMatch(/font-semibold mt-1 break-words leading-snug/);
    expect(src).toMatch(/mt-1 break-words leading-snug line-clamp-2/);
  });
});

describe("F-11 one amount per income source", () => {
  const owner = "p-self";
  const incomeRecord = seriesFromIncomes([{ id: "inc1", description: "Northwind Logistics", amount: 95_000, frequency: "yearly", date: "2026-01-15", linkedProfiles: [owner] }])[0];
  const typedRule: CalendarSeries = {
    id: "event:e1", kind: "income", title: "Northwind Logistics", baseDate: "2026-01-15", recurrence: "yearly", amount: 105_000,
    source: { system: "event", id: "e1", profileId: owner, ownerIds: [owner] } as any,
  };

  it("the Finance income record wins the merge whichever was adapted first", () => {
    for (const order of [[typedRule, incomeRecord], [incomeRecord, typedRule]]) {
      const merged = dedupeSeries(order);
      expect(merged).toHaveLength(1);
      expect(merged[0].series.source.system).toBe("income");
      expect(merged[0].series.amount).toBe(95_000);
      expect(merged[0].duplicateIds).toEqual(["event:e1"]);
    }
  });
});

describe("F-13 INCOME · MTD only counts income received by today", () => {
  const streams = [
    { description: "Monthly Paycheck", amount: 1_000, frequency: "monthly", date: "2026-09-30" },
    { description: "Salary", amount: 3_000, frequency: "monthly", date: "2026-06-01" },
    { description: "Bonus", amount: 500, frequency: "once", date: "2026-09-25" },
  ];
  it("a stream whose first pay day is still ahead is not income yet", () => {
    expect(sumMonthlyIncomeForMonth(streams, "2026-09", "2026-09-18")).toBe(3_000);
    expect(sumMonthlyIncomeForMonth(streams, "2026-09", "2026-09-30")).toBe(4_500);
  });
  it("a whole past month is unchanged", () => {
    expect(sumMonthlyIncomeForMonth(streams, "2026-09")).toBe(4_500);
    expect(sumMonthlyIncomeForMonth(streams, "2026-10")).toBe(4_000);
  });
  it("received paychecks still count in the to-date figure", () => {
    expect(sumMonthIncome(streams, [{ confirmed: true, received_date: "2026-09-09", amount: 2_000 }], "2026-09", "2026-09-18")).toBe(5_000);
  });
});

describe("F-14 a received twin satisfies an expected paycheck", () => {
  const received = { id: "a", source: "Employer", amount: 2_000, expected_date: "2026-09-09", confirmed: true, received_date: "2026-09-09" };
  const expected = { id: "b", source: "Monthly Income", amount: 2_000, expected_date: "2026-09-09", confirmed: false };
  const other = { id: "c", source: "Side gig", amount: 400, expected_date: "2026-09-10", confirmed: false };
  const all = [received, expected, other];

  it("is not late and reads as covered", () => {
    expect(isSatisfiedExpectedPaycheck(expected, all)).toBe(true);
    expect(latePaychecks(all, "2026-09-18").map((p) => p.id)).toEqual(["c"]);
    expect(paycheckStatus(expected, all, "2026-09-18")).toBe("satisfied");
    expect(paycheckStatus(other, all, "2026-09-18")).toBe("overdue");
    expect(paycheckStatus(received, all, "2026-09-18")).toBe("received");
    expect(paycheckStatus({ ...other, expected_date: "2026-09-25" }, all, "2026-09-18")).toBe("upcoming");
  });
  it("a different amount or day is a different deposit", () => {
    expect(isSatisfiedExpectedPaycheck({ ...expected, amount: 2_100 }, all)).toBe(false);
    expect(isSatisfiedExpectedPaycheck({ ...expected, expected_date: "2026-09-10" }, all)).toBe(false);
  });
  it("creating an identical paycheck finds the existing row", () => {
    expect(findDuplicatePaycheck(all, { source: " employer ", amount: 2000, expected_date: "2026-09-09T00:00:00Z" })?.id).toBe("a");
    expect(findDuplicatePaycheck(all, { source: "Employer", amount: 2000, expected_date: "2026-09-23" })).toBeNull();
  });
});

describe("F-10 net-worth change: a young history is not a monthly gain", () => {
  // 2026-12-01: the change is rebuilt from the records (shared/net-worth-history);
  // these are F-10's cases in that model.
  const today = "2026-09-18";
  const item = (over: Partial<NetWorthItem>): NetWorthItem => ({ id: Math.random().toString(36), name: "x", kind: "asset", sign: 1, grossNow: 0, shareNow: 100, ...over });

  it("long-held assets entered this month read Insufficient history, never a gain", () => {
    // The $1.6M household: every asset entered on Sep 16, no valuation
    // history, no purchase dates.
    const items = [
      item({ grossNow: 1_200_000, createdAt: "2026-09-16" }),
      item({ grossNow: 400_000, createdAt: "2026-09-16" }),
      item({ grossNow: 8_127, createdAt: "2026-09-16", kind: "account" }),
    ];
    const c = change(items, "2026-08-31", today, { label: "this month" });
    expect(c.status).toBe("insufficient-history");
    expect(c.pct).toBeNull();
    expect(c.delta).toBeNull();
    expect(c.label).toBe("Insufficient history");
    // …and nothing moved: the start carries today's figures back.
    expect(c.startNetWorth).toBe(1_608_127);
  });

  it("a $75 profile entered yesterday reads no gain", () => {
    const c = change([item({ grossNow: 75, createdAt: "2026-09-17", kind: "account" })], "2026-08-31", today);
    expect(c.status).toBe("insufficient-history");
    expect(c.delta).toBeNull();
  });

  it("valuation history on or before the day is the item's value then", () => {
    const it2 = item({
      grossNow: 1_150, createdAt: "2026-06-01",
      valuePoints: [{ date: "2026-09-01", value: 1_330 }, { date: "2026-08-10", value: 1_400 }, { date: "2026-09-10", value: 1_150 }],
    });
    expect(valueAt(it2, "2026-08-19")).toEqual({ value: 1_400, evidence: "known" });
    // Only history AFTER the day, and entered after it → the first value on record, carried back.
    expect(valueAt(item({ grossNow: 1_150, createdAt: "2026-09-05", valuePoints: [{ date: "2026-09-05", value: 1_330 }] }), "2026-08-19"))
      .toEqual({ value: 1_330, evidence: "assumed" });
    // Acquired after the day → nothing then.
    expect(valueAt(item({ grossNow: 1_150, acquiredOn: "2026-09-02" }), "2026-08-19")).toEqual({ value: 0, evidence: "not-owned" });
  });

  it("reads the purchase date from the usual field spellings", () => {
    expect(acquisitionDateOf({ purchaseDate: "2019-05-01" })).toBe("2019-05-01");
    expect(acquisitionDateOf({ vehicle: { purchase_date: "2024-02-10T00:00:00Z" } })).toBe("2024-02-10");
    expect(acquisitionDateOf({ housing: { closingDate: "2021-11-30" } })).toBe("2021-11-30");
    expect(acquisitionDateOf({ purchaseDate: "soon" })).toBeNull();
    expect(acquisitionDateOf(null)).toBeNull();
  });
});
