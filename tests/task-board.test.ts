// The Tasks board's rules (owner's design, 2026-12-01; shared/task-board):
// which tab a row is in, what it says, and the Today ring.

import { describe, it, expect } from "vitest";
import { buildBoard, filterByKind, taskItem, habitItem, cadenceLabel, taskBadge, DUE_SOON_DAYS, taskCategory, findInBoard, sortBoardItems, boardCategories } from "../shared/task-board";
import { parseRecurrence } from "../shared/recurrence";

const TODAY = "2026-12-01";
const add = (n: number) => { const d = new Date(Date.UTC(2026, 11, 1 + n)); return d.toISOString().slice(0, 10); };
const P = new Map<string, any>([
  ["self", { id: "self", name: "Me", type: "self" }],
  ["car", { id: "car", name: "2021 Honda CR-V", type: "vehicle" }],
  ["phone", { id: "phone", name: "Verizon", type: "subscription" }],
]);
const NOW = "2026-12-01T15:00:00Z";
const T = {
  phone: { id: "phone-bill", title: "Pay Phone Bill", status: "todo", dueDate: TODAY, tags: ["recur:monthly"], linkedProfiles: ["phone"] },
  gym: { id: "gym", title: "Gym Workout", status: "done", dueDate: TODAY, tags: [], linkedProfiles: [], completedAt: NOW, updatedAt: NOW },
  oil: { id: "oil", title: "Change Oil", status: "todo", dueDate: add(3), tags: ["recur:every-6-months"], linkedProfiles: ["car"] },
  lawn: { id: "lawn", title: "Lawn Mowing", status: "todo", dueDate: add(5), tags: ["recur:every-2-weeks"], linkedProfiles: [] },
  report: { id: "report", title: "Submit Monthly Report", status: "todo", dueDate: add(3), tags: [], linkedProfiles: [] },
  later: { id: "later", title: "Book flights", status: "todo", dueDate: add(30), tags: [], linkedProfiles: [] },
  late: { id: "late", title: "Renew passport", status: "todo", dueDate: add(-2), tags: [], linkedProfiles: [] },
  undated: { id: "undated", title: "Clean garage", status: "todo", tags: [], linkedProfiles: [] },
  oldDone: { id: "old", title: "Old chore", status: "done", dueDate: add(-10), tags: [], linkedProfiles: [], completedAt: "2026-11-20T10:00:00Z", updatedAt: "2026-11-20T10:00:00Z" },
};
const water = { id: "water", name: "Drink Water (2x)", frequency: "daily", targetPerDay: 2, checkins: [{ id: "c1", date: TODAY }], createdAt: "2026-01-01" };
const ALL = Object.values(T) as any[];
const keys = (xs: { id: string }[]) => xs.map((x) => x.id).sort();

describe("what a row says", () => {
  it("kind and detail, as in the design", () => {
    const row = (t: any) => taskItem(t, P, TODAY);
    expect([row(T.phone).kindLabel, row(T.phone).detail]).toEqual(["Liability", "Monthly"]);
    expect([row(T.oil).kindLabel, row(T.oil).detail]).toEqual(["Asset", "Vehicle"]);
    expect([row(T.lawn).kindLabel, row(T.lawn).detail]).toEqual(["Recurring", "Every 2 weeks"]);
    expect([row(T.report).kindLabel, row(T.report).detail]).toEqual(["One-Time", ""]);
    const h = habitItem(water as any, TODAY)!;
    expect([h.kindLabel, h.detail]).toEqual(["Habit", "Daily · 2× a day"]);
  });
  it("badges: Today, late, Tomorrow, Due in N days, a date, Completed, No date", () => {
    expect(taskBadge(T.phone as any, TODAY, TODAY)).toEqual({ tone: "today", label: "Today" });
    expect(taskBadge(T.late as any, add(-2), TODAY)).toEqual({ tone: "overdue", label: "2 days late" });
    expect(taskBadge({ status: "todo" } as any, add(1), TODAY).label).toBe("Tomorrow");
    expect(taskBadge({ status: "todo" } as any, add(3), TODAY)).toEqual({ tone: "soon", label: "Due in 3 days" });
    expect(taskBadge({ status: "todo" } as any, add(DUE_SOON_DAYS), TODAY)).toEqual({ tone: "date", label: "Dec 8" });
    expect(taskBadge(T.gym as any, TODAY, TODAY)).toEqual({ tone: "done", label: "Completed" });
    expect(taskBadge({ status: "todo" } as any, null, TODAY)).toEqual({ tone: "none", label: "No date" });
  });
  it("a habit with two a day reads its progress until done", () => {
    expect(habitItem(water as any, TODAY)!.badge.label).toBe("1 of 2 today");
    const done = { ...water, checkins: [{ id: "c1", date: TODAY }, { id: "c2", date: TODAY }] };
    expect(habitItem(done as any, TODAY)!.badge).toEqual({ tone: "done", label: "Completed" });
  });
  it("cadence words", () => {
    expect(cadenceLabel(parseRecurrence(["recur:daily"]))).toBe("Daily");
    expect(cadenceLabel(parseRecurrence(["recur:weekdays"]))).toBe("Weekdays");
    expect(cadenceLabel(parseRecurrence(["recur:every-3-days"]))).toBe("Every 3 days");
    expect(cadenceLabel(parseRecurrence(["recur:yearly"]))).toBe("Yearly");
  });
});

