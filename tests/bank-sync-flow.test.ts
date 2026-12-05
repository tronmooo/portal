// "Sync from bank", end to end over the real import engine (server/bank-sync.ts):
// the owner's checklist — sync twice adds nothing; pending then posted is one
// row; refunds and transfers are not spending; undo removes exactly one sync.
import { describe, it, expect, beforeEach } from "vitest";
import { MemStorage } from "../server/storage";
import { makeFakeSupabase, type FakeSupabase } from "./helpers/fake-supabase";
import {
  importBankAccounts, importBankTransactions, undoLastBankSync, getBankSyncState, BankSyncError, type BankSyncContext,
} from "../server/bank-sync";
import { BANK_SYNC_PREF_KEY, externalKey } from "../shared/bank-sync";

const USER = "user-1";
const TODAY = "2026-12-05";
const WINDOW = { window_start: "2026-09-06", window_end: TODAY };

let store: MemStorage;
let db: FakeSupabase;
let ctx: BankSyncContext;
const pause = () => new Promise((r) => setTimeout(r, 3));

const ACCOUNTS = [
  { external_id: "acc-checking", account_name: "Checking", institution_name: "Bank", type: "depository", subtype: "checking", last_four: "1234", current: 2500, available: 2400 },
  { external_id: "acc-card", account_name: "Card", institution_name: "Bank", type: "credit", subtype: "credit card", last_four: "9876", current: 300 },
];
const tx = (id: string, date: string, amount: number, primary: string | null, extra: Record<string, unknown> = {}) => ({
  external_id: id, account_external_id: "acc-checking", date, amount, merchant_name: `Merchant ${id}`,
  category_primary: primary, pending: false, ...extra,
});
const PAGE = [
  tx("coffee", "2026-12-01", 4.5, "FOOD_AND_DRINK"),
  tx("groceries", "2026-12-02", 82.17, "FOOD_AND_DRINK"),
  tx("refund", "2026-12-02", -20, "GENERAL_MERCHANDISE"),
  tx("to-savings", "2026-12-03", 500, "TRANSFER_OUT"),
  tx("card-payment", "2026-12-03", 300, "LOAN_PAYMENTS", { category_detail: "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT" }),
  tx("paycheck", "2026-12-04", -2500, "INCOME", { category_detail: "INCOME_WAGES" }),
];

async function sync(rows: unknown[], accounts: unknown[] = ACCOUNTS) {
  await pause();
  const a = await importBankAccounts(ctx, accounts);
  const t = await importBankTransactions(ctx, { sync_run_id: a.syncRunId, ...WINDOW, transactions: rows, final: true });
  return { a, t };
}
const bankRows = () => db.tables.financial_transactions || [];
const spend = async () => (await store.getExpenses()).reduce((s, e: any) => s + Number(e.amount), 0);

beforeEach(async () => {
  store = new MemStorage();
  await store.createProfile({ name: "Me", type: "self", fields: {} } as any);
  db = makeFakeSupabase();
  db.autoId.add("financial_transactions");
  ctx = { userId: USER, store: store as any, today: TODAY, month: "2026-12", db: db as any };
});

