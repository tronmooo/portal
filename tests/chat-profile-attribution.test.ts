// The chat writes what the WORDS attribute, never what the open dashboard
// says (owner, 2026-12-01: "Log Yoga" with Jane's dashboard open was saved as
// "Logged yoga for Jane QA"). Driven through the real processMessage with a
// scripted model, and with Jane SELECTED, so the old default would show.
import { describe, it, expect, beforeEach, vi } from "vitest";
import { runWithActiveScope, getActiveProfileIds } from "../server/active-scope-context";

process.env.ANTHROPIC_API_KEY = "test-key-not-used";

const SELF = { id: "p-self", name: "Poop Pants", type: "self", fields: { weight: "200 lb" } };
const JANE = { id: "p-jane", name: "Jane QA", type: "person", fields: { weight: "140 lb", gender: "female" } };
const MARY = { id: "p-mary", name: "Mary", type: "person", fields: {} };

type Row = Record<string, any>;
const db: { trackers: Row[]; entries: Row[]; profiles: Row[] } = { trackers: [], entries: [], profiles: [] };

vi.mock("../server/storage", () => {
  const impl: Record<string, any> = {
    _timezone: "America/Los_Angeles",
    getProfiles: async () => db.profiles,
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
    createTracker: async (data: Row) => {
      const t = { id: `t${db.trackers.length + 1}`, entries: [], linkedProfiles: [], ...data };
      db.trackers.push(t); return t;
    },
    updateTracker: async (id: string, patch: Row) => { const t = db.trackers.find((x) => x.id === id); if (t) Object.assign(t, patch); return t; },
    getPreference: async () => null,
    getMemories: async () => [], getHabits: async () => [], getGoals: async () => [], getTasks: async () => [],
    getExpenses: async () => [], getEvents: async () => [], getObligations: async () => [],
    getDocuments: async () => [], getJournalEntries: async () => [], getIncomes: async () => [],
  };
  return { storage: strictDouble(impl, { name: "chat-profile-attribution", empty: ["getAssetPartyLinks", "getBudgets", "getDomains", "getLiabilityProfileLinks", "getPaychecks", "listUserNotifications"], noop: ["clearRequestMemo", "enableRequestMemo", "createAiActionLog"] /* ignored writes, not what this file asserts: createAiActionLog is the undo-ledger row */ }), isSupabaseStorage: () => false };
});

let script: Array<{ content: any[]; stop_reason?: string }> = [];
const seen: string[] = [];
vi.mock("@anthropic-ai/sdk", () => ({
  default: class {
    messages = {
      create: async (req: any) => {
        // What the model was told this round (the last user turn).
        const last = req?.messages?.[req.messages.length - 1];
        seen.push(typeof last?.content === "string" ? last.content : JSON.stringify(last?.content ?? ""));
        return script.shift() ?? { content: [{ type: "text", text: "" }], stop_reason: "end_turn" };
      },
    };
  },
}));

const use = (name: string, input: Row, id = `tu_${Math.random().toString(36).slice(2, 8)}`) => ({ type: "tool_use", id, name, input });
const round = (...calls: Row[]) => ({ content: calls, stop_reason: "tool_use" });
const done = (text = "") => ({ content: [{ type: "text", text }], stop_reason: "end_turn" });

/** Whose entries landed in which tracker: { "Poop Pants": ["Yoga"], … }. */
function ledger(): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const e of db.entries) {
    const t = db.trackers.find((x) => x.id === e.trackerId);
    const ownerId = e.profileId || (t?.linkedProfiles || [])[0] || SELF.id;
    const owner = db.profiles.find((p) => p.id === ownerId)?.name || ownerId;
    const label = String(e.values?.item || t?.name || "?");
    (out[owner] ||= []).push(label);
  }
  for (const k of Object.keys(out)) out[k].sort();
  return out;
}

let processMessage: (msg: string, history?: any[], userId?: string) => Promise<any>;
beforeEach(async () => {
  db.trackers = []; db.entries = []; db.profiles = [SELF, JANE];
  script = []; seen.length = 0;
  ({ processMessage } = await import("../server/ai-engine"));
});

/** Jane's dashboard is the one open in the app. */
const withJaneSelected = <T,>(fn: () => Promise<T>) => runWithActiveScope([JANE.id], fn);

describe("the open dashboard never owns what chat writes", () => {
  it('"Log Yoga" with Jane selected is the user\'s yoga', async () => {
    script = [round(use("log_tracker_entry", { trackerName: "Yoga", values: { duration: 30 } })), done("Logged yoga.")];
    let scopeAfterTurn: string[] | null = null;
    await withJaneSelected(async () => {
      await processMessage("Log Yoga", [], "u1");
      scopeAfterTurn = getActiveProfileIds();
    });
    expect(ledger()).toEqual({ "Poop Pants": ["Yoga"] });
    // Only the turn runs without the dashboard scope; the caller's is untouched.
    expect(scopeAfterTurn).toEqual([JANE.id]);
  });

  it("a model that files it under Jane anyway is refused, and the retry lands on the user", async () => {
    script = [
      round(use("log_tracker_entry", { trackerName: "Yoga", forProfile: "Jane QA", values: { duration: 30 } })),
      round(use("log_tracker_entry", { trackerName: "Yoga", values: { duration: 30 } })),
      done("Logged your yoga."),
    ];
    await withJaneSelected(() => processMessage("Log Yoga", [], "u1"));
    expect(ledger()).toEqual({ "Poop Pants": ["Yoga"] });
    // The refusal told the model why.
    expect(seen.some((s) => /ATTRIBUTION_MISMATCH/.test(s) && /NO forProfile/.test(s))).toBe(true);
  });
});

