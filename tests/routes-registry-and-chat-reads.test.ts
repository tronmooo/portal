// Read routes (and one read-only POST) that no test drove
// (docs/WORKFLOW_MATRIX.md):
//
//   GET  /api/profile-types             GET /api/profile-types/:typeKey
//   GET  /api/assets/stale-valuations   GET /api/anomalies
//   GET  /api/chat/runs/:requestId      GET /api/chat/warmup
//   POST /api/search/ai
//
// The real routes over the real in-memory storage. Stood in at the boundary:
// the profile-type registry's database client, and the model's decision
// (`aiDecide`, which runs the caller's own fallback when there is no model).
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { startMemHarness, type MemHarness } from "./helpers/mem-route-harness";
import { makeFakeSupabase, type FakeSupabase } from "./helpers/fake-supabase";
import { currentMonthYM } from "../shared/spending-baseline";

const registry = vi.hoisted(() => ({ db: null as any, made: [] as any[] }));
vi.mock("@supabase/supabase-js", async (original) => {
  const real = await original<typeof import("@supabase/supabase-js")>();
  return { ...real, createClient: (...args: any[]) => { registry.made.push(args); return registry.db; } };
});

const decide = vi.hoisted(() => ({ answer: null as any, calls: [] as any[] }));
vi.mock("../server/ai-decide", async (original) => {
  const real = await original<typeof import("../server/ai-decide")>();
  return {
    ...real,
    aiDecide: async (opts: any) => {
      decide.calls.push(opts);
      if (decide.answer === null) return { value: await opts.fallback(), source: "ai-error-fallback", durationMs: 0, reason: "no provider available" };
      if (opts.validate && !opts.validate(decide.answer)) return { value: await opts.fallback(), source: "fallback", durationMs: 0, reason: "invalid answer" };
      return { value: decide.answer, source: "ai", durationMs: 0, reason: "ok" };
    },
  };
});

const ENV = ["VITE_SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "ANTHROPIC_API_KEY"] as const;
const saved: Record<string, string | undefined> = {};
let h: MemHarness;
let sb: FakeSupabase;
let quiet: Array<ReturnType<typeof vi.spyOn>>;

beforeEach(async () => {
  for (const k of ENV) { saved[k] = process.env[k]; delete process.env[k]; }
  decide.answer = null; decide.calls.length = 0;
  sb = makeFakeSupabase();
  registry.db = sb; registry.made.length = 0;
  quiet = [vi.spyOn(console, "error").mockImplementation(() => {}), vi.spyOn(console, "log").mockImplementation(() => {})];
  h = await startMemHarness();
});
afterEach(async () => {
  await h.close();
  for (const s of quiet) s.mockRestore();
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
});
const withRegistry = () => { process.env.VITE_SUPABASE_URL = "http://127.0.0.1:9"; process.env.SUPABASE_SERVICE_ROLE_KEY = "placeholder-not-a-key"; };
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);

describe("the profile-type registry", () => {
  const TYPES = [
    { type_key: "vehicle", label: "Vehicle", category: "assets", sort_order: 2 },
    { type_key: "pet", label: "Pet", category: "people", sort_order: 1 },
    { type_key: "property", label: "Property", category: "assets", sort_order: 1 },
  ];

  it("GET /api/profile-types lists the definitions by category, then order", async () => {
    withRegistry();
    sb.tables.profile_type_definitions = TYPES;
    const r = await h.api("GET", "/api/profile-types");
    expect(r.status).toBe(200);
    expect(r.data.map((t: any) => t.type_key)).toEqual(["property", "vehicle", "pet"]);
    expect(r.data[0]).toEqual({ type_key: "property", label: "Property", category: "assets", sort_order: 1 });
  });

  it("GET /api/profile-types: a failed read is an error without the database's text, not an empty registry (Rule 7)", async () => {
    withRegistry();
    sb.fail.profile_type_definitions = { message: "relation secret_internal_name does not exist" };
    const r = await h.api("GET", "/api/profile-types");
    expect(r.status).toBe(500);
    expect(Array.isArray(r.data)).toBe(false);
    expect(JSON.stringify(r.data)).not.toContain("secret_internal_name");
  });

  it("GET /api/profile-types/:typeKey returns that one definition; an unknown key is 404", async () => {
    withRegistry();
    sb.tables.profile_type_definitions = TYPES;
    const one = await h.api("GET", "/api/profile-types/vehicle");
    expect(one.status).toBe(200);
    expect(one.data).toEqual({ type_key: "vehicle", label: "Vehicle", category: "assets", sort_order: 2 });
    const none = await h.api("GET", "/api/profile-types/spaceship");
    expect(none.status).toBe(404);
    expect(none.data.type_key).toBeUndefined();
  });

  it("where there is no registry database, one definition is 501 'not available here' and no client is built", async () => {
    const r = await h.api("GET", "/api/profile-types/vehicle");
    expect(r.status).toBe(501);
    expect(typeof r.data.error).toBe("string");
    expect(registry.made).toEqual([]);
  });
});

