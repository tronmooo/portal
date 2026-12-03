// Remediation register F64: an income is created by ONE command
// (server/commands/income.ts), whichever door it came through.
//
// The same income is sent through chat's `log_income` tool and through the
// command as the form's route calls it, against one strict storage double;
// what reaches storage is compared field by field. The inputs are the ones the
// doors used to disagree on: markup in the name, an amount over the ceiling or
// finer than a cent, a pay schedule the app does not know, a one-time income
// with no date. (The stored rows are checked on real Postgres by
// tests/isolated/storage-conformance.ts, section "incomes".)
import { describe, it, expect, beforeEach, vi } from "vitest";
import { getUserToday } from "../shared/timezone";

const h = vi.hoisted(() => ({ written: [] as any[], seq: 0 }));
const TZ = "America/Chicago";

vi.mock("../server/storage", () => {
  const SELF = { id: "p-self", type: "self", name: "Sam", fields: {}, tags: [] };
  const impl: Record<string, any> = {
    _timezone: "America/Chicago",
    getProfiles: async () => [SELF],
    getSelfProfile: async () => SELF,
    getIncomes: async () => [],
    createIncome: async (data: any) => { const row = { id: `i${++h.seq}`, ...data }; h.written.push(row); return row; },
    linkProfileTo: async () => undefined,
  };
  const storage = (globalThis as any).strictDouble(impl, {
    name: "income-command-doors",
    noop: ["enableRequestMemo", "clearRequestMemo", "disableRequestMemo"],
  });
  return { storage };
});
vi.mock("@anthropic-ai/sdk", () => ({ default: class { messages = { create: async () => ({ content: [] }) }; } }));

let executeTool: (name: string, input: any, userId?: string) => Promise<any>;
let createIncome: typeof import("../server/commands/income").createIncome;
let storage: any;

beforeEach(async () => {
  h.written.length = 0; h.seq = 0;
  ({ executeTool } = await import("../server/ai-engine"));
  ({ createIncome } = await import("../server/commands/income"));
  ({ storage } = await import("../server/storage"));
});

const stored = (row: any) => { const { id, __allowDuplicate, ...rest } = row; return rest; };
const ctx = () => ({ storage, timezone: TZ, source: "form" as const });

