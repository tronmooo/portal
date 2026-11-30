// Account & access routes that no test drove: the audit log's write, the
// session routes (config, refresh, sign-out, the OAuth callback), the bank CSV
// import, and the two maintenance routes a signed-in person can reach
// (ownership repair, the admin-only document migration).
//
// Everything here goes through the REAL stack — registerAuthRoutes, the real
// authMiddleware, registerRoutes (tests/helpers/full-stack.ts) — so "signed
// out" is a request with no session, not a harness that forgot to add one.
// What each test pins: who may call, what is written, and that a failure is
// not answered as a success.
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from "vitest";
import {
  backend, resetBackend, addAccount, bootFullStack, setSupabaseEnv, guardSupabaseFetch, tokenFor,
  type FullStack, type TableCall,
} from "./helpers/full-stack";

vi.mock("@supabase/supabase-js", async () => {
  const { fakeCreateClient } = await import("./helpers/full-stack");
  return { createClient: fakeCreateClient };
});
vi.mock("../server/supabase-storage", async (original) => {
  const { FakeSupabaseStorage } = await import("./helpers/full-stack");
  return { ...(await original<any>()), SupabaseStorage: FakeSupabaseStorage };
});

const ADMIN_EMAIL = "admin@example.test";
const restoreEnv = setSupabaseEnv({ ADMIN_EMAILS: ADMIN_EMAIL });
const restoreFetch = guardSupabaseFetch();
afterAll(() => { restoreFetch(); restoreEnv(); });

let app: FullStack;
beforeEach(async () => { resetBackend(); app = await bootFullStack(); });
afterEach(async () => { await app.close(); });

/** The one op named `name` in a recorded table call (fails when it is absent). */
function opOf(call: TableCall, name: string) {
  const found = call.ops.filter((o) => o.op === name);
  expect(found, `${call.table}: expected one .${name}()`).toHaveLength(1);
  return found[0];
}
const callsOn = (table: string) => backend.tableCalls.filter((c) => c.table === table);

// ── POST /api/audit-log ─────────────────────────────────────────────────────

describe("POST /api/audit-log", () => {
  /** An account whose storage carries the Supabase client the route writes through. */
  async function accountWithAuditTable() {
    const { fakeCreateClient } = await import("./helpers/full-stack");
    return addAccount({ methods: { supabase: fakeCreateClient() } });
  }

  it("refuses a signed-out caller and inserts nothing", async () => {
    await accountWithAuditTable();
    const r = await app.api("POST", "/api/audit-log", { action: "client_error", entity_type: "ui" });
    expect(r.status).toBe(401);
    expect(r.data.code).toBe("AUTH_REQUIRED");
    expect(callsOn("audit_log")).toEqual([]);
  });

  it("refuses a token nobody was issued and inserts nothing", async () => {
    await accountWithAuditTable();
    const r = await app.api("POST", "/api/audit-log", { action: "client_error", entity_type: "ui" }, { Authorization: `Bearer ${tokenFor("nobody")}` });
    expect(r.status).toBe(401);
    expect(callsOn("audit_log")).toEqual([]);
  });

  it("writes the row under the CALLER, whatever user the body names", async () => {
    const me = await accountWithAuditTable();
    backend.tableAnswer = (call) => call.table === "audit_log"
      ? { data: { id: "log-1", ...opOf(call, "insert").args[0] }, error: null }
      : { data: [], error: null };
    const r = await app.api("POST", "/api/audit-log", {
      action: "client_error", entity_type: "ui", entity_id: "page-1", entity_name: "Tasks",
      details: { message: "boom" }, source: "errorReporter",
      user_id: "someone-else", // not the caller's to choose
    }, me.auth);
    expect(r.status).toBe(200);
    const inserts = callsOn("audit_log");
    expect(inserts).toHaveLength(1);
    expect(opOf(inserts[0], "insert").args[0]).toEqual({
      user_id: me.user.id, action: "client_error", entity_type: "ui", entity_id: "page-1",
      entity_name: "Tasks", details: { message: "boom" }, source: "errorReporter",
    });
    expect(r.data.id).toBe("log-1");
    expect(r.data.user_id).toBe(me.user.id);
  });

  it("needs an action and an entity type, and inserts nothing without them", async () => {
    const me = await accountWithAuditTable();
    for (const body of [{}, { action: "x" }, { entity_type: "ui" }, { action: 7, entity_type: "ui" }]) {
      const r = await app.api("POST", "/api/audit-log", body, me.auth);
      expect(r.status, JSON.stringify(body)).toBe(400);
    }
    expect(callsOn("audit_log")).toEqual([]);
  });

  it("bounds what a client can store: long strings are cut and an oversized blob is replaced", async () => {
    const me = await accountWithAuditTable();
    backend.tableAnswer = (call) => ({ data: call.table === "audit_log" ? opOf(call, "insert").args[0] : [], error: null });
    const r = await app.api("POST", "/api/audit-log", {
      action: "a".repeat(500), entity_type: "t".repeat(500), entity_name: "n".repeat(2000),
      details: { blob: "z".repeat(30_000) },
    }, me.auth);
    expect(r.status).toBe(200);
    const row = opOf(callsOn("audit_log")[0], "insert").args[0];
    expect(row.action).toHaveLength(100);
    expect(row.entity_type).toHaveLength(100);
    expect(row.entity_name).toHaveLength(500);
    expect(row.details).toEqual({ truncated: true });
    expect(row.source).toBe("manual");
    expect(row.entity_id).toBeNull();
  });

  it("a refused insert is a 500, never the row echoed back", async () => {
    const me = await accountWithAuditTable();
    backend.tableAnswer = (call) => call.table === "audit_log"
      ? { data: null, error: { message: "new row violates row-level security policy" } }
      : { data: [], error: null };
    const r = await app.api("POST", "/api/audit-log", { action: "client_error", entity_type: "ui" }, me.auth);
    expect(r.status).toBe(500);
    expect(r.data).toEqual({ error: "Failed to write audit log" });
  });
});

