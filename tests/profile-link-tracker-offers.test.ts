// A profile's "Link Existing" tracker dialog offers only trackers that CAN be
// linked. A tracker belongs to one profile (server/supabase-storage.ts
// linkProfileTo, PROFILE_EXCLUSIVE → 409), so a tracker owned by someone else
// was a Link button that could only fail (integrity run
// ui-gaps-a.person-tracker-link, 2026-11-28; O4).
import fs from "node:fs";
import { describe, it, expect } from "vitest";
import { linkableTrackers } from "../client/src/lib/linkable-trackers";

describe("Link Existing offers only unowned trackers", () => {
  const all = [
    { id: "mine", linkedProfiles: ["p1"] },
    { id: "bobs", linkedProfiles: ["p2"] },
    { id: "free", linkedProfiles: [] },
    { id: "legacy" },
  ];
  it("drops a tracker owned by another profile and keeps one owned by nobody", () => {
    expect(linkableTrackers(all, "p1").map((t) => t.id)).toEqual(["free", "legacy"]);
  });
  it("is what the profile page's TrackersTab offers", () => {
    const src = fs.readFileSync("client/src/pages/profile-detail.tsx", "utf8");
    expect(src).toMatch(/const unlinkableTrackers = linkableTrackers\(allTrackers \|\| \[\], profileId\)/);
  });
});
