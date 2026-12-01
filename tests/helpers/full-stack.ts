// tests/helpers/full-stack.ts
//
// The REAL request path, signed in or not: `registerAuthRoutes`, the real
// `authMiddleware` mounted on /api, then `registerRoutes` — over a fake
// Supabase client and one in-memory storage per account.
//
// tests/helpers/route-harness.ts stands in for the auth middleware (every
// request is somebody), so it cannot show that a signed-out call is refused,
// that a cron route is reachable WITHOUT a session and gated by its secret, or
// what an admin-only route does for someone who is not an admin. This does.
//
// How a test file uses it (the two mocks must be in the test file — vitest
// hoists them — and this module imports nothing from server/ at load time, so
// the mock factories can import it):
//
//   vi.mock("@supabase/supabase-js", async () => {
//     const { fakeCreateClient } = await import("./helpers/full-stack");
//     return { createClient: fakeCreateClient };
//   });
//   vi.mock("../server/supabase-storage", async (original) => {
//     const { FakeSupabaseStorage } = await import("./helpers/full-stack");
//     return { ...(await original<any>()), SupabaseStorage: FakeSupabaseStorage };
//   });
//
// The storage is swapped at the CLASS the real `createScopedStorage` builds
// (a static import), not at `createScopedStorage` itself: the cron jobs reach
// that through `await import("./storage")`, three at once in the daily job,
// and vitest 4.1 hands a mocked module only to the first of several
// simultaneous dynamic imports (see guardSupabaseFetch below).
import type { Server } from "http";
import type { AddressInfo } from "net";

export interface FakeUser { id: string; email: string }

/** One recorded call on a fake table: `from(table)` and every step chained on it. */
export interface TableCall { table: string; ops: Array<{ op: string; args: any[] }> }

/** Everything the fake Supabase project holds. Reset with `resetBackend()`. */
export const backend = {
  /** access token → the user GoTrue would answer with. */
  tokens: new Map<string, FakeUser>(),
  /** refresh token → the session a refresh yields. */
  refreshTokens: new Map<string, { user: FakeUser; access_token: string; refresh_token: string; expires_at: number }>(),
  /** What `auth.admin.listUsers` answers (the accounts a cron visits). */
  users: [] as FakeUser[],
  listUsersError: null as null | { message: string },
  /** How many times the account list was asked for. */
  listUsersCalls: 0,
  /** Expired response-cache rows a sweep removes, and how many sweeps ran. */
  expiredCacheRows: 0,
  sweeps: 0,
  /** `auth.getUser` throws (GoTrue unreachable). */
  getUserThrows: false,
  /** Per-account storage, by user id. An account with none cannot be served. */
  storages: new Map<string, any>(),
  /** Every `createScopedStorage(userId)` call, in order. */
  scopedFor: [] as string[],
  /** Answers for `from(table)…` chains; default `{ data: [], error: null }`. */
  tableAnswer: (_call: TableCall): { data: any; error: any } => ({ data: [], error: null }),
  tableCalls: [] as TableCall[],
  /** Options each `createClient` was built with, and which client refreshed a session. */
  clients: [] as Array<{ options: any; refreshed: number }>,
};

export function resetBackend(): void {
  backend.tokens.clear();
  backend.refreshTokens.clear();
  backend.users = [];
  backend.listUsersError = null;
  backend.listUsersCalls = 0;
  backend.expiredCacheRows = 0;
  backend.sweeps = 0;
  backend.getUserThrows = false;
  backend.storages.clear();
  backend.scopedFor = [];
  backend.tableAnswer = () => ({ data: [], error: null });
  backend.tableCalls = [];
  backend.clients = [];
}

/** A PostgREST-style builder: every method chains, and awaiting it answers. */
function tableBuilder(table: string) {
  const call: TableCall = { table, ops: [] };
  backend.tableCalls.push(call);
  const builder: any = new Proxy(function () {}, {
    get(_t, prop: string) {
      if (prop === "then") {
        return (resolve: any, reject: any) => {
          try { resolve(backend.tableAnswer(call)); } catch (e) { reject(e); }
        };
      }
      return (...args: any[]) => { call.ops.push({ op: prop, args }); return builder; };
    },
  });
  return builder;
}

