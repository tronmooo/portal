// Two different events at the same time are two events (journey.random-life
// seed 3166 on the isolated stack, 2026-11-29: POST /api/events "… event 15"
// on Dec 27 at 10:00 answered 409 "An event "… event 6" already exists at
// that time" — the titles only shared words). The create route's rule, and
// chat's, is the SAME title, date and time.
import { describe, it, expect } from "vitest";
import { findDuplicate, dedupRecordFromEvent, SIMILAR_RECORD_WARNING } from "../shared/domain/dedup";

const at10 = (title: string, owner = "kid") => dedupRecordFromEvent({ title, date: "2026-12-27", time: "10:00", linkedProfiles: [owner] });

describe("events at the same time", () => {
  it("siblings' practices with similar titles are both kept (at most a warning)", () => {
    const r = findDuplicate(at10("Soccer practice Liam"), [{ ...at10("Soccer practice Emma"), id: "e1" }]);
    expect(r.confidence).not.toBe("high");
  });
  it("the exact case from the run: titles differing in one word", () => {
    const r = findDuplicate(at10("IG2FY3SWWY event 15"), [{ ...at10("IG2FY3SWWY event 6"), id: "e1" }]);
    expect(r.confidence).not.toBe("high");
    expect(r.warning === null || r.warning === SIMILAR_RECORD_WARNING).toBe(true);
  });
  it("the same title, date and time is still one event", () => {
    expect(findDuplicate(at10("Soccer practice"), [{ ...at10("soccer practice"), id: "e1" }]).confidence).toBe("high");
    expect(findDuplicate(at10("The soccer practice"), [{ ...at10("Soccer practice"), id: "e1" }]).confidence).toBe("high");
  });
});
