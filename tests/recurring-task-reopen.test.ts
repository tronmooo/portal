// A repeating task that is finished with nothing open reopens on its next date
// (owner, 2026-12-02: "make sure the reoccurring tasks get reset and open up
// when it needs to open up"). Completing a date makes the next row at once;
// when that step failed, or the completion predates it, every row of the
// routine was "done" and nothing ever brought it back. `routinesToReopen`
// finds them; the storage makes the next row the way a completion would.
import { describe, it, expect } from "vitest";
import { routinesToReopen } from "../shared/routine-completion";
import { MemStorage } from "../server/storage";

const TODAY = "2026-12-02"; // a Wednesday
const row = (id: string, extra: any = {}) => ({
  id, title: "Pet my dog", status: "done", dueDate: "2026-12-01", tags: ["recur:daily"],
  linkedProfiles: [], completedAt: "2026-12-01T21:00:00Z", ...extra,
});

describe("routinesToReopen", () => {
  it("answers the latest done row of a routine with nothing open", () => {
    const out = routinesToReopen([row("a", { dueDate: "2026-11-30" }), row("b")], [], TODAY);
    expect(out.map((t) => t.id)).toEqual(["b"]);
  });
  it("leaves a routine alone when one of its rows is open", () => {
    expect(routinesToReopen([row("a"), row("b", { status: "todo", dueDate: TODAY })], [], TODAY)).toEqual([]);
  });
  it("never reopens a one-time task, a paused routine or a series that has ended", () => {
    expect(routinesToReopen([
      row("once", { tags: [] }),
      row("paused", { title: "Water plants", tags: ["recur:daily", "rpaused"] }),
      row("ended", { title: "Antibiotics", tags: ["recur:daily", "runtil:2026-12-01"] }),
      row("count", { title: "Physio", tags: ["recur:weekly", "rcount:3", "rdone:3"] }),
    ], [], TODAY)).toEqual([]);
  });
  it("respects a deleted open row: taking it off the list was the person's choice", () => {
    const deleted = [row("next", { status: "todo", dueDate: TODAY })];
    expect(routinesToReopen([row("b")], deleted, TODAY)).toEqual([]);
    // A deleted OLDER row does not count against it.
    expect(routinesToReopen([row("b")], [row("old", { dueDate: "2026-11-20" })], TODAY).map((t) => t.id)).toEqual(["b"]);
  });
  it("keeps routines of different owners apart", () => {
    const out = routinesToReopen([row("mine"), row("janes", { linkedProfiles: ["jane"] }), row("janes-open", { linkedProfiles: ["jane"], status: "todo", dueDate: TODAY })], [], TODAY);
    expect(out.map((t) => t.id)).toEqual(["mine"]);
  });
});

describe("MemStorage.reopenFinishedRoutines", () => {
  it("makes the next occurrence of a stuck routine on its date — today, not in the past — once", async () => {
    const s = new MemStorage();
    // Rows recorded as done with nothing open (MemStorage makes no next row
    // on completion: exactly the state a failed spawn leaves).
    const done = async (data: any) => { const t = await s.createTask(data); await s.updateTask(t.id, { status: "done" } as any); };
    // Done a week ago, nothing open: the next daily occurrence is today.
    await done({ title: "Pet my dog", dueDate: "2026-11-25", tags: ["recur:daily"] });
    // A weekly chore done last Wednesday reopens today (Wednesday).
    await done({ title: "Put out the trash", dueDate: "2026-11-25", tags: ["recur:weekly"] });
    // A one-time task stays done.
    await done({ title: "Call John", dueDate: "2026-11-20", tags: [] });
    expect(await s.reopenFinishedRoutines(TODAY)).toBe(2);
    const open = (await s.getTasks()).filter((t) => t.status !== "done").map((t) => [t.title, t.dueDate]).sort();
    expect(open).toEqual([["Pet my dog", TODAY], ["Put out the trash", TODAY]]);
    // Idempotent: now that each routine has an open row, nothing more.
    expect(await s.reopenFinishedRoutines(TODAY)).toBe(0);
  });
});
