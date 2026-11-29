// The isolated integrity run is split into shards (parallel jobs) so no job
// comes near GitHub's time limit. Every scenario must run in exactly one shard:
// a new scenario family that no shard matches would silently never run.
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import { execFileSync } from "node:child_process";

describe("integrity shards", () => {
  const yml = fs.readFileSync(".github/workflows/integrity-isolated.yml", "utf8");
  const patterns = [...yml.matchAll(/only: '([^']+)' \}/g)].map((m) => new RegExp(m[1]));
  it("has several shards", () => { expect(patterns.length).toBeGreaterThanOrEqual(4); });
  it("puts every scenario in exactly one shard", () => {
    const list = execFileSync("npx", ["tsx", "tests/integrity/run.ts", "--list"], { encoding: "utf8", timeout: 120_000 });
    const ids = list.split("\n").map((l) => l.split("\t")[0]).filter(Boolean);
    expect(ids.length).toBeGreaterThan(50);
    const wrong = ids.filter((id) => patterns.filter((p) => p.test(id)).length !== 1);
    expect(wrong).toEqual([]);
  });
});
