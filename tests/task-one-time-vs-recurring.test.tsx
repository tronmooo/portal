// @vitest-environment jsdom
//
// One-time tasks are not schedules.
//
// A multi-action chat message ("plan my kitchen remodel … and remind me daily
// to stretch") used to file EVERY task it created as a daily chore, because
// create_task sniffed cadence out of the whole user message rather than the
// task's own words. Six one-off to-dos — obtain quotes, purchase materials,
// renew passport, call the dentist — showed up under "Recurring · Repeats
// daily". These tests pin both halves of the fix: the detector only reads the
// task's own words, and the Tasks page lists one-time tasks apart from routines.
import { describe, it, expect } from "vitest";
import { detectRecurrenceFreq, isRecurring, parseRecurrence, humanSummary } from "../shared/recurrence";

describe("detectRecurrenceFreq — cadence comes from the task's own words", () => {
  it("returns undefined for one-time tasks", () => {
    for (const title of [
      "Call the dentist",
      "Renew passport",
      "Kitchen Remodel — Obtain quotes from contractors",
      "Kitchen Remodel — Purchase materials",
      "Kitchen Remodel — Schedule contractor walkthrough",
      "Book flights to Denver",
    ]) {
      expect(detectRecurrenceFreq(title), title).toBeUndefined();
    }
  });

  it("does not treat a one-off deadline that names a time unit as a schedule", () => {
    expect(detectRecurrenceFreq("Renew passport (due 45 days before expiration)")).toBeUndefined();
    expect(detectRecurrenceFreq("Oil change — Honda (every 5,000 miles)")).toBeUndefined();
  });

  it("still reads a real cadence off the recurrence arg or the title", () => {
    expect(detectRecurrenceFreq("daily")).toBe("daily");
    expect(detectRecurrenceFreq("Water the plants weekly")).toBe("weekly");
    expect(detectRecurrenceFreq("Pay rent monthly")).toBe("monthly");
    expect(detectRecurrenceFreq("Change smoke alarm batteries every year")).toBe("yearly");
    expect(detectRecurrenceFreq("Standup every weekday")).toBe("weekdays");
    expect(detectRecurrenceFreq("Check tire pressure every 3 days")).toBe("every-3-days");
    expect(detectRecurrenceFreq("Trash out every 2 weeks")).toBe("biweekly"); // same cadence, legacy token
    expect(detectRecurrenceFreq("Deep clean every 3 weeks")).toBe("every-3-weeks");
    expect(detectRecurrenceFreq("Take meds every day")).toBe("daily");
  });

  it("empty input is not a schedule", () => {
    expect(detectRecurrenceFreq("")).toBeUndefined();
    expect(detectRecurrenceFreq("   ")).toBeUndefined();
    expect(detectRecurrenceFreq(undefined as any)).toBeUndefined();
  });

  // The create_task call site builds its text from `${recurrence} ${title}` —
  // the user's message is deliberately NOT in there.
  it("a sibling task's cadence cannot leak into a one-off", () => {
    const userMessage = "plan my kitchen remodel and remind me daily to stretch";
    const title = "Kitchen Remodel — Purchase materials";
    expect(detectRecurrenceFreq(`${""} ${title}`)).toBeUndefined();
    // …and the old, message-wide input is exactly what produced the bug.
    expect(detectRecurrenceFreq(`${title} ${userMessage}`)).toBe("daily");
  });

  it("an untagged task reads as one-time everywhere", () => {
    expect(isRecurring([])).toBe(false);
    expect(isRecurring(["cat:home", "prio:critical"])).toBe(false);
    expect(humanSummary(parseRecurrence(["cat:home"]))).toBe("Does not repeat");
  });
});

// The UI half (one-time tasks and repeating ones in separate places) is the
// Tasks page's: one-time tasks in their sections, repeating ones under
// Routines — tests/tasks-routines.dom.test.tsx. The dashboard's Tasks popup
// that this file used to drive was removed (one Tasks screen, 2026-12-01).
