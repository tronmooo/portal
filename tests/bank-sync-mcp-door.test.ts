// The door an outside app uses: the three bank-sync tools run through
// runToolDirect (M1) — input validation, the write envelope, the action ledger —
// and answer with Portol's own counts.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { readFileSync } from "fs";
import { join } from "path";
import { makeFakeSupabase, type FakeSupabase } from "./helpers/fake-supabase";

let db: FakeSupabase;
vi.mock("../server/stripe-config", async (orig) => ({ ...(await orig() as any), getFinanceDb: () => db }));

import { MemStorage, requestStorageContext } from "../server/storage";
import { runToolDirect, TOOL_DEFINITIONS, READ_ONLY_TOOLS } from "../server/ai-engine";
import { buildMcpCatalog } from "../server/mcp-server";

let store: MemStorage;
const run = <T,>(fn: () => Promise<T>) => requestStorageContext.run(store as any, fn);

beforeEach(async () => {
  store = new MemStorage();
  await store.createProfile({ name: "Me", type: "self", fields: {} } as any);
  db = makeFakeSupabase();
  db.autoId.add("financial_transactions");
});

describe("the bank-sync tools over MCP", () => {
  it("are listed to outside apps and kept out of Portol's own chat tool list", async () => {
    const catalog = buildMcpCatalog(TOOL_DEFINITIONS as any, READ_ONLY_TOOLS);
    const byName = new Map(catalog.map((t: any) => [t.name, t]));
    // Listed (core), so the prompt's tool names resolve without a search.
    for (const n of ["portol_finance_sync_state", "portol_import_accounts", "portol_import_transactions"]) expect(byName.get(n)?.core, n).toBe(true);
    expect(byName.get("portol_finance_sync_state")?.readOnly).toBe(true);
    expect(byName.get("portol_import_transactions")?.readOnly).toBe(false);
    // Portol's own chat model is never offered them.
    const engine = readFileSync(join(__dirname, "../server/ai-engine.ts"), "utf8");
    expect(engine).toMatch(/TOOL_DEFINITIONS\.filter\(\(?t[^)]*\)? => !BANK_SYNC_TOOL_NAMES\.has\(t\.name\)\)/);
    expect(READ_ONLY_TOOLS.has("finance_sync_state")).toBe(true);
    expect(READ_ONLY_TOOLS.has("import_accounts")).toBe(false);
    expect(READ_ONLY_TOOLS.has("import_transactions")).toBe(false);
    expect(TOOL_DEFINITIONS.filter((t: any) => /^(finance_sync_state|import_accounts|import_transactions)$/.test(t.name))).toHaveLength(3);
  });

  it("state → accounts → transactions: one sync, answered with stored counts", async () => {
    const state = await run(() => runToolDirect("finance_sync_state", {}, "user-1"));
    expect(state).toMatchObject({ connected: false, transactions_stored: 0, counts_in_portol_figures: true });
    expect(state.window_start).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const today: string = state.today;

    const accounts = await run(() => runToolDirect("import_accounts", {
      accounts: [{ external_id: "acc-1", account_name: "Checking", type: "depository", subtype: "checking", last_four: "1234", current: 1000 }],
    }, "user-1"));
    const a = accounts.result ?? accounts;
    expect(a.error, JSON.stringify(accounts)).toBeUndefined();
    expect(a).toMatchObject({ created: 1, rejected: 0 });
    expect(typeof a.sync_run_id).toBe("string");

    const page = await run(() => runToolDirect("import_transactions", {
      sync_run_id: a.sync_run_id, window_start: state.window_start, window_end: today, final: true,
      transactions: [
        { external_id: "t1", account_external_id: "acc-1", date: today, amount: 12.5, merchant_name: "Cafe", category: "FOOD_AND_DRINK" },
        { external_id: "t2", account_external_id: "acc-1", date: today },
      ],
    }, "user-1"));
    const p = page.result ?? page;
    expect(p.error, JSON.stringify(page)).toBeUndefined();
    expect(p).toMatchObject({ inserted: 1, updated: 0, rejected: 1 });
    expect(p.rejected_reasons[0]).toMatchObject({ index: 1, external_id: "t2" });
    expect(db.tables.financial_transactions).toHaveLength(1);
    expect(await store.getExpenses()).toHaveLength(1);

    const after = await run(() => runToolDirect("finance_sync_state", {}, "user-1"));
    expect(after).toMatchObject({ connected: true, transactions_stored: 1 });
    expect(after.known_accounts).toEqual([expect.objectContaining({ external_id: "acc-1", last_four: "1234" })]);
  });

  it("a bad call is an error the app can read, and stores nothing", async () => {
    const r = await run(() => runToolDirect("import_transactions", { sync_run_id: "nope", window_start: "2026-12-01", window_end: "2026-12-05", transactions: [] }, "user-1"));
    const body = r.result ?? r;
    expect(JSON.stringify(body)).toMatch(/sync_run_id|import_accounts/);
    expect(body.error ?? r.error).toBeTruthy();
    expect(db.tables.financial_transactions ?? []).toHaveLength(0);
  });
});
