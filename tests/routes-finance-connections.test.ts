// Connected-bank routes that no test drove (docs/WORKFLOW_MATRIX.md):
//
//   POST /api/finance/connections/session     POST /api/finance/connections/cancel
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
    expect(r.data).toEqual({ status: "partial", accountsProcessed: 2, transactionsInserted: 5, transactionsUpdated: 1, errorCode: null, accountErrors: ["institution_unavailable"] });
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