/** Stands in for `createClient` from @supabase/supabase-js. */
export function fakeCreateClient(_url?: string, _key?: string, options?: any) {
  const record = { options: options ?? null, refreshed: 0 };
  backend.clients.push(record);
  return {
    from: (table: string) => tableBuilder(table),
    // The shared sign-in limiter: never over the limit here.
    rpc: async () => ({ data: false, error: null }),
    auth: {
      getUser: async (token: string) => {
        if (backend.getUserThrows) throw new Error("GoTrue unreachable");
        const user = backend.tokens.get(token);
        return user ? { data: { user }, error: null } : { data: { user: null }, error: { message: "invalid JWT" } };
      },
      refreshSession: async ({ refresh_token }: { refresh_token: string }) => {
        record.refreshed++;
        const s = backend.refreshTokens.get(refresh_token);
        if (!s) return { data: { user: null, session: null }, error: { message: "Invalid Refresh Token: Already Used" } };
        return { data: { user: s.user, session: { access_token: s.access_token, refresh_token: s.refresh_token, expires_at: s.expires_at } }, error: null };
      },
      admin: {
        // What sign-out calls: the session behind this access token ends.
        signOut: async (token: string, scope: string) => {
          (backend as any).signedOut = [...((backend as any).signedOut ?? []), { token, scope }];
          return { data: null, error: null };
        },
        listUsers: async () => {
          backend.listUsersCalls++;
          return backend.listUsersError
            ? { data: null, error: backend.listUsersError }
            : { data: { users: backend.users }, error: null };
        },
      },
    },
  };
}

/** What `createScopedStorage(userId)` yields: the account's own in-memory storage. */
export function scopedStorageFor(userId: string) {
  backend.scopedFor.push(userId);
  const s = backend.storages.get(userId);
  if (!s) throw new Error(`no storage for user ${userId}`);
  return s;
}

/** The storage outside any account (no request context): holds nothing. */
const nobodyStorage: any = new Proxy({}, {
  get: (_t, prop: string) => {
    if (prop === "then") return undefined;
    // The one account-less job: expired response-cache rows removed by a sweep.
    if (prop === "sweepResponseCache") return async () => { backend.sweeps++; return backend.expiredCacheRows; };
    return async () => [];
  },
});

/** Stands in for the `SupabaseStorage` class: `new` yields the account's storage. */
export class FakeSupabaseStorage {
  constructor(_url: string, _key: string, userId?: string) {
    // The process-wide instance is built for "anonymous" (no request context).
    return userId && userId !== "anonymous" ? scopedStorageFor(userId) : nobodyStorage;
  }
}

/**
 * A storage double with explicit methods over a base double. `absent` names
 * methods the storage does NOT have (the base doubles answer any name with a
 * function, and a route that checks `typeof storage.x === "function"` needs to
 * see a storage without it).
 */
export function withMethods<T extends object>(base: T, methods: Record<string, any>, absent: string[] = []): any {
  return new Proxy(base, {
    get(target, prop: string) {
      if (absent.includes(prop)) return undefined;
      if (prop in methods) return methods[prop];
      return (target as any)[prop];
    },
    set(target, prop: string, value) {
      if (prop in methods) methods[prop] = value; else (target as any)[prop] = value;
      return true;
    },
  });
}

let userSeq = 0;
/** A token long enough for the middleware's "obviously bogus" check. */
export const tokenFor = (userId: string) => `token-${userId}-${"x".repeat(24)}`;

export interface Account { user: FakeUser; token: string; db: any; storage: any; auth: Record<string, string> }

/**
 * An account that can sign in: a user, a token GoTrue accepts, and its own
 * storage (the route harness's double, seeded with a Self profile so the
 * middleware's first-request gate has nothing to create).
 */
