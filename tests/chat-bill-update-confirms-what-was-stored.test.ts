// Chat's update_obligation confirms only what was stored, and an ownerless
// bill is on the owner's own Liabilities list.
//
// Owner, 2026-11-29: "Spotify $10 a month for the next two years auto pay".
// Chat answered "Spotify Premium updated — $10/month, autopay on, through
// November 29, 2028" with two green cards. Stored: Auto Pay only. The amount
// stayed $11 (the Auto Pay branch returned before the field changes) and no
// end date was written (the storage layer ignored the key and the tool still
// answered "updated"). And the bill it edited was on no screen: a bill with no
// owner was hidden under every profile selection while chat, unscoped, found it.
import { describe, it, expect, beforeEach, vi } from "vitest";
import { isRecurringBillProfile } from "../shared/liability-types";
import { isHoldingVisible } from "../client/src/lib/holding-visibility";

const h = vi.hoisted(() => ({ db: { profiles: [] as any[] } }));

vi.mock("../server/storage", () => {
  const db = h.db;
  const find = (id: string) => db.profiles.find((p) => p.id === id);
  const merge = (id: string, patch: Record<string, any>) => {
    const p = find(id);
    if (!p) return undefined;
    const fields = { ...(p.fields || {}) };
    for (const [k, v] of Object.entries(patch || {})) { if (v === null || v === undefined) delete fields[k]; else fields[k] = v; }
    p.fields = fields;
    return p;
  };
  const toObligation = (p: any) => ({
    id: p.id, name: p.name, amount: p.fields.amount, frequency: p.fields.frequency,
    nextDueDate: p.fields.dueDate, autopay: p.fields.autopay === true,
    recurrenceEnd: p.fields.recurrenceEnd || undefined, linkedProfiles: [],
  });
  const explicit: Record<string, any> = {
    getProfiles: async () => db.profiles,
    getProfile: async (id: string) => find(id),
    getSelfProfile: async () => find("p-self"),
    updateProfile: async (id: string, patch: any) => merge(id, patch?.fields || {}),
    mutateProfileFields: async (id: string, fn: (fresh: any) => any) => { const patch = fn(find(id)); return patch ? merge(id, patch.fields || {}) : find(id); },
    getObligations: async () => db.profiles.filter((p) => isRecurringBillProfile(p)).map(toObligation),
    getObligation: async (id: string) => { const p = find(id); return p && isRecurringBillProfile(p) ? toObligation(p) : undefined; },
    // The storage layer's contract: only the keys it knows are written.
    updateObligation: async (id: string, data: any) => {
      const p = find(id);
      if (!p) return undefined;
      const patch: any = {};
      if (data.amount !== undefined) patch.amount = data.amount;
      if (data.frequency !== undefined) patch.frequency = data.frequency;
      if (data.nextDueDate !== undefined) patch.dueDate = data.nextDueDate;
      if (data.recurrenceEnd !== undefined) patch.recurrenceEnd = data.recurrenceEnd;
      if (data.name !== undefined) p.name = data.name;
      merge(id, patch);
      return toObligation(p);
    },
    getTasks: async () => [],
  };
  const storage = new Proxy(explicit, { get: (t, k: string) => (k in t ? t[k] : k === "then" ? undefined : async () => []) });
  return { storage };
});
vi.mock("@anthropic-ai/sdk", () => ({ default: class { messages = { create: async () => ({ content: [] }) }; } }));

let executeTool: (name: string, input: any, userId?: string) => Promise<any>;
const spotify = () => h.db.profiles.find((p) => p.id === "bill-spotify");

beforeEach(async () => {
  h.db.profiles = [
    { id: "p-self", name: "Tester", type: "self", fields: {} },
    // No parent, no party row: the legacy ownerless bill.
    { id: "bill-spotify", name: "Spotify Premium", type: "liability", type_key: "subscription", fields: { amount: 11, frequency: "monthly", dueDate: "2026-12-30" } },
    { id: "loan-car", name: "Car Loan", type: "liability", type_key: "auto_loan", fields: { currentBalance: 9000, monthlyPayment: 300, dueDay: 5 } },
  ];
  ({ executeTool } = await import("../server/ai-engine") as any);
});

describe("update_obligation: one call, every change, confirmed from the saved bill", () => {
  it("Auto Pay AND an amount in one call are both stored", async () => {
    const res: any = await executeTool("update_obligation", { name: "Spotify Premium", autopay: true, changes: { amount: 10, frequency: "monthly" } }, "u1");
    expect(res.error).toBeUndefined();
    expect(spotify().fields.autopay).toBe(true);
    expect(spotify().fields.amount).toBe(10);
    expect(res.saved).toMatchObject({ amount: 10, autopay: true });
  });

  it("an end date is stored, inside changes or at the top level", async () => {
    const a: any = await executeTool("update_obligation", { name: "Spotify Premium", changes: { recurrenceEnd: "2028-11-29" } }, "u1");
    expect(a.error).toBeUndefined();
    expect(spotify().fields.recurrenceEnd).toBe("2028-11-29");
    expect(a.saved.endsOn).toBe("2028-11-29");

    const b: any = await executeTool("update_obligation", { name: "Spotify Premium", changes: { amount: 12 }, recurrenceEnd: "2027-11-30" }, "u1");
    expect(b.error).toBeUndefined();
    expect(spotify().fields.recurrenceEnd).toBe("2027-11-30");
    expect(b.saved).toMatchObject({ amount: 12, endsOn: "2027-11-30" });
  });

  it("a change the bill cannot hold is never reported as updated", async () => {
    const only: any = await executeTool("update_obligation", { name: "Spotify Premium", changes: { colour: "green" } }, "u1");
    expect(only.updated).toBeUndefined();
    expect(only.error).toMatch(/Nothing was changed/);

    const mixed: any = await executeTool("update_obligation", { name: "Spotify Premium", changes: { amount: 9, colour: "green" } }, "u1");
    expect(mixed.saved.amount).toBe(9);
    expect(mixed.notApplied).toEqual(["colour"]);
  });

  it("field changes sent with Auto Pay for a LOAN are named as not applied", async () => {
    const res: any = await executeTool("update_obligation", { name: "Car Loan", autopay: true, changes: { amount: 250 } }, "u1");
    expect(res.autopay).toBe(true);
    expect(res.notApplied).toEqual(["amount"]);
    expect(h.db.profiles.find((p) => p.id === "loan-car").fields.monthlyPayment).toBe(300);
  });
});

describe("an ownerless bill is the account holder's on the Liabilities list", () => {
  const all = [{ id: "p-self", type: "self" }, { id: "p-ann", type: "person" }, { id: "bill-spotify", type: "liability" }];
  const base = { id: "bill-spotify", parentId: null, liabilityLinks: [] as any[], allProfiles: all };

  it("shows under the Self selection, and not under another person's", () => {
    expect(isHoldingVisible({ ...base, selectedIds: ["p-self"] })).toBe(true);
    expect(isHoldingVisible({ ...base, selectedIds: ["p-ann"] })).toBe(false);
  });

  it("a bill that HAS an owner still follows that owner", () => {
    const owned = { ...base, liabilityLinks: [{ liabilityProfileId: "bill-spotify", partyProfileId: "p-ann" }] };
    expect(isHoldingVisible({ ...owned, selectedIds: ["p-self"] })).toBe(false);
    expect(isHoldingVisible({ ...owned, selectedIds: ["p-ann"] })).toBe(true);
    expect(isHoldingVisible({ ...base, parentId: "p-ann", selectedIds: ["p-self"] })).toBe(false);
  });
});
