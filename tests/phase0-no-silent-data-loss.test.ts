// Phase 0 of the architectural remediation (docs/architecture/DIAGNOSIS.md):
// stop silent data loss. Each block names the register finding it holds.
// The storage half of F11/F13/F14 is proven against real Postgres by
// tests/isolated/storage-conformance.ts; this file holds what can be shown
// without a database, through the real routes and the real helper.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { startHarness, makeFakeStorage, type Harness } from "./helpers/route-harness";
import { withUserLock, LockBusyError } from "../server/user-lock";

describe("F56/F57: a chat turn that fails writes nothing and says so", () => {
  let h: Harness;
  const savedKey = process.env.ANTHROPIC_API_KEY;
  beforeEach(async () => {
    delete process.env.ANTHROPIC_API_KEY; // the model is down: every turn that needs it fails
    h = await startHarness({ profiles: [{ id: "me", type: "self", name: "Sam", fields: {}, tags: [] }] });
  });
  afterEach(async () => { await h.close(); if (savedKey) process.env.ANTHROPIC_API_KEY = savedKey; });

  // Each of these used to be guessed from keywords by fallbackParse and
  // written straight to storage: an expense for the first number in the
  // sentence, a task for anything starting "remind", a tracker for "track …".
  for (const [message, list] of [
    ["I spent $50 on lunch and then $20 on gas", "expenses"],
    ["bought 3 tickets for $240", "expenses"],
    ["remind me to call the dentist", "tasks"],
    ["task: renew the car registration", "tasks"],
    ["track my reading minutes", "trackers"],
  ] as const) {
    it(`"${message}" creates nothing in ${list}`, async () => {
      const before = (h.db as any)[list]?.length ?? 0;
      const r = await h.api("POST", "/api/chat", { message });
      expect(r.status).toBe(200);
      expect((h.db as any)[list]?.length ?? 0).toBe(before);
      expect(String(r.data?.reply || "")).not.toMatch(/Logged expense|Created task|Created a new tracker/i);
    });
  }

  it("the reply says nothing was saved; it does not offer keyword commands that write unchecked", async () => {
    const r = await h.api("POST", "/api/chat", { message: "I spent $50 on lunch and then $20 on gas" });
    expect(String(r.data?.reply || "")).toMatch(/nothing was saved/i);
  });
});

describe("F56: what a turn saved before it failed is reported, with its manifest", () => {
  it("lists the saved operations and carries the mutations; an untouched turn reports none", async () => {
    const { failedTurnReply } = await import("../server/ai-engine");
    const partial = {
      actions: [{ type: "log_expense", category: "finance", data: { amount: 12 } }] as any[],
      results: [{ id: "e1" }],
      operations: [
        { index: 0, raw: "lunch $12", tool: "create_expense", status: "ok" },
        { index: 1, raw: "gas $20", tool: "create_expense", status: "failed", error: "boom" },
      ] as any[],
      mutations: [{ op: "create", domains: ["expenses"], entity: "expense", id: "e1" }] as any[],
    };
    const out = await failedTurnReply("lunch $12 and gas $20", partial);
    expect(out.reply).toMatch(/One change was saved/);
    expect(out.reply).toMatch(/nothing else was/);
    expect(out.operations).toHaveLength(2);
    expect(out.mutations).toEqual(partial.mutations);
    expect(out.results).toEqual([{ id: "e1" }]);
  });
});

describe("F17: server-owned preference rows cannot be written through the generic route", () => {
  let h: Harness;
  beforeEach(async () => { h = await startHarness({}); });
  afterEach(async () => { await h.close(); });

  for (const key of ["lock:liability-payment:abc", "budget:2026-12", "budget-drop:2026-12:x", "valuation:abc", "valuation-history:abc", "valuation-understanding:abc", "profile_ai_abc", "imported-backup:abc"]) {
    it(`PUT ${key} is refused and stores nothing`, async () => {
      const r = await h.api("PUT", `/api/preferences/${encodeURIComponent(key)}`, { value: "{}" });
      expect(r.status).toBe(400);
      expect(Object.prototype.hasOwnProperty.call(h.db.preferences || {}, key)).toBe(false);
    });
  }
  it("an ordinary setting is still saved", async () => {
    const r = await h.api("PUT", "/api/preferences/dashboard_layout", { value: "[]" });
    expect(r.status).toBe(200);
    expect(h.db.preferences!.dashboard_layout).toBe("[]");
  });
});