describe("the same income through chat and through the form's command is the same write", () => {
  const CASES: Array<{ name: string; chat: Record<string, any>; form: Record<string, any> }> = [
    { name: "a one-time income on a day", chat: { source: "Sold the bike", amount: 250, date: "2026-11-12" }, form: { description: "Sold the bike", amount: 250, frequency: "once", date: "2026-11-12" } },
    { name: "markup in the name", chat: { source: "Bonus<script>alert(1)</script>", amount: 500, date: "2026-11-12" }, form: { description: "Bonus<script>alert(1)</script>", amount: 500, frequency: "once", date: "2026-11-12" } },
    { name: "a schedule in another spelling is stored canonical", chat: { source: "Acme", amount: 2100, frequency: "bi-weekly", date: "2026-11-13" }, form: { description: "Acme", amount: 2100, frequency: "bi-weekly", date: "2026-11-13" } },
    { name: "a one-time income with no date is received today", chat: { source: "Refund", amount: 40 }, form: { description: "Refund", amount: 40, frequency: "once" } },
  ];
  for (const c of CASES) {
    it(c.name, async () => {
      const viaChat = await executeTool("log_income", { ...c.chat, forProfile: "me", __userMessage: `I got paid: ${c.chat.source}` }, "u1");
      expect(viaChat?.error, `chat refused: ${viaChat?.error}`).toBeUndefined();
      const viaForm = await createIncome(ctx(), { ...c.form, linkedProfiles: h.written[0]?.linkedProfiles ?? [] });
      expect(viaForm.ok, `the command refused: ${(viaForm as any).error}`).toBe(true);
      expect(h.written).toHaveLength(2);
      expect(stored(h.written[0])).toEqual(stored(h.written[1]));
    });
  }

  it("what is stored is cleaned, in whole cents, canonical, and dated when it is a one-time income", async () => {
    await createIncome(ctx(), { description: "Bonus<script>x</script>", amount: "500.50", frequency: "Fortnightly" });
    await createIncome(ctx(), { description: "Refund", amount: 40, frequency: "once" });
    expect(h.written[0]).toMatchObject({ description: "Bonus", amount: 500.5, frequency: "biweekly", category: "salary" });
    expect(h.written[0].date).toBeUndefined();
    expect(h.written[1].date).toBe(getUserToday(TZ));
  });

  it("a pay schedule the app does not know is refused by BOTH doors; chat used to store a one-time income", async () => {
    const viaChat = await executeTool("log_income", { source: "Acme", amount: 2100, frequency: "every blue moon", forProfile: "me", __userMessage: "Acme pays me 2100 every blue moon" }, "u1");
    expect(String(viaChat?.error)).toMatch(/Unknown frequency "every blue moon"/);
    const viaForm = await createIncome(ctx(), { description: "Acme", amount: 2100, frequency: "every blue moon" });
    expect(viaForm).toMatchObject({ ok: false, status: 400 });
    expect(h.written).toHaveLength(0);
  });

  it("an amount over the ceiling or finer than a cent is refused by BOTH doors", async () => {
    for (const amount of [1e10, 12.345]) {
      const viaChat = await executeTool("log_income", { source: "Odd", amount, date: "2026-11-12", forProfile: "me", __userMessage: "I got paid" }, "u1");
      expect(viaChat?.error, `chat accepted ${amount}`).toBeTruthy();
      const viaForm = await createIncome(ctx(), { description: "Odd", amount, frequency: "once", date: "2026-11-12" });
      expect(viaForm.ok, `the command accepted ${amount}`).toBe(false);
    }
    expect(h.written).toHaveLength(0);
  });

  it("what is not an income is refused and nothing is written", async () => {
    for (const input of [{ description: "", amount: 5 }, { description: "<script>x</script>", amount: 5 }, { description: "Pay" }, { description: "Pay", amount: [5] }, { description: "Pay", amount: true }, { description: "Pay", amount: -5 }, { description: "Pay", amount: 5, date: "next week" }, { description: "Pay", amount: 5, frequency: 7 }, { description: "Pay", amount: 5, tags: "salary" }, { description: "Pay", amount: 5, linkedProfiles: "p-self" }]) {
      const r = await createIncome(ctx(), input as any);
      expect(r.ok, `accepted ${JSON.stringify(input)}`).toBe(false);
    }
    expect(h.written).toHaveLength(0);
  });

  it("the submission's key rides to storage, and a replay is said", async () => {
    storage.createIncome = async (data: any) => { h.written.push(data); return { id: "i-first", ...data, __replayed: true }; };
    const r = await createIncome({ ...ctx(), idempotencyKey: "k-1" }, { description: "Pay", amount: 5 });
    expect(r).toMatchObject({ ok: true, replayed: true });
    expect(h.written[0].__requestId).toBe("k-1");
    expect((r as any).income.__replayed).toBeUndefined();
  });
});

// Until a lint rule can say it (remediation register F99).
describe("an income is written through the one command", () => {
  it("no server file calls storage.createIncome directly", async () => {
    const { readdirSync, readFileSync, statSync } = await import("node:fs");
    const path = await import("node:path");
    const root = path.resolve(__dirname, "../server");
    const OWNERS = new Set(["commands/income.ts", "storage.ts", "supabase-storage.ts"]);
    const found: string[] = [];
    const walk = (dir: string) => {
      for (const f of readdirSync(dir)) {
        const full = path.join(dir, f);
        if (statSync(full).isDirectory()) { walk(full); continue; }
        if (!f.endsWith(".ts")) continue;
        const rel = path.relative(root, full).replace(/\\/g, "/");
        if (OWNERS.has(rel)) continue;
        const calls = (readFileSync(full, "utf8").match(/\b(?:storage|store|s|ctx\.storage)\.createIncome\(/g) || []).length;
        if (calls) found.push(`${rel} (${calls})`);
      }
    };
    walk(root);
    expect(found, "call createIncome from server/commands/income.ts").toEqual([]);
  });
});
