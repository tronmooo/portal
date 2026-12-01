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
