// A recurring bill owes no cycle from before the record existed (2026-12-01).
// currentBillDueDate walks back from a stored date to the earliest unpaid
// cycle inside the grace window (the F-16 repair for rows rolled forward over
// an unpaid cycle). A row with no series origin — written before the create
// path stamped one — was walked to a cycle before it was created: a bill added
// on Nov 25, first due Dec 10, read "owed Nov 10", and Auto Pay on the 1st of
// a month could record the previous month.
import { describe, it, expect } from "vitest";
import { currentBillDueDate } from "../shared/liability-recurrence";
import { autopayDueOccurrence } from "../shared/autopay";
import { getRecordTemporalStatus } from "../shared/temporal-status";

describe("a bill owes no cycle from before it existed", () => {
  const fields = { frequency: "monthly", dueDate: "2026-12-10", amount: 20 };

  it("the walk stops at the creation day", () => {
    expect(currentBillDueDate(fields, "2026-11-25", "2026-11-25T18:00:00.000Z")).toBe("2026-12-10");
  });

  it("an older row with no creation date keeps the F-16 repair", () => {
    expect(currentBillDueDate(fields, "2026-11-25")).toBe("2026-11-10");
  });

  it("a cycle after the creation day is still owed", () => {
    // Created Oct 20; stored date rolled to Dec 10 over an unpaid Nov 10.
    expect(currentBillDueDate(fields, "2026-11-25", "2026-10-20T12:00:00.000Z")).toBe("2026-11-10");
  });

  it("Auto Pay on the 1st records today's occurrence, not last month's", () => {
    const bill = {
      type_key: "phone_plan",
      createdAt: "2026-12-01T08:00:00.000Z",
      fields: { amount: 85, frequency: "monthly", dueDate: "2026-12-01", autopay: true, autoRecordSince: "2020-01-01" },
    };
    expect(autopayDueOccurrence(bill, "2026-12-01")).toMatchObject({ occurrenceKey: "2026-12-01" });
  });

  it("the record's status reads the bill as upcoming, not overdue", () => {
    const row = { type_key: "internet", createdAt: "2026-11-25T18:00:00.000Z", fields };
    const st = getRecordTemporalStatus({ kind: "liability", row, fields }, "2026-11-25");
    expect(st.status).not.toBe("overdue");
    expect(st.nextOccurrence).toBe("2026-12-10");
  });
});
