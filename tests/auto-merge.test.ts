// Autonomous runs' PRs merge themselves once every check is green
// (owner, 2026-11-30: "stop asking me to do anything"). The gate must stay the
// release gate: nothing merges with a red, pending or missing check, from a
// fork, as a draft or with the "hold" label.
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
// @ts-expect-error plain ESM module run by actions/github-script
import * as am from "../scripts/autonomy/auto-merge.mjs";

const REPO = "tronmooo/portal";
const pr = (over: Record<string, unknown> = {}) => ({
  state: "open",
  draft: false,
  labels: [],
  head: { ref: "claude/auto-20261130-x", repo: { full_name: REPO } },
  ...over,
});
const run = (name: string, conclusion: string | null = "success", status = "completed") => ({ name, status, conclusion });
const green = () => [
  run("build"),
  run("isolated (chat)"),
  run("isolated (ui-records)"),
  run("Vercel Preview Comments"),
];

describe("which PRs are the autonomous runs'", () => {
  it("takes an open claude/auto-* PR from this repository", () => {
    expect(am.eligible(pr(), REPO).ok).toBe(true);
  });
  it("never a fork, another branch, a draft or a held PR", () => {
    expect(am.eligible(pr({ head: { ref: "claude/auto-x", repo: { full_name: "someone/portal" } } }), REPO).ok).toBe(false);
    expect(am.eligible(pr({ head: { ref: "claude/feature-x", repo: { full_name: REPO } } }), REPO).ok).toBe(false);
    expect(am.eligible(pr({ head: { ref: "main", repo: { full_name: REPO } } }), REPO).ok).toBe(false);
    expect(am.eligible(pr({ draft: true }), REPO).ok).toBe(false);
    expect(am.eligible(pr({ labels: [{ name: "hold" }] }), REPO).ok).toBe(false);
    expect(am.eligible(pr({ state: "closed" }), REPO).ok).toBe(false);
  });
});

describe("the release gate", () => {
  it("merges only when every check completed and passed", () => {
    expect(am.checksGreen(green(), []).ok).toBe(true);
    expect(am.checksGreen([...green(), run("migrations plan", "skipped")], []).ok).toBe(true);
  });
  it("waits while any check is still running", () => {
    const r = am.checksGreen([...green(), run("isolated (records-api)", null, "in_progress")], []);
    expect(r.ok).toBe(false);
    expect(r.wait).toBe(true);
  });
  it("refuses a failed, cancelled or timed-out check, even a flaky-looking one", () => {
    for (const c of ["failure", "cancelled", "timed_out", "action_required"]) {
      expect(am.checksGreen([...green(), run("isolated (ui-records)", c)], []).ok).toBe(false);
    }
  });
  it("waits until CI build and the isolated shards have reported at all", () => {
    expect(am.checksGreen([run("isolated (chat)")], []).ok).toBe(false);
    expect(am.checksGreen([run("build")], []).ok).toBe(false);
    expect(am.checksGreen([], []).ok).toBe(false);
  });
  it("ignores only its own check run", () => {
    expect(am.checksGreen([...green(), run(am.SELF_CHECK, null, "in_progress")], []).ok).toBe(true);
  });
  it("respects commit statuses too", () => {
    expect(am.checksGreen(green(), [{ context: "Vercel", state: "pending" }]).ok).toBe(false);
    expect(am.checksGreen(green(), [{ context: "Vercel", state: "failure" }]).ok).toBe(false);
    expect(am.checksGreen(green(), [{ context: "Vercel", state: "success" }]).ok).toBe(true);
  });
  it("never merges a conflicted or blocked PR", () => {
    expect(am.mergeableState("clean").ok).toBe(true);
    expect(am.mergeableState("behind").ok).toBe(true);
    for (const s of ["dirty", "blocked", "unstable", "draft"]) expect(am.mergeableState(s).ok).toBe(false);
    expect(am.mergeableState("unknown").wait).toBe(true);
  });
});

describe("a red copy of a UI shard gets one re-run", () => {
  const failed = (name: string, conclusion: string, runId: number) => ({
    name, status: "completed", conclusion,
    details_url: `https://github.com/tronmooo/portal/actions/runs/${runId}/job/9`,
  });
  it("names the workflow runs of failed, cancelled or timed-out checks, once each", () => {
    expect(am.rerunCandidates([
      failed("isolated (ui-records)", "failure", 11),
      failed("isolated (chat)", "timed_out", 11),
      failed("build", "cancelled", 12),
      { ...failed("isolated (records-api)", "success", 13) },
    ]).sort()).toEqual([11, 12]);
  });
  it("never its own check, a running check or a check outside Actions", () => {
    expect(am.rerunCandidates([
      failed(am.SELF_CHECK, "failure", 14),
      { ...failed("isolated (ui-records)", "failure", 15), status: "in_progress" },
      { name: "Vercel", status: "completed", conclusion: "failure", details_url: "https://vercel.com/x" },
    ])).toEqual([]);
  });
});

describe("after a merge", () => {
  it("starts the push-to-main workflows a token merge would not", () => {
    expect(am.workflowsToDispatch([{ filename: "client/src/App.tsx" }])).toEqual(["ci.yml", "deploy-verify.yml"]);
    expect(am.workflowsToDispatch([{ filename: "migrations/20261201_x.sql" }])).toContain("db-migrations.yml");
    expect(am.workflowsToDispatch([{ filename: "scripts/db/migrate.ts" }])).toContain("db-migrations.yml");
  });
  it("every workflow it dispatches can be dispatched", () => {
    for (const wf of ["ci.yml", "deploy-verify.yml", "db-migrations.yml"]) {
      expect(readFileSync(`.github/workflows/${wf}`, "utf8"), wf).toMatch(/^\s+workflow_dispatch:/m);
    }
  });
});

describe("the workflow", () => {
  const yml = readFileSync(".github/workflows/auto-merge.yml", "utf8");
  it("runs from main's copy of the script and when checks finish", () => {
    expect(yml).toMatch(/ref: main/);
    expect(yml).toContain("scripts/autonomy/auto-merge.mjs");
    for (const name of ["CI", "Integrity (isolated database)"]) {
      const file = name === "CI" ? "ci.yml" : "integrity-isolated.yml";
      expect(readFileSync(`.github/workflows/${file}`, "utf8")).toMatch(new RegExp(`^name: ${name.replace(/[()]/g, "\\$&")}$`, "m"));
      expect(yml).toContain(`"${name}"`);
    }
  });
  it("its job name is the check the gate ignores", () => {
    expect(yml).toMatch(new RegExp(`^  ${am.SELF_CHECK}:`, "m"));
  });
  it("the runbook tells runs to rely on it and never ask the owner to merge", () => {
    const readme = readFileSync("docs/autonomy/README.md", "utf8");
    expect(readme).toContain("auto-merge.yml");
    expect(readme).toMatch(/never ask the owner to merge/i);
  });
});
