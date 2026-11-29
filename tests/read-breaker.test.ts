// Production incident 2026-11-29: tabs kept reading from a server that had
// stopped answering, and their load kept it down. The read breaker pauses a
// tab's reads during a burst of failures and probes with one read after.
import { describe, it, expect, beforeEach } from "vitest";
import fs from "node:fs";
import { readAllowed, recordRead, resetReadBreaker, isServerFailure, BREAKER_FAILURES, BREAKER_FIRST_PAUSE_MS, BREAKER_MAX_PAUSE_MS } from "../client/src/lib/read-breaker";

beforeEach(() => resetReadBreaker());

describe("read breaker", () => {
  it("stays closed through scattered failures", () => {
    let t = 0;
    for (let i = 0; i < 20; i++) { recordRead(false, t); t += 20_000; expect(readAllowed(t)).toBe(true); }
  });
  it("opens on a burst, then lets ONE probe through after the pause", () => {
    for (let i = 0; i < BREAKER_FAILURES; i++) recordRead(false, 1000 + i);
    expect(readAllowed(2000)).toBe(false);
    const after = 1000 + BREAKER_FIRST_PAUSE_MS + 10;
    expect(readAllowed(after)).toBe(true);
    expect(readAllowed(after + 1)).toBe(false); // only one probe
    recordRead(true, after + 100);
    expect(readAllowed(after + 101)).toBe(true);
  });
  it("a failed probe pauses longer, capped", () => {
    for (let i = 0; i < BREAKER_FAILURES; i++) recordRead(false, i);
    let t = BREAKER_FIRST_PAUSE_MS + 10;
    let pauses: number[] = [];
    expect(readAllowed(t)).toBe(true); // the first probe
    for (let k = 0; k < 6; k++) {
      recordRead(false, t); // the probe failed
      let next = t + 1;
      while (!readAllowed(next)) next += 1000;
      pauses.push(next - t); // `next` is the next probe
      t = next;
    }
    expect(pauses[1]).toBeGreaterThan(pauses[0]);
    expect(Math.max(...pauses)).toBeLessThanOrEqual(BREAKER_MAX_PAUSE_MS + 1000);
  });
  it("a probe that never reports back does not hold the breaker open forever", () => {
    for (let i = 0; i < BREAKER_FAILURES; i++) recordRead(false, i);
    const t = BREAKER_FIRST_PAUSE_MS + 10;
    expect(readAllowed(t)).toBe(true);
    expect(readAllowed(t + 60_000)).toBe(true);
  });
  it("counts server failures and rate limits, not a refused or missing request", () => {
    expect([429, 500, 502, 503, 504].every(isServerFailure)).toBe(true);
    expect([200, 304, 400, 401, 403, 404].some(isServerFailure)).toBe(false);
  });
  it("is wired into the query function, and never into writes", () => {
    const qc = fs.readFileSync("client/src/lib/queryClient.ts", "utf8");
    const qf = qc.slice(qc.indexOf("export const getQueryFn"));
    expect(qf).toMatch(/if \(!readAllowed\(\)\)/);
    const api = qc.slice(qc.indexOf("export async function apiRequest"), qc.indexOf("export const getQueryFn"));
    expect(api).not.toMatch(/readAllowed/);
  });
});