describe("GET /api/assets/stale-valuations", () => {
  it("lists owned things never valued or valued over 30 days ago, oldest first — never a person, an account, or a fresh valuation", async () => {
    const mk = (data: any) => h.mem.createProfile(data);
    const never = await mk({ type: "vehicle", name: "Honda CR-V", fields: { currentValue: 18000 } });
    const old = await mk({ type: "property", name: "Home", fields: { currentValue: 500000, valuationDate: daysAgo(200) } });
    const older = await mk({ type: "investment", name: "Index fund", fields: { currentValue: 40000, lastValuedAt: daysAgo(400) } });
    await mk({ type: "asset", name: "Camera", fields: { currentValue: 900, valuationDate: daysAgo(3) } });
    await mk({ type: "person", name: "Jane", fields: {} });
    await mk({ type: "account", type_key: "checking", name: "Checking", fields: { accountKind: "checking", balance: 100 } });

    const r = await h.api("GET", "/api/assets/stale-valuations");
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    expect(r.data.totalCandidates).toBe(3);
    expect(r.data.stale.map((s: any) => s.id)).toEqual([never.id, older.id, old.id]);
    expect(r.data.stale[0]).toMatchObject({ name: "Honda CR-V", type: "vehicle", currentValue: 18000, lastValuedAt: null });
    expect(r.data.stale[1].ageDays).toBeGreaterThanOrEqual(399);
    expect(r.data.stale[1].reason).toMatch(/d since last valuation/);
    // With no model the order is the fixed rule's, and the answer says so.
    expect(r.data.source).not.toBe("ai");
  });

  it("keeps only the assets the model ranked that exist, in its order", async () => {
    const a = await h.mem.createProfile({ type: "vehicle", name: "Honda", fields: { currentValue: 1 } });
    const b = await h.mem.createProfile({ type: "property", name: "Home", fields: { currentValue: 2 } });
    decide.answer = { rankedIndices: [1, 9, 0], reasons: { "1": "a year of market drift" } };
    const r = await h.api("GET", "/api/assets/stale-valuations");
    expect(r.data.stale.map((s: any) => s.id)).toEqual([b.id, a.id]);
    expect(r.data.stale[0].reason).toBe("a year of market drift");
    expect(r.data.stale[1].reason).toBe("due");
    // The model sees names, types and ages — it is not asked to value anything.
    expect(decide.calls[0].task).toBe("asset-stale-rank");
  });

  it("with nothing due it says so; a failed read is an error (Rule 7)", async () => {
    await h.mem.createProfile({ type: "asset", name: "Camera", fields: { currentValue: 900, valuationDate: daysAgo(3) } });
    const none = await h.api("GET", "/api/assets/stale-valuations");
    expect(none.status).toBe(200);
    expect(none.data.stale).toEqual([]);
    expect(decide.calls).toEqual([]);
    h.mem.getProfiles = async () => { throw new Error("profiles unreachable"); };
    const failed = await h.api("GET", "/api/assets/stale-valuations");
    expect(failed.status).toBe(500);
    expect(typeof failed.data.error).toBe("string");
  });
});