describe("which tab a row is in", () => {
  const board = buildBoard({ tasks: ALL, habits: [water as any], profilesById: P, today: TODAY, timezone: "UTC" });
  it("Today is the agenda: late, today, the coming week, undated, done today, today's habits", () => {
    expect(keys(board.items.today)).toEqual(["gym", "late", "lawn", "oil", "phone-bill", "report", "undated", "water"]);
  });
  it("Due Soon is the week after today; Recurring, Assets, Liabilities are what they say", () => {
    expect(keys(board.items.soon)).toEqual(["lawn", "oil", "report"]);
    expect(keys(board.items.recurring)).toEqual(["lawn", "oil", "phone-bill"]);
    expect(keys(board.items.assets)).toEqual(["oil"]);
    expect(keys(board.items.liabilities)).toEqual(["phone-bill"]);
  });
  it("All is every open task; completed ones only when asked for", () => {
    expect(keys(board.items.all)).toEqual(["late", "later", "lawn", "oil", "phone-bill", "report", "undated"]);
    const withDone = buildBoard({ tasks: ALL, profilesById: P, today: TODAY, timezone: "UTC", showAllDone: true });
    expect(keys(withDone.items.all)).toContain("old");
    expect(board.doneTotal).toBe(2);
  });
  it("each tab's number is its OPEN rows", () => {
    expect(board.counts).toEqual({ today: 7, soon: 3, recurring: 3, assets: 1, liabilities: 1, all: 7 });
  });
  it("the ring is what is due today or late: done / total", () => {
    // gym (done), water (habit, 1 of 2), phone bill (today), passport (late).
    expect(board.ring).toEqual({ done: 1, total: 4 });
  });
  it("open rows lead, late first; done rows go last", () => {
    expect(board.items.today[0].id).toBe("late");
    expect(board.items.today.at(-1)!.done).toBe(true);
  });
});

describe("a tick never makes a row vanish under the finger", () => {
  it("a task completed during the visit stays in the tab it was ticked in", () => {
    const lawnDone = { ...T.lawn, status: "done", completedAt: NOW, updatedAt: NOW };
    const next = { ...T.lawn, id: "lawn-2", dueDate: add(19) };
    const tasks = [lawnDone, next];
    // One row per routine: today's, Completed, naming the next date; the
    // next row waits for its day (it is not a second, tickable "Lawn Mowing").
    const kept = buildBoard({ tasks, profilesById: P, today: TODAY, timezone: "UTC", keep: new Set(["lawn"]) });
    expect(kept.items.recurring.map((i) => [i.id, i.badge.label, i.detail])).toEqual([["lawn", "Completed", "Every 2 weeks · next Sun, Dec 20"]]);
    expect(kept.items.today.map((i) => i.id)).toEqual(["lawn"]);
    expect(kept.counts.recurring).toBe(0);
    // Reopened later the same day: Today still shows the done row alone; the
    // Recurring list (no done row there) shows the open next date.
    const fresh = buildBoard({ tasks, profilesById: P, today: TODAY, timezone: "UTC" });
    expect(fresh.items.today.map((i) => i.id)).toEqual(["lawn"]);
    expect(fresh.items.recurring.map((i) => i.id)).toEqual(["lawn-2"]);
  });

  it("a daily task ticked today: tomorrow's row is not on Today beside it (2026-12-01, \"Pet my dog\")", () => {
    const dogDone = { id: "dog", title: "Pet my dog", status: "done", dueDate: TODAY, tags: ["recur:daily", "rdone:1"], linkedProfiles: [], completedAt: NOW, updatedAt: NOW };
    const dogNext = { id: "dog-2", title: "Pet my dog", status: "todo", dueDate: add(1), tags: ["recur:daily", "rdone:1"], linkedProfiles: [] };
    const board = buildBoard({ tasks: [dogDone, dogNext], profilesById: P, today: TODAY, timezone: "UTC", keep: new Set(["dog"]) });
    expect(board.items.today.map((i) => [i.id, i.done, i.detail])).toEqual([["dog", true, "Daily · next Wed, Dec 2"]]);
    expect(board.items.soon.map((i) => i.id)).toEqual([]);
    expect(board.counts.today).toBe(0);
    expect(board.ring).toEqual({ done: 1, total: 1 });
    // Tomorrow it is the day's row, open and tickable.
    const tomorrow = buildBoard({ tasks: [dogDone, dogNext], profilesById: P, today: add(1), timezone: "UTC" });
    expect(tomorrow.items.today.map((i) => [i.id, i.done])).toEqual([["dog-2", false]]);
  });

  it("a routine's date that is already due still has its own row", () => {
    const a = { id: "a", title: "Water plants", status: "done", dueDate: add(-1), tags: ["recur:daily"], linkedProfiles: [], completedAt: NOW, updatedAt: NOW };
    const b = { id: "b", title: "Water plants", status: "todo", dueDate: TODAY, tags: ["recur:daily"], linkedProfiles: [] };
    const board = buildBoard({ tasks: [a, b], profilesById: P, today: TODAY, timezone: "UTC", keep: new Set(["a"]) });
    expect(board.items.today.map((i) => i.id)).toEqual(["b", "a"]);
  });
});

