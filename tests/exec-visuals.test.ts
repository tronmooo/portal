// Owner, 2026-12-01: "Everything on the executive tab should be pressable
// showing you a visualization that works for whatever it is." The chart each
// card opens is built from the card's own lists (shared/exec-visuals).
import { describe, it, expect } from "vitest";
import { countsByKind, datedLanes, habitGrid, taskDays, widgetVisuals, addDaysISO } from "../shared/exec-visuals";

const TODAY = "2026-12-01";
const d = (n: number) => addDaysISO(TODAY, n);

describe("tasks: done behind, due ahead, overdue where it was due", () => {
  it("counts each kind on its day and says what does not fit", () => {
    const { spec, earlierOverdue, undated } = taskDays([
      { id: "a", status: "done", completedAt: `${d(-1)}T15:00:00Z` },
      { id: "b", status: "open", dueDate: d(2) },
      { id: "c", status: "open", dueDate: d(-3) },
      { id: "e", status: "open", dueDate: d(-40) },
      { id: "f", status: "open" },
    ], TODAY, "UTC");
    if (spec.type !== "days") throw new Error(spec.type);
    const at = (day: string) => spec.days.find((c) => c.day === day)!.values;
    expect(at(d(-1)).done).toBe(1);
    expect(at(d(2)).due).toBe(1);
    expect(at(d(-3)).overdue).toBe(1);
    expect(earlierOverdue).toBe(1);
    expect(undated).toBe(1);
    expect(spec.days[spec.todayIndex!].label).toBe("Today");
  });
});

describe("dated things: lanes by kind on a day axis", () => {
  it("overdue in its own column, the window, and what is later", () => {
    const { spec, later, undated } = datedLanes([
      { key: "1", title: "Passport", daysUntil: -5, kind: "document" },
      { key: "2", title: "Dentist", daysUntil: 3, kind: "event" },
      { key: "3", title: "Mom's birthday", daysUntil: 10, kind: "birthday" },
      { key: "4", title: "Car tags", daysUntil: 90, kind: "document" },
      { key: "5", title: "Someday", daysUntil: null, kind: "task" },
    ], "Coming up", 30);
    if (spec.type !== "lanes") throw new Error(spec.type);
    expect(spec.overdue.map((p) => p.title)).toEqual(["Passport"]);
    expect(spec.lanes.map((l) => l.label)).toEqual(["Events", "Birthdays & occasions"]);
    expect(later).toBe(1);
    expect(undated).toBe(1);
  });
  it("nothing dated says so rather than drawing an empty axis", () => {
    expect(datedLanes([], "Coming up").spec.type).toBe("empty");
  });
});

describe("habits: a heatmap of the last four weeks", () => {
  it("done, missed, rest days and the rate of scheduled days", () => {
    const spec = habitGrid([{ id: "h", name: "Walk", frequency: "daily", checkins: [{ date: d(-1) }, { date: d(-2) }] }], TODAY, 4);
    if (spec.type !== "grid") throw new Error(spec.type);
    expect(spec.rows[0].cells).toEqual(["missed", "done", "done", "future"]);
    expect(spec.rows[0].rate).toBe(67);
  });
});

describe("counts by kind", () => {
  it("largest first", () => {
    const spec = countsByKind([{ kind: "task" }, { kind: "task" }, { kind: "bill" }], "Recent");
    if (spec.type !== "bars") throw new Error(spec.type);
    expect(spec.bars.map((b) => [b.label, b.value])).toEqual([["Tasks", 2], ["Bills", 1]]);
  });
});

describe("a custom card picks the picture that fits its source", () => {
  const base = { id: "w", title: "X", icon: "star" as const, limit: 4 };
  it("spending: per day and by category", () => {
    const specs = widgetVisuals({ ...base, source: "expenses", days: 7 }, { expenses: [
      { id: "1", date: TODAY, amount: 40, category: "groceries" },
      { id: "2", date: d(-1), amount: 10, category: "dining" },
      { id: "3", date: d(-30), amount: 999, category: "rent" },
    ] }, TODAY, "UTC");
    expect(specs.map((s) => s.type)).toEqual(["days", "bars"]);
    if (specs[1].type !== "bars") throw new Error();
    expect(specs[1].bars.map((b) => [b.label, b.value])).toEqual([["Groceries", 40], ["Dining", 10]]);
  });
  it("a tracker: a line of its readings", () => {
    const specs = widgetVisuals({ ...base, source: "trackers", match: "weight" }, { trackers: [
      { id: "t", name: "Weight", fields: [{ name: "weight", unit: "lb" }], entries: [
        { timestamp: `${d(-2)}T12:00:00Z`, values: { weight: 182 } }, { timestamp: `${d(-1)}T12:00:00Z`, values: { weight: 181 } }] },
    ] }, TODAY, "UTC");
    expect(specs[0]).toMatchObject({ type: "line", title: "Weight", unit: "lb" });
    if (specs[0].type !== "line") throw new Error();
    expect(specs[0].points.map((p) => p.value)).toEqual([182, 181]);
  });
  it("calories burned: workouts per day, never the Nutrition tracker", () => {
    const specs = widgetVisuals({ ...base, source: "trackers", metric: "caloriesBurned", days: 3 }, { trackers: [
      { id: "n", name: "Nutrition", category: "nutrition", entries: [{ timestamp: `${TODAY}T12:00:00Z`, values: { calories: 900 } }] },
      { id: "w", name: "Walk the Dog", category: "fitness", entries: [{ timestamp: `${TODAY}T12:00:00Z`, values: {}, computed: { caloriesBurned: 43, caloriesBurnedSource: "logged" } }] },
    ] }, TODAY, "UTC");
    if (specs[0].type !== "days" || specs[1].type !== "bars") throw new Error();
    expect(specs[0].days[2].values.v).toBe(43);
    expect(specs[1].bars.map((b) => b.label)).toEqual(["Walk the Dog"]);
  });
  it("agenda: lanes of tasks, events and bills", () => {
    const specs = widgetVisuals({ ...base, source: "agenda" }, {
      tasks: [{ id: "t", title: "Call mechanic", status: "open", dueDate: d(1) }],
      events: [{ id: "e", title: "Dentist", type: "event", date: d(2) }],
      bills: [],
    }, TODAY, "UTC");
    expect(specs[0].type).toBe("lanes");
  });
  it("goals: progress bars", () => {
    const specs = widgetVisuals({ ...base, source: "goals" }, { goals: [{ id: "g", title: "Save", target: 1000, current: 250 }] }, TODAY, "UTC");
    expect(specs[0]).toMatchObject({ type: "bars", unit: "percent", bars: [{ label: "Save", value: 25 }] });
  });
});
