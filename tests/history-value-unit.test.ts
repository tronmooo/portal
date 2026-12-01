// A tracker history row names each value's unit (2026-12-01): it read
// "Duration: 42" while the compact list said "42 min".
import { describe, it, expect } from "vitest";
import { valueWithUnit } from "../shared/tracker-analytics";

const run: any = { name: "Running", fields: [
  { name: "distance", type: "number", unit: "miles" },
  { name: "duration", type: "number", unit: "min" },
  { name: "effort", type: "number" },
  { name: "route", type: "text" },
] };

describe("a history value carries its field's unit", () => {
  it("numbers get the field's unit", () => {
    expect(valueWithUnit(run, "duration", 42)).toBe("42 min");
    expect(valueWithUnit(run, "distance", "3.1")).toBe("3.1 miles");
  });
  it("a field with no unit, text, or a value that already names one is left as it is", () => {
    expect(valueWithUnit(run, "effort", 7)).toBe("7");
    expect(valueWithUnit(run, "route", "river loop")).toBe("river loop");
    expect(valueWithUnit(run, "duration", "42 min")).toBe("42 min");
  });
});

describe("never a wrong unit (review of PR 129)", () => {
  const food: any = { name: "Nutrition", fields: [{ name: "calories", type: "number", unit: "kcal" }, { name: "sodium", type: "number", unit: "g" }] };
  it("milligram nutrients read mg, even where the chat declared them g", () => {
    expect(valueWithUnit(food, "sodium", 480)).toBe("480 mg");
    expect(valueWithUnit({ name: "Nutrition", fields: [] } as any, "caffeine", 95)).toBe("95 mg");
    expect(valueWithUnit({ name: "Nutrition", fields: [] } as any, "cholesterol", 30)).toBe("30 mg");
    expect(valueWithUnit({ name: "Nutrition", fields: [] } as any, "protein", 12)).toBe("12 g");
  });
  it("an undeclared field gets no guessed unit, and a symbol unit is left off", () => {
    const sleep: any = { name: "Sleep", fields: [{ name: "hours", type: "number", unit: "hr" }] };
    expect(valueWithUnit(sleep, "sleep_score", 82)).toBe("82");
    expect(valueWithUnit(sleep, "duration_seconds", 3600)).toBe("3600");
    const misc: any = { name: "Spend", fields: [{ name: "amount", unit: "$" }, { name: "rating", unit: "/10" }] };
    expect(valueWithUnit(misc, "amount", 5)).toBe("5");
    expect(valueWithUnit(misc, "rating", 7)).toBe("7");
  });
});
