// A delete's late answer never pulls the person off a page they moved to.
// Live: ui-money.bill holds the DELETE answer 4 s while Finance is opened
// (failed on desktop and phone without the fix, 2026-11-28).
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { stillOnDeletedRecord, returnPathAfterDelete, __resetRouteTrail } from "../client/src/lib/leave-deleted";

describe("stillOnDeletedRecord", () => {
  it("is true on the record's own page, false anywhere else", () => {
    expect(stillOnDeletedRecord("abc-1", "#/profiles/abc-1")).toBe(true);
    expect(stillOnDeletedRecord("abc-1", "#/profiles/abc-1/info?tab=x")).toBe(true);
    expect(stillOnDeletedRecord("abc-1", "#/finance")).toBe(false);
    expect(stillOnDeletedRecord("abc-1", "#/profiles/abc-12")).toBe(false);
    expect(stillOnDeletedRecord("", "#/profiles/")).toBe(false);
  });
  it("every profile/liability delete leaves through leaveDeletedRecord (which asks it first)", () => {
    for (const f of ["client/src/pages/liability-detail.tsx", "client/src/pages/profile-detail.tsx", "client/src/pages/profile-info.tsx"]) {
      const src = readFileSync(f, "utf8");
      expect(src, f).toMatch(/leaveDeletedRecord\((profile\.id|id), /);
      // Never the People/Info page as the place a delete lands (owner, 2026-11-30).
      expect(src, f).not.toMatch(/stillOnDeletedRecord\([^)]*\)\) navigate\("\/profiles"\)/);
    }
  });
});

// Owner, 2026-11-30: deleting a liability or an asset landed on the People
// page. A delete goes back to where the person was.
describe("returnPathAfterDelete", () => {
  it("returns to the screen before the record's own pages", () => {
    __resetRouteTrail(["/dashboard", "/linked?tab=assets", "/profiles/car-1", "/profiles/car-1/financials"]);
    expect(returnPathAfterDelete("car-1", "/dashboard")).toBe("/linked?tab=assets");
    __resetRouteTrail(["/finance", "/profiles/loan-9"]);
    expect(returnPathAfterDelete("loan-9", "/linked?tab=liabilities")).toBe("/finance");
  });
  it("uses the fallback when the record's page was the first screen", () => {
    __resetRouteTrail(["/profiles/loan-9"]);
    expect(returnPathAfterDelete("loan-9", "/linked?tab=liabilities")).toBe("/linked?tab=liabilities");
    __resetRouteTrail([]);
    expect(returnPathAfterDelete("loan-9", "/linked?tab=assets")).toBe("/linked?tab=assets");
  });
  it("never returns to another page of the deleted record, but does to a similar id", () => {
    __resetRouteTrail(["/profiles/abc-12", "/profiles/abc-1/info", "/profiles/abc-1"]);
    expect(returnPathAfterDelete("abc-1", "/x")).toBe("/profiles/abc-12");
  });
});
