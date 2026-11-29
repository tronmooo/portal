// A new account's Self profile exists before its first request is answered
// (accounts.signup-and-first-data on the isolated stack, 2026-11-29: eight
// first requests at once, then no Self row). The middleware created it
// fire-and-forget and marked the account done BEFORE creating, so a failure
// was never retried on that instance.
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { ensureSelfProfile, boundedWait } from "../server/self-profile-gate";

function harness(opts: { createDelayMs?: number; failOnce?: Error; unique?: boolean } = {}) {
  const profiles: Array<{ type: string; name: string }> = [];
  const done = new Set<string>();
  let creates = 0, failed = false;
  const store = {
    getProfiles: async () => [...profiles],
    createProfile: async (p: any) => {
      creates++;
      await new Promise((r) => setTimeout(r, opts.createDelayMs ?? 5));
      if (opts.failOnce && !failed) { failed = true; throw opts.failOnce; }
      profiles.push({ type: p.type, name: p.name });
      return p;
    },
  };
  const deps = {
    isDone: (u: string) => done.has(u),
    markDone: (u: string) => { done.add(u); },
    isUniqueViolation: (e: any) => !!opts.unique && /duplicate key/.test(String(e?.message)),
  };
  return { store, deps, profiles, done, creates: () => creates };
}

describe("the Self profile of a new account", () => {
  it("exists when the first request is let through, and eight at once create one", async () => {
    const h = harness({ createDelayMs: 30 });
    await Promise.all(Array.from({ length: 8 }, () => ensureSelfProfile("u1", "dana@example.com", h.store, h.deps)));
    expect(h.profiles).toEqual([{ type: "self", name: "Dana" }]);
    expect(h.creates()).toBe(1);
    expect(h.done.has("u1")).toBe(true);
  });

  it("a failed creation is not remembered as done; the next request creates it", async () => {
    const h = harness({ failOnce: new Error("connection reset") });
    await ensureSelfProfile("u2", "x@example.com", h.store, h.deps);
    expect(h.profiles.length).toBe(0);
    expect(h.done.has("u2")).toBe(false);
    await ensureSelfProfile("u2", "x@example.com", h.store, h.deps);
    expect(h.profiles.map((p) => p.type)).toEqual(["self"]);
    expect(h.done.has("u2")).toBe(true);
  });

  it("losing the race to another instance (the unique index) counts as done", async () => {
    const h = harness({ failOnce: new Error("duplicate key value violates unique constraint"), unique: true });
    await ensureSelfProfile("u3", "y@example.com", h.store, h.deps);
    expect(h.done.has("u3")).toBe(true);
  });

  it("an existing Self is never created again", async () => {
    const h = harness();
    h.profiles.push({ type: "self", name: "Me" });
    await ensureSelfProfile("u4", "z@example.com", h.store, h.deps);
    expect(h.creates()).toBe(0);
  });

  it("the wait is bounded: a stuck database never holds a request", async () => {
    const t0 = Date.now();
    await boundedWait(new Promise(() => {}), 50);
    expect(Date.now() - t0).toBeLessThan(500);
  });

  it("the auth middleware waits for it before passing the request on", () => {
    const src = readFileSync("server/auth.ts", "utf8");
    expect(src).toMatch(/boundedWait\(ready, SELF_PROFILE_WAIT_MS\)\.then\(go, go\)/);
    expect(src).not.toMatch(/markAutoProfile\(user\.id\);\s*\n\s*\(async \(\) =>/);
  });
});
