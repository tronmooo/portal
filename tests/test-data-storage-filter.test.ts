// The ONE test-data filter: the storage read layer leaves rows whose
// data_environment is 'test' out of EVERY read of a person-record table
// (server/storage-data-environment.ts), through the real supabase-js client
// over an in-memory PostgREST (tests/helpers/fake-postgrest.ts).
//
// Owner, 2026-12-01: "Test and production data must be distinguished using
// reliable structural metadata … not naming conventions or string matching."
// So: the marker column decides, a name never does, and before the migration
// adds the column every row reads as production (the feature keeps working).
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createClient } from "@supabase/supabase-js";
import { installFakePostgrest, FAKE_SUPABASE_URL, type FakePostgrest } from "./helpers/fake-postgrest";
import { productionRowsOnly, resetDataEnvironmentColumnState, DATA_ENVIRONMENT_TABLES } from "../server/storage-data-environment";
import { SupabaseStorage } from "../server/supabase-storage";

const USER = "11111111-1111-4111-8111-111111111111";
const expense = (id: string, description: string, env?: "production" | "test") => ({
  id, user_id: USER, description, amount: 10, category: "food", date: "2026-11-20",
  linked_profiles: [], tags: [], deleted_at: null, created_at: "2026-11-20T10:00:00Z",
  ...(env ? { data_environment: env } : {}),
});

let pg: FakePostgrest;
beforeEach(() => { resetDataEnvironmentColumnState(); });
afterEach(() => { pg?.restore(); });

function client() {
  return productionRowsOnly(createClient(FAKE_SUPABASE_URL, "service-key-not-a-secret", { auth: { persistSession: false } }));
}

describe("productionRowsOnly — every read of a marked table", () => {
  beforeEach(() => {
    pg = installFakePostgrest({
      expenses: [
        expense("e1", "Groceries", "production"),
        expense("e2", "Audit test", "test"),
        // A name that LOOKS like test data is a row like any other.
        expense("e3", "SMOKE_Coffee", "production"),
      ],
      preferences: [{ user_id: USER, key: "k", value: "v", data_environment: "test" }],
    });
  });

  it("lists leave the marked row out and keep a test-looking name", async () => {
    const { data, error } = await client().from("expenses").select("*").eq("user_id", USER);
    expect(error).toBeNull();
    expect((data || []).map((r: any) => r.id).sort()).toEqual(["e1", "e3"]);
    // The condition is in the query itself, not only applied afterwards.
    expect(pg.requests.at(-1)!.query).toContain("data_environment=neq.test");
  });

  it("a count and a single read cannot reach the marked row", async () => {
    const { count } = await client().from("expenses").select("id", { count: "exact", head: true }).eq("user_id", USER);
    expect(count).toBe(2);
    const one = await client().from("expenses").select("*").eq("id", "e2").maybeSingle();
    expect(one.data).toBeNull();
    const single = await client().from("expenses").select("*").eq("id", "e2").single();
    expect(single.data).toBeNull();
    expect(single.error).toBeTruthy();
  });

  it("writes are untouched, and tables without the marker are not filtered", async () => {
    await client().from("expenses").update({ amount: 11 }).eq("id", "e2");
    expect(pg.tables.expenses.find((r) => r.id === "e2")!.amount).toBe(11);
    const prefs = await client().from("preferences").select("*").eq("user_id", USER);
    expect(prefs.data).toHaveLength(1);
    expect(DATA_ENVIRONMENT_TABLES.has("preferences")).toBe(false);
  });
});

describe("before the migration: the column is missing", () => {
  it("reads every row as production, once retried, and stops asking for a while", async () => {
    pg = installFakePostgrest({ expenses: [expense("e1", "Groceries"), expense("e2", "Lunch")] });
    pg.missingColumns.add("expenses.data_environment");
    const first = await client().from("expenses").select("*").eq("user_id", USER);
    expect(first.error).toBeNull();
    expect(first.data).toHaveLength(2);
    const before = pg.requests.length;
    const again = await client().from("expenses").select("*").eq("user_id", USER);
    expect(again.data).toHaveLength(2);
    expect(pg.requests.length - before).toBe(1); // no failed attempt the second time
    expect(pg.requests.at(-1)!.query).not.toContain("data_environment");
  });

  it("any other error is still an error (Rule 7)", async () => {
    pg = installFakePostgrest({ expenses: [expense("e1", "Groceries")] });
    pg.missingColumns.add("expenses.user_id");
    const r = await client().from("expenses").select("*").eq("user_id", USER);
    expect(r.error).toBeTruthy();
    expect(r.data).toBeNull();
  });
});

describe("the real SupabaseStorage reads through it", () => {
  it("getExpenses leaves the marked row out", async () => {
    pg = installFakePostgrest({ expenses: [expense("e1", "Groceries", "production"), expense("e2", "QA TEST expense", "test")] });
    const storage = new SupabaseStorage(FAKE_SUPABASE_URL, "service-key-not-a-secret", USER);
    const rows = await storage.getExpenses();
    expect(rows.map((r) => r.id)).toEqual(["e1"]);
  });
});
