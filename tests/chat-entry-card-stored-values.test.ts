// Owner, 2026-12-01: "Log Walk the Dog" — the card read "walk · 1 steps",
// left out the 30 min / 130 kcal the server stored, and its Edit form let
// every value be removed and then answered "400: At least one value is
// required". A count is not steps; a card shows the stored row; an empty edit
// is refused before it is sent; a new tracker never gets an "_enrichment" field.
import { describe, it, expect } from "vitest";
import { formatLoggedValues, resolveTrackerUnit } from "../shared/tracker-units";
import { entryCardValues, editableEntryKeys } from "../shared/entry-card-values";
import { sanitizeTrackerEntryValues } from "../server/tracker-entry-guard";
import { readFileSync } from "node:fs";

const walkTracker = {
  name: "Walk the Dog",
  category: "custom",
  fields: [
    { name: "activityType", type: "text" },
    { name: "count", type: "number" },
    { name: "duration", type: "number" },
    { name: "caloriesBurned", type: "number" },
  ],
};

// The row production stored for "Log Walk the Dog".
const storedRow = {
  id: "e1",
  trackerId: "t1",
  values: { count: 1, duration: 30, activityType: "walk", caloriesBurned: 130 },
  computed: {
    enrichment: {
      estimated: {
        duration: { value: 30, isEstimated: true },
        caloriesBurned: { value: 130, isEstimated: true },
      },
    },
  },
};

describe("a count is an occurrence, never a unit guessed from the tracker name", () => {
  it("count on a walk tracker has no 'steps' unit", () => {
    expect(resolveTrackerUnit(walkTracker, "count")).toBe("");
    expect(resolveTrackerUnit({ name: "Walk the Dog", fields: [{ name: "count", type: "number" }] })).toBe("");
  });
  it("the card reads the count as 1 count, never '1 steps'", () => {
    const text = formatLoggedValues({ activityType: "walk", count: 1 }, "Walk the Dog").join(" · ");
    expect(text).toBe("walk · 1 count");
    expect(text).not.toMatch(/steps/);
  });
  it("a real steps field still reads in steps", () => {
    expect(formatLoggedValues({ steps: 2100 }, "Walk the Dog").join(" · ")).toBe("2,100 steps");
  });
});

describe("the card shows and edits the STORED entry", () => {
  it("carries the stored values and the estimate provenance", () => {
    const v = entryCardValues(storedRow)!;
    expect(v.duration).toBe(30);
    expect(v.caloriesBurned).toBe(130);
    expect(v._enrichment.estimated.duration.value).toBe(30);
  });
  it("is null for an error or a non-entry", () => {
    expect(entryCardValues({ error: "x" })).toBeNull();
    expect(entryCardValues({ values: {} })).toBeNull();
    expect(entryCardValues(null)).toBeNull();
  });
  it("the editor never offers reserved keys", () => {
    expect(editableEntryKeys(entryCardValues(storedRow))).toEqual(["count", "duration", "activityType", "caloriesBurned"]);
  });
  it("an EDIT may remove every value — no error; a NEW empty entry is still refused", () => {
    expect(sanitizeTrackerEntryValues(walkTracker.fields, {}, { name: "Walk the Dog" }, { allowEmpty: true }).error).toBeUndefined();
    expect(sanitizeTrackerEntryValues(walkTracker.fields, { duration: "" }, { name: "Walk the Dog" }, { allowEmpty: true }).error).toBeUndefined();
    expect(sanitizeTrackerEntryValues(walkTracker.fields, {}, { name: "Walk the Dog" }).error).toMatch(/At least one value/);
  });
});

describe("wiring", () => {
  const engine = readFileSync("server/ai-engine.ts", "utf8");
  const chat = readFileSync("client/src/pages/chat.tsx", "utf8");
  it("log_tracker_entry answers with the stored values for the card", () => {
    expect(engine).toMatch(/name === "log_tracker_entry"[\s\S]{0,200}entryCardValues\(out\)/);
  });
  it("an auto-created tracker never takes a reserved key as a field", () => {
    expect(engine).toContain("filter(k => !k.startsWith('_')).map(k => ({");
    expect(engine).not.toContain("filter(k => k !== '_notes').map(k => ({");
  });
  it("both edit paths let every value be removed", () => {
    expect(readFileSync("server/routes.ts", "utf8")).toContain("sanitizeTrackerEntryValues(trackerFields, values, trackerCtx, { allowEmpty: true })");
    expect(readFileSync("server/supabase-storage.ts", "utf8")).toMatch(/sanitizeTrackerEntryValues\(tracker\.fields, normalized,[^\n]*\{ allowEmpty: true \}\)/);
  });
  it("the chat entry editor shows no 'needs a value' warning and never disables Save", () => {
    expect(chat).not.toContain("An entry needs at least one value");
    expect(chat).not.toMatch(/disabled=\{!canSave\}/);
  });
});

import { classifyCompletionReport, matchHabitForCompletionReport } from "../shared/habit-completion-intent";

describe("'Log <habit>' completes the habit (owner, 2026-12-01: stayed at 0 of 2)", () => {
  const habits = [
    { id: "h1", name: "Walk the Dog" },
    { id: "h2", name: "Daily Walk" },
    { id: "h3", name: "Morning Run" },
  ] as any[];
  it("is a report", () => {
    expect(classifyCompletionReport("Log Walk the Dog")).toBe("reported");
    expect(classifyCompletionReport("log walk the dog")).toBe("reported");
  });
  it("finds the habit the message names in full", () => {
    expect(matchHabitForCompletionReport(habits, "Log Walk the Dog")?.habit.id).toBe("h1");
  });
  it("a partial name never finishes the dog's walk", () => {
    expect(matchHabitForCompletionReport(habits, "Log my walk")?.habit.id).not.toBe("h1");
    expect(matchHabitForCompletionReport([{ id: "h1", name: "Walk the Dog" }] as any[], "Log my walk")).toBeNull();
  });
  it("questions, denials and plans still veto", () => {
    expect(classifyCompletionReport("Log walk the dog later?")).toBe("none");
    expect(classifyCompletionReport("I didn't walk the dog")).toBe("none");
  });
});