// ── GET /api/auth/config ────────────────────────────────────────────────────

describe("GET /api/auth/config", () => {
  it("answers before sign-in with the public project settings only", async () => {
    const r = await app.api("GET", "/api/auth/config");
    expect(r.status).toBe(200);
    expect(r.data).toEqual({
      authRequired: true,
      supabaseUrl: "https://example.supabase.co",
      supabaseAnonKey: "test-anon-key-not-a-secret",
    });
    // The privileged key is in the same environment and must never be served.
    expect(process.env.SUPABASE_SERVICE_ROLE_KEY).toBe("test-service-role-not-a-secret");
    expect(r.text).not.toContain("test-service-role-not-a-secret");
  });

  it("says sign-in is not required when the server has no Supabase project", async () => {
    const restore = setSupabaseEnv({ VITE_SUPABASE_URL: undefined, SUPABASE_SERVICE_ROLE_KEY: undefined, VITE_SUPABASE_ANON_KEY: undefined });
    try {
      const r = await app.api("GET", "/api/auth/config");
      expect(r.status).toBe(200);
      expect(r.data).toEqual({ authRequired: false, supabaseUrl: null, supabaseAnonKey: null });
    } finally { restore(); }
  });
});

// ── POST /api/auth/refresh ──────────────────────────────────────────────────

