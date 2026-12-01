// A test account is structurally apart from real accounts (owner, 2026-12-01:
// "Every test account must be structurally isolated from real accounts,
// REGARDLESS of whether a request identifies itself as a test").
//
// The boundary is the account's own row in account_environments
// (server/account-environment.ts), read through the REAL stack here
// (registerAuthRoutes, the real authMiddleware, registerRoutes —
// tests/helpers/full-stack.ts):
//  - GET /api/account/environment answers the caller's own environment;
//  - the harness helper stops a run before any write unless that answer is
//    'test' (tests/helpers/test-account.ts) — whatever headers it would send;
//  - the doors that reach outside the account (an e-mail) are a no-op for a
//    test account;
//  - and, as a second check, a write that SAYS it is a test run
//    (X-Portol-Test-Run) is refused into a production account.
import express from "express";
import { createServer, type Server } from "http";
import type { AddressInfo } from "net";
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from "vitest";
import {
  backend, resetBackend, addAccount, bootFullStack, setSupabaseEnv, guardSupabaseFetch,
  type FullStack, type TableCall,
} from "./helpers/full-stack";
import { requireTestAccount, NotATestAccountError } from "./helpers/test-account";
import { withTestRunHeader, TEST_RUN_HEADER } from "./smoke/fixture/api";

vi.mock("@supabase/supabase-js", async () => {
  const { fakeCreateClient } = await import("./helpers/full-stack");
  return { createClient: fakeCreateClient };
});
vi.mock("../server/supabase-storage", async (original) => {
  const { FakeSupabaseStorage } = await import("./helpers/full-stack");
  return { ...(await original<any>()), SupabaseStorage: FakeSupabaseStorage };
});

const restoreEnv = setSupabaseEnv({ RESEND_API_KEY: "re_test_not_a_secret" });
const restoreFetch = guardSupabaseFetch();
afterAll(() => { restoreFetch(); restoreEnv(); });

/** Which user ids are TEST accounts, as the account_environments table holds them. */
let testUsers = new Set<string>();
/** The table is not in the database yet (the migration waits for approval). */
let tableMissing = false;
/** The lookup fails for another reason (the database under load). */
let lookupFails = false;

function answer(call: TableCall) {
  if (call.table !== "account_environments") return { data: [], error: null };
  if (tableMissing) return { data: null, error: { code: "PGRST205", message: "Could not find the table 'public.account_environments' in the schema cache" } };
  if (lookupFails) return { data: null, error: { code: "57014", message: "canceling statement due to statement timeout" } };
  const uid = call.ops.find((o) => o.op === "eq" && o.args[0] === "user_id")?.args[1];
  return { data: testUsers.has(uid) ? { environment: "test" } : null, error: null };
}

let app: FullStack;
// Imported after the mocks are in place: a static import of a server module
// here would load the storage layer before the SupabaseStorage double.
async function resetAccountEnvironmentCache() {
  (await import("../server/account-environment")).resetAccountEnvironmentCache();
}
beforeEach(async () => {
  resetBackend();
  testUsers = new Set();
  tableMissing = false;
  lookupFails = false;
  backend.tableAnswer = answer;
  app = await bootFullStack();
  await resetAccountEnvironmentCache();
});
afterEach(async () => { await app.close(); });

const TASK = { title: "Water the plants", priority: "medium", status: "todo" };
/** An account whose task writes are recorded in `created`. */
async function accountRecordingTasks() {
  const created: any[] = [];
  const acct = await addAccount({ methods: { createTask: async (d: any) => { const row = { id: `t${created.length + 1}`, ...d }; created.push(row); return row; } } });
  return { ...acct, created };
}
const MARK = { [TEST_RUN_HEADER]: "1" };

describe("GET /api/account/environment — the caller's own row", () => {
  it("a test account reads 'test'; any other account reads 'production'", async () => {
    const tester = await addAccount();
    testUsers.add(tester.user.id);
    const person = await addAccount();
    expect((await app.api("GET", "/api/account/environment", undefined, tester.auth)).data).toEqual({ environment: "test", recorded: true });
    expect((await app.api("GET", "/api/account/environment", undefined, person.auth)).data).toEqual({ environment: "production", recorded: true });
  });

  it("says when the table is not there yet (no account is a test account then)", async () => {
    tableMissing = true;
    const person = await addAccount();
    expect((await app.api("GET", "/api/account/environment", undefined, person.auth)).data).toEqual({ environment: "production", recorded: false });
  });

  it("is refused signed out", async () => {
    expect((await app.api("GET", "/api/account/environment")).status).toBe(401);
  });
});

