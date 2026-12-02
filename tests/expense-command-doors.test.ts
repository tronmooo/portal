// Remediation register F62: an expense is created by ONE command
// (server/commands/expense.ts), whichever door it came through.
//
// The same purchase is sent through chat's `create_expense` tool and through
// the command as the form's route calls it, against one strict storage double,
// and what reaches storage is compared field by field. The inputs are the ones
// the doors used to disagree on: float noise in the amount, markup in the
// text, a payment tag naming no payment, a category spelled another way.
// (The stored rows themselves are checked on real Postgres by
// tests/isolated/storage-conformance.ts, section "expenses".)
import { describe, it, expect, beforeEach, vi } from "vitest";

const h = vi.hoisted(() => ({ written: [] as any[], seq: 0 }));

vi.mock("../server/storage", () => {
  const SELF = { id: "p-self", type: "self", name: "Sam", fields: {}, tags: [] };
  const impl: Record<string, any> = {
    _timezone: "America/Chicago",
    getProfiles: async () => [SELF],
    getSelfProfile: async () => SELF,
    getExpenses: async () => h.written,
    createExpense: async (data: any) => { const row = { id: `e${++h.seq}`, ...data }; h.written.push(row); return row; },
  };
  const storage = (globalThis as any).strictDouble(impl, {
    name: "expense-command-doors",
    // The payment-tag check looks for the payment a tag names: there are none here.
    empty: ["getLiabilityPayments", "getAllLiabilityPayments", "getObligations", "getAssetPartyLinks", "getLiabilityProfileLinks"],
    noop: ["enableRequestMemo", "clearRequestMemo", "disableRequestMemo"],
  });
  return { storage };
});
vi.mock("@anthropic-ai/sdk", () => ({ default: class { messages = { create: async () => ({ content: [] }) }; } }));

let executeTool: (name: string, input: any, userId?: string) => Promise<any>;
let createExpense: typeof import("../server/commands/expense").createExpense;
let storage: any;

beforeEach(async () => {
  h.written.length = 0; h.seq = 0;
  ({ executeTool } = await import("../server/ai-engine"));
  ({ createExpense } = await import("../server/commands/expense"));
  ({ storage } = await import("../server/storage"));
});

/** What storage was handed, without the fields that name the request or the row. */
const stored = (row: any) => {
  const { id, __requestId, __operationId, source, ...rest } = row;
  return rest;
};

// Every case names its category. How a category is CHOSEN when none is given
// still differs by door (the form asks a model, chat matches keywords and the
// owner's type, a document uses what it extracted): that is an open question
// for the owner, recorded on F62 in the remediation register, not something
// this test settles.
const CASES: Array<{ name: string; input: Record<string, any> }> = [
  { name: "float noise in the amount", input: { amount: 0.1 + 0.2, description: "Parking meter", category: "transport", date: "2026-11-03" } },
  { name: "markup in the description and vendor", input: { amount: 12, description: "Lunch<script>alert(1)</script>", vendor: "Deli<iframe src=x></iframe>", category: "food", date: "2026-11-03" } },
  { name: "a payment tag that names no payment", input: { amount: 40, description: "Phone case", tags: ["payment:11111111-1111-4111-8111-111111111111", "phone"], category: "shopping", date: "2026-11-03" } },
  { name: "a category spelled another way", input: { amount: 18, description: "Bus pass", category: "Transportation", date: "2026-11-03" } },
  { name: "no date: today in the person's zone", input: { amount: 5, description: "Coffee beans", category: "food" } },
];

describe("the same expense through chat and through the form's command is the same write", () => {
  for (const c of CASES) {
    it(c.name, async () => {
      const viaChat = await executeTool("create_expense", { ...c.input, __userMessage: `I spent ${c.input.amount} on ${c.input.description}` }, "u1");
      expect(viaChat?.error, `chat refused: ${viaChat?.error}`).toBeUndefined();
      const viaForm = await createExpense({ storage, timezone: "America/Chicago", source: "form" }, { ...c.input, linkedProfiles: [] });
      expect(viaForm.ok, `the command refused: ${(viaForm as any).error}`).toBe(true);
      expect(h.written).toHaveLength(2);
      expect(stored(h.written[0])).toEqual(stored(h.written[1]));
    });
  }

  it("what each door stores is cleaned, in cents, and carries no ghost payment tag", async () => {
    await executeTool("create_expense", { amount: 0.1 + 0.2, description: "Tea<script>x</script>", tags: ["payment:11111111-1111-4111-8111-111111111111", "tea"], date: "2026-11-03", __userMessage: "tea" }, "u1");
    expect(h.written).toHaveLength(1);
    expect(h.written[0].amount).toBe(0.3);
    expect(h.written[0].description).toBe("Tea");
    expect(h.written[0].tags).toEqual(["tea"]);
  });

  it("an amount neither door accepts is refused by both, and nothing is written", async () => {
    for (const amount of [0, -4, 1e10, 1.005]) {
      const viaChat = await executeTool("create_expense", { amount, description: "Nope", __userMessage: "nope" }, "u1");
      expect(viaChat?.error, `chat accepted ${amount}`).toBeTruthy();
      const viaForm = await createExpense({ storage, timezone: "America/Chicago", source: "form" }, { amount, description: "Nope" });
      expect(viaForm.ok, `the command accepted ${amount}`).toBe(false);
    }
    expect(h.written).toHaveLength(0);
  });
});

// Until a lint rule can say it (remediation register F99), this holds the
// consolidation: an expense is written through the command. The callers listed
// here are the app's own pipelines and imports that have not moved yet; the
// list only shrinks, and a new direct write anywhere else fails.
describe("an expense is written through the one command", () => {
  it("no server file outside the allowlist calls storage.createExpense directly", async () => {
    const { readdirSync, readFileSync, statSync } = await import("node:fs");
    const path = await import("node:path");
    const root = path.resolve(__dirname, "../server");
    const NOT_YET_MOVED: Record<string, number> = {
      "asset-purchase.ts": 1, "finance-import.ts": 1, "liability-payments.ts": 2, "routes.ts": 2,
    };
    const OWNERS = new Set(["commands/expense.ts", "storage.ts", "supabase-storage.ts"]);
    const found: Record<string, number> = {};
    const walk = (dir: string) => {
      for (const f of readdirSync(dir)) {
        const full = path.join(dir, f);
        if (statSync(full).isDirectory()) { walk(full); continue; }
        if (!f.endsWith(".ts")) continue;
        const rel = path.relative(root, full).replace(/\\/g, "/");
        if (OWNERS.has(rel)) continue;
        const calls = (readFileSync(full, "utf8").match(/\b(?:storage|store|s|ctx\.storage)\.createExpense\(/g) || []).length;
        if (calls) found[rel] = calls;
      }
    };
    walk(root);
    for (const [file, n] of Object.entries(found)) {
      expect(NOT_YET_MOVED[file] ?? 0, `${file} writes an expense directly ${n} time(s): call createExpense from server/commands/expense.ts`).toBeGreaterThanOrEqual(n);
    }
  });
});
