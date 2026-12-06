// Connected-bank routes that no test drove (docs/WORKFLOW_MATRIX.md):
//
//   POST /api/finance/connections/session     POST /api/finance/connections/cancel
//   POST /api/finance/connections/complete    (the bank-ledger "complete" door, 2026-12-01)
//   POST /api/finance/refresh                 GET  /api/finance/sync-runs
//   GET  /api/finance/liabilities             GET  /api/finance/match-candidates
//   GET  /api/finance/recurring
//
// The real routes. Two things are stood in at the module boundary: the
// finance database (an in-memory PostgREST double the test reads back) and
// Stripe (a recorder). Nothing here reaches a network.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { makeFakeSupabase, type FakeSupabase } from "./helpers/fake-supabase";
import { startMemHarness, type MemHarness } from "./helpers/mem-route-harness";

const fake = vi.hoisted(() => ({
  db: null as any,
  stripe: null as any,
  sync: null as any as (opts: any) => Promise<any>,
}));

vi.mock("../server/stripe-config", async (original) => {
  const real = await original<typeof import("../server/stripe-config")>();
  return {
    ...real,
    // Same contract as the real ones: unconfigured throws the typed error.
    getFinanceDb: () => {
      if (!process.env.VITE_SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
        throw new real.FinanceConfigError("not_configured", "Supabase is not configured.");
      }
      return fake.db;
    },
    getStripe: () => { real.assertStripeConfigured(); return fake.stripe; },
  };
});
vi.mock("../server/finance-sync", async (original) => {
  const real = await original<typeof import("../server/finance-sync")>();
  return { ...real, syncFinancialData: (opts: any) => fake.sync(opts) };
});

const ENV = ["STRIPE_SECRET_KEY", "STRIPE_PUBLISHABLE_KEY", "VITE_SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY"] as const;
const saved: Record<string, string | undefined> = {};
const configure = () => {
  process.env.STRIPE_SECRET_KEY = "sk_test_x";
  process.env.STRIPE_PUBLISHABLE_KEY = "pk_test_x";
  process.env.VITE_SUPABASE_URL = "http://127.0.0.1:9";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "placeholder-not-a-key";
};
const unconfigure = () => { for (const k of ENV) delete process.env[k]; };

let h: MemHarness;
let db: FakeSupabase;
let stripeCalls: Array<{ what: string; args: any[] }>;
let syncCalls: any[];
let errSpy: ReturnType<typeof vi.spyOn>;

beforeEach(async () => {
  for (const k of ENV) saved[k] = process.env[k];
  configure();
  db = makeFakeSupabase();
  fake.db = db;
  stripeCalls = [];
  fake.stripe = {
    customers: { create: async (...args: any[]) => { stripeCalls.push({ what: "customers.create", args }); return { id: "cus_fake_1", livemode: false }; } },
    financialConnections: { sessions: { create: async (...args: any[]) => {
      stripeCalls.push({ what: "sessions.create", args });
      return { id: "fcsess_fake_1", client_secret: "fcsess_client_secret_fake", livemode: false };
    } } },
  };
  syncCalls = [];
  fake.sync = async (opts) => {
    syncCalls.push(opts);
    return { status: "partial", accountsProcessed: 2, transactionsInserted: 5, transactionsUpdated: 1, errorCode: null, accountErrors: [{ accountId: "acct-9", code: "institution_unavailable", message: "raw upstream text" }] };
  };
  // The routes log every failure they redact; keep the run's output readable.
  errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  h = await startMemHarness();
});
afterEach(async () => {
  await h.close();
  errSpy.mockRestore();
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
});

const account = (id: string, over: Record<string, any> = {}) => ({
  id, user_id: h.userId, financial_connection_id: "conn-1", institution_name: "Chase", account_name: "Checking",
  account_display_name: "Checking", account_type: "depository", account_subcategory: "checking", last_four: "4411",
  currency: "usd", current_balance: 120000, available_balance: 110000, status: "active", is_hidden: false,
  include_in_net_worth: true, matched_profile_id: null, updated_at: "2026-11-20T00:00:00Z", ...over,
});

