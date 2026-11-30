// The production monitor must not depend on GitHub's scheduler alone
// (2026-11-30: the 15-minute schedule had 0 runs in five hours after it reached
// main; other schedules in this repository start hours late). It also runs
// after every "Production serves main" check, i.e. after each push to main,
// and the runbook tells autonomous runs to probe production themselves when
// the workflow has no recent run.
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";

const monitor = readFileSync(".github/workflows/monitor.yml", "utf8");
const deployVerify = readFileSync(".github/workflows/deploy-verify.yml", "utf8");
const contract = readFileSync("docs/autonomy/DASHBOARD.md", "utf8");

/** The `on:` block of a workflow, up to the next top-level key. */
function onBlock(yml: string): string {
  const m = yml.match(/^on:\n([\s\S]*?)^\S/m);
  return m ? m[1] : "";
}

describe("production monitor triggers", () => {
  it("keeps the 15-minute schedule and manual dispatch", () => {
    const on = onBlock(monitor);
    expect(on).toMatch(/schedule:\s*\n\s*- cron: "\*\/15 \* \* \* \*"/);
    expect(on).toMatch(/workflow_dispatch:/);
  });

  it("also runs after every production deploy check, by that workflow's exact name", () => {
    const on = onBlock(monitor);
    expect(on).toMatch(/workflow_run:/);
    const name = deployVerify.match(/^name:\s*(.+)$/m)?.[1].trim();
    expect(name).toBe("Production serves main");
    expect(on).toContain(`workflows: ["${name}"]`);
    expect(on).toMatch(/types: \[completed\]/);
  });

  it("the deploy check it follows runs on every push to main", () => {
    expect(onBlock(deployVerify)).toMatch(/push:\s*\n\s*branches: \[main\]/);
  });

  it("the dashboard contract has runs probe production when the workflow is silent", () => {
    expect(contract).toMatch(/no run in the last hour/);
    expect(contract).toContain("scripts/monitor/probe.ts");
  });
});
