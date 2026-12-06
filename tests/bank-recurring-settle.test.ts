// A bank charge the person LINKED to a bill is that bill's payment — recorded
// on the bill's date at the bank's amount, never a second expense — even when
// the bank's text and the bill's name share nothing (owner, 2026-12-06).
import { describe, it, expect, vi, beforeEach } from "vitest";

const paid = vi.hoisted(() => ({ calls: [] as any[] }));
vi.mock("../server/liability-payments", async (original) => {
  const real = await original<typeof import("../server/liability-payments")>();
  return {
    ...real,
    payBillOccurrence: async (_store: any, billId: string, input: any) => {
      paid.calls.push({ billId, ...input });
      return { ok: true, recurring: true, expenseId: null, occurrenceDate: input.occurrenceDate, amount: input.amount, steps: [] };
    },
  };
});

import { settleBillFromBank } from "../server/bank-sync";
import { BANK_RECURRING_PREF_KEY, serializeRecurringLinks } from "../shared/bank-recurring";

const TODAY = "2026-12-06";
function store(links: Record<string, { billId: string; merchant: string }>, opts: { failPrefs?: boolean } = {}) {
  return {
    async getObligations() {
      return [
        { id: "gym", name: "Gym", amount: 42.99, frequency: "monthly", nextDueDate: "2026-12-01", status: "active", payments: [] },
        { id: "net", name: "Internet", amount: 60, frequency: "monthly", nextDueDate: "2026-12-03", status: "active", payments: [] },
      ];
    },
    async getPreferenceStrict(key: string) {
      if (opts.failPrefs) throw new Error("db down");
      return key === BANK_RECURRING_PREF_KEY ? serializeRecurringLinks({ links, excluded: [] }) : null;
    },
    async getExpenses() { return []; },
  };
}
const charge = { id: "claude_plaid:bank:fctxn_1", amount: 44.5, date: "2026-12-02", description: "SQ ANYTIME FIT 90211" };

beforeEach(() => { paid.calls = []; });

describe("settleBillFromBank with a linked merchant", () => {
  it("pays the linked bill's date at the bank's amount, on the day the money moved", async () => {
    const out = await settleBillFromBank(store({ "sq anytime fit|usd|out": { billId: "gym", merchant: "SQ ANYTIME FIT" } }), charge, TODAY, "UTC");
    expect(out).toEqual({ matched: true, liabilityName: "Gym" });
    expect(paid.calls).toHaveLength(1);
    expect(paid.calls[0]).toMatchObject({ billId: "gym", occurrenceDate: "2026-12-01", amount: 44.5, paymentDate: "2026-12-02", logExpense: true, verification: "confirmed", idempotencyKey: "bank:claude_plaid:bank:fctxn_1" });
  });

  it("with no link, a charge whose text names no bill stays its own expense", async () => {
    const out = await settleBillFromBank(store({}), charge, TODAY, "UTC");
    expect(out).toEqual({ matched: false });
    expect(paid.calls).toEqual([]);
  });

  it("a bill still matches by its own name without any link", async () => {
    const out = await settleBillFromBank(store({}), { ...charge, amount: 60, date: "2026-12-03", description: "Internet" }, TODAY, "UTC");
    expect(out.matched).toBe(true);
    expect(paid.calls[0].billId).toBe("net");
  });

  it("a failed read of the links links nothing (the charge is not handed to a guess)", async () => {
    const out = await settleBillFromBank(store({ "sq anytime fit|usd|out": { billId: "gym", merchant: "x" } }, { failPrefs: true }), charge, TODAY, "UTC");
    expect(out).toEqual({ matched: false });
  });
});