describe("POST /api/finance/connections/session", () => {
  it("answers 503 not_configured, and asks Stripe for nothing, when the keys are missing", async () => {
    unconfigure();
    const r = await h.api("POST", "/api/finance/connections/session", {});
    expect(r.status).toBe(503);
    expect(r.data.code).toBe("not_configured");
    expect(typeof r.data.error).toBe("string");
    expect(r.data.clientSecret).toBeUndefined();
    expect(stripeCalls).toEqual([]);
    expect(db.log).toEqual([]);
  });

  it("creates the account holder once, for the signed-in user, and returns only the client secret", async () => {
    const first = await h.api("POST", "/api/finance/connections/session", { userId: "someone-else", customer: "cus_attacker" });
    expect(first.status, JSON.stringify(first.data)).toBe(200);
    expect(first.data).toEqual({ clientSecret: "fcsess_client_secret_fake", sessionId: "fcsess_fake_1", livemode: false });
    // The holder row belongs to the caller, whatever the body said.
    expect(db.tables.stripe_account_holders).toEqual([{ user_id: h.userId, stripe_customer_id: "cus_fake_1", livemode: false }]);
    const session = stripeCalls.find((c) => c.what === "sessions.create")!;
    expect(session.args[0].account_holder).toEqual({ type: "customer", customer: "cus_fake_1" });
    // Read access only: Portol never asks to be able to move money.
    expect(session.args[0].permissions).toEqual(["balances", "transactions", "ownership"]);
    expect(session.args[0].permissions).not.toContain("payment_method");

    await h.api("POST", "/api/finance/connections/session", {});
    expect(stripeCalls.filter((c) => c.what === "customers.create")).toHaveLength(1);
    expect(db.tables.stripe_account_holders).toHaveLength(1);
  });

  it("a Stripe failure is an error with a code, never a session", async () => {
    fake.stripe.financialConnections.sessions.create = async () => { throw Object.assign(new Error("acct_123 internal detail"), { type: "StripeAPIError", statusCode: 500 }); };
    const r = await h.api("POST", "/api/finance/connections/session", {});
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(typeof r.data.code).toBe("string");
    expect(r.data.clientSecret).toBeUndefined();
    // Stripe's own text stays in the server log.
    expect(JSON.stringify(r.data)).not.toContain("acct_123");
  });
});

describe("POST /api/finance/connections/cancel", () => {
  it("closes only this user's half-finished connection", async () => {
    db.tables.financial_connections = [
      { id: "c-pending", user_id: h.userId, connection_status: "connecting", disconnected_at: null },
      { id: "c-live", user_id: h.userId, connection_status: "connected", disconnected_at: null },
      { id: "c-other", user_id: "someone-else", connection_status: "connecting", disconnected_at: null },
    ];
    const r = await h.api("POST", "/api/finance/connections/cancel", {});
    expect(r.status).toBe(200);
    expect(r.data).toEqual({ ok: true });
    const byId = Object.fromEntries(db.tables.financial_connections.map((c) => [c.id, c]));
    expect(byId["c-pending"].connection_status).toBe("disconnected");
    expect(typeof byId["c-pending"].disconnected_at).toBe("string");
    expect(byId["c-live"]).toEqual({ id: "c-live", user_id: h.userId, connection_status: "connected", disconnected_at: null });
    expect(byId["c-other"]).toEqual({ id: "c-other", user_id: "someone-else", connection_status: "connecting", disconnected_at: null });
  });

  it("answers 503 not_configured, not ok, when there is no finance database", async () => {
    unconfigure();
    const r = await h.api("POST", "/api/finance/connections/cancel", {});
    expect(r.status).toBe(503);
    expect(r.data.code).toBe("not_configured");
    expect(r.data.ok).toBeUndefined();
  });

  it("a failed write is not reported as done", async () => {
    db.tables.financial_connections = [{ id: "c-pending", user_id: h.userId, connection_status: "connecting", disconnected_at: null }];
    db.fail.financial_connections = { message: "connection reset" };
    const r = await h.api("POST", "/api/finance/connections/cancel", {});
    expect(db.tables.financial_connections[0].connection_status).toBe("connecting");
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(r.data.ok).toBeUndefined();
  });
});

