// Chat completes a routine the way the Tasks page does (owner, 2026-12-01):
// "I mowed the lawn" marks ONE date done, and the reply names that date and
// the next one from the server's facts — never the model's own date math.
// A completion the storage layer refuses (ROUTINE_JUST_COMPLETED: the next
// week's row, created moments ago) is reported as nothing more done.

import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";
import { RoutineJustCompletedError, ROUTINE_JUST_COMPLETED } from "../shared/routine-completion";

const SELF = { id: "p-self", name: "Robin", type: "self" };
type Task = { id: string; title: string; status: string; dueDate?: string; tags: string[]; linkedProfiles: string[]; createdAt?: string };
const db: { tasks: Task[]; refuse: Set<string> } = { tasks: [], refuse: new Set() };

vi.mock("../server/storage", () => ({
  storage: {
    _timezone: "UTC",
    getProfiles: async () => [SELF],
    getHabits: async () => [],
    getTasks: async () => db.tasks,
    getGoals: async () => [],
    getEvents: async () => [],
    getTrackers: async () => [],
    getExpenses: async () => [],
    getObligations: async () => [],
    getMemories: async () => [],
    getDocuments: async () => [],
    getJournalEntries: async () => [],
    updateTask: async (id: string, patch: any) => {
      if (db.refuse.has(id)) throw new RoutineJustCompletedError("Mow the lawn was just marked done. The next one is Tue, Dec 8; it was not marked done.");
      const t = db.tasks.find(x => x.id === id);
      if (!t) return undefined;
      Object.assign(t, patch);
      return t;
    },
  },
}));
vi.mock("@anthropic-ai/sdk", () => ({ default: class { messages = { create: async () => ({ content: [] }) }; } }));

let executeTool: (name: string, input: any, userId?: string) => Promise<any>;
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-01T18:00:00Z"));
  db.refuse = new Set();
  db.tasks = [
    { id: "t-mow", title: "Mow the lawn", status: "todo", dueDate: "2026-12-01", tags: ["recur:weekly", "rdone:1"], linkedProfiles: [SELF.id] },
    { id: "t-milk", title: "Buy milk", status: "todo", tags: [], linkedProfiles: [SELF.id] },
  ];
  ({ executeTool } = await import("../server/ai-engine"));
});
afterEach(() => { vi.useRealTimers(); });

describe("complete_task on a routine", () => {
  it("marks one date done and answers with the date it counted for and the next one", async () => {
    const res = await executeTool("complete_task", { title: "mow the lawn", __userMessage: "I mowed the lawn" }, "u1");
    expect(res.error).toBeUndefined();
    expect(res.status).toBe("done");
    expect(res.routine).toEqual({
      completedFor: "2026-12-01",
      nextDate: "2026-12-08",
      ended: false,
      message: "Mow the lawn: done for today. Next: Tue, Dec 8.",
    });
  });

  it("a refused second completion is an error naming that nothing more was done", async () => {
    db.refuse.add("t-mow");
    const res = await executeTool("complete_task", { title: "mow the lawn" }, "u1");
    expect(res.code).toBe(ROUTINE_JUST_COMPLETED);
    expect(res.error).toMatch(/just marked done/);
    expect(db.tasks.find(t => t.id === "t-mow")!.status).toBe("todo");
  });

  it("a one-time task answers as before, with no routine block", async () => {
    const res = await executeTool("complete_task", { title: "buy milk" }, "u1");
    expect(res.status).toBe("done");
    expect(res.routine).toBeUndefined();
  });

  it("the tool tells the model to confirm with routine.message and never complete the next week", async () => {
    const { TOOL_DEFINITIONS } = await import("../server/ai-engine") as any;
    const def = (TOOL_DEFINITIONS as any[]).find(t => t.name === "complete_task");
    expect(def.description).toMatch(/routine\.message/);
    expect(def.description).toMatch(/never again for the next week/);
  });
});
