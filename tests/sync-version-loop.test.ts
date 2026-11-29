// PRODUCTION INCIDENT, 2026-11-29 (release 03bdcfd9, rolled back): one account
// sent ~135 reads a second until Supabase stopped answering and every signed-in
// request in the app hung.
//
// The loop: a tab re-reads a domain whose answer is "behind" what it has seen
// (`domainsBehind`). When the server's version lookup FAILED (a database under
// load), it answered with an empty map, and the header — the merge of that
// empty map with the client's token — capped every domain at
// MAX_VERSION_LOOKAHEAD (1000). Every tab that had seen more than 1000 writes
// in a domain (the smoke account: tasks 9587) was told every answer was
// behind, re-read, was told again… — and each re-read added load, which made
// more lookups fail. These tests hold the two guards:
//   1. the server never labels an answer with versions it did not read;
//   2. the client re-reads a "behind" domain a bounded number of times,
//      whatever the server says.
import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll, vi } from "vitest";
import { encodeVersionMap, decodeVersionMap } from "../shared/cache-domains";
import { SERVER_VERSION_HEADER, resetServerVersions } from "../client/src/lib/server-versions";
import { startHarness, type Harness } from "./helpers/route-harness";

const invalidated: string[][] = [];
vi.mock("../client/src/lib/cache-bus", () => ({
  invalidateDomainsFromServer: (d: string[]) => { invalidated.push([...d]); },
}));

describe("the server labels an answer only with versions it read", () => {
  let h: Harness;
  beforeAll(async () => { h = await startHarness({ domainVersions: { tasks: 9587 }, failDataVersions: true } as any); });
  afterAll(async () => { await h.close(); });
  it("a failed version lookup is no version, never the token cut down to 1000", async () => {
    const r = await h.api("GET", "/api/tasks", undefined, { "X-Data-Version": encodeVersionMap({ epoch: 120000, tasks: 9587 })! });
    expect(r.status).toBe(200);
    const header = r.headers[SERVER_VERSION_HEADER.toLowerCase()];
    // Either no header, or one that is not behind the token.
    if (header !== undefined) expect(decodeVersionMap(header).tasks ?? 9587).toBeGreaterThanOrEqual(9587);
  });
});

describe("the client re-reads a behind domain a bounded number of times", () => {
  beforeEach(() => { vi.useFakeTimers(); invalidated.length = 0; resetServerVersions(); });
  afterEach(() => { vi.useRealTimers(); });

  it("an answer that is behind forever does not make the tab read forever", async () => {
    const { noteServerVersions, clearDataVersion } = await import("../client/src/lib/queryClient");
    clearDataVersion();
    noteServerVersions("epoch:120000,tasks:9587,events:6843", null, { read: true }); // baseline
    // A server that keeps answering "behind" (the incident's capped header),
    // each answer arriving right after the re-read it caused — for 10 minutes.
    for (let i = 0; i < 6000; i++) {
      noteServerVersions("epoch:1000,tasks:1000,events:1000", null, { read: true });
      await vi.advanceTimersByTimeAsync(100);
    }
    const rereads = invalidated.flat().filter((d) => d === "tasks").length;
    // The fix for a stale answer still works (at least one re-read)…
    expect(rereads).toBeGreaterThanOrEqual(1);
    // …but it is bounded: never more than a handful in ten minutes.
    expect(rereads).toBeLessThanOrEqual(10);
  });

  it("a genuinely stale answer is still read again once", async () => {
    const { noteServerVersions, clearDataVersion } = await import("../client/src/lib/queryClient");
    clearDataVersion();
    noteServerVersions("epoch:40,tasks:8766", null, { read: true });
    noteServerVersions("epoch:39,tasks:8765", null, { read: true });
    await vi.advanceTimersByTimeAsync(200);
    expect(invalidated.flat()).toContain("tasks");
  });
});
