// The Project Status dashboard's snapshot is rebuilt by the hourly runs
// (docs/autonomy/DASHBOARD.md). If the curated rows or the derived coverage
// tables drift from the columns the page reads, a section goes blank with no
// error anywhere, so the build must refuse it.
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { applyVerifications, build, buildArchitecture, parseBaseline, productionRunRows, parseWorkflowMatrix, TABLE_COLUMNS, validate } from "../scripts/autonomy/dashboard-snapshot";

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

describe("the verifications ledger (plan phase 1, 2026-12-01)", () => {
  const snap = () => ({
    features: { rows: [
      { area: "Records", feature: "Habits and check-ins", status: "partial", evidence: "old", open_issue: "" },
      { area: "Money", feature: "Auto Pay", status: "verified", evidence: "money.autopay", open_issue: "" },
    ], meta: [] },
    sync: { rows: [{ domain: "Trackers", status: "partial", evidence: "old", last_verified: "2026-11-27", issue: "" }], meta: [] },
  });

  it("a newer verification sets the status and names its evidence, commit and day", () => {
    const s: any = snap();
    const changed = applyVerifications(s, [
      { feature: "Habits and check-ins", area: "Habits", status: "verified", evidence: "ui-planning.habit on production", verified_sha: "a6a0da56aa", verified_at: "2026-12-01T10:28:47Z" },
      { feature: "x", area: "Trackers", status: "failed", evidence: "records.tracker", verified_at: "2026-12-01T09:00:00Z" },
    ]);
    expect(s.features.rows[0].status).toBe("verified");
    expect(s.features.rows[0].evidence).toContain("a6a0da5");
    expect(s.sync.rows[0].status).toBe("broken"); // the area's only fresh check failed
    expect(s.sync.rows[0].last_verified).toBe("2026-12-01");
    expect(changed.length).toBe(2);
  });

  it("an 'assumed' entry or an older sync entry changes nothing; the newest entry per feature wins", () => {
    const s: any = snap();
    applyVerifications(s, [
      { feature: "Auto Pay", status: "assumed", verified_at: "2026-12-01T00:00:00Z" },
      { area: "Trackers", status: "verified", verified_at: "2026-11-20T00:00:00Z" },
      { feature: "Habits and check-ins", status: "failed", verified_at: "2026-11-30T00:00:00Z" },
      { feature: "Habits and check-ins", status: "verified", verified_at: "2026-12-01T00:00:00Z" },
    ]);
    expect(s.features.rows[1].status).toBe("verified");
    expect(s.features.rows[1].evidence).toBe("money.autopay");
    expect(s.sync.rows[0].status).toBe("partial");
    expect(s.features.rows[0].status).toBe("verified");
  });

  it("the built snapshot never mutates curated.json's rows in memory twice", () => {
    const a: any = build({ root: path.resolve(__dirname, ".."), github: false, verifications: [{ feature: "Auto Pay", status: "failed", verified_at: "2099-01-01T00:00:00Z" }] }).snapshot;
    const b: any = build({ root: path.resolve(__dirname, ".."), github: false }).snapshot;
    const ap = (t: any) => t.features.rows.find((r: any) => r.feature === "Auto Pay")?.status;
    if (ap(a) !== undefined) expect(ap(a)).toBe("broken");
    expect(ap(b)).not.toBe("broken");
  });
});

