// Every net-worth consumer agrees, because test data is left out in ONE place.
//
// 2026-12-01, production: the smoke account's net-worth tile read $175,000
// while the popup and the graph read $0 — three name-pattern classifiers
// (shared/test-data.ts, the name fallback in shared/domain/data-environment.ts
// and the client's "show test data" filter) applied to some figures and not
// others. Owner: "Test and production data must be distinguished using
// reliable structural metadata and enforced access boundaries, not naming
// conventions or string matching."
//
// Here one account holds ordinary rows, rows whose NAMES look like test data
// (they are the account's own and count), and rows marked
// data_environment = 'test' (they count nowhere). Through the REAL routes and
// the REAL SupabaseStorage (over an in-memory PostgREST,
// tests/helpers/fake-postgrest.ts), every consumer must give the same answer:
// the dashboard snapshot (and the Finance tab, which reads the same
// financeSnapshot), net-worth history's today, the AI's financial snapshot and
// /api/stats.
import express from "express";
import { createServer, type Server } from "http";
import type { AddressInfo } from "net";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { installFakePostgrest, FAKE_SUPABASE_URL, type FakePostgrest } from "./helpers/fake-postgrest";
import { requestStorageContext } from "../server/storage";
import { registerRoutes } from "../server/routes";
import { SupabaseStorage } from "../server/supabase-storage";
import { financialSnapshot } from "../server/ai-financial-snapshot";
import { resetDataEnvironmentColumnState } from "../server/storage-data-environment";

const USER = "22222222-2222-4222-8222-222222222222";
const TZ = "America/Los_Angeles";
const TODAY = new Date().toLocaleDateString("en-CA", { timeZone: TZ });
const CREATED = "2025-01-15T12:00:00Z";

const profile = (id: string, type: string, name: string, fields: Record<string, any>, env?: "test") => ({
  id, user_id: USER, type, name, fields, tags: [], documents: [], parent_profile_id: null,
  created_at: CREATED, updated_at: CREATED, deleted_at: null, data_environment: env ?? "production",
});
const expense = (id: string, description: string, amount: number, env?: "test") => ({
  id, user_id: USER, description, amount, category: "food", date: TODAY, linked_profiles: [], tags: [],
  created_at: `${TODAY}T08:00:00Z`, deleted_at: null, data_environment: env ?? "production",
});
const task = (id: string, title: string, env?: "test") => ({
  id, user_id: USER, title, status: "todo", priority: "medium", linked_profiles: [], tags: [],
  created_at: CREATED, deleted_at: null, data_environment: env ?? "production",
});

const SEED = {
  profiles: [
    profile("self-1", "self", "Me", {}),
    profile("car-1", "vehicle", "Car", { currentValue: 20_000 }),
    // The account's own row with a name the old heuristic called "test":
    // it is this account's, so it counts.
    profile("boat-1", "vehicle", "SMOKE_Boat", { currentValue: 5_000 }),
    // The explicit marker: never counted anywhere.
    profile("house-1", "property", "Test Child QA house", { currentValue: 300_000 }, "test"),
    profile("loan-1", "liability", "Marked Mortgage", { balance: 125_000 }, "test"),
  ],
  expenses: [
    expense("x1", "Groceries", 40),
    expense("x2", "QA TEST expense", 7),
    expense("x3", "Audit test", 500, "test"),
  ],
  tasks: [task("t1", "Water the plants"), task("t2", "Test QA task", "test")],
};

const EXPECTED_NET_WORTH = 25_000; // car + boat; the marked house and loan count nowhere
const EXPECTED_SPEND = 47; // groceries + the QA-named expense; the marked one counts nowhere

let pg: FakePostgrest;
let server: Server;
let base = "";

beforeAll(async () => {
  resetDataEnvironmentColumnState();
  pg = installFakePostgrest(SEED);
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).userId = USER;
    requestStorageContext.run(new SupabaseStorage(FAKE_SUPABASE_URL, "service-key-not-a-secret", USER) as any, () => next());
  });
  server = createServer(app);
  await registerRoutes(server, app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  pg.restore();
  await new Promise<void>((r) => server.close(() => r()));
});

async function get(path: string) {
  const r = await fetch(`${base}${path}`, { headers: { "X-Timezone": TZ } });
  const data = await r.json();
  expect(r.status, `${path}: ${JSON.stringify(data).slice(0, 300)}`).toBe(200);
  return data;
}

describe("one account, marked and unmarked rows: every consumer agrees", () => {
  it("the dashboard snapshot (and the Finance tab's financeSnapshot) counts only the account's unmarked rows", async () => {
    const dash = await get("/api/dashboard-enhanced");
    const fs = dash.financeSnapshot;
    expect(fs.totalAssetValue).toBe(EXPECTED_NET_WORTH);
    expect(fs.totalLiabilities).toBe(0);
    const names = [...(fs.assetBreakdown || []), ...(fs.liabilityBreakdown || [])].map((l: any) => l.name).sort();
    expect(names).toEqual(["Car", "SMOKE_Boat"]);
    expect(fs.totalMonthlySpend).toBe(EXPECTED_SPEND);
  });

  it("net-worth history's today is the same figure", async () => {
    const h = await get("/api/net-worth/history?lookbackDays=90");
    const today = (h.rows || []).find((r: any) => r.snapshotDate === TODAY) ?? h.rows?.[0];
    expect(today?.netWorth).toBe(EXPECTED_NET_WORTH);
  });

  it("the AI's financial snapshot, built from the same storage reads, is the same", async () => {
    const storage = new SupabaseStorage(FAKE_SUPABASE_URL, "service-key-not-a-secret", USER);
    const s = financialSnapshot({
      allProfiles: await storage.getProfiles(),
      obligations: [],
      expenses: await storage.getExpenses(),
      timezone: TZ,
    });
    expect(s.netWorth).toBe(EXPECTED_NET_WORTH);
    expect(s.thisMonthSpend).toBe(EXPECTED_SPEND);
  });

  it("/api/stats counts what the lists show", async () => {
    const stats = await get("/api/stats");
    expect(stats.monthlySpend).toBe(EXPECTED_SPEND);
    const expenses = await get("/api/expenses");
    expect(expenses.map((e: any) => e.id).sort()).toEqual(["x1", "x2"]);
    const tasks = await get("/api/tasks");
    expect(tasks.map((t: any) => t.id)).toEqual(["t1"]);
    if (typeof stats.totalProfiles === "number") expect(stats.totalProfiles).toBe(3);
  });
});