describe("POST /api/auth/refresh", () => {
  const SESSION = {
    user: { id: "user-refresh", email: "refresh@example.test" },
    access_token: "new-access-token", refresh_token: "new-refresh-token", expires_at: 1_900_000_000,
  };

  it("trades a live refresh token for a new session, without a bearer token", async () => {
    backend.refreshTokens.set("good-refresh-token", SESSION);
    const r = await app.api("POST", "/api/auth/refresh", { refresh_token: "good-refresh-token" });
    expect(r.status).toBe(200);
    expect(r.data).toEqual({
      user: { id: "user-refresh", email: "refresh@example.test" },
      session: { access_token: "new-access-token", refresh_token: "new-refresh-token", expires_at: 1_900_000_000 },
    });
  });

  it("refreshes on a one-off client that keeps no session, never on the server's own (I18)", async () => {
    backend.refreshTokens.set("good-refresh-token", SESSION);
    await app.api("POST", "/api/auth/refresh", { refresh_token: "good-refresh-token" });
    const refreshed = backend.clients.filter((c) => c.refreshed > 0);
    expect(refreshed).toHaveLength(1);
    expect(refreshed[0].options).toEqual({ auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } });
  });

  it("a dead token is 'Session expired': no session, and the upstream reason is not echoed", async () => {
    const r = await app.api("POST", "/api/auth/refresh", { refresh_token: "revoked-refresh-token" });
    expect(r.status).toBe(401);
    expect(r.data).toEqual({ error: "Session expired" });
    expect(r.text).not.toContain("Already Used");
  });

  it("needs a refresh token that is a string, and asks nothing upstream without one", async () => {
    for (const body of [{}, { refresh_token: "" }, { refresh_token: 12345 }, { refresh_token: { $ne: null } }]) {
      const r = await app.api("POST", "/api/auth/refresh", body);
      expect(r.status, JSON.stringify(body)).toBe(400);
      expect(r.data).toEqual({ error: "Refresh token required" });
    }
    expect(backend.clients.filter((c) => c.refreshed > 0)).toEqual([]);
  });

  it("throttles one address: the 61st call in a minute is refused before it reaches the auth server", async () => {
    for (let i = 0; i < 60; i++) {
      const r = await app.api("POST", "/api/auth/refresh", { refresh_token: "revoked-refresh-token" });
      expect(r.status).toBe(401);
    }
    const before = backend.clients.reduce((n, c) => n + c.refreshed, 0);
    expect(before).toBe(60);
    const r = await app.api("POST", "/api/auth/refresh", { refresh_token: "revoked-refresh-token" });
    expect(r.status).toBe(429);
    expect(backend.clients.reduce((n, c) => n + c.refreshed, 0)).toBe(60);
  });
});

// ── POST /api/auth/signout ──────────────────────────────────────────────────

describe("POST /api/auth/signout", () => {
  it("without a session, or with a made-up token, it answers success and revokes nothing", async () => {
    (backend as any).signedOut = [];
    const none = await app.api("POST", "/api/auth/signout");
    expect(none.status).toBe(200);
    expect(none.data).toEqual({ success: true, revoked: false });
    const forged = await app.api("POST", "/api/auth/signout", {}, { Authorization: "Bearer not-a-session" });
    expect(forged.data).toEqual({ success: true, revoked: false });
    expect((backend as any).signedOut).toEqual([]);
    // No storage was opened for anyone: the route reads and writes no records.
    expect(backend.scopedFor).toEqual([]);
  });

  it("ends the session on the server: the refresh token is revoked and the access token is refused at once", async () => {
    (backend as any).signedOut = [];
    const me = await addAccount();
    const other = await addAccount();
    expect((await app.api("GET", "/api/tasks", undefined, me.auth)).status).toBe(200);
    const out = await app.api("POST", "/api/auth/signout", {}, me.auth);
    expect(out.status).toBe(200);
    expect(out.data).toEqual({ success: true, revoked: true });
    // this device's session only ("local"), named by its own token
    expect((backend as any).signedOut).toEqual([{ token: me.token, scope: "local" }]);
    expect((await app.api("GET", "/api/tasks", undefined, me.auth)).status).toBe(401);
    // someone else's session is untouched
    expect((await app.api("GET", "/api/tasks", undefined, other.auth)).status).toBe(200);
  });
});

// ── POST /api/auth/callback ─────────────────────────────────────────────────

