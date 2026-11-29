// Cross-device sync (I9): a write made on another device just before a
// navigation must be seen by an ask that lands after the server's 2 s version
// memo. A navigation within 3 s of the previous ask used to drop the
// follow-up and schedule ONE ask that could land inside the memo window —
// browser.written-elsewhere missed a payment made elsewhere (loan reopened
// ~1.5 s after the dashboard) about one run in three on production.
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { planVersionChecks } from "../client/src/lib/version-check-plan";

const GAP = 3000, MEMO = 2000;

describe("planVersionChecks", () => {
  it("every navigation has an ask at least one full gap after it, wherever it falls", () => {
    for (let since = 0; since <= 6000; since += 250) {
      const [a, b] = planVersionChecks(since, GAP);
      expect(a).toBeGreaterThanOrEqual(0);
      expect(b - a).toBe(GAP);
      expect(Math.max(a, b)).toBeGreaterThan(MEMO); // past the server memo of a write made before the navigation
    }
  });
  it("outside the gap: now, then one gap later; inside it: when the gap ends, then one more gap", () => {
    expect(planVersionChecks(5000, GAP)).toEqual([0, 3000]);
    expect(planVersionChecks(1500, GAP)).toEqual([1500, 4500]);
  });
  it("VersionWatch schedules every planned ask", () => {
    const app = readFileSync("client/src/App.tsx", "utf8");
    expect(app).toMatch(/planVersionChecks\(Date\.now\(\) - lastAt\.current, VERSION_CHECK_MIN_GAP_MS\)\.map/);
    expect(app).not.toMatch(/else pending\.current = setTimeout\(\(\) => \{ pending\.current = null; ask\(\); \}, wait\);/);
  });
});

describe("askDataVersion", () => {
  it("reads the answer to its end, so the request finishes (T3)", async () => {
    const { askDataVersion } = await import("../client/src/lib/version-check-plan");
    const res = new Response(JSON.stringify({ ok: true }), { status: 200 });
    await askDataVersion(async () => res);
    expect(res.bodyUsed).toBe(true);
  });
  it("the app's version watch asks through it", () => {
    const app = readFileSync("client/src/App.tsx", "utf8");
    expect(app).toMatch(/askDataVersion\(apiRequest\)/);
    expect(app).not.toMatch(/apiRequest\("GET", "\/api\/data-version"\)/);
  });
  it("never rejects", async () => {
    const { askDataVersion } = await import("../client/src/lib/version-check-plan");
    await expect(askDataVersion(async () => { throw new Error("offline"); })).resolves.toBeUndefined();
  });
});
