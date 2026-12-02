// "Sarah and I both played soccer" must produce TWO entries — one for each
// person — and they must be different records, not one record written twice.
//
// Reported twice (2026-09-02). The first fix told the model to log per
// participant; the user saw the same single entry again, so the missing halves
// are now written by the server after the model's turn. This file pins the two
// properties that make that safe: it fills only GAPS (never double-logs), and
// it never copies one person's body numbers onto the other.
import { describe, it, expect, beforeEach, vi } from "vitest";
import { planSharedActivityFanout } from "@shared/shared-activity";
import { planAttribution } from "@shared/profile-attribution";
import {
  calorieContextForOwner, classifyFitnessActivity, estimateCaloriesBurned,
} from "@shared/fitness-metrics";
import { entryValueProvenance } from "@shared/estimation-engine";

process.env.ANTHROPIC_API_KEY = "test-key-not-used";

const SELF = { id: "p-self", name: "Poop", type: "self", fields: { weight: "200 lb" } };
const SARAH = { id: "p-sarah", name: "Sarah Miller", type: "person", fields: { weight: "130 lb" } };

type Row = Record<string, any>;
const db: { trackers: Row[]; entries: Row[] } = { trackers: [], entries: [] };

const SOCCER_FIELDS = [
  { name: "duration", type: "number", unit: "min" },
  { name: "intensity", type: "text" },
  { name: "caloriesBurned", type: "number", unit: "kcal" },
];

function reseed() {
  db.entries = [];
  db.trackers = [
    { id: "t-soccer-self", name: "Soccer", category: "fitness", unit: "min", linkedProfiles: [SELF.id], entries: [], fields: SOCCER_FIELDS },
    { id: "t-soccer-sarah", name: "Soccer", category: "fitness", unit: "min", linkedProfiles: [SARAH.id], entries: [], fields: SOCCER_FIELDS },
  ];
}

vi.mock("../server/storage", () => {
  const impl: Record<string, any> = {
    _timezone: "America/Los_Angeles",
    getProfiles: async () => [SELF, SARAH],
    getSelfProfile: async () => SELF,
    getTrackers: async () => db.trackers.map((t) => ({ ...t, entries: db.entries.filter((e) => e.trackerId === t.id) })),
    getTracker: async (id: string) => {
      const t = db.trackers.find((x) => x.id === id);
      return t ? { ...t, entries: db.entries.filter((e) => e.trackerId === t.id) } : undefined;
    },
    getTrackerEntry: async (id: string) => db.entries.find((e) => e.id === id),
    logEntry: async (data: Row) => {
      const entry = {
        id: `e${db.entries.length + 1}`, trackerId: data.trackerId, values: data.values,
        profileId: data.profileId || null, timestamp: data.timestamp || new Date().toISOString(), computed: {},
      };
      db.entries.push(entry); return entry;
    },
    createTracker: async (data: Row) => { const t = { id: `t-new-${db.trackers.length + 1}`, entries: [], linkedProfiles: [], ...data }; db.trackers.push(t); return t; },
    updateTracker: async (id: string, patch: Row) => { const t = db.trackers.find((x) => x.id === id); if (t) Object.assign(t, patch); return t; },
    getPreference: async () => null,
    getMemories: async () => [], getHabits: async () => [], getGoals: async () => [], getTasks: async () => [],
    getExpenses: async () => [], getEvents: async () => [], getObligations: async () => [],
    getDocuments: async () => [], getJournalEntries: async () => [], getIncomes: async () => [],
  };
  return { storage: strictDouble(impl, { name: "shared-activity-fanout", empty: ["getAssetPartyLinks", "getBudgets", "getDomains", "getLiabilityProfileLinks", "getPaychecks", "listUserNotifications"], noop: ["clearRequestMemo", "enableRequestMemo", "createAiActionLog"] /* ignored writes, not what this file asserts: createAiActionLog is the undo-ledger row */ }) };
});

let script: Array<{ content: any[]; stop_reason?: string }> = [];
vi.mock("@anthropic-ai/sdk", () => ({
  default: class {
    messages = { create: async () => script.shift() ?? { content: [{ type: "text", text: "" }], stop_reason: "end_turn" } };
  },
}));

