// A profile's AI summary never holds its card (2026-11-29: the liability and
// account pages took 5–10 s to settle, almost all of it the summary, written
// by a model call before the answer). `?prefer=cached` answers at once — the
// stored summary, marked stale when it is out of date, or pending — and makes
// no model call; the page asks for a fresh one in a second request.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { readFileSync } from "node:fs";
import { startHarness, type Harness } from "./helpers/route-harness";

const ID = "11111111-2222-4333-8444-555555555555";
let h: Harness;
beforeAll(async () => {
  h = await startHarness({ profiles: [{ id: ID, name: "Car loan", type: "loan", fields: { balance: 9000 }, tags: [], userId: "u1" }] as any });
});
afterAll(async () => { await h.close(); });

describe("GET /api/profiles/:id/ai-summary?prefer=cached", () => {
  it("with nothing stored: answers pending at once, with a well-formed shape", async () => {
    const r = await h.api("GET", `/api/profiles/${ID}/ai-summary?prefer=cached`);
    expect(r.status).toBe(200);
    expect(r.data.pending).toBe(true);
    expect(r.data.actionItems).toEqual([]);
    expect(r.data.highlights).toEqual([]);
  });
  it("with an old summary: answers it at once, marked stale", async () => {
    ((h.db as any).preferences ||= {})[`profile_ai_${ID}`] = JSON.stringify({ summary: "Old words.", generatedAt: "2020-01-01T00:00:00Z", fingerprint: "other" });
    const t0 = Date.now();
    const r = await h.api("GET", `/api/profiles/${ID}/ai-summary?prefer=cached`);
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(r.data.summary).toBe("Old words.");
    expect(r.data.stale).toBe(true);
  });
  it("both summary cards read cached-first and ask for a fresh one in a second request", () => {
    for (const f of ["client/src/pages/liability-detail.tsx", "client/src/pages/profile-detail.tsx"]) {
      const src = readFileSync(f, "utf8");
      expect(src, f).toMatch(/summaryUrl\(profileId, force\)/);
      expect(src, f).toMatch(/useAiSummaryRefresh\(profileId, aiSummary/);
    }
    expect(readFileSync("client/src/hooks/useAiSummaryRefresh.ts", "utf8")).toMatch(/\?prefer=cached/);
  });
});