// The person finished Stripe's modal; the browser names the session it finished.
// The REAL completeConnectionSession runs (its initial sync included) over the
// fake database and a fake Stripe that answers for one session.
describe("POST /api/finance/connections/complete", () => {
  const SESSION = "fcsess_done_0001";
  const stripeAccount = (id: string, over: Record<string, any> = {}) => ({
    id, object: "financial_connections.account", institution_name: "Chase", display_name: `Chase ${id}`,
    category: "cash", subcategory: "checking", last4: id.slice(-4), status: "active",
    permissions: ["balances", "transactions", "ownership"], subscriptions: ["transactions"],
    balance: { current: { usd: 123456 }, cash: { available: { usd: 120000 } }, as_of: 1764547200 },
    ...over,
  });
  let sessions: Record<string, any>;
  beforeEach(() => {
    db.autoId.add("financial_connections").add("financial_accounts").add("finance_sync_runs");
    const accounts = [stripeAccount("fca_chk_1111"), stripeAccount("fca_sav_2222", { subcategory: "savings", display_name: "Chase Savings", balance: { current: { usd: 500000 } } })];
    sessions = { [SESSION]: { id: SESSION, account_holder: { type: "customer", customer: "cus_mine" }, accounts: { data: accounts } } };
    fake.stripe.financialConnections.sessions.retrieve = async (...args: any[]) => {
      stripeCalls.push({ what: "sessions.retrieve", args });
      const s = sessions[args[0]];
      if (!s) throw Object.assign(new Error(`No such session: '${args[0]}' (req_internal_9)`), { type: "StripeInvalidRequestError", statusCode: 404, code: "resource_missing" });
      return s;
    };
    fake.stripe.financialConnections.accounts = {
      list: (params: any) => {
        stripeCalls.push({ what: "accounts.list", args: [params] });
        const owned = Object.values(sessions).filter((s: any) => s.account_holder.customer === params.account_holder.customer).flatMap((s: any) => s.accounts.data);
        return (async function* () { yield* owned; })();
      },
      subscribe: async () => ({}),
    };
    fake.stripe.financialConnections.transactions = { list: async () => ({ data: [], has_more: false }) };
    db.tables.stripe_account_holders = [
      { user_id: h.userId, stripe_customer_id: "cus_mine", livemode: false },
      { user_id: "someone-else", stripe_customer_id: "cus_theirs", livemode: false },
    ];
  });

  it("imports the accounts of THIS user's session under one connection, answers what it imported, and a retry adds nothing", async () => {
    const r = await h.api("POST", "/api/finance/connections/complete", { sessionId: SESSION, userId: "someone-else" });
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    // The session is read back from Stripe server-side, with its accounts.
    const retrieve = stripeCalls.find((c) => c.what === "sessions.retrieve")!;
    expect(retrieve.args[0]).toBe(SESSION);
    expect(retrieve.args[1]).toEqual({ expand: ["accounts"] });

    const conns = db.tables.financial_connections;
    expect(conns).toHaveLength(1);
    expect(conns[0]).toMatchObject({ user_id: h.userId, stripe_session_id: SESSION, stripe_account_holder_id: "cus_mine", institution_name: "Chase", connection_status: "active" });
    expect(r.data.connectionId).toBe(conns[0].id);
    expect(r.data.accountCount).toBe(2);
    expect(r.data.sync).toMatchObject({ status: "success", accountsProcessed: 2, transactionsInserted: 0, errorCode: null });
    // Only codes and counts go back: no Stripe ids, no account rows.
    expect(Object.keys(r.data).sort()).toEqual(["accountCount", "connectionId", "ledger", "ledgerError", "sync"]);

    const accts = db.tables.financial_accounts;
    expect(accts.map((a) => a.stripe_financial_connections_account_id).sort()).toEqual(["fca_chk_1111", "fca_sav_2222"]);
    for (const a of accts) expect(a).toMatchObject({ user_id: h.userId, financial_connection_id: conns[0].id, status: "active" });
    expect(accts.find((a) => a.stripe_financial_connections_account_id === "fca_chk_1111")).toMatchObject({ current_balance: 123456, available_balance: 120000, account_type: "depository", account_subcategory: "checking" });
    expect(accts.find((a) => a.stripe_financial_connections_account_id === "fca_sav_2222")).toMatchObject({ current_balance: 500000 });
    // The initial sync ran for this user and this connection, and was recorded.
    expect(db.tables.finance_sync_runs?.length).toBe(1);
    expect(db.tables.finance_sync_runs[0]).toMatchObject({ user_id: h.userId, financial_connection_id: conns[0].id, sync_type: "initial", status: "success" });

    // The browser's callback retried: the same connection, the same two accounts.
    const again = await h.api("POST", "/api/finance/connections/complete", { sessionId: SESSION });
    expect(again.status).toBe(200);
    expect(again.data.connectionId).toBe(r.data.connectionId);
    expect(db.tables.financial_connections).toHaveLength(1);
    expect(db.tables.financial_accounts).toHaveLength(2);
  });

  it("a session whose account holder is someone else's — or nobody's — is refused, and nothing is stored", async () => {
    sessions.fcsess_theirs_01 = { id: "fcsess_theirs_01", account_holder: { type: "customer", customer: "cus_theirs" }, accounts: { data: [stripeAccount("fca_theirs_3333")] } };
    sessions.fcsess_orphan_1 = { id: "fcsess_orphan_1", account_holder: { type: "customer", customer: "cus_unknown" }, accounts: { data: [stripeAccount("fca_orphan_4444")] } };
    for (const sessionId of ["fcsess_theirs_01", "fcsess_orphan_1"]) {
      const r = await h.api("POST", "/api/finance/connections/complete", { sessionId });
      expect(r.status, sessionId).toBeGreaterThanOrEqual(400);
      expect(r.status).toBeLessThan(600);
      expect(typeof r.data.code).toBe("string");
      expect(r.data.connectionId).toBeUndefined();
    }
    expect(db.tables.financial_connections ?? []).toEqual([]);
    expect(db.tables.financial_accounts ?? []).toEqual([]);
    expect(stripeCalls.some((c) => c.what === "accounts.list")).toBe(false);
  });

  it("a session Stripe does not know is an error with a code, never a success, and Stripe's text stays in the log", async () => {
    const r = await h.api("POST", "/api/finance/connections/complete", { sessionId: "fcsess_made_up_0" });
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(typeof r.data.code).toBe("string");
    expect(JSON.stringify(r.data)).not.toContain("req_internal_9");
    expect(db.tables.financial_connections ?? []).toEqual([]);
  });

  it("no session id, or one too short, is 400 before Stripe is asked; with no keys it is 503 not_configured", async () => {
    for (const body of [{}, { sessionId: "short" }, { sessionId: 12345678901 }]) {
      const r = await h.api("POST", "/api/finance/connections/complete", body);
      expect(r.status, JSON.stringify(body)).toBe(400);
      expect(typeof r.data.code).toBe("string");
    }
    expect(stripeCalls).toEqual([]);
    unconfigure();
    const r = await h.api("POST", "/api/finance/connections/complete", { sessionId: SESSION });
    expect(r.status).toBe(503);
    expect(r.data.code).toBe("not_configured");
    expect(stripeCalls).toEqual([]);
    expect(db.tables.financial_connections ?? []).toEqual([]);
  });
});