describe("the harness stops before writing unless the server says 'test' (tests/helpers/test-account.ts)", () => {
  /** A stand-in server answering /api/account/environment with a fixed reply. */
  async function stub(status: number, body: unknown) {
    const a = express();
    a.get("/api/account/environment", (_req, res) => { res.status(status).json(body); });
    const s: Server = createServer(a);
    await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
    return { apiBase: `http://127.0.0.1:${(s.address() as AddressInfo).port}/api`, close: () => new Promise<void>((r) => s.close(() => r())) };
  }

  it("a real account (through the real stack) is refused, whatever the headers", async () => {
    const tester = await addAccount();
    testUsers.add(tester.user.id);
    const person = await addAccount({ email: "someone@example.test" });
    // bootFullStack does not expose its address; ask through a tiny proxy server.
    const proxy = express();
    proxy.get("/api/account/environment", async (req, res) => {
      const r = await app.api("GET", "/api/account/environment", undefined, { Authorization: String(req.headers.authorization) });
      res.status(r.status).json(r.data);
    });
    const s: Server = createServer(proxy);
    await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
    const apiBase = `http://127.0.0.1:${(s.address() as AddressInfo).port}/api`;
    try {
      await expect(requireTestAccount(person.token, { apiBase, email: "someone@example.test" })).rejects.toBeInstanceOf(NotATestAccountError);
      // Even the built-in smoke address is refused when the server SAYS production.
      await expect(requireTestAccount(person.token, { apiBase, email: "portol-smoke@aol.com" })).rejects.toBeInstanceOf(NotATestAccountError);
      await expect(requireTestAccount(tester.token, { apiBase, email: "tester@example.test" })).resolves.toBeUndefined();
    } finally {
      await new Promise<void>((r) => s.close(() => r()));
    }
  });

  it("before the boundary is deployed, only the repository's own test accounts go on", async () => {
    for (const [status, body] of [[404, { error: "Not found" }], [200, { environment: "production", recorded: false }]] as const) {
      const srv = await stub(status, body);
      try {
        await expect(requireTestAccount(`tok-${status}-a`, { apiBase: srv.apiBase, email: "portol-smoke@aol.com" })).resolves.toBeUndefined();
        await expect(requireTestAccount(`tok-${status}-b`, { apiBase: srv.apiBase, email: "real.person@example.com" })).rejects.toBeInstanceOf(NotATestAccountError);
      } finally { await srv.close(); }
    }
  });

  it("a failed answer stops the run", async () => {
    const srv = await stub(503, { code: "ACCOUNT_ENVIRONMENT_UNAVAILABLE" });
    try {
      await expect(requireTestAccount("tok-503", { apiBase: srv.apiBase, email: "portol-smoke@aol.com" })).rejects.toBeInstanceOf(NotATestAccountError);
    } finally { await srv.close(); }
  });
});

describe("a door that reaches outside the account is a no-op for a test account", () => {
  it("e-mailing a document from a test account sends nothing", async () => {
    const realFetch = globalThis.fetch;
    const outbound: string[] = [];
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = String(typeof input === "string" || input instanceof URL ? input : input?.url);
      if (url.includes("api.resend.com")) { outbound.push(url); return new Response(JSON.stringify({ id: "em_1" }), { status: 200 }); }
      return realFetch(input, init);
    }) as typeof fetch;
    try {
      const doc = { id: "doc-1", name: "Lease.pdf", type: "lease", mimeType: "application/pdf", fileData: "", tags: [], linkedProfiles: [] };
      const withDoc = { methods: { getDocument: async (id: string) => (id === doc.id ? { ...doc } : undefined) } };
      const tester = await addAccount(withDoc);
      testUsers.add(tester.user.id);
      const sent = await app.api("POST", "/api/documents/doc-1/send-email", { to: "friend@example.test" }, tester.auth);
      expect(sent.status).toBe(200);
      expect(sent.data).toMatchObject({ success: true, sandboxed: true });
      expect(outbound).toEqual([]);
      // A real account's e-mail does go out.
      const person = await addAccount(withDoc);
      const real = await app.api("POST", "/api/documents/doc-1/send-email", { to: "friend@example.test" }, person.auth);
      expect(real.status).toBe(200);
      expect(real.data.sandboxed).toBeUndefined();
      expect(outbound).toHaveLength(1);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

describe("second check: a write that says it is a test run (X-Portol-Test-Run)", () => {
  it("is refused into a production account with TEST_RUN_ON_PRODUCTION_ACCOUNT, and writes nothing", async () => {
    const person = await accountRecordingTasks();
    const r = await app.api("POST", "/api/tasks", TASK, { ...person.auth, ...MARK });
    expect(r.status).toBe(403);
    expect(r.data.code).toBe("TEST_RUN_ON_PRODUCTION_ACCOUNT");
    expect(person.created).toEqual([]);
    // The same write, unmarked, is the person's own and goes through.
    const own = await app.api("POST", "/api/tasks", TASK, person.auth);
    expect(own.status).toBeLessThan(300);
    expect(person.created).toHaveLength(1);
    // A marked READ changes nothing and is answered.
    expect((await app.api("GET", "/api/tasks", undefined, { ...person.auth, ...MARK })).status).toBe(200);
  });

  it("is allowed into a test account", async () => {
    const tester = await accountRecordingTasks();
    testUsers.add(tester.user.id);
    const r = await app.api("POST", "/api/tasks", TASK, { ...tester.auth, ...MARK });
    expect(r.status).toBeLessThan(300);
    expect(tester.created).toHaveLength(1);
  });

  it("before the table exists the check is not in force (release order); a failed lookup refuses", async () => {
    tableMissing = true;
    const person = await addAccount();
    expect((await app.api("POST", "/api/tasks", TASK, { ...person.auth, ...MARK })).status).toBeLessThan(300);
    await resetAccountEnvironmentCache();
    tableMissing = false;
    lookupFails = true;
    const other = await accountRecordingTasks();
    const r = await app.api("POST", "/api/tasks", TASK, { ...other.auth, ...MARK });
    expect(r.status).toBe(503);
    expect(other.created).toEqual([]);
  });

  it("every harness request carries the mark (fetchWithRateLimitRetry)", () => {
    const h = new Headers(withTestRunHeader({ headers: { Authorization: "Bearer x" } }).headers);
    expect(h.get(TEST_RUN_HEADER)).toBe("1");
    expect(h.get("Authorization")).toBe("Bearer x");
  });
});