describe("GET /api/anomalies", () => {
  const spend = (amount: number, category: string, date: string, description = "shop") =>
    h.mem.createExpense({ amount, category, description, date, linkedProfiles: [], tags: [] });

  it("an account with nothing unusual has none", async () => {
    const r = await h.api("GET", "/api/anomalies");
    expect(r.status).toBe(200);
    expect(r.data).toEqual({ anomalies: [] });
  });

  it("names a category whose week is far above its 90-day average, and one unusually large expense", async () => {
    for (let week = 2; week <= 12; week++) await spend(50, "food", daysAgo(week * 7));
    await spend(60, "food", daysAgo(3));
    await spend(900, "food", daysAgo(2), "Catering for the party");
    const r = await h.api("GET", "/api/anomalies");
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    const byId = Object.fromEntries(r.data.anomalies.map((a: any) => [a.id.replace(/-[0-9a-f-]{36}-\d+$/, ""), a]));
    expect(byId["spend-up-food"]).toMatchObject({ category: "spending", amount: 960 });
    expect(byId["spend-up-food"].title).toMatch(/food spending up \d+% this week/);
    const big = r.data.anomalies.find((a: any) => String(a.id).startsWith("big-expense-"));
    expect(big).toMatchObject({ category: "spending", amount: 900 });
    expect(big.detail).toContain("Catering for the party");
  });

  it("names a budget this month's spending has gone over", async () => {
    // "This month" as the route reads it (shared/spending-baseline).
    const month = currentMonthYM();
    const today = new Date().toLocaleDateString("en-CA");
    await h.mem.addBudget(month, "food", 100);
    await h.mem.addBudget(month, "transport", 500);
    await spend(150, "food", today);
    await spend(20, "transport", today);
    const r = await h.api("GET", "/api/anomalies");
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    const budget = r.data.anomalies.filter((a: any) => a.category === "budget");
    expect(budget).toHaveLength(1);
    expect(budget[0]).toMatchObject({ id: "budget-food", amount: 50, vsBaseline: 50 });
    expect(budget[0].title).toBe("food budget exceeded by 50%");
  });
});

describe("GET /api/chat/runs/:requestId", () => {
  const ID = "req-0123456789abcdef";

  it("answers a run's state: running, then completed with its result", async () => {
    await h.mem.upsertAiChatRun({ requestId: ID, status: "running", message: "log my run", turnId: "turn-1" });
    const running = await h.api("GET", `/api/chat/runs/${ID}`);
    expect(running.status).toBe(200);
    expect(running.data).toMatchObject({ requestId: ID, status: "running", turnId: "turn-1" });
    expect(running.data.result).toBeUndefined();
    expect(running.data.error).toBeUndefined();
    expect(running.headers["cache-control"]).toBe("no-store");

    await h.mem.upsertAiChatRun({ requestId: ID, status: "completed", result: { reply: "Logged 3 miles." } });
    const done = await h.api("GET", `/api/chat/runs/${ID}`);
    expect(done.data).toMatchObject({ status: "completed", result: { reply: "Logged 3 miles." } });
    expect(done.data.error).toBeUndefined();
  });

  it("a failed run carries its error and no result; a run left 'running' too long reads as failed", async () => {
    await h.mem.upsertAiChatRun({ requestId: ID, status: "failed", error: "The model timed out." });
    const failed = await h.api("GET", `/api/chat/runs/${ID}`);
    expect(failed.data).toMatchObject({ status: "failed", error: "The model timed out." });
    expect(failed.data.result).toBeUndefined();

    const stuck = "req-stuck-0123456789";
    await h.mem.upsertAiChatRun({ requestId: stuck, status: "running" });
    h.mem.aiChatRunStore.get(stuck).updatedAt = new Date(Date.now() - 7 * 60_000).toISOString();
    const stale = await h.api("GET", `/api/chat/runs/${stuck}`);
    expect(stale.status).toBe(200);
    expect(stale.data).toMatchObject({ status: "failed", error: "The request did not finish." });
    // Reading the state does not rewrite the run.
    expect(h.mem.aiChatRunStore.get(stuck).status).toBe("running");
  });

  it("an id of the wrong shape is 400, an unknown one is 404 'unknown' — never a made-up run", async () => {
    for (const bad of ["short", "has spaces in it", "x".repeat(129), "semi;colon-0123"]) {
      expect((await h.api("GET", `/api/chat/runs/${encodeURIComponent(bad)}`)).status, bad).toBe(400);
    }
    const none = await h.api("GET", "/api/chat/runs/req-nobody-knows-me");
    expect(none.status).toBe(404);
    expect(none.data.status).toBe("unknown");
    expect(none.data.result).toBeUndefined();
  });

  it("a failed read of the run is an error, not 'unknown' (Rule 7)", async () => {
    h.mem.getAiChatRun = async () => { throw new Error("runs unreachable"); };
    const r = await h.api("GET", `/api/chat/runs/${ID}`);
    expect(r.status).toBe(500);
    expect(r.data.status).toBeUndefined();
  });
});

