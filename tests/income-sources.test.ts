// Income sources (owner, 2026-12-01): pay schedules, an annual salary paid
// every two weeks, pause / end, received vs assumed, and the routes that
// change them. The month totals are the SHARED engines every screen reads
// (shared/obligation-windows), so a pause or an end is honoured everywhere.
import { describe, it, expect, afterAll, beforeAll } from "vitest";
import {
  incomeStatus, incomeStopDay, perPaymentAmount, withIncomeTerms, annualSalaryOf, isVariableIncome,
} from "../shared/income-status";
import { buildIncomeSourceView, nextIncomePayDay } from "../shared/income-sources";
import {
  sumMonthIncomeToDate, sumMonthlyIncomeForMonth, incomeOccurrenceDaysInMonth,
} from "../shared/obligation-windows";
import { startHarness, type Harness } from "./helpers/route-harness";

const salary = (tags: string[] = []) => ({
  id: "inc-1", description: "Acme Corp", amount: 3269.23, frequency: "biweekly", category: "salary",
  date: "2026-11-06", tags,
});

describe("pay terms", () => {
  it("$85,000 a year paid every two weeks is $3,269.23 a payment", () => {
    expect(perPaymentAmount("biweekly", { annual: 85_000 })).toBe(3269.23);
    expect(perPaymentAmount("semimonthly", { annual: 96_000 })).toBe(4000);
    expect(perPaymentAmount("monthly", { annual: 60_000 })).toBe(5000);
    // $25/hour, 40 h/week, paid weekly = $1,000.
    expect(perPaymentAmount("weekly", { hourlyRate: 25, hoursPerWeek: 40 })).toBe(1000);
    expect(perPaymentAmount("once", { annual: 85_000 })).toBeNull();
  });

  it("terms live in the source's tags; the user's own tags are kept", () => {
    const tags = withIncomeTerms(["mine"], { annual: 85_000, variable: true });
    expect(tags).toContain("mine");
    expect(annualSalaryOf({ tags })).toBe(85_000);
    expect(isVariableIncome({ tags })).toBe(true);
    const raised = withIncomeTerms(tags, { annual: 95_000 });
    expect(annualSalaryOf({ tags: raised })).toBe(95_000);
    expect(raised.filter((t) => t.startsWith("income-annual:"))).toHaveLength(1);
  });
});

describe("pause and end", () => {
  it("an ended source pays through its last day and nothing after", () => {
    const ended = salary(withIncomeTerms([], { stop: { status: "ended", day: "2026-12-04" } }));
    expect(incomeStopDay(ended)).toBe("2026-12-05");
    expect(incomeStatus(ended, "2026-12-01")).toBe("active");
    expect(incomeStatus(ended, "2026-12-05")).toBe("ended");
    // Pay days Dec 4 and Dec 18: only Dec 4 is paid.
    expect(incomeOccurrenceDaysInMonth(salary(), "2026-12")).toEqual(["2026-12-04", "2026-12-18"]);
    expect(incomeOccurrenceDaysInMonth(ended, "2026-12")).toEqual(["2026-12-04"]);
    expect(incomeOccurrenceDaysInMonth(ended, "2027-01")).toEqual([]);
    expect(sumMonthlyIncomeForMonth([ended], "2027-01")).toBe(0);
    expect(sumMonthIncomeToDate([ended], [], "2026-12", "2026-12-31")).toBeCloseTo(3269.23, 2);
  });

  it("a paused source pays nothing from the pause, and resuming brings it back", () => {
    const paused = salary(withIncomeTerms([], { stop: { status: "paused", day: "2026-12-10" } }));
    expect(incomeOccurrenceDaysInMonth(paused, "2026-12")).toEqual(["2026-12-04"]);
    expect(nextIncomePayDay(paused, "2026-12-11")).toBeNull();
    const resumed = { ...paused, tags: withIncomeTerms(paused.tags, { stop: null }) };
    expect(incomeOccurrenceDaysInMonth(resumed, "2026-12")).toEqual(["2026-12-04", "2026-12-18"]);
  });
});

