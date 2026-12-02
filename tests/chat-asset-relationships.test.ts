// Chat links a bill or a debt to an asset with the RIGHT relationship, through
// the real executeTool dispatcher (owner, 2026-12-02: "the insurance did not
// get linked with the motorcycle"; insurance must never reduce equity).
import { describe, it, expect, beforeEach, vi } from "vitest";
import { resolveCanonicalFields } from "../shared/entity-integrity";
import { computeAssetPosition } from "../shared/asset-relationships";

const SELF = { id: "p-self", name: "Tester", type: "self", fields: {} };
const db = { profiles: [] as any[], links: [] as any[] };
const fold = (fields: any) => resolveCanonicalFields(fields).fields;

vi.mock("../server/storage", () => {
  const createProfile = async (row: any) => {
    const p = { id: `p-${db.profiles.length + 1}`, tags: [], notes: "", ...row, fields: fold(row.fields || {}) };
    db.profiles.push(p);
    return p;
  };
  const explicit: Record<string, any> = {
    getProfiles: async () => db.profiles,
    getProfile: async (id: string) => db.profiles.find((r) => r.id === id),
    getSelfProfile: async () => SELF,
    createProfile,
    updateProfile: async (id: string, patch: any) => {
      const r = db.profiles.find((x) => x.id === id);
      if (!r) return undefined;
      const { fields, ...rest } = patch || {};
      Object.assign(r, rest);
      if (fields) r.fields = fold(fields);
      return r;
    },
    getObligations: async () => [],
    createObligation: async (row: any) => {
      const p = await createProfile({ name: row.name, type: "liability", type_key: row.category === "insurance" ? "insurance" : "bill", parentProfileId: SELF.id, fields: { amount: row.amount, monthlyAmount: row.amount, frequency: row.frequency || "monthly", source: "obligation", category: row.category } });
      return { id: p.id, name: p.name, amount: row.amount, frequency: row.frequency || "monthly", linkedProfiles: [SELF.id] };
    },
    getLiabilityAssetLinks: async (liabilityId?: string) => db.links.filter((l) => !liabilityId || l.liabilityProfileId === liabilityId),
    getLiabilityAssetLinksForAsset: async (assetId: string) => db.links.filter((l) => l.assetProfileId === assetId),
    createLiabilityAssetLink: async (row: any) => {
      if (db.links.some((l) => l.liabilityProfileId === row.liabilityProfileId && l.assetProfileId === row.assetProfileId)) throw new Error("duplicate key value violates unique constraint");
      const l = { id: `k-${db.links.length + 1}`, ownershipPercentage: 100, ...row };
      db.links.push(l);
      return l;
    },
    updateLiabilityAssetLink: async (id: string, patch: any) => {
      const l = db.links.find((x) => x.id === id);
      if (l) Object.assign(l, patch);
      return l;
    },
  };
  const storage = strictDouble(explicit, { name: "chat-asset-relationships", noop: ["linkProfileTo"] /* ignored writes, not what this file asserts: linkProfileTo is the owner junction row */ });
  return { storage };
});
vi.mock("@anthropic-ai/sdk", () => ({ default: class { messages = { create: async () => ({ content: [] }) }; } }));

let executeTool: (name: string, input: any, userId?: string) => Promise<any>;
beforeEach(async () => {
  db.profiles = [SELF, { id: "moto", name: "2024 Harley Motorcycle", type: "vehicle", fields: { currentValue: 12000 } }];
  db.links = [];
  ({ executeTool } = await import("../server/ai-engine") as any);
});

const MSG = "Add insurance for my Harley, $95 a month";
const position = () => computeAssetPosition({
  marketValue: 12000,
  links: db.links.filter((l) => l.assetProfileId === "moto"),
  liabilitiesById: new Map(db.profiles.map((p) => [p.id, p])),
});

describe("create_obligation with forAsset", () => {
  it("links the insurance to the motorcycle as an operating cost — equity untouched", async () => {
    const res: any = await executeTool("create_obligation", { name: "Motorcycle Insurance", amount: 95, frequency: "monthly", category: "insurance", forAsset: "Harley", __userMessage: MSG }, "u1");
    expect(res.error).toBeUndefined();
    expect(res.linkedAsset).toEqual({ name: "2024 Harley Motorcycle", relationship: "operating" });
    expect(db.links).toHaveLength(1);
    expect(db.links[0].role).toBe("operating");
    const p = position();
    expect(p.netEquity).toBe(12000);
    expect(p.operatingMonthly).toBe(95);
  });

  it("forProfile naming the asset links it too", async () => {
    const res: any = await executeTool("create_obligation", { name: "Harley Registration", amount: 120, frequency: "yearly", forProfile: "2024 Harley Motorcycle", __userMessage: "registration on the Harley is $120 a year" }, "u1");
    expect(res.linkedAsset?.relationship).toBe("operating");
    expect(position().operatingMonthly).toBe(10);
  });

  it("an asset that is not on file is said, never a silent success", async () => {
    const res: any = await executeTool("create_obligation", { name: "Boat Insurance", amount: 50, frequency: "monthly", forAsset: "Sailboat", __userMessage: "boat insurance $50/mo" }, "u1");
    expect(res.linkedAsset).toBeUndefined();
    expect(String(res.linkNotMade)).toMatch(/could NOT be linked to "Sailboat"/);
  }, 10000);
});

describe("link_liability_asset", () => {
  it("a loan is financing; asking again as operating UPDATES the one link", async () => {
    db.profiles.push({ id: "loan", name: "Harley Loan", type: "liability", type_key: "auto_loan", fields: { balance: 9000, monthlyPayment: 180 } });
    const first: any = await executeTool("link_liability_asset", { liabilityName: "Harley Loan", assetName: "Harley", __userMessage: "the loan is for the Harley" }, "u1");
    expect(first.error).toBeUndefined();
    expect(first.result.relationship).toBe("financing");
    expect(position().netEquity).toBe(3000);

    const again: any = await executeTool("link_liability_asset", { liabilityName: "Harley Loan", assetName: "Harley", relationship: "operating", __userMessage: "treat it as an operating cost" }, "u1");
    expect(again.error).toBeUndefined();
    expect(again.result.change).toBe("updated");
    expect(db.links).toHaveLength(1);
    expect(position().netEquity).toBe(12000);
  });

  it("insurance linked with the old 'collateral' role is read as operating", async () => {
    db.profiles.push({ id: "ins", name: "Harley Insurance", type: "liability", type_key: "insurance", fields: { amount: 95, frequency: "monthly" } });
    const res: any = await executeTool("link_liability_asset", { liabilityName: "Harley Insurance", assetName: "Harley", role: "collateral", __userMessage: "link the insurance to the harley" }, "u1");
    expect(res.result.relationship).toBe("operating");
    expect(position().financingDebt).toBe(0);
  });
});
