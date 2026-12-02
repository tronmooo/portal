// A direct "delete X" is its own confirmation (review 2026-11-30; the
// integrity chat runs of 2026-11-27 logged about one delete in six coming back
// as "…Shall I go ahead?" — a tracker entry, a budget — with nothing run).
// The server gives such a turn ONE more round, told the message was the
// confirmation (shared/delete-confirm-ask.ts). A question about WHICH record,
// a message that is not a plain request, or a turn where a delete tool already
// answered is left alone.
//
// The rule is tested on its own and through the REAL chat loop: only the
// model and the store are fakes.
import { describe, it, expect, beforeEach, vi } from "vitest";
import { asksToConfirmRequestedDelete, isDirectDeleteRequest, isDeleteConfirmationQuestion } from "../shared/delete-confirm-ask";

process.env.ANTHROPIC_API_KEY = "test-key-not-used";

const SELF = { id: "p-self", name: "Robert", type: "self", fields: {} };
const db: any = { budgets: [], deleted: [], script: [], modelRequests: [] };

vi.mock("../server/storage", () => {
  const impl: Record<string, any> = {
    _timezone: "America/Los_Angeles",
    getProfiles: async () => [SELF],
    getSelfProfile: async () => SELF,
    getBudgets: async () => db.budgets,
    deleteBudget: async (_month: string, id: string) => { db.deleted.push(id); db.budgets = db.budgets.filter((b: any) => b.id !== id); return true; },
    getPreference: async () => null,
    createAiActionLog: async (row: any) => ({ id: "log1", ...row }),
  };
  const storage = strictDouble(impl, { name: "chat-direct-delete-no-confirm", empty: ["getAssetPartyLinks", "getDocuments", "getDomains", "getEvents", "getExpenses", "getGoals", "getHabits", "getIncomes", "getJournalEntries", "getLiabilityProfileLinks", "getMemories", "getObligations", "getPaychecks", "getTasks", "getTrackers", "listUserNotifications"], noop: ["clearRequestMemo", "enableRequestMemo"] });
  return { storage };
});

const msg = (stop_reason: string, content: any[]) => ({
  id: "m", type: "message", role: "assistant", model: "x", stop_reason, usage: { input_tokens: 1, output_tokens: 1 }, content,
});
const RESPONSES: Record<string, () => any> = {
  // What the model said on the preview, 2026-11-27.
  asks: () => msg("end_turn", [{ type: "text", text: "You have an Education budget of $200 for this month. Shall I go ahead and delete it?" }]),
  which: () => msg("end_turn", [{ type: "text", text: "You have two education budgets:\n1. Education — $200\n2. Education (books) — $50\nWhich one should I delete?" }]),
  deletes: () => msg("tool_use", [{ type: "tool_use", id: "d1", name: "delete_budget", input: { category: "education" } }]),
  done: () => msg("end_turn", [{ type: "text", text: "Deleted your Education budget." }]),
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
  db.budgets = [{ id: "b-edu", category: "education", amount: 200 }];
  db.deleted = [];
  db.script = [];
  db.modelRequests = [];
  ({ processMessage } = await import("../server/ai-engine"));
});