describe("one sync", () => {
  it("stores every bank row once and adds only settled spending and income to the Portol figures", async () => {
    const { a, t } = await sync(PAGE);
    expect(a.created).toBe(2);
    expect(a.rejected).toBe(0);
    expect(t).toMatchObject({ received: 6, inserted: 6, updated: 0, rejected: 0, final: true });
    expect(bankRows()).toHaveLength(6);

    // Stored the app's way round: money out negative, money in positive, in cents.
    const byKey = new Map(bankRows().map((r) => [r.stripe_transaction_id, r]));
    expect(byKey.get(externalKey("coffee"))).toMatchObject({ amount: -450, is_expense: true, is_transfer: false, status: "posted", source: "claude_plaid" });
    expect(byKey.get(externalKey("refund"))).toMatchObject({ amount: 2000, is_refund: true, is_income: false, is_expense: false });
    expect(byKey.get(externalKey("to-savings"))).toMatchObject({ is_transfer: true, is_expense: false });
    expect(byKey.get(externalKey("card-payment"))).toMatchObject({ is_transfer: true, is_expense: false });
    expect(byKey.get(externalKey("paycheck"))).toMatchObject({ amount: 250000, is_income: true });

    // The Portol ledger: two purchases and one paycheck. Not the refund, the transfer or the card payment.
    expect(t.ledger).toMatchObject({ enabled: true, expensesAdded: 2, incomesAdded: 1, failed: 0 });
    expect(t.ledger.notAdded).toMatchObject({ refunds: 1, transfers: 2 });
    expect(await spend()).toBeCloseTo(86.67, 2);
    const incomes = await store.getIncomes();
    expect(incomes).toHaveLength(1);
    expect(Number((incomes[0] as any).amount)).toBe(2500);
  });

  it("keeps what is owed on a card negative and only the last four digits", async () => {
    await sync([], [{ ...ACCOUNTS[1], last_four: "4111111111119876" }]);
    const card = db.tables.financial_accounts[0];
    expect(card.current_balance).toBe(-30000);
    expect(card.last_four).toBe("9876");
    expect(JSON.stringify(card)).not.toContain("4111111111119876");
  });

  it("names every row it refuses, and stores the rest", async () => {
    const { t } = await sync([
      tx("ok", "2026-12-01", 10, "FOOD_AND_DRINK"),
      { account_external_id: "acc-checking", date: "2026-12-01", amount: 5 },
      tx("no-amount", "2026-12-01", undefined as any, "FOOD_AND_DRINK"),
      tx("stranger", "2026-12-01", 5, "FOOD_AND_DRINK", { account_external_id: "acc-unknown" }),
      tx("too-old", "2026-01-01", 5, "FOOD_AND_DRINK"),
      tx("ok", "2026-12-01", 10, "FOOD_AND_DRINK"),
    ]);
    expect(t.inserted).toBe(1);
    expect(t.rejected).toBe(5);
    expect(t.rejectedReasons.map((r) => [r.index, r.external_id])).toEqual([[1, null], [2, "no-amount"], [3, "stranger"], [4, "too-old"], [5, "ok"]]);
    expect(t.rejectedReasons.map((r) => r.reason).join(" | ")).toMatch(/external_id.*amount.*unknown account.*outside window.*repeated/);
    expect(bankRows()).toHaveLength(1);
    expect(await store.getExpenses()).toHaveLength(1);
  });

  it("refuses more than 100 rows, a missing run id and a run that is not this account's", async () => {
    const { a } = await sync([]);
    const many = Array.from({ length: 101 }, (_, i) => tx(`t${i}`, "2026-12-01", 1, "FOOD_AND_DRINK"));
    await expect(importBankTransactions(ctx, { sync_run_id: a.syncRunId, ...WINDOW, transactions: many })).rejects.toBeInstanceOf(BankSyncError);
    await expect(importBankTransactions(ctx, { ...WINDOW, transactions: [] })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(importBankTransactions(ctx, { sync_run_id: "00000000-0000-0000-0000-000000000000", ...WINDOW, transactions: [] })).rejects.toMatchObject({ code: "unknown_run" });
    expect(bankRows()).toHaveLength(0);
  });
});

describe("syncing again", () => {
  it("the same rows twice: zero new bank rows, zero new expenses or income", async () => {
    await sync(PAGE);
    const before = { bank: bankRows().length, expenses: (await store.getExpenses()).length, incomes: (await store.getIncomes()).length, spend: await spend() };
    const { a, t } = await sync(PAGE);
    expect(a).toMatchObject({ created: 0, updated: 2 });
    expect(t).toMatchObject({ inserted: 0, updated: 6 });
    expect(t.ledger).toMatchObject({ expensesAdded: 0, incomesAdded: 0 });
    expect({ bank: bankRows().length, expenses: (await store.getExpenses()).length, incomes: (await store.getIncomes()).length, spend: await spend() }).toEqual(before);
    expect(db.tables.financial_accounts).toHaveLength(2);
    expect(db.tables.financial_connections).toHaveLength(1);
  });

  it("a charge pending in one sync and posted (under a new id) in the next is one row and one expense", async () => {
    const first = await sync([tx("pend-1", "2026-12-03", 42, "FOOD_AND_DRINK", { pending: true })]);
    expect(first.t.ledger.notAdded.pending).toBe(1);
    expect(await store.getExpenses()).toHaveLength(0); // a pending charge is not spending yet
    expect(bankRows().map((r) => r.status)).toEqual(["pending"]);

    const second = await sync([tx("post-1", "2026-12-04", 42, "FOOD_AND_DRINK")]);
    expect(second.t.finished?.stalePendingRemoved).toBe(1);
    expect(bankRows().map((r) => [r.stripe_transaction_id, r.status])).toEqual([[externalKey("post-1"), "posted"]]);
    expect(await store.getExpenses()).toHaveLength(1);
    expect(await spend()).toBe(42);
  });

  it("a pending charge that is still pending is kept; one on an account this sync did not cover is kept", async () => {
    await sync([
      tx("still", "2026-12-03", 10, "FOOD_AND_DRINK", { pending: true }),
      tx("on-card", "2026-12-03", 15, "FOOD_AND_DRINK", { pending: true, account_external_id: "acc-card" }),
    ]);
    const { t } = await sync([tx("still", "2026-12-03", 10, "FOOD_AND_DRINK", { pending: true })], [ACCOUNTS[0]]);
    expect(t.finished?.stalePendingRemoved).toBe(0);
    expect(bankRows()).toHaveLength(2);
  });

  it("an entry made by hand for the same money is not counted twice", async () => {
    await store.createExpense({ amount: 4.5, description: "Coffee", category: "food", date: "2026-12-02", linkedProfiles: [], tags: [] } as any);
    const { t } = await sync([tx("coffee", "2026-12-01", 4.5, "FOOD_AND_DRINK")]);
    expect(t.ledger).toMatchObject({ matchedManual: 1, expensesAdded: 0 });
    expect(await store.getExpenses()).toHaveLength(1);
    expect(await spend()).toBe(4.5);
    // …and it stays matched on the next sync.
    const again = await sync([tx("coffee", "2026-12-01", 4.5, "FOOD_AND_DRINK")]);
    expect(again.t.ledger.expensesAdded).toBe(0);
    expect(await store.getExpenses()).toHaveLength(1);
  });
});

describe("the option", () => {
  it("switched off: bank rows are stored and nothing in the Portol ledger changes", async () => {
    await store.setPreference(BANK_SYNC_PREF_KEY, JSON.stringify({ ledger: false }));
    const { t } = await sync(PAGE);
    expect(t.inserted).toBe(6);
    expect(t.ledger).toMatchObject({ enabled: false, expensesAdded: 0, incomesAdded: 0 });
    expect(await store.getExpenses()).toHaveLength(0);
    expect(await store.getIncomes()).toHaveLength(0);
  });
});

describe("undo", () => {
  it("removes exactly the last sync's rows and ledger entries; the earlier sync stays", async () => {
    await sync(PAGE);
    const kept = { bank: bankRows().length, expenses: (await store.getExpenses()).length, spend: await spend() };
    await sync([...PAGE, tx("dinner", "2026-12-05", 60, "FOOD_AND_DRINK"), tx("bonus", "2026-12-05", -100, "INCOME")]);
    expect(bankRows()).toHaveLength(8);
    expect(await store.getIncomes()).toHaveLength(2);

    const undone = await undoLastBankSync(ctx);
    expect(undone).toMatchObject({ undone: true, bankRowsRemoved: 2, ledgerRowsRemoved: 2 });
    expect({ bank: bankRows().length, expenses: (await store.getExpenses()).length, spend: await spend() }).toEqual(kept);
    expect(await store.getIncomes()).toHaveLength(1);
    expect(bankRows().some((r) => r.stripe_transaction_id === externalKey("dinner"))).toBe(false);

    // The undone run is closed: a late page for it is refused, not stored.
    await expect(importBankTransactions(ctx, { sync_run_id: undone.runId, ...WINDOW, transactions: [tx("late", "2026-12-05", 1, "FOOD_AND_DRINK")] }))
      .rejects.toMatchObject({ code: "run_closed" });
  });

  it("with nothing synced there is nothing to undo", async () => {
    expect(await undoLastBankSync(ctx)).toEqual({ undone: false, runId: null, bankRowsRemoved: 0, ledgerRowsRemoved: 0 });
  });
});

describe("what the card and Claude are told", () => {
  it("before any sync: not connected, a 90-day first window", async () => {
    const s = await getBankSyncState(ctx);
    expect(s).toMatchObject({ connected: false, lastSyncedAt: null, transactionCount: 0, windowStart: "2026-09-06", settings: { ledger: true } });
  });

  it("after a sync: the range, the count, the accounts (last four only) and a 10-day overlap", async () => {
    await sync(PAGE);
    const s = await getBankSyncState(ctx);
    expect(s.connected).toBe(true);
    expect(s.transactionCount).toBe(6);
    expect([s.importedFrom, s.importedTo]).toEqual(["2026-12-01", "2026-12-04"]);
    expect(s.accounts.map((a) => [a.externalId, a.lastFour])).toEqual(expect.arrayContaining([["acc-checking", "1234"], ["acc-card", "9876"]]));
    expect(s.lastRun).toMatchObject({ status: "success", inserted: 6, undone: false });
    const day = new Date().toISOString().slice(0, 10);
    const t = new Date(`${day}T00:00:00Z`); t.setUTCDate(t.getUTCDate() - 10);
    const expected = t.toISOString().slice(0, 10);
    expect(s.windowStart).toBe(expected > TODAY ? TODAY : expected);
  });
});

// An outside app runs these tools inside its connection's permissions (M4): the
// storage guard places every write the sync makes. A connection that may write
// Finance — and nothing else — must be able to sync.
import { storage, requestStorageContext } from "../server/storage";
import { runWithMcpAccess } from "../server/mcp-access";
import { sanitizeGrant, grantAllowsTool, categoriesForCall } from "../shared/mcp-permissions";

describe("over a connection limited to Finance", () => {
  const financeOnly = sanitizeGrant({ categories: { finance: "write" }, profiles: "all" });

  it("the three tools are Finance tools: read for the state, write for the imports", () => {
    const readOnly = sanitizeGrant({ categories: { finance: "read" }, profiles: "all" });
    const none = sanitizeGrant({ categories: { tasks: "full" }, profiles: "all" });
    const allows = (g: any, tool: string, action: "read" | "write") => grantAllowsTool(g, tool, categoriesForCall(tool, {}), action).ok;
    for (const tool of ["finance_sync_state", "import_accounts", "import_transactions"]) {
      expect(categoriesForCall(tool, {}), tool).toEqual(["finance"]);
    }
    expect(allows(readOnly, "finance_sync_state", "read")).toBe(true);
    expect(allows(readOnly, "import_accounts", "write")).toBe(false);
    expect(allows(readOnly, "import_transactions", "write")).toBe(false);
    expect(allows(financeOnly, "import_accounts", "write")).toBe(true);
    expect(allows(financeOnly, "import_transactions", "write")).toBe(true);
    expect(allows(none, "finance_sync_state", "read")).toBe(false);
    expect(allows(none, "import_transactions", "write")).toBe(false);
  });

  it("a whole sync runs, and its expenses and income are written", async () => {
    const scoped: BankSyncContext = { ...ctx, store: storage as any };
    const t = await requestStorageContext.run(store as any, () =>
      runWithMcpAccess({ connectionId: "c1", readOnly: false, profileIds: null, grant: financeOnly }, async () => {
        const a = await importBankAccounts(scoped, ACCOUNTS);
        return importBankTransactions(scoped, { sync_run_id: a.syncRunId, ...WINDOW, transactions: PAGE, final: true });
      }));
    expect(t.ledger).toMatchObject({ expensesAdded: 2, incomesAdded: 1, failed: 0 });
    expect(await store.getExpenses()).toHaveLength(2);
  });
});

describe("a charge for a bill Portol already counts as paid", () => {
  it("is handed to the bill and never becomes a second expense; the next sync leaves it alone", async () => {
    const asked: string[] = [];
    ctx.hooks = { reconcile: async (txn) => { asked.push(txn.description); return /netflix/i.test(txn.description) ? { matched: true, liabilityName: "Netflix" } : { matched: false }; } };
    const { t } = await sync([tx("nfx", "2026-12-01", 15.49, "ENTERTAINMENT", { merchant_name: "Netflix" }), tx("cafe", "2026-12-01", 4, "FOOD_AND_DRINK")]);
    expect(asked).toEqual(expect.arrayContaining(["Netflix", "Merchant cafe"]));
    expect(t.ledger).toMatchObject({ confirmedExisting: 1, expensesAdded: 1 });
    expect(await spend()).toBe(4);
  });
});