const use = (name: string, input: Row, id = `tu_${Math.random().toString(36).slice(2, 8)}`) => ({ type: "tool_use", id, name, input });
const round = (...calls: Row[]) => ({ content: calls, stop_reason: "tool_use" });
const done = (text = "") => ({ content: [{ type: "text", text }], stop_reason: "end_turn" });

const MSG = "Sarah and I both played soccer for 30 minutes this afternoon, pretty high intensity.";

let processMessage: (msg: string, history?: any[], userId?: string) => Promise<any>;
beforeEach(async () => {
  reseed();
  script = [];
  ({ processMessage } = await import("../server/ai-engine"));
});

describe("the server fills in the participant the model forgot", () => {
  it("turns one soccer entry into two — one per person, on each person's own tracker", async () => {
    // Exactly what the model did in the report: logged it once, for the user.
    script = [
      round(use("log_tracker_entry", { trackerName: "Soccer", values: { duration: 30, intensity: "high", caloriesBurned: 240, _notes: "played with Sarah this afternoon" } })),
      done("Logged."),
    ];
    const res = await processMessage(MSG, [], "u1");

    expect(db.entries).toHaveLength(2);
    const mine = db.entries.find((e) => e.trackerId === "t-soccer-self");
    const hers = db.entries.find((e) => e.trackerId === "t-soccer-sarah");
    expect(mine, "the user's own soccer entry").toBeTruthy();
    expect(hers, "Sarah's soccer entry — the one that used to go missing").toBeTruthy();
    expect(hers!.profileId).toBe(SARAH.id);

    // What they genuinely shared carries over.
    expect(hers!.values.duration).toBe(30);
    expect(hers!.values.intensity).toBe("high");

    // What belongs to one body does not carry over. The 240 the model invented
    // for this sentence (it mentions no calories) is dropped on BOTH entries:
    // a number nobody stated must not masquerade as one the user did, because
    // an explicit value outranks the deterministic estimate everywhere.
    // Each person's burn is then estimated from THEIR OWN weight by the one
    // estimator in shared/fitness-metrics — Sarah is lighter, so hers is lower
    // — and carries provenance saying so, never passed off as user data.
    expect(hers!.values._notes).toBeUndefined();
    {
      const soccer = classifyFitnessActivity("Soccer", "fitness");
      const facts = { duration: 30, intensity: "vigorous" as const, unknownKeys: [] };
      const hersCal = estimateCaloriesBurned(soccer, facts, calorieContextForOwner(SARAH));
      const mineCal = estimateCaloriesBurned(soccer, facts, calorieContextForOwner(SELF));
      expect(hersCal!.value).toBeLessThan(mineCal!.value);
      expect(hersCal!.method).toContain("Sarah Miller's weight");
      // Not the model's 240, and not one weight used for both bodies.
      expect(hers!.values.caloriesBurned).toBe(hersCal!.value);
      expect(mine!.values.caloriesBurned).toBe(mineCal!.value);
      expect(hers!.values.caloriesBurned).toBeLessThan(mine!.values.caloriesBurned);
      expect(entryValueProvenance(hers!, "caloriesBurned")?.isEstimated).toBe(true);
      expect(entryValueProvenance(mine!, "caloriesBurned")?.isEstimated).toBe(true);
    }

    // And the user is told about it: a card and a checklist row, not a silent write.
    expect(res.operations?.filter((o: Row) => o.tool === "log_tracker_entry")).toHaveLength(2);
    expect(res.actions?.some((a: Row) => a.data?._ownerName === "Sarah Miller")).toBe(true);
    expect(res.reply).not.toMatch(/temporarily unavailable/);
  });

  it("adds nothing when the model already logged both people", async () => {
    script = [
      round(
        use("log_tracker_entry", { trackerName: "Soccer", values: { duration: 30, intensity: "high" } }),
        use("log_tracker_entry", { trackerName: "Soccer", forProfile: "Sarah Miller", values: { duration: 30, intensity: "high" } }),
      ),
      done(),
    ];
    await processMessage(MSG, [], "u1");
    expect(db.entries).toHaveLength(2);
  });

  it("leaves an ordinary single-person log alone", async () => {
    script = [round(use("log_tracker_entry", { trackerName: "Soccer", values: { duration: 30 } })), done()];
    await processMessage("I played soccer for 30 minutes", [], "u1");
    expect(db.entries).toHaveLength(1);
  });
});