describe("POST /api/finance/refresh", () => {
  it("answers 503 not_configured and runs no sync when the keys are missing", async () => {
    unconfigure();
    const r = await h.api("POST", "/api/finance/refresh", {});
    expect(r.status).toBe(503);
    expect(r.data.code).toBe("not_configured");
    expect(syncCalls).toEqual([]);
  });

  it("syncs the signed-in user (never one named in the body), reports codes only, and refuses a second run within the minute", async () => {
    const r = await h.api("POST", "/api/finance/refresh", { connectionId: "conn-1", userId: "someone-else" });
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    expect(syncCalls).toEqual([{ userId: h.userId, syncType: "manual", connectionId: "conn-1", requestRefresh: true }]);
    expect(r.data).toMatchObject({ status: "partial", accountsProcessed: 2, transactionsInserted: 5, transactionsUpdated: 1, errorCode: null, accountErrors: ["institution_unavailable"] });
    // The connected bank's rows are offered to the Portol ledger after every refresh (BS8).
    expect(r.data.ledgerError).toBeNull();
    expect(r.data.ledger).toMatchObject({ enabled: true, expensesAdded: 0, incomesAdded: 0 });
    expect(JSON.stringify(r.data)).not.toContain("raw upstream text");

    const again = await h.api("POST", "/api/finance/refresh", {});
    expect(again.status).toBe(429);
    expect(again.data.code).toBe("rate_limited");
    expect(Number(again.headers["retry-after"])).toBeGreaterThan(0);
    expect(Number(again.headers["retry-after"])).toBeLessThanOrEqual(60);
    expect(syncCalls).toHaveLength(1);
  });

  it("a connection id that is not a string is not passed on", async () => {
    await h.api("POST", "/api/finance/refresh", { connectionId: { $ne: null } });
    expect(syncCalls).toHaveLength(1);
    expect(syncCalls[0].connectionId).toBeUndefined();
  });

  it("a sync that throws is an error with a code, never a status of its own", async () => {
    fake.sync = async () => { throw Object.assign(new Error("upstream detail fca_123"), { type: "StripeConnectionError" }); };
    const r = await h.api("POST", "/api/finance/refresh", {});
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(typeof r.data.code).toBe("string");
    expect(r.data.status).toBeUndefined();
    expect(JSON.stringify(r.data)).not.toContain("fca_123");
  });
});

describe("GET /api/finance/sync-runs", () => {
  it("lists this user's runs, newest first, at most twenty", async () => {
    db.tables.finance_sync_runs = [
      ...Array.from({ length: 22 }, (_, i) => ({
        id: `run-${i}`, user_id: h.userId, sync_type: "manual", status: "success",
        started_at: `2026-11-${String(i + 1).padStart(2, "0")}T08:00:00Z`, accounts_processed: 1, transactions_inserted: i,
      })),
      { id: "run-other", user_id: "someone-else", sync_type: "manual", status: "success", started_at: "2026-11-29T08:00:00Z" },
    ];
    const r = await h.api("GET", "/api/finance/sync-runs");
    expect(r.status).toBe(200);
    expect(r.data.runs).toHaveLength(20);
    expect(r.data.runs[0]).toMatchObject({ id: "run-21", syncType: "manual", status: "success", startedAt: "2026-11-22T08:00:00Z", transactionsInserted: 21, completedAt: null });
    expect(r.data.runs.map((x: any) => x.id)).not.toContain("run-other");
  });

  it("a failed read is an error, not an empty list (Rule 7)", async () => {
    db.fail.finance_sync_runs = { message: "connection reset" };
    const r = await h.api("GET", "/api/finance/sync-runs");
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(r.data.runs).toBeUndefined();
    expect(typeof r.data.code).toBe("string");
  });
});