describe("POST /api/auth/callback", () => {
  it("accepts a token the auth server vouches for, answers with that user, and seeds THEIR account", async () => {
    let seeded = 0;
    const me = await addAccount({ email: "google-user@example.test", methods: { seedIfEmpty: async () => { seeded++; } } });
    const other = await addAccount({ methods: { seedIfEmpty: async () => { throw new Error("someone else's account was seeded"); } } });
    const r = await app.api("POST", "/api/auth/callback", { access_token: me.token, refresh_token: "oauth-refresh-token" });
    expect(r.status).toBe(200);
    expect(r.data).toEqual({
      user: { id: me.user.id, email: "google-user@example.test" },
      session: { access_token: me.token, refresh_token: "oauth-refresh-token", expires_at: null },
    });
    expect(seeded).toBe(1);
    expect(backend.scopedFor).toEqual([me.user.id]);
    expect(backend.scopedFor).not.toContain(other.user.id);
  });

  it("a token the auth server does not know is refused, and no account is opened or seeded", async () => {
    let seeded = 0;
    await addAccount({ methods: { seedIfEmpty: async () => { seeded++; } } });
    const r = await app.api("POST", "/api/auth/callback", { access_token: tokenFor("forged") });
    expect(r.status).toBe(401);
    expect(r.data).toEqual({ error: "Invalid token from OAuth callback" });
    expect(r.data.session).toBeUndefined();
    expect(seeded).toBe(0);
    expect(backend.scopedFor).toEqual([]);
  });

  it("needs an access token, and a refresh token that is a string when one is sent", async () => {
    const me = await addAccount();
    for (const body of [{}, { access_token: "" }, { access_token: 42 }]) {
      const r = await app.api("POST", "/api/auth/callback", body);
      expect(r.status, JSON.stringify(body)).toBe(400);
      expect(r.data).toEqual({ error: "Access token required" });
    }
    const r = await app.api("POST", "/api/auth/callback", { access_token: me.token, refresh_token: { evil: true } });
    expect(r.status).toBe(400);
    expect(r.data).toEqual({ error: "Invalid refresh token" });
    expect(backend.scopedFor).toEqual([]);
  });

  it("an auth server that cannot be reached is a 500, not a session", async () => {
    const me = await addAccount();
    backend.getUserThrows = true;
    const r = await app.api("POST", "/api/auth/callback", { access_token: me.token });
    expect(r.status).toBe(500);
    expect(r.data).toEqual({ error: "OAuth callback failed" });
    expect(backend.scopedFor).toEqual([]);
  });

  it("a seed that fails does not refuse a sign-in that was valid", async () => {
    const me = await addAccount({ methods: { seedIfEmpty: async () => { throw new Error("seed failed"); } } });
    const r = await app.api("POST", "/api/auth/callback", { access_token: me.token });
    expect(r.status).toBe(200);
    expect(r.data.user.id).toBe(me.user.id);
  });
});

// ── POST /api/import/bank-csv ───────────────────────────────────────────────

