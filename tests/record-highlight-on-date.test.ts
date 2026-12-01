// Owner, 2026-12-01: a Timeline row for a repeating event ("Gym Workout
// (Friday)", Dec 4) must open THAT date's occurrence. The link carries the
// date as `&on=YYYY-MM-DD`; the Calendar reads it (CalendarView highlightOn).
import { describe, it, expect } from "vitest";
import { highlightHref, parseHighlight, stripHighlight } from "../shared/record-highlight";
import { routeForEntity } from "../shared/entity-routes";

describe("a record link can name the date of its occurrence", () => {
  it("is written, read back and stripped with the highlight", () => {
    const href = routeForEntity("event", "gym", { on: "2026-12-04" });
    expect(href).toBe("/calendar?highlight=event%3Agym&on=2026-12-04");
    expect(parseHighlight(`#${href}`)).toEqual({ type: "event", id: "gym", on: "2026-12-04" });
    expect(stripHighlight(`#${href}`)).toBe("#/calendar");
  });
  it("a date that is not a calendar day is never written or read", () => {
    expect(highlightHref("/calendar", "event", "gym", "Friday")).toBe("/calendar?highlight=event%3Agym");
    expect(parseHighlight("#/calendar?highlight=event:gym&on=soon")).toEqual({ type: "event", id: "gym" });
  });
  it("a task and a goal link to their own record", () => {
    expect(routeForEntity("task", "t1")).toBe("/dashboard/tasks?highlight=task%3At1");
    expect(routeForEntity("goal", "g1")).toBe("/goals?highlight=goal%3Ag1");
  });
});