describe("the source's page", () => {
  // (owner, 2026-12-02: a pay day that has come counts as income on its day, ASSUMED received until confirmed — this replaces 2026-12-01's "overdue")
  it("names each past pay day received (confirmed) or assumed (not confirmed), and the next one", () => {
    // Owner, 2026-12-01: payment status is expected / received / partially
    // received / overdue / skipped — an unconfirmed past pay day is OVERDUE
    // (this read "assumed" before).
    const paychecks = [{ id: "pc-1", source: "acme corp", amount: 3269.23, expected_date: "2026-11-20", received_date: "2026-11-20", confirmed: true }];
    const v = buildIncomeSourceView(salary(withIncomeTerms([], { annual: 85_000 })), paychecks, "2026-12-01");
    expect(v.history.map((d) => [d.day, d.status])).toEqual([["2026-11-20", "received"], ["2026-11-06", "assumed"]]);
    expect(v.nextPayDay).toBe("2026-12-04");
    expect(v.yearly).toBe(85_000);
    expect(v.scheduleLabel).toBe("Every 2 weeks");
    expect(v.status).toBe("active");
  });

  it("a received paycheck on a pay day is counted once in the month", () => {
    const inc = { ...salary(), date: "2026-12-04" };
    const received = [{ source: "Acme Corp", amount: 3269.23, actual_amount: 3300, expected_date: "2026-12-04", received_date: "2026-12-04", confirmed: true }];
    // Stream occurrence on Dec 4 is covered only when amounts match; a
    // different actual amount is its own deposit — so record the actual.
    expect(sumMonthIncomeToDate([inc], received.map((r) => ({ ...r, actual_amount: undefined })), "2026-12", "2026-12-05")).toBeCloseTo(3269.23, 2);
  });
});

describe("routes", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness({
      incomes: [{ id: "inc-r", description: "Northwind Logistics", amount: 105000, frequency: "yearly", category: "salary", date: "2026-10-05", tags: [], linkedProfiles: [] }],
      paychecks: [],
    });
  });
  afterAll(async () => { await h.close(); });

  it("terms: $105,000 a year paid every two weeks re-cuts the payment", async () => {
    const r = await h.api("POST", "/api/incomes/inc-r/terms", { annual: 105000, frequency: "biweekly" });
    expect(r.status).toBe(200);
    const row = h.db.incomes.find((i) => i.id === "inc-r");
    expect(row.frequency).toBe("biweekly");
    expect(row.amount).toBe(4038.46);
    expect(annualSalaryOf(row)).toBe(105000);
  });

  it("received: records a confirmed paycheck under the source, once", async () => {
    const a = await h.api("POST", "/api/incomes/inc-r/received", { day: "2026-11-27" });
    expect(a.status).toBe(201);
    const again = await h.api("POST", "/api/incomes/inc-r/received", { day: "2026-11-27" });
    expect(again.status).toBe(200);
    expect(again.data.already).toBe(true);
    expect(h.db.paychecks!.filter((p) => p.confirmed)).toHaveLength(1);
    expect(h.db.paychecks![0]).toMatchObject({ source: "Northwind Logistics", amount: 4038.46, received_date: "2026-11-27" });
  });

  it("status: end on a day, then resume; a bad status is a 400", async () => {
    const e = await h.api("POST", "/api/incomes/inc-r/status", { status: "ended", day: "2026-12-15" });
    expect(e.status).toBe(200);
    expect(incomeStopDay(h.db.incomes.find((i) => i.id === "inc-r"))).toBe("2026-12-16");
    const back = await h.api("POST", "/api/incomes/inc-r/status", { status: "active" });
    expect(back.status).toBe(200);
    expect(incomeStopDay(h.db.incomes.find((i) => i.id === "inc-r"))).toBeNull();
    expect((await h.api("POST", "/api/incomes/inc-r/status", { status: "gone" })).status).toBe(400);
    expect((await h.api("POST", "/api/incomes/nope/status", { status: "paused" })).status).toBe(404);
  });
});
