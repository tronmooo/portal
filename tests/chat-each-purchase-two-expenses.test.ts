// "Two coffees, $5 each" is two expenses (owner ruling, 2026-11-30, review
// finding: the message could become ONE $5 expense). Identical purchases are
// legitimate (I14); like one food = one entry (Rule 11a), the server does not
// depend on the model: a create_expense that stands for several purchases at
// one price runs as one call per purchase (shared/expense-each.ts).
//
// The rule is tested on its own and through the REAL chat loop: only the
// model and the store are fakes.
import { describe, it, expect, beforeEach, vi } from "vitest";
import { eachPurchasesIn, splitEachExpenseCalls, expenseRepeatAllowance } from "../shared/expense-each";
import { findDuplicateCreateInTurn, recordTurnCreate } from "../shared/ai-tool-routing";

process.env.ANTHROPIC_API_KEY = "test-key-not-used";

const SELF = { id: "p-self", name: "Robert", type: "self", fields: {} };
const db: any = { expenses: [], script: [], modelRequests: [] };

vi.mock("../server/storage", () => {
  const impl: Record<string, any> = {
    _timezone: "America/Los_Angeles",
    getProfiles: async () => [SELF],
    getSelfProfile: async () => SELF,
    getExpenses: async () => db.expenses,
    createExpense: async (data: any) => {
      const row = { id: `exp-${db.expenses.length + 1}`.padEnd(8, "0") + "-0000-4000-8000-000000000000", ...data };
      db.expenses.push(row);
      return row;
    },
    getPreference: async () => null,
    createAiActionLog: async (row: any) => ({ id: "log1", ...row }),
  };
  const storage = strictDouble(impl, { name: "chat-each-purchase-two-expenses", empty: ["getAssetPartyLinks", "getBudgets", "getDocuments", "getDomains", "getEvents", "getGoals", "getHabits", "getIncomes", "getJournalEntries", "getLiabilityProfileLinks", "getMemories", "getObligations", "getPaychecks", "getTasks", "getTrackers", "listUserNotifications"], noop: ["clearRequestMemo", "enableRequestMemo"] });
  return { storage };
});

const msg = (stop_reason: string, content: any[]) => ({
  id: "m", type: "message", role: "assistant", model: "x", stop_reason, usage: { input_tokens: 1, output_tokens: 1 }, content,
});
const coffee = (id: string, amount: number) => ({ type: "tool_use", id, name: "create_expense", input: { description: "Coffee", amount, category: "food" } });
const RESPONSES: Record<string, () => any> = {
  oneAtUnit: () => msg("tool_use", [coffee("t1", 5)]),
  oneAtTotal: () => msg("tool_use", [coffee("t1", 10)]),
  twoAtUnit: () => msg("tool_use", [coffee("t1", 5), coffee("t2", 5)]),
  threeAtUnit: () => msg("tool_use", [coffee("t1", 5), coffee("t2", 5), coffee("t3", 5)]),
  summary: () => msg("end_turn", [{ type: "text", text: "Logged your coffees." }]),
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
  db.expenses = [];
  db.script = [];
  db.modelRequests = [];
  ({ processMessage } = await import("../server/ai-engine"));
});

describe("reading '<count> <things>, $<price> each'", () => {
  it("finds the count and the unit price", () => {
    expect(eachPurchasesIn("Two coffees, $5 each")).toMatchObject([{ count: 2, unit: 5 }]);
    expect(eachPurchasesIn("bought 3 movie tickets at $12.50 each")).toMatchObject([{ count: 3, unit: 12.5 }]);
    expect(eachPurchasesIn("I got a couple of sandwiches for $8 apiece")).toMatchObject([{ count: 2, unit: 8 }]);
  });
  it("needs an explicit count AND 'each'; a count of people is not one", () => {
    expect(eachPurchasesIn("coffees, $5 each")).toEqual([]);
    expect(eachPurchasesIn("two coffees for $10")).toEqual([]);
    expect(eachPurchasesIn("two of us paid $15 each for lunch")).toEqual([]);
    expect(eachPurchasesIn("one coffee, $5 each")).toEqual([]);
  });
  it("sharing, owing, part-payment, something already logged and a weight claim nothing (verifier, 2026-12-01)", () => {
    for (const m of [
      "Dinner was $60, split 3 ways, $20 each",
      "2 hotel rooms $100 each but I only paid for one",
      "10 lbs of apples at $2 each",
      "3 gallons of milk at $4 each",
      "2 of my friends owe me $10 each",
      "two coffees $5 each (already logged). Log a bagel for $5",
    ]) expect(eachPurchasesIn(m), m).toEqual([]);
  });
});

