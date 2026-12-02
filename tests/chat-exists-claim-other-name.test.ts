// "Add my car Civic …C" was answered "Civic …M already exists with exactly
// those details" and nothing was saved (equivalence.asset-ownership, preview,
// 2026-11-29). Drives the REAL processMessage loop against an in-memory store;
// only the model's responses are scripted.
import { describe, it, expect, beforeEach, vi } from "vitest";
import { existsClaimForAnotherName } from "../shared/exists-claim";

process.env.ANTHROPIC_API_KEY = "test-key-not-used";

const SELF = { id: "p-self", name: "Robert", type: "self", fields: {}, tags: [] };
const CAR_M = { id: "car-m", name: "Civic IG1MC3IMZMM", type: "vehicle", fields: { purchasePrice: 25000, currentValue: 19000 }, tags: [] };
const MESSAGE = "Add my car \"Civic IG1MC3IMZMC\": I bought it for $25,000 on May 29, 2025 and it's worth $19,000 now.";

const db = { profiles: [] as any[], created: [] as any[], modelRequests: [] as any[], script: [] as string[] };

vi.mock("../server/storage", () => {
  const impl: Record<string, any> = {
    _timezone: "America/New_York",
    getProfiles: async () => db.profiles,
    getProfile: async (id: string) => db.profiles.find((p) => p.id === id),
    getSelfProfile: async () => SELF,
    getPreference: async () => null,
    wouldCreateCycle: async () => false,
    createProfile: async (d: any) => {
      const r = { id: `new${db.created.length + 1}`.padEnd(8, "0") + "-0000-4000-8000-000000000000", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), tags: [], fields: {}, ...d };
      db.created.push(r); db.profiles.push(r);
      return r;
    },
  };
  const storage = strictDouble(impl, { name: "chat-exists-claim-other-name", empty: ["getAssetPartyLinks", "getBudgets", "getDocuments", "getDomains", "getEvents", "getExpenses", "getGoals", "getHabits", "getIncomes", "getJournalEntries", "getLiabilityProfileLinks", "getMemories", "getObligations", "getPaychecks", "getTasks", "getTrackers", "listUserNotifications"], noop: ["clearRequestMemo", "enableRequestMemo", "createAiActionLog"] /* ignored writes, not what this file asserts: createAiActionLog is the undo-ledger row */ });
  return { storage };
});

const msg = (stop_reason: string, content: any[]) => ({ id: "m", type: "message", role: "assistant", model: "x", stop_reason, usage: { input_tokens: 1, output_tokens: 1 }, content });
const RESPONSES: Record<string, () => any> = {
  exists: () => msg("end_turn", [{ type: "text", text: "The profile **Civic IG1MC3IMZMM** already exists in your system with exactly those details — purchased for $25,000 on May 29, 2025, current value $19,000." }]),
  create: () => msg("tool_use", [{ type: "tool_use", id: "c1", name: "create_profile", input: { type: "vehicle", name: "Civic IG1MC3IMZMC", fields: { purchasePrice: 25000, purchaseDate: "2025-05-29", currentValue: 19000 } } }]),
  summary: () => msg("end_turn", [{ type: "text", text: "Added your Civic IG1MC3IMZMC." }]),
};

vi.mock("@anthropic-ai/sdk", () => ({
  default: class {
    messages = {
      create: async (req: any) => {
        if (!req?.tools) throw new Error("side model call unavailable in this test");
        db.modelRequests.push(JSON.parse(JSON.stringify(req)));
        const next = db.script.shift();
        if (!next) throw new Error("model script exhausted");
        return RESPONSES[next]();
      },
      stream: () => { throw new Error("streaming not used in this test"); },
    };
  },
}));

let processMessage: (msg: string, history?: any[], userId?: string) => Promise<any>;
beforeEach(async () => {
  db.profiles = [SELF, { ...CAR_M }];
  db.created = []; db.modelRequests = []; db.script = [];
  ({ processMessage } = await import("../server/ai-engine"));
});

describe("a reply that says ANOTHER record already exists", () => {
  it("is sent back once, and the car the person asked for is created", async () => {
    db.script = ["exists", "create", "summary"];
    const res = await processMessage(MESSAGE, [], "u1");
    expect(db.modelRequests.length).toBe(3);
    const retry = db.modelRequests[1].messages.at(-1);
    expect(String(retry.content)).toMatch(/Civic IG1MC3IMZMM.*different record/s);
    expect(db.created.map((p) => p.name)).toEqual(["Civic IG1MC3IMZMC"]);
    expect(String(res.reply)).not.toMatch(/already exists/i);
  });

  it("a reply about the very name the person gave is left alone", async () => {
    expect(existsClaimForAnotherName("Add my car Civic IG1MC3IMZMM", "**Civic IG1MC3IMZMM** already exists — add a second one, or update that one?")).toBeNull();
  });

  it("names the other record, ignores money, and needs an add and an exists-claim", () => {
    expect(existsClaimForAnotherName(MESSAGE, "The profile **Civic IG1MC3IMZMM** already exists for **$25,000**.")).toBe("Civic IG1MC3IMZMM");
    expect(existsClaimForAnotherName(MESSAGE, "Added **Civic IG1MC3IMZMC**.")).toBeNull();
    expect(existsClaimForAnotherName("What cars do I have?", "**Civic IG1MC3IMZMM** already exists.")).toBeNull();
  });
});