describe("the side list", () => {
  const board = buildBoard({ tasks: ALL, habits: [water as any], profilesById: P, today: TODAY, timezone: "UTC" });
  it("One-Time, Recurring, Asset and Liability Tasks filter a tab; habits are under All Tasks only", () => {
    const today = board.items.today;
    expect(keys(filterByKind(today, "onetime"))).toEqual(["gym", "late", "report", "undated"]);
    expect(keys(filterByKind(today, "recurring"))).toEqual(["lawn", "oil", "phone-bill"]);
    expect(keys(filterByKind(today, "asset"))).toEqual(["oil"]);
    expect(keys(filterByKind(today, "liability"))).toEqual(["phone-bill"]);
    expect(keys(filterByKind(today, "all"))).toContain("water");
  });
});

describe("the owner's 2026-12-02 design: categories, find, sort, Completed", () => {
  it("a category comes from what the task is tied to, its words, or its own tag", () => {
    const P2 = new Map<string, any>([...P, ["home", { id: "home", name: "Main St", type: "property" }]]);
    expect(taskCategory(T.oil as any, P2)).toBe("Vehicle");
    expect(taskCategory(T.phone as any, P2)).toBe("Bills");
    expect(taskCategory({ id: "h", title: "Fix fence", linkedProfiles: ["home"] } as any, P2)).toBe("Household");
    expect(taskCategory({ id: "t", title: "Put out the trash" } as any, P2)).toBe("Household");
    expect(taskCategory({ id: "f", title: "Replace home air filter" } as any, P2)).toBe("Household");
    expect(taskCategory(T.report as any, P2)).toBe("Personal");
    expect(taskCategory({ id: "c", title: "Mow the lawn", tags: ["category:garden"] } as any, P2)).toBe("Garden");
  });
  it("find matches every typed word; sort by name or priority keeps open rows first", () => {
    const board = buildBoard({ tasks: ALL, profilesById: P, today: TODAY, timezone: "UTC" });
    expect(findInBoard(board.items.all, "honda").map((i) => i.id)).toEqual([]);
    expect(findInBoard(board.items.all, "change oil").map((i) => i.id)).toEqual(["oil"]);
    expect(findInBoard(board.items.all, "vehicle").map((i) => i.id)).toEqual(["oil"]);
    const byName = sortBoardItems(board.items.today, "name").map((i) => i.title);
    expect(byName.at(-1)).toBe("Gym Workout"); // done goes last
    expect(byName.slice(0, 3)).toEqual(["Change Oil", "Clean garage", "Lawn Mowing"]);
    expect(boardCategories(board.items.all)[0]).toBe("Personal");
  });
  it("Completed is every done task, newest first", () => {
    const board = buildBoard({ tasks: ALL, profilesById: P, today: TODAY, timezone: "UTC" });
    expect(board.completed.map((i) => i.id)).toEqual(["gym", "old"]);
    expect(filterByKind(board.items.today, "completed").map((i) => i.id)).toEqual(["gym"]);
  });
});