describe("splitting a round's create_expense calls", () => {
  const call = (amount: number) => ({ name: "create_expense", input: { description: "Coffee", amount } });
  it("one call at the unit price, or at the total, becomes one call per purchase at the unit price", () => {
    expect(splitEachExpenseCalls([call(5)], "Two coffees, $5 each").get(0)?.map((i) => i.amount)).toEqual([5, 5]);
    expect(splitEachExpenseCalls([call(10)], "Two coffees, $5 each").get(0)?.map((i) => i.amount)).toEqual([5, 5]);
    const ticket = { name: "create_expense", input: { description: "Movie ticket", amount: 12 } };
    expect(splitEachExpenseCalls([ticket, ticket], "3 movie tickets at $12 each").get(0)?.map((i) => i.amount)).toEqual([12, 12]);
  });
  it("leaves the round alone when it already has one call per purchase, or nothing at that price", () => {
    expect(splitEachExpenseCalls([call(5), call(5)], "Two coffees, $5 each").size).toBe(0);
    expect(splitEachExpenseCalls([call(7)], "Two coffees, $5 each").size).toBe(0);
    expect(splitEachExpenseCalls([call(5)], "a coffee for $5").size).toBe(0);
  });
  it("'each' over a list of things claims nothing: no phantom purchase (re-review, 2026-12-01)", () => {
    for (const m of [
      "2 coffees and a muffin, $5 each",
      "3 bagels and 2 coffees, $4 each",
      "two coffees plus a donut, $3 each",
      "a sandwich, 2 coffees, $5 each",
    ]) expect(eachPurchasesIn(m), m).toEqual([]);
    // the model's calls for the coffees-and-muffin message are run as sent
    const coffee10 = { name: "create_expense", input: { description: "Coffee", amount: 10 } };
    const muffin5 = { name: "create_expense", input: { description: "Muffin", amount: 5 } };
    expect(splitEachExpenseCalls([coffee10, muffin5], "2 coffees and a muffin, $5 each").size).toBe(0);
    expect(expenseRepeatAllowance("2 coffees and a muffin, $5 each", muffin5.input)).toBe(1);
    expect(expenseRepeatAllowance("2 coffees and a muffin, $5 each", { description: "Coffee", amount: 5 })).toBe(1);
    // "with" describes the counted thing; it does not add one
    expect(eachPurchasesIn("two coffees with oat milk, $5 each")).toMatchObject([{ count: 2, unit: 5, noun: "coffees" }]);
  });

  it("an expense that is not the counted thing is never split", () => {
    const bagel = { name: "create_expense", input: { description: "Bagel", amount: 5 } };
    expect(splitEachExpenseCalls([bagel], "Two coffees, $5 each, and a bagel for $5").size).toBe(0);
    const split = splitEachExpenseCalls([call(5), bagel], "Two coffees, $5 each, and a bagel for $5");
    expect([...split.keys()]).toEqual([0]);
    expect(splitEachExpenseCalls([{ name: "create_expense", input: { description: "Dinner", amount: 20 } }], "Dinner was $60, split 3 ways, $20 each").size).toBe(0);
    expect(splitEachExpenseCalls([{ name: "create_expense", input: { description: "Apples", amount: 2 } }], "10 lbs of apples at $2 each").size).toBe(0);
    expect(splitEachExpenseCalls([{ name: "create_expense", input: { description: "Hotel room", amount: 100 } }], "2 hotel rooms $100 each but I only paid for one").size).toBe(0);
  });
  it("a claim handled in an earlier round of the turn is not handled again", () => {
    const seen = new Set<string>();
    expect(splitEachExpenseCalls([call(5)], "Two coffees, $5 each", seen).size).toBe(1);
    expect(splitEachExpenseCalls([call(5)], "Two coffees, $5 each", seen).size).toBe(0);
  });
});

