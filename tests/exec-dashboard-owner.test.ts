// Owner, 2026-12-01: "Each profile should have its own independently
// customizable dashboard … customizing one profile must never overwrite
// another profile's settings." Whose row a dashboard reads and writes.
import { describe, it, expect } from "vitest";
import { dashboardOwnerFor, dashboardOwnerLabel, execPrefsKeyFor, prefsKeyForOwner } from "../shared/exec-dashboard-owner";

describe("whose dashboard is on screen", () => {
  it("everyone, your own Self, or several people at once is yours", () => {
    expect(dashboardOwnerFor("everyone", [], "me")).toEqual({ kind: "self" });
    expect(dashboardOwnerFor("selected", ["me"], "me")).toEqual({ kind: "self" });
    expect(dashboardOwnerFor("selected", ["jane", "bob"], "me")).toEqual({ kind: "self" });
  });
  it("exactly one other person is that person's own dashboard", () => {
    expect(dashboardOwnerFor("selected", ["jane"], "me")).toEqual({ kind: "profile", profileId: "jane" });
    expect(dashboardOwnerFor("selected", ["jane", "jane"], "me")).toEqual({ kind: "profile", profileId: "jane" });
  });
  it("while Self is not known, one selection is unknown — no row is read or written", () => {
    const o = dashboardOwnerFor("selected", ["jane"], undefined);
    expect(o.kind).toBe("unknown");
    expect(execPrefsKeyFor(o)).toBeNull();
  });
});

describe("one preference row per owner, per tab", () => {
  it("yours keeps the row every account already has; each profile has its own", () => {
    expect(execPrefsKeyFor({ kind: "self" })).toBe("exec_card_prefs");
    expect(execPrefsKeyFor({ kind: "profile", profileId: "jane" })).toBe("exec_card_prefs:profile:jane");
    expect(execPrefsKeyFor({ kind: "profile", profileId: "bob" })).not.toBe(execPrefsKeyFor({ kind: "profile", profileId: "jane" }));
    expect(prefsKeyForOwner("wellness_card_prefs", { kind: "profile", profileId: "jane" })).toBe("wellness_card_prefs:profile:jane");
  });
  it("names whose dashboard a change reaches", () => {
    expect(dashboardOwnerLabel({ kind: "self" })).toBe("your dashboard");
    expect(dashboardOwnerLabel({ kind: "profile", profileId: "j" }, "Jane")).toBe("Jane's dashboard");
    expect(dashboardOwnerLabel({ kind: "profile", profileId: "c" }, "Chris")).toBe("Chris' dashboard");
  });
});
