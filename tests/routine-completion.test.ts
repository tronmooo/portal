// tests/routine-completion.test.ts
//
// Routines (owner, 2026-12-01: "I literally pressed it and it's still
// there"). Production, "Mow the lawn", weekly on Tuesday, at 18:33 UTC:
//
//   18:33:31  Dec 1  done → Dec 8 created
//   18:33:38  Dec 8  done → Dec 15 created   (second tap: the Dec 8 row had
//   18:33:39  Dec 15 done → Dec 22 created    taken Dec 1's place, unticked)
//
// One tap is one date. The storage layer refuses to complete an occurrence a
// completion created moments ago before its date has come, and every door
// reports which date was done and which comes next.

import { describe, it, expect, vi, afterEach } from "vitest";
import {
  checkRoutineCompletion, isRoutine, occurrenceDateOf, routineCompletionMessage,
  routineCompletionSummary, routineFacts, routineSeriesKey, splitRoutines,
  ROUTINE_JUST_COMPLETED, ROUTINE_REPEAT_GUARD_MS, RoutineJustCompletedError,
} from "../shared/routine-completion";
import { nextRecurringTaskSpawn } from "../shared/recurrence";
import { SupabaseStorage } from "../server/supabase-storage";

const TODAY = "2026-12-01"; // a Tuesday
const OWNER = "ff3b9b50-c165-410e-96b8-2319d136982a";
const TAGS = ["migrated:reminder", "recur:weekly", "runtil:2027-08-03"];
const NOW = Date.parse("2026-12-01T18:33:31.900Z");

const dec1 = {
  id: "7e69258c", title: "Mow the lawn", status: "todo", dueDate: "2026-12-01",
  tags: [...TAGS, "rdone:1"], linkedProfiles: [OWNER], createdAt: "2026-09-17T14:28:39.262Z",
};
/** The row completing Dec 1 creates, as the storage layer writes it. */
function spawnedFrom(row: typeof dec1, createdAt: string) {
  const next = nextRecurringTaskSpawn({ dueDate: row.dueDate, tags: row.tags }, TODAY)!;
  return { ...row, id: `next-${next.dueDate}`, status: "todo", dueDate: next.dueDate, tags: next.tags, createdAt };
}

describe("one tap, one date", () => {
  it("the second tap of the production replay is refused: Dec 8 was created 7 s earlier and is not due", () => {
    const dec8 = spawnedFrom(dec1, "2026-12-01T18:33:31.854Z");
    expect(dec8.dueDate).toBe("2026-12-08");
    const r = checkRoutineCompletion(dec8, TODAY, Date.parse("2026-12-01T18:33:38.600Z"));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.code).toBe(ROUTINE_JUST_COMPLETED);
    expect(r.message).toMatch(/Mow the lawn was just marked done\. The next one is Tue, Dec 8/);
  });

  it("the first tap (Dec 1, due today) is allowed though its row is a spawn", () => {
    expect(checkRoutineCompletion({ ...dec1, createdAt: new Date(NOW - 1000).toISOString() }, TODAY, NOW).ok).toBe(true);
  });

  it("the next occurrence completed later than the guard window is the person doing it early", () => {
    const dec8 = spawnedFrom(dec1, new Date(NOW).toISOString());
    expect(checkRoutineCompletion(dec8, TODAY, NOW + ROUTINE_REPEAT_GUARD_MS + 1).ok).toBe(true);
  });

  it("a routine just created (no completion behind it), a one-time task, and a done row are never refused", () => {
    const fresh = { ...dec1, dueDate: "2026-12-08", tags: TAGS, createdAt: new Date(NOW).toISOString() };
    expect(checkRoutineCompletion(fresh, TODAY, NOW + 500).ok).toBe(true);
    const oneTime = { ...dec1, tags: [], dueDate: "2026-12-08", createdAt: new Date(NOW).toISOString() };
    expect(checkRoutineCompletion(oneTime, TODAY, NOW + 500).ok).toBe(true);
    const done = { ...spawnedFrom(dec1, new Date(NOW).toISOString()), status: "done" };
    expect(checkRoutineCompletion(done, TODAY, NOW + 500).ok).toBe(true);
  });
});