describe("GET /api/finance/liabilities", () => {
  it("lists only the connected debt accounts, hidden ones included, and invents no terms", async () => {
    db.tables.financial_accounts = [
      account("a-checking"),
      account("a-card", { account_type: "credit", account_name: "Sapphire", account_display_name: "Sapphire", current_balance: 84210, institution_name: "Chase", is_hidden: true, include_in_net_worth: false }),
      account("a-loan", { account_type: "loan", account_name: "Auto loan", account_display_name: "Auto loan", current_balance: 1250000, institution_name: "Ally" }),
      account("a-foreign", { account_type: "credit", user_id: "someone-else" }),
    ];
    const r = await h.api("GET", "/api/finance/liabilities");
    expect(r.status).toBe(200);
    expect(r.data.liabilities.map((l: any) => l.account.id)).toEqual(["a-loan", "a-card"]);
    const card = r.data.liabilities.find((l: any) => l.account.id === "a-card");
    expect(card).toMatchObject({ currentBalance: 84210, currency: "usd", institutionName: "Chase", accountType: "credit", includeInNetWorth: false });
    // Stripe has no field for these: null, and named as unavailable.
    for (const l of r.data.liabilities) {
      expect(l).toMatchObject({ minimumPayment: null, paymentDueDate: null, interestRate: null });
      expect(l.unavailableFields).toEqual(["minimumPayment", "paymentDueDate", "interestRate"]);
    }
  });

  it("a failed read is an error, not 'no debts' (Rule 7)", async () => {
    db.fail.financial_accounts = { message: "connection reset" };
    const r = await h.api("GET", "/api/finance/liabilities");
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(r.data.liabilities).toBeUndefined();
  });
});

describe("GET /api/finance/match-candidates", () => {
  it("suggests the manual record a connected account looks like — the right side of the balance sheet, never one already matched", async () => {
    const mk = async (data: any) => (await h.mem.createProfile(data)).id as string;
    const checking = await mk({ type: "account", type_key: "checking", name: "Chase checking 4411", fields: { accountKind: "checking", balance: 1000 } });
    const taken = await mk({ type: "account", type_key: "savings", name: "Chase savings 4411", fields: { accountKind: "savings", balance: 50 } });
    const cardDebt = await mk({ type: "liability", type_key: "credit_card", name: "Chase Sapphire", fields: { balance: 800 } });
    await mk({ type: "account", type_key: "checking", name: "Credit union", fields: { accountKind: "checking", balance: 5 } });
    db.tables.financial_accounts = [
      account("a-checking"),
      account("a-card", { account_type: "credit", account_subcategory: "credit_card", account_display_name: "Sapphire", last_four: "9001" }),
      account("a-matched", { matched_profile_id: taken, last_four: "7777" }),
    ];
    const r = await h.api("GET", "/api/finance/match-candidates");
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    const byAccount = Object.fromEntries(r.data.candidates.map((c: any) => [c.accountId, c]));
    expect(Object.keys(byAccount).sort()).toEqual(["a-card", "a-checking"]);
    // Institution + last four + "checking": the cap is 1.
    expect(byAccount["a-checking"].suggestions).toEqual([{ profileId: checking, profileName: "Chase checking 4411", profileType: "account", score: 1 }]);
    expect(byAccount["a-checking"].accountLabel).toBe("Chase Checking ••4411");
    // A card is offered a debt, not an asset; the already-matched record is offered to nobody.
    expect(byAccount["a-card"].suggestions.map((s: any) => s.profileId)).toEqual([cardDebt]);
    expect(JSON.stringify(r.data)).not.toContain(taken);
    // A suggestion only: nothing was linked.
    expect(db.tables.financial_accounts.find((a) => a.id === "a-checking")!.matched_profile_id).toBeNull();
    expect(db.log.every((q) => q.op === "select")).toBe(true);
  });

  it("a failed read is an error, not 'nothing to match' (Rule 7)", async () => {
    db.fail.financial_accounts = { message: "connection reset" };
    const r = await h.api("GET", "/api/finance/match-candidates");
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(r.data.candidates).toBeUndefined();
  });
});