export async function addAccount(opts: { email?: string; seed?: Record<string, any>; methods?: Record<string, any>; absent?: string[]; storage?: any } = {}): Promise<Account> {
  const { makeFakeStorage } = await import("./route-harness");
  const n = ++userSeq;
  // A fresh id per account per run: the routes keep per-user rate limits and
  // caches in module-level maps.
  const user: FakeUser = { id: `00000000-0000-4000-8000-${String(Date.now() % 1e6).padStart(6, "0")}${String(n).padStart(6, "0")}`, email: opts.email ?? `user${n}@example.test` };
  const db: any = {
    profiles: [{ id: `self-${n}`, name: "Me", type: "self", fields: {}, tags: [] }],
    liabilityPayments: [], expenses: [], incomes: [], obligations: [], tasks: [], events: [], documents: [], trackers: [],
    getDocumentCalls: 0, bumpDataVersionCalls: 0, domainVersions: {}, lastBumpedDomains: [], preferences: {},
    ...(opts.seed || {}),
  };
  const base = opts.storage ?? makeFakeStorage(db);
  const storage = withMethods(base, opts.methods || {}, opts.absent || []);
  const token = tokenFor(user.id);
  backend.tokens.set(token, user);
  backend.storages.set(user.id, storage);
  return { user, token, db, storage, auth: { Authorization: `Bearer ${token}` } };
}

export interface FullStack {
  api: (method: string, path: string, body?: any, headers?: Record<string, string>) =>
    Promise<{ status: number; data: any; text: string }>;
  close: () => Promise<void>;
}

/** Boots the app the way server/index.ts does: auth routes, the gate, every route. */
export async function bootFullStack(): Promise<FullStack> {
  const express = (await import("express")).default;
  const { createServer } = await import("http");
  const { registerAuthRoutes, authMiddleware, clearTokenCache } = await import("../../server/auth");
  const { registerRoutes } = await import("../../server/routes");
  clearTokenCache();
  const app = express();
  app.use(express.json());
  registerAuthRoutes(app);
  app.use("/api", authMiddleware);
  const httpServer: Server = createServer(app);
  await registerRoutes(httpServer, app);
  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;
  return {
    api: async (method, path, body, headers = {}) => {
      const r = await fetch(`${base}${path}`, {
        method,
        headers: { "Content-Type": "application/json", "X-Timezone": "America/Los_Angeles", ...headers },
        body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
      });
      const text = await r.text();
      let data: any = null;
      try { data = text ? JSON.parse(text) : null; } catch { data = text; }
      return { status: r.status, data, text };
    },
    close: () => new Promise<void>((resolve) => httpServer.close(() => resolve())),
  };
}

/** The Supabase env the server reads; returns a function that puts it back. */
export function setSupabaseEnv(extra: Record<string, string | undefined> = {}): () => void {
  const next: Record<string, string | undefined> = {
    VITE_SUPABASE_URL: "https://example.supabase.co",
    SUPABASE_SERVICE_ROLE_KEY: "test-service-role-not-a-secret",
    VITE_SUPABASE_ANON_KEY: "test-anon-key-not-a-secret",
    SUPABASE_JWT_SECRET: undefined,
    ANTHROPIC_API_KEY: undefined,
    ...extra,
  };
  const prev: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(next)) {
    prev[k] = process.env[k];
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  return () => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  };
}

/**
 * Keeps every request for the fake Supabase project inside the process.
 *
 * vitest (4.1) hands the mocked @supabase/supabase-js only to the FIRST of
 * several dynamic imports made at the same moment; the others get the real
 * client. The daily maintenance job imports it from three jobs at once, so two
 * of them hold a real client pointed at the fake project URL. Their account
 * list is answered here from the same `backend` (and anything else for that
 * host is refused) — nothing leaves the machine either way.
 */
export function guardSupabaseFetch(): () => void {
  const real = globalThis.fetch;
  const host = "example.supabase.co";
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(typeof input === "string" || input instanceof URL ? input : input?.url);
    if (!url.includes(host)) return real(input, init);
    const json = (body: unknown, status: number) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
    if (/\/auth\/v1\/admin\/users(\?|$)/.test(url)) {
      backend.listUsersCalls++;
      return backend.listUsersError
        ? json({ code: 401, msg: backend.listUsersError.message }, 401)
        : json({ users: backend.users, aud: "authenticated" }, 200);
    }
    return json({ message: "not served by the test backend" }, 500);
  }) as typeof fetch;
  return () => { globalThis.fetch = real; };
}