describe("planSharedActivityFanout (over the attribution plan)", () => {
  const PEOPLE = [
    { id: "p-self", name: "Poop", type: "self" },
    { id: "p-sarah", name: "Sarah Miller", type: "person" },
    { id: "p-jane", name: "Jane QA", type: "person" },
  ];
  const weights: Record<string, number | undefined> = { "p-self": 90, "p-sarah": 60 };
  const participant = (id: string) => {
    const p = PEOPLE.find((x) => x.id === id);
    return p ? { id: p.id, name: p.name, weightKg: weights[id] } : null;
  };
  const fan = (message: string, writes: any[], who = participant) =>
    planSharedActivityFanout({ plan: planAttribution({ message, profiles: PEOPLE }), writes, participant: who, profiles: PEOPLE });

  it("plans the missing participant and scales the energy cost to their weight", () => {
    const plan = fan(MSG, [{ trackerName: "Soccer", profileId: null, values: { duration: 30, caloriesBurned: 240, steps: 3000, _notes: "with Sarah" } }]);
    expect(plan).toHaveLength(1);
    expect(plan[0].forProfile).toBe("Sarah Miller");
    expect(plan[0].values.duration).toBe(30);
    expect(plan[0].values.caloriesBurned).toBe(160); // 240 × 60/90
    expect(plan[0].values.steps).toBeUndefined();
    expect(plan[0].values._notes).toBeUndefined();
  });

  it("omits the burn rather than inventing one when a weight is unknown", () => {
    const plan = fan(MSG, [{ trackerName: "Soccer", profileId: null, values: { duration: 30, caloriesBurned: 240 } }],
      (id) => { const p = PEOPLE.find((x) => x.id === id); return p ? { id: p.id, name: p.name } : null; });
    expect(plan).toHaveLength(1);
    expect(plan[0].values.caloriesBurned).toBeUndefined();
    expect(plan[0].values.duration).toBe(30);
  });

  it("plans nothing when the turn wrote no entry for that activity", () => {
    expect(fan(MSG, [{ trackerName: "Hydration", profileId: null, values: { ounces: 24 } }])).toEqual([]);
    expect(fan(MSG, [])).toEqual([]);
  });

  it("plans nothing for a single-subject sentence or an unknown person", () => {
    const writes = [{ trackerName: "Soccer", profileId: null, values: { duration: 30 } }];
    expect(fan("I played soccer for 30 minutes", writes)).toEqual([]);
    expect(fan("Mallory and I played soccer", writes)).toEqual([]);
  });

  it("covers a shared activity between two other people, with no entry for the user", () => {
    const plan = fan("Sarah and Jane played tennis for an hour", [{ trackerName: "Tennis", profileId: "p-sarah", values: { duration: 60 } }]);
    expect(plan).toHaveLength(1);
    expect(plan[0].forProfile).toBe("Jane QA");
  });

  it('"both ate pizza" / "both drank a bottle of water": one EACH, amounts included', () => {
    const msg = "Jane and I both ate pizza. We both drank a bottle of water.";
    const plan = fan(msg, [
      { trackerName: "Nutrition", profileId: null, values: { item: "Pizza", calories: 285 } },
      { trackerName: "Hydration", profileId: null, values: { ounces: 16.9 } },
    ]);
    expect(plan.map((p) => [p.trackerName, p.forProfile, p.values.item ?? p.values.ounces])).toEqual([
      ["Nutrition", "Jane QA", "Pizza"],
      ["Hydration", "Jane QA", 16.9],
    ]);
  });

  it("copies nothing the clause does not say was shared", () => {
    // "I drank 20 oz and weighed 175" is the user's own clause.
    const msg = "Sarah and I had breakfast, I drank 20 oz and weighed 175";
    expect(fan(msg, [
      { trackerName: "Hydration", profileId: null, values: { ounces: 20 } },
      { trackerName: "Weight", profileId: null, values: { weight: 175 } },
      { trackerName: "Nutrition", profileId: null, values: { item: "Eggs" } },
    ])).toEqual([]);
    // One pizza between two is not a pizza each.
    expect(fan("Jane and I split a pizza", [{ trackerName: "Nutrition", profileId: null, values: { item: "Pizza" } }])).toEqual([]);
    // A body measurement is never shared.
    expect(fan("Jane and I both weighed in at 150", [{ trackerName: "Weight", profileId: null, values: { weight: 150 } }])).toEqual([]);
  });
});