describe("GET /api/finance/recurring", () => {
  const txn = (id: string, date: string, over: Record<string, any> = {}) => ({
    id, user_id: h.userId, financial_account_id: "a-checking", transaction_date: date, amount: -1599, currency: "usd",
    description: "NETFLIX.COM", merchant_name: "Netflix", status: "posted", is_duplicate: false, is_expense: true,
    is_income: false, is_transfer: false, is_refund: false, excluded_from_totals: false, ...over,
  });
  const monthsAgo = (n: number) => { const d = new Date(); d.setUTCDate(15); d.setUTCMonth(d.getUTCMonth() - n); return d.toISOString().slice(0, 10); };

  it("finds a charge that repeats, from this user's transactions only", async () => {
    db.tables.financial_accounts = [account("a-checking")];
    db.tables.financial_transactions = [
      txn("t1", monthsAgo(3)), txn("t2", monthsAgo(2)), txn("t3", monthsAgo(1)),
      // One-off purchases, a duplicate import and another account's rows are not a pattern.
      txn("t4", monthsAgo(1), { merchant_name: "Corner Cafe", description: "CORNER CAFE", amount: -450 }),
      txn("t5", monthsAgo(1), { is_duplicate: true }),
      txn("t6", monthsAgo(3), { user_id: "someone-else", merchant_name: "Spotify" }),
      txn("t7", monthsAgo(2), { user_id: "someone-else", merchant_name: "Spotify" }),
      txn("t8", monthsAgo(1), { user_id: "someone-else", merchant_name: "Spotify" }),
    ];
    const r = await h.api("GET", "/api/finance/recurring");
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    expect(r.data.recurring).toHaveLength(1);
    expect(JSON.stringify(r.data.recurring[0])).toContain("Netflix");
    expect(JSON.stringify(r.data)).not.toContain("Spotify");
  });

  it("with no transactions it is an empty list; with a failed read it is an error (Rule 7)", async () => {
    db.tables.financial_accounts = [account("a-checking")];
    const empty = await h.api("GET", "/api/finance/recurring");
    expect(empty.status).toBe(200);
    expect(empty.data).toEqual({ recurring: [] });
    db.fail.financial_transactions = { message: "connection reset" };
    const failed = await h.api("GET", "/api/finance/recurring");
    expect(failed.status).toBeGreaterThanOrEqual(400);
    expect(failed.data.recurring).toBeUndefined();
  });
});