describe("the one-record-per-turn guard", () => {
  const coffee5 = { description: "Coffee", amount: 5 };
  it("allows as many same-name expenses as the message states, and refuses the next", () => {
    const first = recordTurnCreate("create_expense", coffee5)!;
    expect(first).not.toBeNull();
    const allowed = expenseRepeatAllowance("Two coffees, $5 each", coffee5);
    expect(allowed).toBe(2);
    expect(findDuplicateCreateInTurn("create_expense", coffee5, [first], { allowedSameName: allowed })).toBeNull();
    expect(findDuplicateCreateInTurn("create_expense", coffee5, [first, first], { allowedSameName: allowed })).not.toBeNull();
  });
  it("one purchase allows one: the model's own double call is still refused", () => {
    const first = recordTurnCreate("create_expense", coffee5)!;
    const allowed = expenseRepeatAllowance("I bought a coffee for $5", coffee5);
    expect(allowed).toBe(1);
    expect(findDuplicateCreateInTurn("create_expense", coffee5, [first], { allowedSameName: allowed })).not.toBeNull();
    // a claim about something else, or another price, allows nothing extra
    expect(expenseRepeatAllowance("Two bagels, $5 each", coffee5)).toBe(1);
    expect(expenseRepeatAllowance("Two coffees, $4 each", coffee5)).toBe(1);
  });
  it("the guard still holds for records that are not money (one request, one record)", () => {
    const task = recordTurnCreate("create_task", { title: "Buy coffee" });
    expect(task).not.toBeNull();
    expect(findDuplicateCreateInTurn("create_task", { title: "Buy coffee" }, [task!])).not.toBeNull();
  });
});

describe("'Two coffees, $5 each' through the chat loop", () => {
  it("a single $5 create_expense from the model is saved as two $5 expenses", async () => {
    db.script = ["oneAtUnit", "summary"];
    const res = await processMessage("Two coffees, $5 each", [], "u1");
    expect(db.expenses.map((e: any) => e.amount)).toEqual([5, 5]);
    expect(new Set(db.expenses.map((e: any) => e.id)).size).toBe(2);
    const cards = (res.actions as any[]).filter((a) => a.data?._tool === "create_expense" || a.category === "expense");
    expect(cards.length).toBe(2);
    // If the model was asked for another round, it got ONE result under the id it sent.
    const second = db.modelRequests[1];
    if (second) {
      const results = second.messages.at(-1).content.filter((b: any) => b.type === "tool_result");
      expect(results.map((r: any) => r.tool_use_id)).toEqual(["t1"]);
      expect(JSON.parse(results[0].content).expenses).toHaveLength(2);
    }
  });

  it("a single $10 create_expense (the total) is saved as two $5 expenses", async () => {
    db.script = ["oneAtTotal", "summary"];
    await processMessage("Two coffees, $5 each", [], "u1");
    expect(db.expenses.map((e: any) => e.amount)).toEqual([5, 5]);
  });

  it("two $5 calls stay two expenses — nothing is added", async () => {
    db.script = ["twoAtUnit", "summary"];
    await processMessage("Two coffees, $5 each", [], "u1");
    expect(db.expenses.map((e: any) => e.amount)).toEqual([5, 5]);
  });

  it("'I bought a coffee for $5' answered with two identical calls is ONE expense", async () => {
    db.script = ["twoAtUnit", "summary"];
    await processMessage("I bought a coffee for $5", [], "u1");
    expect(db.expenses.map((e: any) => e.amount)).toEqual([5]);
  });

  it("three calls for two coffees store two — the third is refused", async () => {
    db.script = ["threeAtUnit", "summary"];
    await processMessage("Two coffees, $5 each", [], "u1");
    expect(db.expenses.map((e: any) => e.amount)).toEqual([5, 5]);
  });

  it("a message without a count and 'each' is left as the model sent it", async () => {
    db.script = ["oneAtUnit", "summary"];
    await processMessage("Coffee for $5", [], "u1");
    expect(db.expenses.map((e: any) => e.amount)).toEqual([5]);
  });
});
