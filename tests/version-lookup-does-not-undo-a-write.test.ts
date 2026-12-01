/**
 * A version lookup that was in the air during a write must not put the server
 * behind that write.
 *
 * The instance memoizes an account's version map for 2 s. A GET's lookup that
 * started before a write and came back after it used to overwrite the memo the
 * write had just set, so for 2 s this instance built pre-write cache keys and
 * answered the next read with the pre-write payload (isolated CI, 2026-11-30:
 * "this month's income rose by 538.5, got 0" — the same snapshot twice).
 */
import { describe, it, expect, afterAll, beforeAll } from "vitest";
import { decodeVersionMap } from "../shared/cache-domains";
import { SERVER_VERSION_HEADER } from "../client/src/lib/server-versions";
import { startHarness, type Harness } from "./helpers/route-harness";
import { newerVersions } from "../server/routes";

describe("a slow version lookup does not undo a write's version", () => {
  let h: Harness;
  beforeAll(async () => { h = await startHarness({ domainVersions: { tasks: 5 } } as any); });
  afterAll(async () => { await h.close(); });

  it("the read after the write is labelled with the write's version", async () => {
    // 1. a GET whose lookup reads the map (tasks:5) and then hangs
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let entered!: () => void;
    const inLookup = new Promise<void>((r) => { entered = r; });
    h.db.holdDataVersions = async () => { entered(); await gate; };
    const slowRead = h.api("GET", "/api/tasks");
    await inLookup;
    h.db.holdDataVersions = undefined;

    // 2. a write lands meanwhile and bumps the versions
    const made = await h.api("POST", "/api/tasks", { title: "written while a lookup was in the air" });
    expect([200, 201]).toContain(made.status);
    const afterWrite = { ...h.db.domainVersions };
    expect(afterWrite.tasks).toBeGreaterThan(5);

    // 3. the slow lookup comes back with the pre-write map
    release();
    expect((await slowRead).status).toBe(200);

    // 4. the next read must not be behind the write
    const next = await h.api("GET", "/api/tasks");
    const header = next.headers[SERVER_VERSION_HEADER.toLowerCase()];
    expect(typeof header).toBe("string");
    expect(decodeVersionMap(header as string).tasks).toBe(afterWrite.tasks);
    const titles = (Array.isArray(next.data) ? next.data : next.data.items ?? next.data.data).map((t: any) => t.title);
    expect(titles).toContain("written while a lookup was in the air");
  });

  it("newerVersions is the per-domain maximum", () => {
    expect(newerVersions({ tasks: 6, epoch: 2 }, { tasks: 5, epoch: 2, finance: 3 })).toEqual({ tasks: 6, epoch: 2, finance: 3 });
  });
});