describe("production's runs reach the release gates (review of PR 132)", () => {
  // The page's own gate lookup (Project Status, release_gates calc).
  const gate = (ci: any[], prodSha7: string, name: string) =>
    ci.filter((c) => c.branch === "main" && c.sha === prodSha7).find((c) => c.check === name)?.result ?? "unknown";
  const run = (name: string, sha: string, conclusion: string) => ({ name, head_sha: sha, status: "completed", conclusion, updated_at: "2026-12-01T10:00:00Z", html_url: "https://example.test/run" });

  it("workflow runs of the production commit are labelled main by workflow name", () => {
    const main = [{ branch: "main", sha: "bbbbbbb", check: "CI", result: "success", at: "", link: "" }];
    const rows = productionRunRows(main, [run("CI", "aaaaaaa111", "success"), run("Live E2E (deployed app)", "aaaaaaa111", "failure"), run("CI", "aaaaaaa111", "failure")]);
    const ci = [...rows, ...main];
    expect(gate(ci, "aaaaaaa", "CI")).toBe("success"); // latest run per workflow (first in the API's order)
    expect(gate(ci, "aaaaaaa", "Live E2E (deployed app)")).toBe("failure");
  });

  it("a (sha, workflow) main already holds is not repeated", () => {
    const main = [{ branch: "main", sha: "aaaaaaa", check: "CI", result: "success", at: "", link: "" }];
    expect(productionRunRows(main, [run("CI", "aaaaaaa111", "success")])).toEqual([]);
  });

  it("one feature's later pass does not hide another feature's failure in the same sync area", () => {
    const s: any = { features: { rows: [], meta: [] }, sync: { rows: [{ domain: "Habits", status: "verified", evidence: "", last_verified: "2026-11-27", issue: "" }], meta: [] } };
    applyVerifications(s, [
      { feature: "Habit check-ins", area: "Habits", status: "failed", verified_at: "2026-12-01T09:00:00Z" },
      { feature: "Habit streaks", area: "Habits", status: "verified", verified_at: "2026-12-01T10:00:00Z" },
    ]);
    expect(s.sync.rows[0].status).toBe("broken");
  });
});

describe("architecture table (owner's integrity mandate, 2026-12-01)", () => {
  const curated = [
    { concept: "net-worth", canonical: "a#b", guard: "", violations: 19, status: "unguarded", source: "audit", work: "queued", next_step: "delete client walks" },
    { concept: "navigation", canonical: "routes", guard: "", violations: 0, status: "unguarded", source: "audit", work: "audit running", next_step: "guard" },
  ];
  it("without the CI baseline every concept is unguarded with the audit's count", () => {
    const t = buildArchitecture(curated, null);
    expect(t.rows.map((r) => [r.concept, r.status, r.source, r.violations])).toEqual([
      ["net-worth", "unguarded", "audit", 19],
      ["navigation", "unguarded", "audit", 0],
    ]);
    expect(t.meta.find((m) => m.label === "Concepts guarded by CI")?.value).toBe("0 of 2");
  });
  it("the baseline's violation list decides count, guard and status; curated keeps the work in flight", () => {
    const t = buildArchitecture(curated, {
      "net-worth": { canonical: "server#balanceSheetLines", guard: "single-implementation-register", violations: [{ file: "x.tsx", match: "computeNetWorth(" }, { file: "y.ts", match: "reduce" }] },
      "cache-keys": { guard: "g", violations: [] },
    });
    const nw = t.rows.find((r) => r.concept === "net-worth")!;
    expect(nw).toMatchObject({ violations: 2, status: "ratcheting", source: "ci baseline", guard: "single-implementation-register", canonical: "server#balanceSheetLines", work: "queued" });
    expect(t.rows.find((r) => r.concept === "cache-keys")).toMatchObject({ violations: 0, status: "enforced" });
    expect(t.rows.find((r) => r.concept === "navigation")).toMatchObject({ status: "unguarded" });
    expect(t.meta.find((m) => m.label === "Open violations")?.value).toBe("2");
    validate({ ...build({ root: path.resolve(__dirname, ".."), github: false }).snapshot, architecture: t } as any);
  });
  it("a curated row can never claim CI enforcement on its own", () => {
    const t = buildArchitecture([{ concept: "x", canonical: "", guard: "g", violations: 0, status: "enforced", source: "ci baseline", work: "", next_step: "" }], null);
    expect(t.rows[0]).toMatchObject({ status: "unguarded", source: "audit", guard: "" });
    expect(() => buildArchitecture([{ concept: "y", violations: "lots" } as any], null)).toThrow(/not a count/);
  });
  it("a malformed baseline fails the build instead of reading as enforced", () => {
    expect(() => parseBaseline('{"net-worth": null}')).toThrow(/no violations array/);
    expect(() => parseBaseline('{"net-worth": {"violations": 3}}')).toThrow(/no violations array/);
    expect(() => parseBaseline('[{"violations": []}]')).toThrow(/top level/);
    expect(() => parseBaseline('"x"')).toThrow(/top level/);
    expect(() => parseBaseline('{"Net Worth": {"violations": []}}')).toThrow(/kebab-case/);
    expect(() => parseBaseline("{not json")).toThrow();
    expect(Object.keys(parseBaseline('{"net-worth": {"violations": []}}'))).toEqual(["net-worth"]);
  });
});
