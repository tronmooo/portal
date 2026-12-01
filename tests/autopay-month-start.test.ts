import { describe, it, expect } from "vitest";
import { autopayDueOccurrence } from "../shared/autopay";

// The due-scan test in cron-routes.test.ts reads the real date. On December 1
// it failed: the cycle a month back (November 1) is exactly 30 days old, inside
// the overdue grace, and with no origin and no stamp it is still owed. These
// pin both readings to fixed days so the rule is checked on every day of the
// year, not only on the ones the suite happens to run on.
const bill = (fields: Record<string, any>) => ({
  type_key: "phone_plan",
  fields: { amount: 85, frequency: "monthly", autopay: true, autoPay: true, autoRecordSince: "2020-01-01", ...fields },
});

describe("Auto Pay on the first of a month", () => {
  it("a bill whose first payment is today records today", () => {
    for (const day of ["2026-12-01", "2027-03-01", "2027-03-03", "2026-11-15"]) {
      expect(autopayDueOccurrence(bill({ dueDate: day, firstPaymentDate: day }), day)?.occurrenceKey).toBe(day);
    }
  });

  it("an earlier cycle Auto Pay owed and did not record, still in the grace, is recorded first", () => {
    expect(autopayDueOccurrence(bill({ dueDate: "2026-12-01" }), "2026-12-01")?.occurrenceKey).toBe("2026-11-01");
  });

  it("that cycle is not owed once it is settled", () => {
    const f = { dueDate: "2026-12-01", occurrences: { "2026-11-01": { status: "paid" } } };
    expect(autopayDueOccurrence(bill(f), "2026-12-01")?.occurrenceKey).toBe("2026-12-01");
  });
});