describe("what counts as a direct delete and a confirmation question", () => {
  it("the logged messages are direct requests", () => {
    for (const m of [
      "Delete my education budget for this month",
      'Delete the last entry in my "Pushups T123" tracker',
      'Delete the "Side gig" income',
      "please remove my coffee entry from today",
      "Can you get rid of the gym tracker",
      "ok, delete the dentist event",
    ]) expect(isDirectDeleteRequest(m), m).toBe(true);
  });
  it("a mention, a question for advice or a negation is not", () => {
    for (const m of [
      "I think I logged my coffee twice",
      "should I delete my education budget?",
      "don't delete the budget, just lower it",
      "what did I spend on education?",
      "delete",
    ]) expect(isDirectDeleteRequest(m), m).toBe(false);
  });
  it("cancel / clear, several records, everything, and a bare name keep the model's question (verifier, 2026-12-01)", () => {
    for (const m of [
      "Cancel my Netflix",
      "cancel the Netflix subscription",
      "clear my running tracker",
      "delete my entries",
      "remove the last 3 entries",
      "delete the last two entries in my water tracker",
      "delete everything",
      "delete all my tasks",
      "delete both coffee expenses",
      "remove Bob",
      "delete Bob Smith",
    ]) expect(isDirectDeleteRequest(m), m).toBe(false);
  });
  it("a message that offers a choice or points at one of several keeps the question (re-review, 2026-12-01)", () => {
    for (const m of [
      "delete the budget for groceries or the one for gas?",
      "delete either the gas budget or the groceries budget",
      "Can you get rid of the gym tracker?",
      "delete the expense I added twice",
      "delete the duplicate expense",
      "remove the other coffee entry",
      "delete one of the coffee expenses",
    ]) expect(isDirectDeleteRequest(m), m).toBe(false);
  });
  it("a yes/no confirmation is caught; a question about which one is not", () => {
    expect(isDeleteConfirmationQuestion("I found today's entry (25 reps). Shall I go ahead?")).toBe(true);
    expect(isDeleteConfirmationQuestion("Do you want me to delete the Education budget ($200)?")).toBe(true);
    expect(isDeleteConfirmationQuestion("Are you sure you want to remove it?")).toBe(true);
    expect(isDeleteConfirmationQuestion("Which entry should I delete — today's or yesterday's?")).toBe(false);
    expect(isDeleteConfirmationQuestion("Two match:\n- Coffee 8am\n- Coffee 3pm\nShall I delete both?")).toBe(false);
    expect(isDeleteConfirmationQuestion("Deleted your Education budget.")).toBe(false);
    // alternatives, several records
    expect(isDeleteConfirmationQuestion("Do you want me to delete the Netflix bill, or set an end date instead?")).toBe(false);
    expect(isDeleteConfirmationQuestion("I found 2 matches for coffee today. Shall I delete both?")).toBe(false);
    expect(isDeleteConfirmationQuestion("I found 3 entries from today. Shall I go ahead?")).toBe(false);
    expect(isDeleteConfirmationQuestion("Should I delete all of them?")).toBe(false);
    // several candidates however they are worded
    expect(isDeleteConfirmationQuestion("You have two coffee expenses today, $5 and $6. Want me to delete the $6 one?")).toBe(false);
    expect(isDeleteConfirmationQuestion("There are two coffee expenses. Shall I delete the newer one?")).toBe(false);
    expect(isDeleteConfirmationQuestion("I see a $5 coffee on Nov 29 and a $5 coffee on Nov 30. Shall I delete it?")).toBe(false);
    expect(isDeleteConfirmationQuestion("Your gym entry from today is $5. Shall I go ahead?")).toBe(true);
  });
  it("a delete tool that already answered (candidates, not found) leaves the question alone", () => {
    const base = { message: "Delete my education budget", reply: "Shall I go ahead and delete it?" };
    expect(asksToConfirmRequestedDelete({ ...base, destructiveToolRan: false })).toBe(true);
    expect(asksToConfirmRequestedDelete({ ...base, destructiveToolRan: true })).toBe(false);
  });
});

describe("the extra round is only for one named record", () => {
  it("'delete the duplicate expense' answered with two candidates is left alone", () => {
    for (const message of ["delete the expense I added twice", "delete the duplicate expense"]) {
      expect(asksToConfirmRequestedDelete({ message, reply: "You have two coffee expenses today, $5 and $6. Want me to delete the $6 one?", destructiveToolRan: false }), message).toBe(false);
    }
  });
  it("a reply that points at one of several ('another … this one') is left alone (third review, 2026-12-01)", () => {
    for (const reply of ["There's another coffee expense too. Shall I delete this one?", "I see one more like it. Should I delete that one?"]) {
      expect(asksToConfirmRequestedDelete({ message: "delete the coffee expense", reply, destructiveToolRan: false }), reply).toBe(false);
    }
    // a plain confirmation of the one named record still gets the extra round
    expect(asksToConfirmRequestedDelete({ message: "delete the coffee expense", reply: "Shall I delete the coffee expense from today?", destructiveToolRan: false })).toBe(true);
  });
  it("'Cancel my Netflix' answered with 'delete or end date?' is left alone", () => {
    expect(asksToConfirmRequestedDelete({ message: "Cancel my Netflix", reply: "Do you want me to delete the Netflix bill, or set an end date?", destructiveToolRan: false })).toBe(false);
  });
  it("'remove Bob' answered with a confirmation is left alone (a person's delete cascades)", () => {
    expect(asksToConfirmRequestedDelete({ message: "remove Bob", reply: "This will delete Bob's profile and everything linked to it. Are you sure?", destructiveToolRan: false })).toBe(false);
  });
});

describe("'Delete my education budget for this month' through the chat loop", () => {
  it("a 'Shall I go ahead?' reply gets one more round, and the budget is deleted", async () => {
    db.script = ["asks", "deletes", "done"];
    const res = await processMessage("Delete my education budget for this month", [], "u1");
    expect(db.deleted).toEqual(["b-edu"]);
    expect(String(res.reply)).not.toMatch(/shall i go ahead/i);
    // The second request told the model the message was the confirmation.
    const nudge = db.modelRequests[1].messages.at(-1);
    expect(JSON.stringify(nudge)).toMatch(/IS their confirmation/);
  });

  it("a question about WHICH budget is the reply — nothing is deleted", async () => {
    db.script = ["which"];
    const res = await processMessage("Delete my education budget for this month", [], "u1");
    expect(db.deleted).toEqual([]);
    expect(String(res.reply)).toMatch(/Which one/);
    expect(db.modelRequests).toHaveLength(1);
  });

  it("the extra round is given once: a model that asks again is answered as it is", async () => {
    db.script = ["asks", "asks"];
    const res = await processMessage("Delete my education budget for this month", [], "u1");
    expect(db.deleted).toEqual([]);
    expect(db.modelRequests).toHaveLength(2);
    expect(String(res.reply)).toMatch(/Shall I go ahead/);
  });
});
