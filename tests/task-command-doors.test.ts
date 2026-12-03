// Remediation register F61: a task is created by ONE command
// (server/commands/task.ts), whichever door it came through.
//
// The same task is sent through chat's `create_task` tool, the document action
// path's inputs and the command as the form's route calls it, against one
// strict storage double; what reaches storage is compared field by field. The
// inputs are the ones the doors used to disagree on: markup in the text, a
// clock time written the way a person writes it, a monthly series that must be
// pinned to its start day. (The stored rows themselves are checked on real
// Postgres by tests/isolated/storage-conformance.ts, section "tasks".)
import { describe, it, expect, beforeEach, vi } from "vitest";

const h = vi.hoisted(() => ({ written: [] as any[], existing: [] as any[], seq: 0 }));

vi.mock("../server/storage", () => {
  const SELF = { id: "p-self", type: "self", name: "Sam", fields: {}, tags: [] };
  const impl: Record<string, any> = {
    _timezone: "America/Chicago",
    getProfiles: async () => [SELF],
    getSelfProfile: async () => SELF,
    // The tasks already on the list: empty unless a case is about duplicates.
    getTasks: async () => h.existing,
    createTask: async (data: any) => { const row = { id: `t${++h.seq}`, status: "todo", ...data }; h.written.push(row); return row; },
    linkProfileTo: async () => undefined,
  };
  const storage = (globalThis as any).strictDouble(impl, {
    name: "task-command-doors",
    noop: ["enableRequestMemo", "clearRequestMemo", "disableRequestMemo"],
  });
  return { storage };
});
vi.mock("@anthropic-ai/sdk", () => ({ default: class { messages = { create: async () => ({ content: [] }) }; } }));

let executeTool: (name: string, input: any, userId?: string) => Promise<any>;
let createTask: typeof import("../server/commands/task").createTask;
let storage: any;

beforeEach(async () => {
  h.written.length = 0; h.existing.length = 0; h.seq = 0;
  ({ executeTool } = await import("../server/ai-engine"));
  ({ createTask } = await import("../server/commands/task"));
  ({ storage } = await import("../server/storage"));
});

const stored = (row: any) => {
  const { id, status, __allowDuplicate, source, ...rest } = row;
  return rest;
};
const ctx = () => ({ storage, timezone: "America/Chicago", source: "form" as const });

const CASES: Array<{ name: string; input: Record<string, any> }> = [
  { name: "markup in the title and description", input: { title: "Call the roofer<script>alert(1)</script>", description: "About the leak<iframe src=x></iframe>", dueDate: "2026-11-12" } },
  { name: "a clock time as a person writes it", input: { title: "Pick up the cake", dueDate: "2026-11-12", dueTime: "3pm" } },
  { name: "a monthly series is pinned to its start day", input: { title: "Pay the gardener", dueDate: "2026-01-31", tags: ["recur:monthly"] } },
  { name: "an undated task", input: { title: "Sort the garage" } },
];

