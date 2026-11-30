// The Project Status dashboard's snapshot is rebuilt by the hourly runs
// (docs/autonomy/DASHBOARD.md). If the curated rows or the derived coverage
// tables drift from the columns the page reads, a section goes blank with no
// error anywhere, so the build must refuse it.
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { build, parseWorkflowMatrix, TABLE_COLUMNS, validate } from "../scripts/autonomy/dashboard-snapshot";

const root = path.resolve(__dirname, "..");
const matrix = readFileSync(path.join(root, "docs/WORKFLOW_MATRIX.md"), "utf8");

describe("dashboard snapshot", () => {
  it("builds from the repository and matches every table the page reads", () => {
    const { snapshot } = build({ root, github: false, now: "2026-11-30T00:00:00Z" });
    expect(snapshot._snapshot_at).toBe("2026-11-30T00:00:00Z");
    for (const t of Object.keys(TABLE_COLUMNS)) {
      const rows = (snapshot[t] as { rows: unknown[] }).rows;
      // A list of what is MISSING may be empty: since 2026-11-30 every route
      // has a test, so "untested_routes" has no rows and that is the goal.
      if (t === "untested_routes") { expect(Array.isArray(rows)).toBe(true); continue; }
      expect(rows.length, `${t} has rows`).toBeGreaterThan(0);
    }
  });

  it("derives coverage from the workflow matrix, agreeing with its own summary", () => {
    const m = parseWorkflowMatrix(matrix);
    const writeUntested = Number(/\| API write routes \| (\d+) \| (\d+) \|/.exec(matrix)![2]);
    const readUntested = Number(/\| API read routes \| (\d+) \| (\d+) \|/.exec(matrix)![2]);
    // The summary counts a little differently (it can credit a test that names
    // a route by pattern), so it is a floor: no route the summary calls
    // untested may be missing here, and each row's domain is a real domain.
    expect(m.untested_routes.rows.length).toBeGreaterThanOrEqual(writeUntested + readUntested);
    const domains = new Set(m.coverage_domains.rows.map((r) => r.domain));
    for (const r of m.untested_routes.rows) expect(domains.has(r.domain), String(r.domain)).toBe(true);
    for (const r of m.coverage_domains.rows) expect(Number(r.write_untested)).toBeLessThanOrEqual(Number(r.write_routes));
    const pages = Number(/Screens: (\d+) pages/.exec(matrix)![1]);
    expect(m.coverage_screens.rows.length).toBe(pages);
  });

  it("refuses a row with a missing or unknown column", () => {
    const { snapshot } = build({ root, github: false });
    const broken = structuredClone(snapshot) as any;
    delete broken.features.rows[0].status;
    broken.queue.rows[0].extra = "x";
    expect(() => validate(broken)).toThrow(/features\[0\]: missing status[\s\S]*queue\[0\]: unknown extra/);
  });

  it("refuses a status the page cannot color", () => {
    const { snapshot } = build({ root, github: false });
    const broken = structuredClone(snapshot) as any;
    broken.features.rows[0].status = "works";
    expect(() => validate(broken)).toThrow(/features\[0\]\.status = "works"/);
  });

  it("refuses an email address: every viewer can read the file and the repo is public", () => {
    const { snapshot } = build({ root, github: false });
    const broken = structuredClone(snapshot) as any;
    broken.evidence.rows[0].actual = "seen for someone@example.com";
    expect(() => validate(broken)).toThrow(/email address/);
  });

  it("refuses a missing table", () => {
    const { snapshot } = build({ root, github: false });
    const broken = structuredClone(snapshot) as any;
    delete broken.scenarios;
    expect(() => validate(broken)).toThrow(/scenarios: missing/);
  });
});
