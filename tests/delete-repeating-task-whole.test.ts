// Deleting a repeating task removes it WHOLE (owner, 2026-12-02: "allow me to
// delete reoccurring task or any other task so it's totally removed"). A
// routine is several rows: every completion leaves its done row and makes the
// next one. `DELETE /api/tasks/:id?series=1` removes every row of the routine
// (routineSeriesIds: same title and owners, repeating) and answers with their
// ids so Undo can restore them; without it, one row as before. Driven through
// the real route.
import { describe, it, expect, afterEach } from "vitest";
import { startHarness, type Harness } from "./helpers/route-harness";
import { routineSeriesIds } from "../shared/routine-completion";

const row = (id: string, extra: any = {}) => ({
  id, title: "Pet my dog", status: "todo", priority: "medium", dueDate: "2026-12-03",
  tags: ["recur:daily"], linkedProfiles: [], createdAt: "2026-12-01T00:00:00Z", ...extra,
});

let h: Harness | null = null;
afterEach(async () => { await h?.close(); h = null; });

describe("DELETE /api/tasks/:id?series=1", () => {
  it("removes every date of the routine — done ones and the next — and nothing else", async () => {
    h = await startHarness({
      tasks: [
        row("dog-1", { status: "done", dueDate: "2026-12-01" }),
        row("dog-2", { status: "done", dueDate: "2026-12-02" }),
        row("dog-3"),
        // Not the same routine: another owner, a one-time task of the same name, another title.
        row("dog-jane", { linkedProfiles: ["jane"] }),
        row("dog-once", { tags: [] }),
        row("lawn", { title: "Mow the lawn", tags: ["recur:weekly"] }),
      ],
    });
    const r = await h.api("DELETE", "/api/tasks/dog-3?series=1");
    expect(r.status).toBe(200);
    expect(r.data.deletedIds.sort()).toEqual(["dog-1", "dog-2", "dog-3"]);
    expect(h.db.tasks.map((t: any) => t.id).sort()).toEqual(["dog-jane", "dog-once", "lawn"]);
  });

  it("without ?series it deletes the one row, as before", async () => {
    h = await startHarness({ tasks: [row("dog-1", { status: "done" }), row("dog-2")] });
    const r = await h.api("DELETE", "/api/tasks/dog-2");
    expect(r.status).toBe(200);
    expect(r.data.deletedIds).toEqual(["dog-2"]);
    expect(h.db.tasks.map((t: any) => t.id)).toEqual(["dog-1"]);
  });

  it("a one-time task asked for as a series is only itself; a missing id is a 404", async () => {
    h = await startHarness({ tasks: [row("a", { tags: [] }), row("b", { tags: [] })] });
    const r = await h.api("DELETE", "/api/tasks/a?series=1");
    expect(r.data.deletedIds).toEqual(["a"]);
    expect(h.db.tasks.map((t: any) => t.id)).toEqual(["b"]);
    expect((await h.api("DELETE", "/api/tasks/nope?series=1")).status).toBe(404);
  });
});

describe("routineSeriesIds", () => {
  it("is the row itself first, then the rest of its routine", () => {
    const all = [row("x", { status: "done" }), row("y"), row("z", { title: "Other" })];
    expect(routineSeriesIds(all[1] as any, all as any)).toEqual(["y", "x"]);
  });
});
