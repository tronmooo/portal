// Live E2E's scenario suite asserts that the very next read after a write
// reflects it. Production runs on many warm serverless instances, each with
// its own response cache and a ~2 s version memo, so a read that lands on
// another instance right after a write can be answered from that instance's
// pre-write cache — unless the request carries the read-your-writes token
// (X-Data-Version) the app's own client sends. The scenario suite made its own
// requests without it and went red intermittently on 2026-11-30 (scenario 13
// "loan no longer under Bob", scenario 5 "subscription under Mike
// immediately") while the product was fine. Every production gate that writes
// and then reads back must send the token.
import { describe, it, expect, vi, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createVersionTracker } from "./smoke/fixture/api";

const ROOT = join(__dirname, "..");
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");

afterEach(() => { vi.unstubAllGlobals(); });

const headers = (h: Record<string, string>) => new Headers(h);

describe("createVersionTracker", () => {
  it("sends nothing before any response reported a version", () => {
    expect(createVersionTracker().header()).toBe("");
  });

  it("keeps the newest version per domain from both headers and the body", () => {
    const t = createVersionTracker();
    t.noteResponse(headers({ "x-server-data-version": "e:3,finance:10" }));
    t.noteResponse(headers({ "x-data-version": "finance:12" }));
    t.noteResponse(headers({}), { dataVersion: "profiles:4" });
    // An older report from a lagging instance never moves a domain back.
    t.noteResponse(headers({ "x-server-data-version": "finance:9,e:2" }));
    const map = Object.fromEntries(t.header().split(",").map((p) => p.split(":")));
    expect(map).toEqual({ e: "3", finance: "12", profiles: "4" });
  });

  it("ignores junk", () => {
    const t = createVersionTracker();
    t.noteResponse(headers({ "x-data-version": "garbage,:5,x:NaN" }), { dataVersion: 7 });
    t.noteResponse(undefined, null);
    expect(t.header()).toBe("");
  });

  it("trackers are independent (another account has other versions)", () => {
    const a = createVersionTracker();
    const b = createVersionTracker();
    a.noteResponse(headers({ "x-data-version": "e:5" }));
    expect(b.header()).toBe("");
  });
});

describe("production gates send the read-your-writes token", () => {
  it("Live E2E's scenario suite sends X-Data-Version and learns from every response", () => {
    const src = read("tests/live-scenarios.test.ts");
    expect(src).toMatch(/createVersionTracker\(\)/);
    expect(src).toMatch(/"X-Data-Version":\s*versions\.header\(\)/);
    expect(src).toMatch(/versions\.noteResponse\(r\.headers,/);
  });

  it("the shared smoke fixture sends it on the smoke account's own requests", () => {
    const src = read("tests/smoke/fixture/api.ts");
    expect(src).toMatch(/"X-Data-Version": seen/);
    expect(src).toMatch(/smokeVersions\.noteResponse\(r\.headers, parsed\)/);
  });
});