describe("POST /api/import/bank-csv", () => {
  const CSV = [
    "Date,Description,Amount",
    "2026-11-03,WHOLE FOODS 123,-54.20",
    "2026-11-04,SHELL GAS 9876,-40.00",
    "2026-11-05,PAYROLL DEPOSIT,2500.00",
  ].join("\n");

  it("refuses a signed-out caller and creates no expense", async () => {
    const me = await addAccount();
    const r = await app.api("POST", "/api/import/bank-csv", { csv: CSV });
    expect(r.status).toBe(401);
    expect(me.db.expenses).toEqual([]);
  });

  it("files each debit as the caller's expense and skips the deposit", async () => {
    const me = await addAccount();
    const other = await addAccount();
    const r = await app.api("POST", "/api/import/bank-csv", { csv: CSV }, me.auth);
    expect(r.status).toBe(200);
    expect(r.data).toMatchObject({ success: true, imported: 2, duplicates: 0, skippedCredits: 1, skipped: 0, totalRows: 3, signConvention: "negative-debits", errors: [] });
    expect(me.db.expenses.map((e: any) => ({ date: e.date, amount: e.amount, description: e.description, tags: e.tags }))).toEqual([
      { date: "2026-11-03", amount: 54.2, description: "WHOLE FOODS 123", tags: ["bank-import"] },
      { date: "2026-11-04", amount: 40, description: "SHELL GAS 9876", tags: ["bank-import"] },
    ]);
    // With no model the fixed keywords file them (never a made-up category).
    expect(me.db.expenses.map((e: any) => e.category)).toEqual(["food", "transport"]);
    expect(other.db.expenses).toEqual([]);
  });

  it("importing the same statement again adds nothing and says so", async () => {
    const me = await addAccount();
    await app.api("POST", "/api/import/bank-csv", { csv: CSV }, me.auth);
    const again = await app.api("POST", "/api/import/bank-csv", { csv: CSV }, me.auth);
    expect(again.status).toBe(200);
    expect(again.data.imported).toBe(0);
    expect(again.data.duplicates).toBe(2);
    expect(me.db.expenses).toHaveLength(2);
  });

  it("two identical rows in one file are two expenses", async () => {
    const me = await addAccount();
    const twice = ["Date,Description,Amount", "2026-11-06,COFFEE BAR,-4.50", "2026-11-06,COFFEE BAR,-4.50"].join("\n");
    const r = await app.api("POST", "/api/import/bank-csv", { csv: twice }, me.auth);
    expect(r.data.imported).toBe(2);
    expect(me.db.expenses).toHaveLength(2);
  });

  it("a body with no CSV, or a file with no usable columns, is a 400 and creates nothing", async () => {
    const me = await addAccount();
    const none = await app.api("POST", "/api/import/bank-csv", { notCsv: true }, me.auth);
    expect(none.status).toBe(400);
    expect(typeof none.data.error).toBe("string");
    const junk = await app.api("POST", "/api/import/bank-csv", { csv: "hello\nworld" }, me.auth);
    expect(junk.status).toBe(400);
    expect(typeof junk.data.error).toBe("string");
    expect(me.db.expenses).toEqual([]);
  });

  it("a row that could not be saved is named and not counted as imported", async () => {
    const me = await addAccount();
    const realCreate = me.storage.createExpense;
    me.storage.createExpense = async (data: any) => {
      if (String(data.description).includes("SHELL")) throw new Error("insert refused");
      return realCreate(data);
    };
    const r = await app.api("POST", "/api/import/bank-csv", { csv: CSV }, me.auth);
    expect(r.status).toBe(200);
    expect(r.data.imported).toBe(1);
    expect(r.data.errors).toEqual(["Row 2: insert refused"]);
    expect(me.db.expenses.map((e: any) => e.description)).toEqual(["WHOLE FOODS 123"]);
  });

  it("when the account's expenses cannot be read the import fails as a whole, creating nothing", async () => {
    const me = await addAccount();
    me.storage.getExpenses = async () => { throw new Error("database unavailable"); };
    const r = await app.api("POST", "/api/import/bank-csv", { csv: CSV }, me.auth);
    expect(r.status).toBe(500);
    expect(r.data).toEqual({ error: "CSV import failed" });
    expect(me.db.expenses).toEqual([]);
  });
});

// ── POST /api/admin/ownership-repair ────────────────────────────────────────

describe("POST /api/admin/ownership-repair", () => {
  it("refuses a signed-out caller and repairs nothing", async () => {
    let ran = 0;
    await addAccount({ methods: { repairOwnershipConsistency: async () => { ran++; return { scanned: 0, repaired: 0, details: [] }; } } });
    const r = await app.api("POST", "/api/admin/ownership-repair");
    expect(r.status).toBe(401);
    expect(ran).toBe(0);
  });

  it("repairs the CALLER's rows only and answers with the summary", async () => {
    let mine = 0; let theirs = 0;
    const me = await addAccount({ methods: { repairOwnershipConsistency: async () => { mine++; return { scanned: 12, repaired: 3, details: ["task t1"] }; } } });
    await addAccount({ methods: { repairOwnershipConsistency: async () => { theirs++; return { scanned: 0, repaired: 0, details: [] }; } } });
    const r = await app.api("POST", "/api/admin/ownership-repair", {}, me.auth);
    expect(r.status).toBe(200);
    expect(r.data).toEqual({ success: true, summary: { scanned: 12, repaired: 3, details: ["task t1"] } });
    expect(mine).toBe(1);
    expect(theirs).toBe(0);
  });

  it("a repair that throws is a 500 with no success flag", async () => {
    const me = await addAccount({ methods: { repairOwnershipConsistency: async () => { throw new Error("junction table missing"); } } });
    const r = await app.api("POST", "/api/admin/ownership-repair", {}, me.auth);
    expect(r.status).toBe(500);
    expect(r.data).toEqual({ error: "Ownership repair failed" });
  });

  it("a storage with no repair says 501 instead of claiming one ran", async () => {
    const me = await addAccount({ absent: ["repairOwnershipConsistency"] });
    const r = await app.api("POST", "/api/admin/ownership-repair", {}, me.auth);
    expect(r.status).toBe(501);
    expect(r.data.success).toBeUndefined();
    expect(typeof r.data.error).toBe("string");
  });
});