describe("the same task through chat and through the form's command is the same write", () => {
  for (const c of CASES) {
    it(c.name, async () => {
      const viaChat = await executeTool("create_task", { ...c.input, forProfile: "me", __userMessage: `remind me: ${c.input.title}` }, "u1");
      expect(viaChat?.error, `chat refused: ${viaChat?.error}`).toBeUndefined();
      const viaForm = await createTask(ctx(), { ...c.input, linkedProfiles: h.written[0]?.linkedProfiles ?? [] });
      expect(viaForm.ok, `the command refused: ${(viaForm as any).error}`).toBe(true);
      expect(h.written).toHaveLength(2);
      expect(stored(h.written[0])).toEqual(stored(h.written[1]));
    });
  }

  it("what is stored is cleaned, timed and anchored", async () => {
    await createTask(ctx(), { title: "Rent<script>x</script>", dueDate: "2026-01-31", dueTime: "9:30 am", tags: ["recur:monthly"] });
    expect(h.written).toHaveLength(1);
    expect(h.written[0].title).toBe("Rent");
    expect(h.written[0].dueTime).toBe("09:30");
    expect(h.written[0].tags).toEqual(["recur:monthly", "ranchor:31"]);
  });

  it("a weekly series is not anchored to a day of the month, and an anchor already there is kept", async () => {
    await createTask(ctx(), { title: "Bins out", dueDate: "2026-01-31", tags: ["recur:weekly"] });
    await createTask(ctx(), { title: "Rent", dueDate: "2026-01-31", tags: ["recur:monthly", "ranchor:1"] });
    expect(h.written[0].tags).toEqual(["recur:weekly"]);
    expect(h.written[1].tags).toEqual(["recur:monthly", "ranchor:1"]);
  });

  it("a time chat cannot read is left out and SAID; the command itself refuses one", async () => {
    const viaChat = await executeTool("create_task", { title: "Water the plants", dueDate: "2026-11-12", dueTime: "sometime", forProfile: "me", __userMessage: "water the plants sometime" }, "u1");
    expect(viaChat?.error).toBeUndefined();
    expect(h.written).toHaveLength(1);
    expect(h.written[0].dueTime).toBeUndefined();
    expect(String(viaChat.note)).toMatch(/"sometime" could not be read/);
    const direct = await createTask(ctx(), { title: "Water the plants", dueTime: "sometime" });
    expect(direct).toMatchObject({ ok: false, status: 400 });
    expect(h.written).toHaveLength(1);
  });

  it("a task with no title, or a date that is not a day, is refused and nothing is written", async () => {
    for (const input of [{ title: "" }, { title: "   " }, { title: 7 }, { title: "<script>x</script>" }, { title: "Dentist", dueDate: "next week" }, { title: "Dentist", priority: "urgent" }, { title: "Dentist", tags: "home" }, { title: "Dentist", linkedProfiles: "p-self" }]) {
      const r = await createTask(ctx(), input as any);
      expect(r.ok, `accepted ${JSON.stringify(input)}`).toBe(false);
    }
    expect(h.written).toHaveLength(0);
  });

  // The one duplicate rule (shared/task-duplicate.ts; its own cases are in
  // tests/task-one-duplicate-rule.test.ts): chat and the form's command give
  // the same answer about the same task, each in its own words.
  const ON_LIST = { id: "t-old", title: "Call the dentist", status: "todo", dueDate: "2026-11-12", linkedProfiles: ["p-self"] };
  it("a task already on the list is written by neither door, and both name it", async () => {
    h.existing.push(ON_LIST);
    const viaChat = await executeTool("create_task", { title: "call dentist", dueDate: "2026-11-12", forProfile: "me", __userMessage: "remind me to call the dentist on the 12th" }, "u1");
    expect(viaChat).toMatchObject({ id: "t-old", deduped: true });
    const viaForm = await createTask(ctx(), { title: "call dentist", dueDate: "2026-11-12" });
    expect(viaForm).toMatchObject({ ok: false, status: 409, duplicate: true, tier: "same", existingId: "t-old" });
    expect(h.written).toHaveLength(0);
  });

  it("a task that only looks alike is written by both doors, and both say what it looks like", async () => {
    h.existing.push(ON_LIST);
    const viaChat = await executeTool("create_task", { title: "Call the dentist office", dueDate: "2026-11-12", forProfile: "me", __userMessage: "remind me to call the dentist office on the 12th" }, "u1");
    expect(viaChat?.error).toBeUndefined();
    expect(String(viaChat.note)).toMatch(/similar task is already on the list: "Call the dentist"/);
    const viaForm = await createTask(ctx(), { title: "Call the dentist office", dueDate: "2026-11-12" });
    expect(viaForm).toMatchObject({ ok: true, similarTo: { id: "t-old" } });
    expect(h.written).toHaveLength(2);
  });

  it("the same title with a day on only one of them: the door's choice until the owner rules (chat declines, the form creates and warns)", async () => {
    h.existing.push({ ...ON_LIST, dueDate: undefined });
    const viaChat = await executeTool("create_task", { title: "Call the dentist", dueDate: "2026-11-12", forProfile: "me", __userMessage: "call the dentist on the 12th" }, "u1");
    expect(viaChat).toMatchObject({ id: "t-old", deduped: true });
    expect(h.written).toHaveLength(0);
    const viaForm = await createTask(ctx(), { title: "Call the dentist", dueDate: "2026-11-12" });
    expect(viaForm).toMatchObject({ ok: true, similarTo: { id: "t-old" } });
    expect(h.written).toHaveLength(1);
  });

  it("a confirmed second task is written without the check", async () => {
    h.existing.push(ON_LIST);
    const r = await createTask(ctx(), { title: "Call the dentist", dueDate: "2026-11-12", allowDuplicate: true });
    expect(r.ok).toBe(true);
    expect(h.written).toHaveLength(1);
  });
});

// Until a lint rule can say it (remediation register F99): a task a door
// creates is written through the command. The storage layer's own recurrence
// engine (the next date of a repeating task) lives in the storage files.
describe("a task is written through the one command", () => {
  it("no server file calls storage.createTask directly", async () => {
    const { readdirSync, readFileSync, statSync } = await import("node:fs");
    const path = await import("node:path");
    const root = path.resolve(__dirname, "../server");
    const OWNERS = new Set(["commands/task.ts", "storage.ts", "supabase-storage.ts"]);
    const found: string[] = [];
    const walk = (dir: string) => {
      for (const f of readdirSync(dir)) {
        const full = path.join(dir, f);
        if (statSync(full).isDirectory()) { walk(full); continue; }
        if (!f.endsWith(".ts")) continue;
        const rel = path.relative(root, full).replace(/\\/g, "/");
        if (OWNERS.has(rel)) continue;
        const calls = (readFileSync(full, "utf8").match(/\b(?:storage|store|s|ctx\.storage)\.createTask\(/g) || []).length;
        if (calls) found.push(`${rel} (${calls})`);
      }
    };
    walk(root);
    expect(found, "call createTask from server/commands/task.ts").toEqual([]);
  });
});
