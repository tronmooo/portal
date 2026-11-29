// A delete's late answer never pulls the person off a page they moved to.
// Live: ui-money.bill holds the DELETE answer 4 s while Finance is opened
// (failed on desktop and phone without the fix, 2026-11-28).
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { stillOnDeletedRecord } from "../client/src/lib/leave-deleted";

describe("stillOnDeletedRecord", () => {
  it("is true on the record's own page, false anywhere else", () => {
    expect(stillOnDeletedRecord("abc-1", "#/profiles/abc-1")).toBe(true);
    expect(stillOnDeletedRecord("abc-1", "#/profiles/abc-1/info?tab=x")).toBe(true);
    expect(stillOnDeletedRecord("abc-1", "#/finance")).toBe(false);
    expect(stillOnDeletedRecord("abc-1", "#/profiles/abc-12")).toBe(false);
    expect(stillOnDeletedRecord("", "#/profiles/")).toBe(false);
  });
  it("every profile/liability delete redirect asks it first", () => {
    for (const f of ["client/src/pages/liability-detail.tsx", "client/src/pages/profile-detail.tsx", "client/src/pages/profile-info.tsx"]) {
      const src = readFileSync(f, "utf8");
      expect(src, f).toMatch(/if \(stillOnDeletedRecord\((profile\.id|id)\)\) navigate\(/);
    }
  });
});
