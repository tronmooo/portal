// The one strict storage double (tests/helpers/strict-double.ts; remediation
// register F92), and the guard that keeps catch-all doubles from coming back.
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { strictDouble } from "./helpers/strict-double";

describe("strictDouble", () => {
  it("returns what the double defines", async () => {
    const s = strictDouble({ getTasks: async () => [{ id: "t1" }], _timezone: "UTC" });
    await expect(s.getTasks()).resolves.toEqual([{ id: "t1" }]);
    expect(s._timezone).toBe("UTC");
  });
  it("throws on a method nobody modelled, naming the double and the method", async () => {
    const s = strictDouble({}, { name: "my double" });
    await expect(s.createExpense({ amount: 5 })).rejects.toThrow(/my double: storage\.createExpense\(\) is not modelled/);
    await expect(s.getTasks()).rejects.toThrow(/storage\.getTasks\(\) is not modelled/);
  });
  it("answers a declared empty read with [] and a declared no-op with undefined", async () => {
    const s = strictDouble({}, { empty: ["getHabits"], noop: ["clearRequestMemo"] });
    await expect(s.getHabits()).resolves.toEqual([]);
    await expect(s.clearRequestMemo()).resolves.toBeUndefined();
  });
  it("a method declared absent is not there at all (feature detection sees no function)", () => {
    const s = strictDouble({}, { absent: ["claimBillOccurrence"] });
    expect(typeof s.claimBillOccurrence).toBe("undefined");
    expect(typeof s.somethingElse).toBe("function");
  });
  it("tells the test which unmodelled method was called, and still throws", async () => {
    const seen: string[] = [];
    const s = strictDouble({}, { onUnmodelled: (m) => { seen.push(m); } });
    await expect(s.deleteTask("t1")).rejects.toThrow(/not modelled/);
    expect(seen).toEqual(["deleteTask"]);
  });
  it("can be awaited and serialised without hanging or throwing", async () => {
    const s = strictDouble({ a: 1 });
    expect(s.then).toBeUndefined();
    expect(s.toJSON).toBeUndefined();
    const awaited = await s;
    expect(awaited.a).toBe(1);
    expect(() => JSON.stringify({ s })).not.toThrow();
  });
  it("a test can add or replace a method afterwards", async () => {
    const s = strictDouble({} as Record<string, any>);
    s.getGoals = async () => [{ id: "g1" }];
    await expect(s.getGoals()).resolves.toEqual([{ id: "g1" }]);
  });
  it("is installed as a global before hoisted mocks run", () => {
    expect((globalThis as any).strictDouble).toBe(strictDouble);
  });
});

// ── The guard ───────────────────────────────────────────────────────────────
// A Proxy `get` trap that falls back to an invented answer for ANY property is
// the shape that was removed from 54 doubles on 2026-12-02. It matched:
//   prop in target ? target[prop] : async () => []
//   return async () => [];            (after an `if (prop in target)` line)
//   return async () => undefined;     (the same, and the "write" regex variant)
//   k === "then" ? undefined : async () => []
// A fallback that THROWS (strictDouble, tests/helpers/route-harness.ts) is fine.
const ROOT = path.resolve(__dirname);
/** Files allowed to keep a catch-all, each with why. Empty: none had to be reverted. */
const ALLOWED: Record<string, string> = {};

function testSources(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === "node_modules" || e.name.startsWith(".")) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) testSources(p, out);
    else if (/\.(ts|tsx)$/.test(e.name)) out.push(p);
  }
  return out;
}

/** The text of every `new Proxy(target, handler)` call in a source (balanced parentheses). */
function proxyCalls(src: string): string[] {
  const calls: string[] = [];
  let from = 0;
  for (;;) {
    const i = src.indexOf("new Proxy(", from);
    if (i < 0) break;
    let depth = 0, j = i + "new Proxy".length;
    for (; j < src.length; j++) {
      const c = src[j];
      if (c === "(" || c === "{" || c === "[") depth++;
      else if (c === ")" || c === "}" || c === "]") { depth--; if (depth === 0) { j++; break; } }
    }
    calls.push(src.slice(i, j));
    from = j;
  }
  return calls;
}

const CATCH_ALL = /async\s*\([^)]*\)\s*=>\s*(\[\]|undefined|null|\{\s*\})\s*[;,)}\n]|async\s*\([^)]*\)\s*=>\s*\{[^{}]*return\s*(\[\]|undefined|null)?\s*;?\s*\}/;

describe("no test double invents an answer for a method nobody modelled", () => {
  const SELF = path.join(ROOT, "strict-double.test.ts");
  const HELPER = path.join(ROOT, "helpers", "strict-double.ts");
  const offenders: string[] = [];
  for (const file of testSources(ROOT)) {
    if (file === SELF || file === HELPER) continue;
    const rel = path.relative(path.resolve(ROOT, ".."), file);
    if (rel in ALLOWED) continue;
    const src = fs.readFileSync(file, "utf8");
    if (!src.includes("new Proxy(")) continue;
    for (const call of proxyCalls(src)) {
      // Only a `get` trap can invent a method; and only a fallback counts
      // (a trap that wraps or forwards real values has no literal answer).
      if (!/\bget\s*[:(]/.test(call)) continue;
      if (CATCH_ALL.test(call)) offenders.push(`${rel}: ${call.replace(/\s+/g, " ").slice(0, 140)}`);
    }
  }
  it("every Proxy double refuses what it does not model", () => {
    expect(offenders, `use strictDouble (tests/helpers/strict-double.ts):\n${offenders.join("\n")}`).toEqual([]);
  });
  it("the guard recognises the shapes that were removed", () => {
    for (const shape of [
      "new Proxy(impl, { get: (t, p: string) => (p in t ? t[p] : async () => []) })",
      "new Proxy(impl, { get(target, prop) { if (prop in target) return target[prop]; return async () => undefined; } })",
      "new Proxy({}, { get: (_t, k: string) => (k === \"then\" ? undefined : async () => []) })",
      "new Proxy(impl, { get(t, p) { if (p in t) return t[p]; if (/^(create|set)/.test(p)) return async () => undefined; return async () => []; } })",
      "new Proxy(impl, { get: (t, p) => (p in t ? t[p] : async () => null) })",
      "new Proxy(impl, { get: (t, p: string) => (p in t ? t[p] : async () => { db.writes.push(p); return []; }) })",
    ]) {
      expect(proxyCalls(shape).some((c) => CATCH_ALL.test(c)), shape).toBe(true);
    }
    // …and leaves a throwing fallback alone.
    const strict = "new Proxy(impl, { get(t, p) { if (p in t) return t[p]; return async () => { throw new Error(`not modelled`); }; } })";
    expect(proxyCalls(strict).some((c) => CATCH_ALL.test(c))).toBe(false);
  });
  it("every allowed exception still exists and says why", () => {
    for (const [rel, why] of Object.entries(ALLOWED)) {
      expect(fs.existsSync(path.resolve(ROOT, "..", rel)), rel).toBe(true);
      expect(why.length, rel).toBeGreaterThan(20);
    }
  });
});