// ── POST /api/cleanup/migrate-documents-to-storage ──────────────────────────

describe("POST /api/cleanup/migrate-documents-to-storage", () => {
  const migrating = () => {
    const calls: number[] = [];
    return { calls, methods: { migrateDocumentsToStorage: async () => { calls.push(Date.now()); return { migrated: 4, errors: [] as string[] }; } } };
  };

  it("refuses a signed-out caller and migrates nothing", async () => {
    const m = migrating();
    await addAccount({ email: ADMIN_EMAIL, methods: m.methods });
    const r = await app.api("POST", "/api/cleanup/migrate-documents-to-storage", { confirm: "MIGRATE" });
    expect(r.status).toBe(401);
    expect(m.calls).toEqual([]);
  });

  it("refuses a signed-in person who is not an admin, even with the confirmation", async () => {
    const m = migrating();
    const me = await addAccount({ email: "member@example.test", methods: m.methods });
    const r = await app.api("POST", "/api/cleanup/migrate-documents-to-storage", { confirm: "MIGRATE" }, me.auth);
    expect(r.status).toBe(403);
    expect(r.data).toEqual({ error: "Admin access required" });
    expect(m.calls).toEqual([]);
  });

  it("an admin without the confirmation word migrates nothing", async () => {
    const m = migrating();
    const me = await addAccount({ email: ADMIN_EMAIL, methods: m.methods });
    for (const body of [{}, { confirm: "migrate" }]) {
      const r = await app.api("POST", "/api/cleanup/migrate-documents-to-storage", body, me.auth);
      expect(r.status, JSON.stringify(body)).toBe(400);
    }
    expect(m.calls).toEqual([]);
  });

  it("an admin who confirms gets the storage's own result", async () => {
    const m = migrating();
    const me = await addAccount({ email: ADMIN_EMAIL, methods: m.methods });
    const r = await app.api("POST", "/api/cleanup/migrate-documents-to-storage", { confirm: "MIGRATE" }, me.auth);
    expect(r.status).toBe(200);
    expect(r.data).toEqual({ migrated: 4, errors: [] });
    expect(m.calls).toHaveLength(1);
  });

  it("the admin address is matched whatever its letter case", async () => {
    const m = migrating();
    const me = await addAccount({ email: "Admin@Example.Test", methods: m.methods });
    const r = await app.api("POST", "/api/cleanup/migrate-documents-to-storage", { confirm: "MIGRATE" }, me.auth);
    expect(r.status).toBe(200);
    expect(m.calls).toHaveLength(1);
  });

  it("runs at most twice an hour for one admin: the third call is refused without migrating", async () => {
    const m = migrating();
    const me = await addAccount({ email: ADMIN_EMAIL, methods: m.methods });
    for (let i = 0; i < 2; i++) {
      const r = await app.api("POST", "/api/cleanup/migrate-documents-to-storage", { confirm: "MIGRATE" }, me.auth);
      expect(r.status).toBe(200);
    }
    const third = await app.api("POST", "/api/cleanup/migrate-documents-to-storage", { confirm: "MIGRATE" }, me.auth);
    expect(third.status).toBe(429);
    expect(m.calls).toHaveLength(2);
  });

  it("a migration that throws is not answered as a success", async () => {
    const me = await addAccount({ email: ADMIN_EMAIL, methods: { migrateDocumentsToStorage: async () => { throw new Error("bucket missing"); } } });
    const r = await app.api("POST", "/api/cleanup/migrate-documents-to-storage", { confirm: "MIGRATE" }, me.auth);
    expect(r.status).toBeGreaterThanOrEqual(500);
    expect(r.data?.migrated).toBeUndefined();
  });
});
