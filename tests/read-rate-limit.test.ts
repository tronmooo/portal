// Production incident 2026-11-29: one account sent ~8,000 reads a minute and
// took the database down for everyone. Reads are now limited per account, and
// a refused read never reaches the database.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { startHarness, type Harness } from "./helpers/route-harness";
import { READ_LIMIT_PER_MINUTE } from "../server/routes";

describe("per-account read limit", () => {
  let h: Harness;
  beforeAll(async () => { h = await startHarness(); });
  afterAll(async () => { await h.close(); });
  it("is generous for normal use and refuses a flood with 429 + Retry-After", async () => {
    expect(READ_LIMIT_PER_MINUTE).toBeGreaterThanOrEqual(300);
    let first429: any = null;
    let ok = 0;
    for (let i = 0; i < READ_LIMIT_PER_MINUTE + 5 && !first429; i++) {
      const r = await h.api("GET", "/api/data-version");
      if (r.status === 429) first429 = r; else if (r.status === 200) ok++;
    }
    expect(ok).toBeGreaterThanOrEqual(READ_LIMIT_PER_MINUTE - 1);
    expect(first429).not.toBeNull();
    expect(first429.headers["retry-after"]).toBeDefined();
  });
});
