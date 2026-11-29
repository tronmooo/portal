// "Robin's birthday is on December 30" — chat saved it as the profile's
// `birthday` field, answered "Saved", and the Calendar never showed it: the
// date engine read only a full date (equivalence.event on the preview,
// 2026-11-29). A birthday or anniversary known without its year is still a
// yearly date.
import { describe, it, expect } from "vitest";
import { rulesFromProfiles, seriesFromDateRules, yearlessMonthDay } from "../shared/date-rules";

const person = (fields: Record<string, unknown>) => ({ id: "p-robin", name: "Robin", type: "person", fields, tags: [] });

describe("a birthday known without its year", () => {
  it("is a yearly date on the Calendar", () => {
    for (const v of ["December 30", "Dec 30th", "30 December", "december 30,"]) {
      const rules = rulesFromProfiles([person({ birthday: v })]).filter((r) => r.ruleType === "birthday");
      expect(rules.length, v).toBe(1);
      expect(rules[0].date.slice(5), v).toBe("12-30");
      expect(seriesFromDateRules(rules).length, v).toBe(1);
    }
  });
  it("an anniversary too, and Feb 29 stays a real day", () => {
    expect(rulesFromProfiles([person({ anniversary: "June 14" })]).filter((r) => r.ruleType === "anniversary").length).toBe(1);
    expect(yearlessMonthDay("February 29")).toBe("02-29");
  });
  it("only for birthdays and anniversaries: a yearless expiration is not invented into a date", () => {
    const rules = rulesFromProfiles([{ id: "a1", name: "Car", type: "vehicle", fields: { registrationExpiration: "December 30" }, tags: [] }]);
    expect(rules.length).toBe(0);
  });
  it("prose and impossible days stay out", () => {
    expect(yearlessMonthDay("sometime in December")).toBeNull();
    expect(yearlessMonthDay("February 30")).toBeNull();
    expect(yearlessMonthDay("Decembrist 3")).toBeNull();
    expect(yearlessMonthDay("12/30")).toBeNull();
  });
});
