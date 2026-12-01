import { describe, it, expect } from "vitest";
import { isStaleReplayCall } from "../shared/ai-tool-routing";

// Production, 2026-12-01: "Log bathroom visit" at 9:57, then "Spent $50 on
// Apple repair" at 10:02 logged the expense AND a second bathroom visit.
describe("a tracker log from an earlier message is not run again", () => {
  const log = (trackerName: string, values: Record<string, unknown>) =>
    ["log_tracker_entry", { trackerName, values, forProfile: "Poop" }] as const;

  it("refuses the replayed bathroom visit", () => {
    const [tool, input] = log("Bathroom Visits", { count: 1 });
    expect(isStaleReplayCall(tool, input, "Spent $50 on Apple repair", ["Log Walk the Dog", "Log bathroom visit"])).toBe(true);
  });

  it("still logs what the current message reports", () => {
    const prior = ["Log my sleep 8 hours and running 2 miles", "Log bathroom visit"];
    const msg = "Weight 182.4, slept 7.5 hours, ran 3.2 miles in 28 minutes";
    expect(isStaleReplayCall(...log("Sleep", { hours: 7.5 }), msg, prior)).toBe(false);
    expect(isStaleReplayCall(...log("Running", { miles: 3.2, minutes: 28 }), msg, prior)).toBe(false);
    expect(isStaleReplayCall(...log("Bathroom Visits", { count: 1 }), "went to the bathroom again", prior)).toBe(false);
    expect(isStaleReplayCall(...log("Bathroom Visits", { count: 1 }), "log another visit", prior)).toBe(false);
    expect(isStaleReplayCall(...log("Running", { count: 1 }), "I ran this morning", prior)).toBe(false);
    expect(isStaleReplayCall(...log("Bathroom Visits", { count: 1 }), "do that again", prior)).toBe(false);
    // A name never said before is not replay.
    expect(isStaleReplayCall(...log("Reading", { minutes: 30 }), "Spent $50 on Apple repair", prior)).toBe(false);
  });
});