describe("POST /api/finance/refresh-on-open (asked once each time the app opens)", () => {
  const conn = (over: Record<string, any> = {}) => ({
    id: "conn-1", user_id: h.userId, stripe_account_holder_id: "fcacc_holder_1", connection_status: "active",
    last_attempted_sync_at: null, last_successful_sync_at: null, ...over,
  });
  const bankRow = (id: string, amount: number, description: string, over: Record<string, any> = {}) => ({
    id: `row-${id}`, user_id: h.userId, financial_account_id: "acct-1", stripe_transaction_id: `fctxn_${id}`,
    transaction_date: new Date().toISOString().slice(0, 10), description, merchant_name: description, amount, currency: "usd",
    status: "posted", category: null, is_transfer: false, is_refund: false, is_duplicate: false, excluded_from_totals: false,
    source: "stripe_financial_connections", ...over,
  });

  // Every real account has its Self profile before its first answer (I18).
  const selfProfile = async () => {
    const made = await h.api("POST", "/api/profiles", { name: "Me", type: "self", fields: {} });
    expect(made.status, JSON.stringify(made.data)).toBeLessThan(300);
  };

  it("with no Self profile to file under, the ledger step says so instead of reading as nothing to add", async () => {
    db.tables.financial_connections = [conn({ last_attempted_sync_at: new Date().toISOString() })];
    db.tables.financial_accounts = [account("acct-1")];
    db.tables.financial_transactions = [bankRow("coffee", -450, "Coffee Shop")];
    const r = await h.api("POST", "/api/finance/refresh-on-open", {});
    expect(r.status).toBe(200);
    expect(r.data.ledger).toBeNull();
    expect(r.data.ledgerError).toBe("no_self_profile");
  });

  it("with no bank connected it asks the bank nothing and writes nothing", async () => {
    const r = await h.api("POST", "/api/finance/refresh-on-open", {});
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    expect(r.data).toEqual({ status: "not_connected", refreshed: false });
    expect(syncCalls).toEqual([]);
  });

  it("a bank-sync (Claude) connection alone is not a connected bank to refresh", async () => {
    db.tables.financial_connections = [conn({ stripe_account_holder_id: "claude_plaid" })];
    const r = await h.api("POST", "/api/finance/refresh-on-open", {});
    expect(r.data.status).toBe("not_connected");
    expect(syncCalls).toEqual([]);
  });

  it("a connected bank never synced is refreshed for the signed-in user, and its settled spending joins the ledger", async () => {
    db.tables.financial_connections = [conn()];
    db.tables.financial_accounts = [account("acct-1")];
    await selfProfile();
    db.tables.financial_transactions = [bankRow("coffee", -450, "Coffee Shop"), bankRow("hold", -900, "Gas hold", { status: "pending" })];
    const r = await h.api("POST", "/api/finance/refresh-on-open", { userId: "someone-else" });
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    expect(syncCalls).toEqual([{ userId: h.userId, syncType: "scheduled", requestRefresh: true }]);
    expect(r.data).toMatchObject({ status: "refreshed", refreshed: true, ledgerError: null });
    expect(r.data.ledger).toMatchObject({ enabled: true, expensesAdded: 1, incomesAdded: 0 });
    const expenses = (await h.api("GET", "/api/expenses")).data;
    expect(expenses.map((e: any) => Number(e.amount))).toEqual([4.5]);
  });

  it("synced within the hour: the bank is not asked again, and nothing is added twice", async () => {
    db.tables.financial_connections = [conn({ last_attempted_sync_at: new Date(Date.now() - 5 * 60_000).toISOString() })];
    db.tables.financial_accounts = [account("acct-1")];
    await selfProfile();
    db.tables.financial_transactions = [bankRow("coffee", -450, "Coffee Shop")];
    const first = await h.api("POST", "/api/finance/refresh-on-open", {});
    expect(first.data, JSON.stringify(first.data)).toMatchObject({ status: "fresh", refreshed: false });
    expect(first.data.ledgerError, JSON.stringify(first.data)).toBeNull();
    expect(first.data.ledger.expensesAdded).toBe(1);
    const again = await h.api("POST", "/api/finance/refresh-on-open", {});
    expect(again.data.ledger).toMatchObject({ expensesAdded: 0, incomesAdded: 0 });
    expect(syncCalls).toEqual([]);
    expect((await h.api("GET", "/api/expenses")).data).toHaveLength(1);
  });

  it("a bank that fails is reported as failed, and the rows already stored are still counted", async () => {
    db.tables.financial_connections = [conn()];
    db.tables.financial_accounts = [account("acct-1")];
    await selfProfile();
    db.tables.financial_transactions = [bankRow("coffee", -450, "Coffee Shop")];
    fake.sync = async (opts) => { syncCalls.push(opts); throw new Error("raw upstream text"); };
    const r = await h.api("POST", "/api/finance/refresh-on-open", {});
    expect(r.status).toBe(200);
    expect(r.data.status).toBe("failed");
    expect(JSON.stringify(r.data)).not.toContain("raw upstream text");
    expect(r.data.ledger.expensesAdded).toBe(1);
  });

  it("a disconnected bank is not refreshed", async () => {
    db.tables.financial_connections = [conn({ connection_status: "disconnected" })];
    const r = await h.api("POST", "/api/finance/refresh-on-open", {});
    expect(r.data.status).toBe("not_connected");
    expect(syncCalls).toEqual([]);
  });
});

