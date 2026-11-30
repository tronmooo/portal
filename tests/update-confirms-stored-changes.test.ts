// Every chat update is confirmed against the record, not the tool's word.
//
// Owner, 2026-11-29: "make sure stuff like this doesn't happen in the future
// with different scenarios". The Spotify reply confirmed an end date the
// storage layer had ignored. The same hole was open for every update tool: a
// `changes` key nobody writes came back "updated". The envelope now compares
// the record before and after each update with what was asked.
import { describe, it, expect } from "vitest";
import { changeReceipt, looselyEqual } from "../shared/change-receipt";
import { finalizeToolResult, buildTurnVerifyContext } from "../server/ai-envelope";
import { passesProfileFilter } from "../shared/profile-filter";

describe("changeReceipt: what the record shows for what was asked", () => {
  const before = { id: "t1", title: "Call Sam", dueDate: "2026-12-01", priority: "low", updatedAt: "a" };

  it("a requested value the record now holds is stored", () => {
    const r = changeReceipt({ priority: "high" }, before, { ...before, priority: "high", updatedAt: "b" })!;
    expect(r.stored).toEqual(["priority"]);
    expect(r.notStored).toEqual([]);
  });

  it("a key the record never carries, with nothing else moved, is NOT stored", () => {
    const r = changeReceipt({ recurrenceEnd: "2028-11-29" }, before, { ...before, updatedAt: "b" })!;
    expect(r.notStored).toEqual(["recurrenceEnd"]);
    expect(r.recordUnchanged).toBe(true);
  });

  it("a key the record holds unchanged with another value is NOT stored, and says what it holds", () => {
    const r = changeReceipt({ priority: "high", title: "Call Sam back" }, before, { ...before, title: "Call Sam back" })!;
    expect(r.stored).toEqual(["title"]);
    expect(r.notStored).toEqual(["priority"]);
    expect(r.holds).toEqual({ priority: "low" });
  });

  it("a value the tool normalised counts as stored because it moved", () => {
    const r = changeReceipt({ dueDate: "tomorrow" }, before, { ...before, dueDate: "2026-12-02" })!;
    expect(r.stored).toEqual(["dueDate"]);
  });

  it("a key written under another name is not a false alarm when the record moved", () => {
    const r = changeReceipt({ dueDay: 18 }, before, { ...before, dueDate: "2026-12-18" })!;
    expect(r.notStored).toEqual([]);
  });

  it("already holding the value is stored, not a failure", () => {
    const r = changeReceipt({ priority: "LOW", dueDate: "2026-12-01T00:00:00Z" }, before, before)!;
    expect(r.notStored).toEqual([]);
  });

  it("compares numbers, days and blanks the way a person would", () => {
    expect(looselyEqual("10", 10)).toBe(true);
    expect(looselyEqual(11, 10)).toBe(false);
    expect(looselyEqual("", null)).toBe(true);
    expect(looselyEqual("2026-12-01", "2026-12-01T08:00:00Z")).toBe(true);
  });
});

describe("the envelope corrects an update tool that claims more than it stored", () => {
  const storageWith = (row: any) => ({ getGoals: async () => [row], getProfiles: async () => [] }) as any;
  const before = { id: "g1", title: "Save for a trip", target: 1000, deadline: "2027-01-01", linkedProfiles: [] };

  it("nothing stored is a FAILED write, never 'updated'", async () => {
    const ctx = buildTurnVerifyContext(storageWith({ ...before, updatedAt: "later" }));
    const out: any = await finalizeToolResult("update_goal", "update_entity",
      { title: "Save for a trip", changes: { colour: "green" } }, { id: "g1", updated: true }, ctx, [before]);
    expect(out.success).toBe(false);
    expect(out.notApplied).toEqual(["colour"]);
    expect(out.error).toMatch(/Nothing was changed/);
  });

  it("part stored is confirmed with the unstored part named", async () => {
    const ctx = buildTurnVerifyContext(storageWith({ ...before, target: 2000 }));
    const out: any = await finalizeToolResult("update_goal", "update_entity",
      { title: "Save for a trip", changes: { target: 2000, deadline: "2028-06-01" } }, { id: "g1", updated: true }, ctx, [before]);
    expect(out.success).toBe(true);
    expect(out.notApplied).toEqual(["deadline"]);
    expect(out.verification.changes_not_stored).toEqual(["deadline"]);
    expect(out.note).toMatch(/deadline \(it reads "2027-01-01"\)/);
  });

  it("an update the record fully shows is left alone", async () => {
    const ctx = buildTurnVerifyContext(storageWith({ ...before, target: 2000 }));
    const out: any = await finalizeToolResult("update_goal", "update_entity",
      { title: "Save for a trip", changes: { target: 2000 } }, { id: "g1", updated: true }, ctx, [before]);
    expect(out.success).toBe(true);
    expect(out.notApplied).toBeUndefined();
    expect(out.verification.changes_not_stored).toBeUndefined();
  });
});

describe("a record with no owner is the account holder's, whatever it is", () => {
  const ctx = { selectedIds: ["p-self"], allProfiles: [{ id: "p-self", type: "self" }, { id: "p-ann", type: "person" }] };
  it("an ownerless task, expense, event or document passes the Self selection only", () => {
    expect(passesProfileFilter([], ctx)).toBe(true);
    expect(passesProfileFilter(undefined, ctx)).toBe(true);
    expect(passesProfileFilter([], { ...ctx, selectedIds: ["p-ann"] })).toBe(false);
  });
});
