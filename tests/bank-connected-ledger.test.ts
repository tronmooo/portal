// A bank connected directly (owner, 2026-12-06: "connect my bank account and
// have it updated automatically. Every time I open my app"): the rows the
// connection stored reach the Portol ledger by the bank-sync rules (BS6), once.
import { describe, it, expect, beforeEach } from "vitest";
import { MemStorage } from "../server/storage";
import { makeFakeSupabase, type FakeSupabase } from "./helpers/fake-supabase";
import { postConnectedRowsToLedger, type BankSyncContext } from "../server/bank-sync";
import { BANK_SYNC_PREF_KEY, CONNECTED_BANK_SOURCE } from "../shared/bank-sync";

const USER = "user-1";
const TODAY = "2026-12-06";
let store: MemStorage;
let db: FakeSupabase;
let ctx: BankSyncContext;

const bankRow = (id: string, date: string, amount: number, description: string, extra: Record<string, unknown> = {}) => ({
  id: `row-${id}`, user_id: USER, financial_account_id: "acct-1", stripe_transaction_id: `fctxn_${id}`,
  transaction_date: date, description, merchant_name: description, amount, currency: "usd", status: "posted",
  category: null, is_transfer: false, is_refund: false, is_duplicate: false, excluded_from_totals: false,
  source: CONNECTED_BANK_SOURCE, ...extra,
});
const spend = async () => (await store.getExpenses()).reduce((s, e: any) => s + Number(e.amount), 0);

beforeEach(async () => {
  store = new MemStorage();
  await store.createProfile({ name: "Me", type: "self", fields: {} } as any);
  db = makeFakeSupabase();
  db.tables.financial_accounts = [{ id: "acct-1", user_id: USER, status: "active", is_hidden: false }];
  db.tables.financial_transaction_overrides = [];
  db.tables.financial_transfer_links = [];
  db.tables.financial_transactions = [
    bankRow("coffee", "2026-12-01", -450, "Coffee Shop"),
    bankRow("groceries", "2026-12-02", -8217, "Grocer"),
    bankRow("pay", "2026-12-03", 250000, "ACME CORP PAYROLL"),
    bankRow("mystery", "2026-12-03", 90000, "MOBILE DEPOSIT"),
    bankRow("xfer", "2026-12-04", -50000, "Online transfer to savings", { is_transfer: true }),
    bankRow("refund", "2026-12-04", 2000, "Refund Grocer", { is_refund: true }),
    bankRow("hold", "2026-12-05", -1200, "Gas hold", { status: "pending" }),
    bankRow("old", "2026-01-05", -9900, "Long ago"),
    // Another person's row and a bank-sync (Claude) row are never this step's.
    { ...bankRow("theirs", "2026-12-02", -7000, "Not mine"), user_id: "someone-else" },
    { ...bankRow("claude", "2026-12-02", -6000, "Synced by Claude"), source: "claude_plaid" },
  ];
  ctx = { userId: USER, store: store as any, today: TODAY, month: "2026-12", db: db as any };
});

describe("the connected bank's rows in the Portol figures", () => {
  it("adds settled spending and recognised pay, and nothing else", async () => {
    const out = await postConnectedRowsToLedger(ctx);
    expect(out).toMatchObject({ enabled: true, expensesAdded: 2, incomesAdded: 1, failed: 0 });
    expect(out.notAdded).toMatchObject({ transfers: 1, refunds: 1, pending: 1, unclassified: 1 });
    expect(await spend()).toBeCloseTo(86.67, 2);
    const incomes = await store.getIncomes();
    expect(incomes.map((i: any) => Number(i.amount))).toEqual([2500]);
    const dates = (await store.getExpenses()).map((e: any) => String(e.date).slice(0, 10)).sort();
    expect(dates).toEqual(["2026-12-01", "2026-12-02"]);
  });

  it("opening the app again adds nothing (each row is known by its id)", async () => {
    await postConnectedRowsToLedger(ctx);
    const before = { e: (await store.getExpenses()).length, i: (await store.getIncomes()).length };
    const again = await postConnectedRowsToLedger(ctx);
    expect(again).toMatchObject({ expensesAdded: 0, incomesAdded: 0 });
    expect(again.notAdded.alreadyAdded).toBe(3);
    expect({ e: (await store.getExpenses()).length, i: (await store.getIncomes()).length }).toEqual(before);
  });

  it("a pending charge is added once it has posted, not before", async () => {
    await postConnectedRowsToLedger(ctx);
    const hold = db.tables.financial_transactions.find((r: any) => r.id === "row-hold");
    hold.status = "posted";
    const out = await postConnectedRowsToLedger(ctx);
    expect(out.expensesAdded).toBe(1);
    expect(await spend()).toBeCloseTo(98.67, 2);
  });

  it("an expense the person already entered by hand is not counted twice", async () => {
    await store.createExpense({ amount: 4.5, description: "coffee", category: "food", date: "2026-12-01", linkedProfiles: [], tags: [] } as any);
    const out = await postConnectedRowsToLedger(ctx);
    expect(out.matchedManual).toBe(1);
    expect(out.expensesAdded).toBe(1);
    expect(await spend()).toBeCloseTo(86.67, 2);
  });

  it("the person's corrections decide: excluded stays out, a deposit marked income counts", async () => {
    db.tables.financial_transaction_overrides = [
      { user_id: USER, financial_transaction_id: "row-groceries", excluded_from_totals: true, category: null, is_income: null, is_expense: null, is_transfer: null, is_refund: null },
      { user_id: USER, financial_transaction_id: "row-mystery", excluded_from_totals: null, category: null, is_income: true, is_expense: null, is_transfer: null, is_refund: null },
    ];
    const out = await postConnectedRowsToLedger(ctx);
    expect(out).toMatchObject({ expensesAdded: 1, incomesAdded: 2 });
    expect(out.notAdded.excluded).toBe(1);
    expect(await spend()).toBeCloseTo(4.5, 2);
  });

  it("a row on a hidden or disconnected account, and a detected transfer leg, stay out", async () => {
    db.tables.financial_accounts = [{ id: "acct-1", user_id: USER, status: "active", is_hidden: true }];
    expect(await postConnectedRowsToLedger(ctx)).toMatchObject({ expensesAdded: 0, incomesAdded: 0 });
    db.tables.financial_accounts = [{ id: "acct-1", user_id: USER, status: "active", is_hidden: false }];
    db.tables.financial_transfer_links = [{ user_id: USER, outflow_transaction_id: "row-groceries", inflow_transaction_id: "row-x", state: "detected" }];
    const out = await postConnectedRowsToLedger(ctx);
    expect(out.expensesAdded).toBe(1);
    expect(out.notAdded.transfers).toBe(2);
  });

  it("with the switch off, bank rows stay in the bank list only", async () => {
    await store.setPreference(BANK_SYNC_PREF_KEY, JSON.stringify({ ledger: false }));
    const out = await postConnectedRowsToLedger(ctx);
    expect(out.enabled).toBe(false);
    expect(await store.getExpenses()).toHaveLength(0);
    expect(await store.getIncomes()).toHaveLength(0);
  });

  it("a failed read is an error, never 'nothing to add'", async () => {
    const broken: any = { from: () => { const q: any = { select: () => q, eq: () => q, gte: () => q, lte: () => q, then: (ok: any) => ok({ data: null, error: { message: "down" } }) }; return q; } };
    await expect(postConnectedRowsToLedger({ ...ctx, db: broken })).rejects.toThrow(/could not read the bank's transactions/i);
    expect(await store.getExpenses()).toHaveLength(0);
  });
});