describe("GET /api/chat/warmup", () => {
  it("answers ok and writes nothing", async () => {
    await h.mem.createTask({ title: "Keep me", priority: "low", linkedProfiles: [], tags: [] });
    const before = JSON.stringify({ tasks: await h.mem.getTasks(), profiles: await h.mem.getProfiles(), events: await h.mem.getEvents() });
    const r = await h.api("GET", "/api/chat/warmup");
    expect(r.status).toBe(200);
    expect(r.data.ok).toBe(true);
    expect(Math.abs(r.data.ts - Date.now())).toBeLessThan(60_000);
    expect(JSON.stringify({ tasks: await h.mem.getTasks(), profiles: await h.mem.getProfiles(), events: await h.mem.getEvents() })).toBe(before);
  });
});

describe("POST /api/search/ai", () => {
  const seed = async () => {
    const jane = await h.mem.createProfile({ type: "person", name: "Jane Doe", fields: {} });
    const car = await h.mem.createProfile({ type: "vehicle", name: "Honda CR-V", fields: {} });
    const janeDoc = await h.mem.createDocument({ name: "Jane passport", type: "passport", mimeType: "text/plain", fileData: "", linkedProfiles: [jane.id], tags: [] });
    const carDoc = await h.mem.createDocument({ name: "Honda registration", type: "registration", mimeType: "text/plain", fileData: "", linkedProfiles: [car.id], tags: [] });
    const before = JSON.stringify({ profiles: await h.mem.getProfiles(), documents: await h.mem.getDocuments() });
    return { jane, car, janeDoc, carDoc, before };
  };
  const same = async (before: string) => expect(JSON.stringify({ profiles: await h.mem.getProfiles(), documents: await h.mem.getDocuments() })).toBe(before);

  it("refuses an empty or over-long query before anything is read", async () => {
    await seed();
    for (const body of [{}, { query: "  " }, { query: 7 }, { query: "q".repeat(201) }]) {
      expect((await h.api("POST", "/api/search/ai", body)).status).toBe(400);
    }
    expect(decide.calls).toEqual([]);
  });

  it("with no model it still answers, by matching the words — and says it was not the AI", async () => {
    const s = await seed();
    const r = await h.api("POST", "/api/search/ai", { query: "honda" });
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    expect(r.data.source).not.toBe("ai");
    expect(r.data.totalScanned).toBe(4);
    expect(r.data.results.map((x: any) => [x.entity, x.id]).sort()).toEqual([["document", s.carDoc.id], ["profile", s.car.id]].sort());
    expect(r.data.results.every((x: any) => x.reason === "substring match")).toBe(true);
    await same(s.before); // a search writes nothing
  });

  it("searches only the kinds and the people asked for", async () => {
    const s = await seed();
    const docs = await h.api("POST", "/api/search/ai", { query: "honda", types: ["document"] });
    expect(docs.data.results.map((x: any) => x.id)).toEqual([s.carDoc.id]);
    expect(docs.data.totalScanned).toBe(2);
    const janes = await h.api("POST", "/api/search/ai", { query: "passport", profileIds: [s.jane.id] });
    expect(janes.data.results.map((x: any) => x.id)).toEqual([s.janeDoc.id]);
    // The model is shown only Jane's records.
    expect(decide.calls.at(-1).user).not.toContain("Honda");
    await same(s.before);
  });

  it("returns only records that exist, best first, and never more than asked for", async () => {
    const s = await seed();
    decide.answer = { matches: [{ idx: 1, score: 0.4, reason: "a car" }, { idx: 99, score: 1, reason: "made up" }, { idx: 3, score: 0.9, reason: "its registration" }, { idx: 0, score: 0.2, reason: "weak" }] };
    const r = await h.api("POST", "/api/search/ai", { query: "car paperwork", limit: 2 });
    expect(r.status).toBe(200);
    expect(r.data.source).toBe("ai");
    expect(r.data.results.map((x: any) => [x.id, x.score, x.reason])).toEqual([[s.carDoc.id, 0.9, "its registration"], [s.car.id, 0.4, "a car"]]);
  });

  it("an account with nothing to search says so without asking the model; a failed read is an error (Rule 7)", async () => {
    const empty = await h.api("POST", "/api/search/ai", { query: "anything" });
    expect(empty.status).toBe(200);
    expect(empty.data.results).toEqual([]);
    expect(decide.calls).toEqual([]);
    h.mem.getDocuments = async () => { throw new Error("documents unreachable"); };
    const failed = await h.api("POST", "/api/search/ai", { query: "anything" });
    expect(failed.status).toBe(500);
    expect(typeof failed.data.error).toBe("string");
  });
});
