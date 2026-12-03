// Remediation register F61 (second half): whether a new task repeats one
// already on the list is ONE rule (shared/task-duplicate.ts), applied by the
// one command (server/commands/task.ts) for every door.
//
// Before, the form, chat, the document executor and the storage layer each had
// their own answer. The cases below are the ones they disagreed on.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { findTaskDuplicate, titleLikeness } from "../shared/task-duplicate";
import { startHarness, type Harness } from "./helpers/route-harness";

const SELF = "p-self", JANE = "p-jane";
const open = (over: Record<string, unknown>) => ({ id: "t1", title: "Call the dentist", status: "todo", linkedProfiles: [SELF], ...over });
const verdict = (candidate: any, existing: any[], selfId: string | null = SELF) => findTaskDuplicate(candidate, existing, { selfId }).tier;

describe("the one task duplicate rule", () => {
  it("the same title for the same owner on the same day, or with no day on either, is that task", () => {
    expect(verdict({ title: "Call the dentist", dueDate: "2026-12-10", linkedProfiles: [SELF] }, [open({ dueDate: "2026-12-10" })])).toBe("same");
    expect(verdict({ title: "call dentist!", linkedProfiles: [SELF] }, [open({})])).toBe("same");
    expect(verdict({ title: "Buy a gift for Sarah" }, [open({ title: "Buy gift for Sarah" })])).toBe("same");
  });

  it("a task with no owner is the account holder's, on either side (the form used to create it twice)", () => {
    expect(verdict({ title: "Call the dentist" }, [open({ linkedProfiles: [] })])).toBe("same");
    expect(verdict({ title: "Call the dentist", linkedProfiles: [] }, [open({})])).toBe("same");
    expect(verdict({ title: "Call the dentist", linkedProfiles: [JANE] }, [open({ linkedProfiles: [] })])).toBe("none");
  });

  it("another person's task of that title is not this one (the document door used to refuse it)", () => {
    expect(verdict({ title: "Call the dentist", dueDate: "2026-12-10", linkedProfiles: [JANE] }, [open({ dueDate: "2026-12-10" })])).toBe("none");
  });

  it("a finished or deleted task is never a duplicate (the document door used to count finished ones)", () => {
    expect(verdict({ title: "Call the dentist" }, [open({ status: "done" })])).toBe("none");
    expect(verdict({ title: "Call the dentist" }, [open({ deletedAt: "2026-12-01T00:00:00Z" })])).toBe("none");
  });

  it("the same title where only one has a day is unclear, in both directions", () => {
    expect(verdict({ title: "Call the dentist", dueDate: "2026-12-10" }, [open({})])).toBe("unclear");
    expect(verdict({ title: "Call the dentist" }, [open({ dueDate: "2026-12-10" })])).toBe("unclear");
  });

  it("looking alike is not being the same: a day apart, or a similar title that day", () => {
    expect(verdict({ title: "Call the dentist", dueDate: "2026-12-11" }, [open({ dueDate: "2026-12-10" })])).toBe("similar");
    expect(verdict({ title: "Call the dentist office", dueDate: "2026-12-10" }, [open({ dueDate: "2026-12-10" })])).toBe("similar");
    expect(verdict({ title: "Call the dentist", dueDate: "2026-12-20" }, [open({ dueDate: "2026-12-10" })])).toBe("none");
    expect(verdict({ title: "Call mom", dueDate: "2026-12-10" }, [open({ dueDate: "2026-12-10" })])).toBe("none");
  });

  it("the surest match wins, and titles made only of filler words are compared as written", () => {
    const r = findTaskDuplicate({ title: "Call the dentist", dueDate: "2026-12-10" }, [open({ id: "a" }), open({ id: "b", dueDate: "2026-12-10" })], { selfId: SELF });
    expect([r.tier, r.existing?.id]).toEqual(["same", "b"]);
    expect(titleLikeness("To do", "For the")).toBe(0);
    expect(titleLikeness("To do", "to do")).toBe(1);
  });
});

describe("the form's door answers from that rule (real route)", () => {
  let h: Harness;
  beforeEach(async () => { h = await startHarness({ profiles: [{ id: "self-1", type: "self", name: "Test" }, { id: "jane-1", type: "person", name: "Jane" }] }); });
  afterEach(async () => { await h.close(); });
  const tasksNamed = (title: string) => h.db.tasks.filter((t: any) => t.title === title);

  it("the same undated task twice is refused with the existing one, and one row is stored", async () => {
    const first = await h.api("POST", "/api/tasks", { title: "Sort the garage" });
    expect(first.status).toBe(201);
    const second = await h.api("POST", "/api/tasks", { title: "Sort the garage" });
    expect(second.status).toBe(409);
    expect(second.data).toMatchObject({ duplicate: true, existingId: first.data.id });
    expect(tasksNamed("Sort the garage")).toHaveLength(1);
  });

  it("the same dated task twice is refused; for another person it is their own task", async () => {
    expect((await h.api("POST", "/api/tasks", { title: "Book flights", dueDate: "2026-12-10" })).status).toBe(201);
    const again = await h.api("POST", "/api/tasks", { title: "Book flights", dueDate: "2026-12-10" });
    expect(again.status).toBe(409);
    expect(String(again.data.error)).toMatch(/already exists for that day/);
    expect((await h.api("POST", "/api/tasks", { title: "Book flights", dueDate: "2026-12-10", linkedProfiles: ["jane-1"] })).status).toBe(201);
    expect(tasksNamed("Book flights")).toHaveLength(2);
  });

  it("a task that only looks alike is created, with a warning; a confirmed second one is created", async () => {
    await h.api("POST", "/api/tasks", { title: "Water the plants" });
    const dated = await h.api("POST", "/api/tasks", { title: "Water the plants", dueDate: "2026-12-10" });
    expect(dated.status).toBe(201);
    expect(String(dated.data.warning)).toMatch(/similar/i);
    const confirmed = await h.api("POST", "/api/tasks", { title: "Water the plants", skipDupCheck: true });
    expect(confirmed.status).toBe(201);
    expect(tasksNamed("Water the plants")).toHaveLength(3);
  });

  it("a finished task does not stop the same task being added again", async () => {
    const first = await h.api("POST", "/api/tasks", { title: "Take out the bins" });
    h.db.tasks.find((t: any) => t.id === first.data.id)!.status = "done";
    expect((await h.api("POST", "/api/tasks", { title: "Take out the bins" })).status).toBe(201);
  });
});

// Until a lint rule can say it (register F99): no door keeps a duplicate rule
// of its own for tasks.
describe("no door has its own task duplicate rule", () => {
  const src = (f: string) => readFileSync(path.resolve(__dirname, "..", f), "utf8");
  it("the rule is called from the command only", () => {
    for (const f of ["server/routes.ts", "server/ai-engine.ts", "server/action-executor.ts"]) {
      expect(src(f), f).not.toMatch(/findTaskDuplicate|dedupRecordFromTask\(/);
    }
    expect(src("server/commands/task.ts")).toMatch(/findTaskDuplicate\(/);
  });
  it("chat's create_task carries no title matcher, and a document knows its own to-do by its tag", () => {
    const chat = src("server/ai-engine.ts");
    const at = chat.lastIndexOf('case "create_task": {');
    const body = chat.slice(at, chat.indexOf('case "complete_task": {', at));
    expect(body).not.toMatch(/jaccard|findPossibleDuplicates|dupTask/);
    expect(body).toMatch(/ifUnclear: "decline"/);
    expect(src("server/action-executor.ts")).toMatch(/t\.tags\.includes\(`document:\$\{documentId\}`\)/);
  });
});