describe("the owner's mixed-person example", () => {
  const MSG = "Jane and I both ate pizza. She played golf for 30 minutes, and I ran 3 miles. We both drank a bottle of water.";

  it("each person gets exactly their own entries, and the reply says who got what", async () => {
    // A model that gets half of it wrong: everything under the user, golf included.
    script = [
      round(
        use("log_tracker_entry", { trackerName: "Nutrition", values: { item: "Pizza", calories: 285 } }),
        use("log_tracker_entry", { trackerName: "Golf", values: { duration: 30 } }),
        use("log_tracker_entry", { trackerName: "Running", values: { distance: 3, unit: "miles" } }),
        use("log_tracker_entry", { trackerName: "Hydration", values: { ounces: 16.9 } }),
      ),
      // Told golf is Jane's, it files it for her.
      round(use("log_tracker_entry", { trackerName: "Golf", forProfile: "Jane QA", values: { duration: 30 } })),
      done("All logged."),
    ];
    const res = await withJaneSelected(() => processMessage(MSG, [], "u1"));

    expect(ledger()).toEqual({
      "Poop Pants": ["Hydration", "Pizza", "Running"],
      "Jane QA": ["Golf", "Hydration", "Pizza"],
    });
    // The model was told the plan up front.
    expect(seen[0]).toContain(`"She played golf for 30 minutes" → Jane QA (forProfile:"Jane QA")`);
    // And the reply names each person.
    expect(res.reply).toMatch(/Recorded for you: [^.]*Pizza[^.]*\./);
    expect(res.reply).toMatch(/For Jane QA: [^.]*Golf[^.]*\./);
    expect(res.reply).toMatch(/For Jane QA: [^.]*Pizza/);
  });

  it("someone the model skipped gets one more round, not a guess", async () => {
    script = [
      round(
        use("log_tracker_entry", { trackerName: "Nutrition", values: { item: "Pizza", calories: 285 } }),
        use("log_tracker_entry", { trackerName: "Nutrition", forProfile: "Jane QA", values: { item: "Pizza", calories: 285 } }),
        use("log_tracker_entry", { trackerName: "Running", values: { distance: 3, unit: "miles" } }),
        use("log_tracker_entry", { trackerName: "Hydration", values: { ounces: 16.9 } }),
        use("log_tracker_entry", { trackerName: "Hydration", forProfile: "Jane QA", values: { ounces: 16.9 } }),
      ),
      done("Logged pizza, your run and water for both of you."),
      round(use("log_tracker_entry", { trackerName: "Golf", forProfile: "Jane QA", values: { duration: 30 } })),
      done("Also logged Jane's golf."),
    ];
    await processMessage(MSG, [], "u1");
    expect(ledger()["Jane QA"]).toEqual(["Golf", "Hydration", "Pizza"]);
    expect(seen.some((s) => /Nothing was recorded yet for these parts/.test(s) && /She played golf/.test(s))).toBe(true);
  });
});

describe("genuinely ambiguous", () => {
  it('"she" who could be Jane or Mary is asked about, not saved', async () => {
    db.profiles = [SELF, JANE, { ...MARY, fields: {} }];
    script = [
      round(use("log_tracker_entry", { trackerName: "Golf", forProfile: "Jane QA", values: { duration: 60 } })),
      done("Who played golf — Jane or Mary?"),
    ];
    const res = await processMessage("Jane and Mary came over. She played golf for an hour.", [], "u1");
    expect(db.entries).toHaveLength(0);
    expect(seen[0]).toMatch(/UNCLEAR\. Do NOT save it/);
    expect(seen.some((s) => /ATTRIBUTION_AMBIGUOUS/.test(s))).toBe(true);
    expect(res.reply).toMatch(/Jane or Mary/);
  });
});

describe("the door: an AI request carries no dashboard scope", () => {
  const through = async (path: string) => {
    const { authMiddleware } = await import("../server/auth");
    let inside: string[] | null = null;
    const req: any = { baseUrl: "/api", path, headers: { "x-active-profile-ids": JANE.id }, method: "POST" };
    await new Promise<void>((resolve) => {
      void authMiddleware(req, { status: () => ({ json: () => resolve() }) } as any, () => { inside = getActiveProfileIds(); resolve(); });
    });
    return inside;
  };

  it("the chat and a scanned label run with no dashboard scope; a manual form keeps it", async () => {
    expect(await through("/chat")).toEqual([]);
    expect(await through("/nutrition/log-scan")).toEqual([]);
    expect(await through("/expenses")).toEqual([JANE.id]);
  });
});
