// A read after a write in the same request sees the write (2026-11-29,
// chat-tools.task-linked-to-person on the preview): link_entities filed a task
// under Kin, read it back through the per-request read memo — the pre-write
// rows — answered "could NOT be filed", and the turn reported no write, so no
// version moved and Kin's task list never showed the task.
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { storage, requestStorageContext } from "../server/storage";

function fakeInstance() {
  const calls: string[] = [];
  return {
    calls,
    clearRequestMemo() { calls.push("clear"); },
    async updateTask(id: string, data: any) { calls.push("updateTask"); return { id, ...data }; },
    async getTasks() { calls.push("getTasks"); return []; },
  };
}

describe("the storage proxy", () => {
  it("drops the request's read memo after every write, and not after a read", async () => {
    const inst = fakeInstance();
    await requestStorageContext.run(inst as any, async () => {
      await (storage as any).getTasks();
      await (storage as any).updateTask("t1", { linkedProfiles: ["kin"] });
    });
    expect(inst.calls).toEqual(["getTasks", "updateTask", "clear"]);
  });

  it("a chat turn whose journal recorded a write counts as a write", () => {
    const src = readFileSync("server/routes.ts", "utf8");
    expect(src).toMatch(/\|\| !!writeJournalContext\.getStore\(\)\?\.dirty;/);
  });
});