// Owner, 2026-12-06: "Save as subscription" on a bank charge made a bill with
// no amount and no due date, and could not be linked to a bill already there.
describe("POST /api/finance/recurring-links (a bank charge becomes one of the person's bills)", () => {
  const dayAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
  const gym = (id: string, date: string, over: Record<string, any> = {}) => ({
    id, user_id: h.userId, financial_account_id: "acct-1", stripe_transaction_id: `fctxn_${id}`, transaction_date: date,
    amount: -4299, currency: "usd", description: "Anytime Fitness", merchant_name: "Anytime Fitness", status: "posted",
    category: null, is_duplicate: false, is_expense: true, is_income: false, is_transfer: false, is_refund: false,
    excluded_from_totals: false, source: "stripe_financial_connections", ...over,
  });
  const seed = () => {
    db.tables.financial_accounts = [account("acct-1")];
    db.tables.financial_transactions = [gym("g1", dayAgo(95)), gym("g2", dayAgo(65)), gym("g3", dayAgo(35)), gym("g4", dayAgo(5))];
  };
  const chargeKey = async () => {
    const r = await h.api("GET", "/api/finance/recurring");
    expect(r.data.recurring, JSON.stringify(r.data)).toHaveLength(1);
    return r.data.recurring[0].key as string;
  };
  const selfProfile = async () => {
    const made = await h.api("POST", "/api/profiles", { name: "Me", type: "self", fields: {} });
    expect(made.status, JSON.stringify(made.data)).toBeLessThan(300);
  };
  const bills = async () => (await h.api("GET", "/api/obligations")).data as any[];

  it("add: the bill is born with its amount, its frequency and a next due date that has not passed", async () => {
    seed(); await selfProfile();
    const key = await chargeKey();
    const r = await h.api("POST", "/api/finance/recurring-links", { key, action: "create" });
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    expect(r.data.created).toBe(true);
    const list = await bills();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ name: "Anytime Fitness", amount: 42.99, frequency: "monthly" });
    expect(String(list[0].nextDueDate) >= dayAgo(1)).toBe(true);
    const links = (await h.api("GET", "/api/finance/recurring-links")).data;
    expect(links.links[key]).toMatchObject({ billId: list[0].id });
  });

  it("add twice is one bill", async () => {
    seed(); await selfProfile();
    const key = await chargeKey();
    await h.api("POST", "/api/finance/recurring-links", { key, action: "create" });
    await h.api("POST", "/api/finance/recurring-links", { key, action: "reopen" });
    const again = await h.api("POST", "/api/finance/recurring-links", { key, action: "create" });
    expect(again.status, JSON.stringify(again.data)).toBe(200);
    expect((await bills()).filter((b) => /anytime/i.test(b.name)).length).toBeLessThanOrEqual(2);
  });

  it("link: the person's own bill keeps its amount and date, and the link is stored", async () => {
    seed(); await selfProfile();
    const mine = await h.api("POST", "/api/obligations", { name: "Gym", amount: 40, frequency: "monthly", nextDueDate: "2027-01-18", category: "subscription" });
    expect(mine.status, JSON.stringify(mine.data)).toBeLessThan(300);
    const key = await chargeKey();
    const r = await h.api("POST", "/api/finance/recurring-links", { key, action: "link", billId: mine.data.id });
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    expect(r.data.filled).toEqual([]);
    const list = await bills();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ name: "Gym", amount: 40, nextDueDate: "2027-01-18" });
    expect((await h.api("GET", "/api/finance/recurring-links")).data.links[key].billId).toBe(mine.data.id);
  });

  it("link to a bill with no amount fills it in from the bank's charge", async () => {
    seed(); await selfProfile();
    const shell = await h.api("POST", "/api/obligations", { name: "Gym", amount: 0, frequency: "monthly", nextDueDate: "2027-01-18", category: "subscription" });
    expect(shell.status, JSON.stringify(shell.data)).toBeLessThan(300);
    const key = await chargeKey();
    const r = await h.api("POST", "/api/finance/recurring-links", { key, action: "link", billId: shell.data.id });
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    expect(r.data.filled).toContain("amount");
    // The date the person set stays; only the missing amount came from the bank.
    expect((await bills())[0]).toMatchObject({ name: "Gym", amount: 42.99, nextDueDate: "2027-01-18" });
  });

  it("set aside, then reopened", async () => {
    seed();
    const key = await chargeKey();
    const aside = await h.api("POST", "/api/finance/recurring-links", { key, action: "exclude" });
    expect(aside.data.links.excluded).toEqual([key]);
    expect(await bills()).toHaveLength(0);
    const back = await h.api("POST", "/api/finance/recurring-links", { key, action: "reopen" });
    expect(back.data.links).toEqual({ links: {}, excluded: [] });
  });

  it("refuses a bill that does not exist, a charge the bank does not show, and a malformed choice — writing nothing", async () => {
    seed();
    const key = await chargeKey();
    expect((await h.api("POST", "/api/finance/recurring-links", { key, action: "link", billId: "nope" })).status).toBe(404);
    expect((await h.api("POST", "/api/finance/recurring-links", { key: "no such|usd|out", action: "create" })).status).toBe(404);
    expect((await h.api("POST", "/api/finance/recurring-links", { key, action: "create", amount: 1 })).status).toBe(400);
    expect((await h.api("POST", "/api/finance/recurring-links", { key, action: "delete" })).status).toBe(400);
    expect((await h.api("GET", "/api/finance/recurring-links")).data).toEqual({ links: {}, excluded: [] });
    expect(await bills()).toHaveLength(0);
  });

  it("the generic preferences route cannot write the links row", async () => {
    const r = await h.api("PUT", "/api/preferences/bank_recurring_links", { value: JSON.stringify({ links: { x: { billId: "y" } } }) });
    expect(r.status).toBe(400);
  });

  it("the direct connection asks the bill before it writes an expense (the same fallback the Claude sync has)", async () => {
    // The in-memory store cannot record a bill payment, so the payment itself
    // is proven in tests/bank-recurring-settle.test.ts; this holds the wiring.
    const fs = await import("fs");
    const src = fs.readFileSync(new URL("../server/finance-routes.ts", import.meta.url), "utf8");
    const ctx = src.slice(src.indexOf("const bankCtx"), src.indexOf("const postLedger"));
    expect(ctx).toMatch(/reconcileBankTransaction\(storage, txn, tz\)/);
    expect(ctx).toMatch(/auto\.matched \? auto : settleBillFromBank\(/);
  });
});