describe("what a completion says", () => {
  it("names the date it counted for and the next one", () => {
    const s = routineCompletionSummary(dec1, TODAY)!;
    expect(s).toEqual({ completedFor: "2026-12-01", nextDate: "2026-12-08", ended: false });
    expect(routineCompletionMessage("Mow the lawn", s, TODAY)).toBe("Mow the lawn: done for today. Next: Tue, Dec 8.");
    const early = routineCompletionSummary({ ...dec1, dueDate: "2026-12-08" }, TODAY)!;
    expect(routineCompletionMessage("Mow the lawn", early, TODAY)).toBe("Mow the lawn: done for Tue, Dec 8. Next: Tue, Dec 15.");
  });

  it("says when it was the last one", () => {
    const s = routineCompletionSummary({ ...dec1, tags: ["recur:weekly", "runtil:2026-12-05"] }, TODAY)!;
    expect(s.ended).toBe(true);
    expect(routineCompletionMessage("Mow the lawn", s, TODAY)).toMatch(/last one/);
  });

  it("a one-time task has no routine summary", () => {
    expect(routineCompletionSummary({ ...dec1, tags: [] }, TODAY)).toBeNull();
  });

  it("a moved occurrence counts for its scheduled date", () => {
    expect(occurrenceDateOf({ dueDate: "2026-12-03", tags: ["recur:weekly", "rfrom:2026-12-01"] })).toBe("2026-12-01");
  });
});

describe("the page's view of a routine", () => {
  const done = [
    { ...dec1, id: "a", status: "done", dueDate: "2026-11-24" },
    { ...dec1, id: "b", status: "done", dueDate: "2026-11-17" },
    { ...dec1, id: "c", status: "done", title: "Put out the trash", dueDate: "2026-11-26" },
    { ...dec1, id: "d", status: "done", tags: [], dueDate: "2026-11-30" },
  ];
  it("splits one-time tasks from routines", () => {
    const { oneTime, routines } = splitRoutines([dec1, { ...dec1, id: "x", tags: [] }]);
    expect(routines.map(r => r.id)).toEqual(["7e69258c"]);
    expect(oneTime.map(r => r.id)).toEqual(["x"]);
    expect(isRoutine(dec1)).toBe(true);
  });
  it("reads last done and how often from this routine's done rows only", () => {
    const f = routineFacts(dec1, done, TODAY);
    expect(f).toEqual({ nextDate: "2026-12-01", when: "today", lastDone: "2026-11-24", timesDone: 2 });
    expect(routineFacts({ ...dec1, dueDate: "2026-11-30" }, [], TODAY).when).toBe("overdue");
    expect(routineFacts({ ...dec1, dueDate: "2026-12-08" }, [], TODAY).when).toBe("upcoming");
  });
  it("the same routine is the same title and owners", () => {
    expect(routineSeriesKey(dec1)).toBe(routineSeriesKey({ ...dec1, title: " mow THE lawn ", id: "z" }));
    expect(routineSeriesKey(dec1)).not.toBe(routineSeriesKey({ ...dec1, linkedProfiles: [] }));
  });
});

describe("the storage layer holds it for every door", () => {
  afterEach(() => { vi.useRealTimers(); });

  function bareStorage(row: any) {
    const s: any = Object.create(SupabaseStorage.prototype);
    s.userId = "u1";
    s._timezone = "UTC";
    s.memoEnabled = false;
    s.memoCache = new Map();
    s.logActivity = () => {};
    s.getTask = async () => row;
    const writes: any[] = [];
    // Any write reaching the client fails the test below.
    s.supabase = { from: (t: string) => { writes.push(t); throw new Error(`wrote to ${t}`); } };
    return { s, writes };
  }

  it("updateTask refuses a second-tap completion before writing anything (409, ROUTINE_JUST_COMPLETED)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-01T18:33:38.600Z"));
    const dec8 = spawnedFrom(dec1, "2026-12-01T18:33:31.854Z");
    const { s, writes } = bareStorage(dec8);
    const err = await s.updateTask(dec8.id, { status: "done" }).catch((e: any) => e);
    expect(err).toBeInstanceOf(RoutineJustCompletedError);
    expect(err.statusCode).toBe(409);
    expect(err.code).toBe(ROUTINE_JUST_COMPLETED);
    expect(writes).toEqual([]);
  });

  it("the real route answers the refusal as a 409 with its code (asyncHandler honours statusCode/code)", async () => {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync(new URL("../server/routes.ts", import.meta.url), "utf8");
    expect(src).toMatch(/const status = Number\(err\?\.statusCode \|\| err\?\.status\);/);
    expect(src).toMatch(/const code = typeof err\?\.code === "string" && \/\^\[A-Z\]\[A-Z_\]\+\$\/\.test\(err\.code\)/);
  });
});