describe("F10/F12: the one lock helper fails closed", () => {
  const store = (over: Record<string, any>) => ({ ...makeFakeStorage({} as any), ...over }) as any;

  it("runs the work under the lock and releases it", async () => {
    const calls: string[] = [];
    const s = store({ acquireUserLock: async () => { calls.push("acquire"); return true; }, releaseUserLock: async () => { calls.push("release"); } });
    const out = await withUserLock(s, "x", { ttlMs: 1000, waitMs: 50 }, async () => { calls.push("work"); return 7; });
    expect(out).toBe(7);
    expect(calls).toEqual(["acquire", "work", "release"]);
  });
  it("does not run the work when the lock is never granted", async () => {
    let ran = false;
    const s = store({ acquireUserLock: async () => false, releaseUserLock: async () => { throw new Error("released a lock it never held"); } });
    await expect(withUserLock(s, "x", { ttlMs: 1000, waitMs: 40, everyMs: 5 }, async () => { ran = true; })).rejects.toBeInstanceOf(LockBusyError);
    expect(ran).toBe(false);
  });
  // The old loops tested truthiness: a double that answered [] or undefined
  // (as five test proxies did for any unknown method) counted as "held".
  for (const notALock of [[], undefined, null, "yes", 1, {}]) {
    it(`treats ${JSON.stringify(notALock)} as NOT holding the lock`, async () => {
      let ran = false;
      const s = store({ acquireUserLock: async () => notALock, releaseUserLock: async () => {} });
      await expect(withUserLock(s, "x", { ttlMs: 1000, waitMs: 30, everyMs: 5 }, async () => { ran = true; })).rejects.toBeInstanceOf(LockBusyError);
      expect(ran).toBe(false);
    });
  }
  it("does not run the work when the claim itself errors, and surfaces that error", async () => {
    let ran = false;
    const s = store({ acquireUserLock: async () => { throw new Error("database unreachable"); }, releaseUserLock: async () => {} });
    await expect(withUserLock(s, "x", { ttlMs: 1000, waitMs: 30 }, async () => { ran = true; })).rejects.toThrow("database unreachable");
    expect(ran).toBe(false);
  });
  it("releases after the work throws, and a failed release does not replace the work's own error", async () => {
    const s = store({ acquireUserLock: async () => true, releaseUserLock: async () => { throw new Error("release failed"); } });
    await expect(withUserLock(s, "x", { ttlMs: 1000, waitMs: 30 }, async () => { throw new Error("work failed"); })).rejects.toThrow("work failed");
    await expect(withUserLock(s, "x", { ttlMs: 1000, waitMs: 30 }, async () => "done")).resolves.toBe("done");
  });
  it("throws the caller's own busy error when one is given", async () => {
    class Busy extends Error {}
    const s = store({ acquireUserLock: async () => false, releaseUserLock: async () => {} });
    await expect(withUserLock(s, "x", { ttlMs: 1000, waitMs: 20, everyMs: 5, busy: () => new Busy("busy") }, async () => 1)).rejects.toBeInstanceOf(Busy);
  });
});

describe("F92: the route harness refuses a storage call it does not model", () => {
  it("an unknown method throws instead of answering []", async () => {
    const s: any = makeFakeStorage({} as any);
    await expect(s.someMethodNobodyWrote()).rejects.toThrow(/not modelled/);
  });
  it("a list it has no rows for is declared, and empty", async () => {
    const s: any = makeFakeStorage({} as any);
    await expect(s.getHabits()).resolves.toEqual([]);
  });
});
