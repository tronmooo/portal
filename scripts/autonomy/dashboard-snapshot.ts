// Build the snapshot file the Project Status dashboard reads (12 "s_*"
// datasets). See docs/autonomy/DASHBOARD.md for who calls this and when.
//
//   npx tsx scripts/autonomy/dashboard-snapshot.ts [--out <file>] [--no-github]
//
// - Hand-kept tables come from docs/autonomy/dashboard/curated.json, which
//   runs edit as they verify features, fix issues and run scenarios.
// - Coverage tables are derived from docs/WORKFLOW_MATRIX.md every time.
// - github_ci and prs are read from GitHub with `gh api` (public repo data);
//   with --no-github, or when gh fails, the curated rows are kept and the
//   table's meta says so.
// The output is validated against TABLE_COLUMNS, the columns the dashboard
// page reads; a missing or extra column fails the build instead of leaving a
// blank section on the page.
import { readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

type Row = Record<string, string | number | boolean | null>;
type Meta = { label: string; value: string };
export type Table = { rows: Row[]; meta: Meta[] };
export type Snapshot = Record<string, Table> & { _snapshot_at?: never };

const REPO = "tronmooo/portal";

/** Columns the dashboard page reads from each table, in display order. */
export const TABLE_COLUMNS: Record<string, string[]> = {
  features: ["area", "feature", "status", "evidence", "open_issue"],
  sync: ["domain", "status", "evidence", "last_verified", "issue"],
  queue: ["priority", "kind", "title", "why", "evidence", "next_step"],
  memory_log: ["date", "kind", "title", "detail", "ref"],
  evidence: ["kind", "title", "expected", "actual", "result", "source"],
  scenarios: ["scenario", "what", "area", "result", "action_checks", "db_checks", "derived_checks", "screen_checks", "isolation_checks", "seconds"],
  dependencies: ["key", "record", "stored_in", "operations", "feeds_count", "feeds", "must_stay_true", "shown_on"],
  github_ci: ["branch", "sha", "check", "result", "at", "link"],
  prs: ["number", "title", "state", "ci", "additions", "deletions", "link"],
  coverage_domains: ["domain", "write_routes", "write_untested", "write_not_on_deployed", "read_routes", "chat_tools", "chat_write_not_on_deployed"],
  coverage_screens: ["page", "routes", "desktop_checks", "touch_checks", "jsdom_tests"],
  untested_routes: ["domain", "route", "screen_calls_it"],
};

/** Allowed values where the page colors, counts or filters by value (its <select> lists). */
const STATUS = ["verified", "tested", "partial", "broken", "untested", "implemented"];
export const ALLOWED: Record<string, Record<string, string[]>> = {
  features: { status: STATUS, area: ["Money", "Assets", "People", "Records", "Content", "AI", "Dashboards", "Sync", "Platform", "Account"] },
  sync: { status: STATUS },
  queue: { priority: ["P0", "P1", "P2", "P3"], kind: ["SQL", "Regression", "Bug", "Reliability", "Incomplete", "Security", "Performance", "Coverage", "Cleanup"] },
  memory_log: { kind: ["Deployment", "Bug found", "Decision", "Fix", "Failed attempt", "Incident", "Regression test", "Test run", "Open question"] },
  scenarios: { result: ["pass", "fail", "incomplete", "skipped"] },
};

const cell = (s: string) => s.trim().replace(/^\*\*(.*)\*\*$/, "$1").replace(/`/g, "").trim();
const num = (s: string) => Number(cell(s));

/** Rows of the first markdown table after `heading` (a line starting with it). */
function tableAfter(lines: string[], start: number): string[][] {
  const out: string[][] = [];
  let i = start;
  while (i < lines.length && !lines[i].startsWith("|")) i++;
  i += 2; // header + separator
  for (; i < lines.length && lines[i].startsWith("|"); i++) {
    out.push(lines[i].split("|").slice(1, -1));
  }
  return out;
}

export function parseWorkflowMatrix(md: string): Pick<Snapshot, "coverage_domains" | "coverage_screens" | "untested_routes"> {
  const lines = md.split("\n");
  const at = (h: string) => {
    const i = lines.findIndex((l) => l.trim() === h);
    if (i < 0) throw new Error(`WORKFLOW_MATRIX.md has no "${h}" section`);
    return i;
  };
  const domains = tableAfter(lines, at("## By domain")).map((c) => ({
    domain: cell(c[0]),
    write_routes: num(c[1]),
    write_untested: num(c[2]),
    write_not_on_deployed: num(c[3]),
    read_routes: num(c[4]),
    chat_tools: num(c[5]),
    chat_write_not_on_deployed: num(c[6]),
  }));
  const screens = tableAfter(lines, at("## Screens")).map((c) => ({
    page: cell(c[0]),
    routes: cell(c[1]).split(/\s+/).join(" "),
    desktop_checks: num(c[2]),
    touch_checks: num(c[3]),
    jsdom_tests: num(c[4]),
  }));
  const untested: Row[] = [];
  const doors = at("## Every workflow door, by domain");
  for (let i = doors; i < lines.length; i++) {
    const m = /^### (.+)$/.exec(lines[i]);
    if (!m) continue;
    const domain = m[1].trim();
    const header = lines.slice(i + 1).find((l) => l.startsWith("|")) ?? "";
    if (!/^\|\s*API route\s*\|/.test(header)) continue; // chat-tool tables follow route tables
    for (const c of tableAfter(lines, i + 1)) {
      if (num(c[2]) === 0 && num(c[3]) === 0) untested.push({ domain, route: cell(c[0]), screen_calls_it: cell(c[1]) });
    }
  }
  for (const [name, rows] of [["By domain", domains], ["Screens", screens]] as const) {
    if (!rows.length) throw new Error(`WORKFLOW_MATRIX.md "${name}" table is empty`);
    for (const r of rows) for (const [k, v] of Object.entries(r)) if (typeof v === "number" && !Number.isFinite(v)) throw new Error(`WORKFLOW_MATRIX.md "${name}": ${k} is not a number in ${JSON.stringify(r)}`);
  }
  const src = "docs/WORKFLOW_MATRIX.md, generated by scripts/gen-workflow-matrix.ts";
  return {
    coverage_domains: { rows: domains, meta: [{ label: "Parsed from", value: `${src} (By domain)` }] },
    coverage_screens: { rows: screens, meta: [{ label: "Parsed from", value: `${src} (Screens)` }] },
    untested_routes: {
      rows: untested,
      meta: [
        { label: "Rule", value: "A route listed here has 0 local and 0 deployed test files referencing it" },
        { label: "Parsed from", value: src },
      ],
    },
  };
}

function gh(pathAndQuery: string): any {
  return JSON.parse(execFileSync("gh", ["api", pathAndQuery], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000, maxBuffer: 64 * 1024 * 1024 }));
}

export function readGithub(now: string): Pick<Snapshot, "github_ci" | "prs"> {
  const main = gh(`repos/${REPO}/commits/main`);
  const sha: string = main.sha;
  const runs = gh(`repos/${REPO}/actions/runs?branch=main&per_page=100`).workflow_runs as any[];
  const latest = new Map<string, any>();
  for (const r of runs) if (!latest.has(r.name)) latest.set(r.name, r);
  // The latest run of every workflow on main, the current commit's first.
  const ci: Row[] = [...latest.values()]
    .sort((a, b) => Number(b.head_sha === sha) - Number(a.head_sha === sha))
    .map((r) => ({
      branch: "main",
      sha: String(r.head_sha).slice(0, 7),
      check: r.name,
      result: r.status === "completed" ? r.conclusion ?? "unknown" : r.status,
      at: r.updated_at,
      link: r.html_url,
    }));
  const pulls = gh(`repos/${REPO}/pulls?state=open&per_page=100`) as any[];
  const prs: Row[] = pulls
    .filter((p) => !String(p.user?.login ?? "").includes("dependabot"))
    .map((p) => {
      let checks = "not read";
      try {
        const cr = gh(`repos/${REPO}/commits/${p.head.sha}/check-runs?per_page=100`).check_runs as any[];
        const failed = cr.filter((c) => c.conclusion === "failure").length;
        const running = cr.filter((c) => c.status !== "completed").length;
        checks = failed ? `${failed} failing on ${p.head.sha.slice(0, 7)}` : running ? `CI running on ${p.head.sha.slice(0, 7)}` : `green on ${p.head.sha.slice(0, 7)}`;
      } catch {
        /* keep "not read" */
      }
      let adds = 0, dels = 0;
      try {
        const full = gh(`repos/${REPO}/pulls/${p.number}`);
        adds = full.additions; dels = full.deletions;
      } catch {
        /* counts stay 0 */
      }
      return { number: p.number, title: p.title, state: p.draft ? "draft" : "open", ci: checks, additions: adds, deletions: dels, link: p.html_url };
    });
  return {
    github_ci: { rows: ci, meta: [{ label: "Read with", value: `gh api repos/${REPO}/actions/runs (main, latest run per workflow), ${now}` }] },
    prs: { rows: prs, meta: [{ label: "Read with", value: `gh api repos/${REPO}/pulls (open, dependabot left out), ${now}` }] },
  };
}

/** Throws with every problem found; returns the snapshot when it matches the page. */
export function validate(snap: Record<string, unknown>): void {
  const problems: string[] = [];
  for (const [table, cols] of Object.entries(TABLE_COLUMNS)) {
    const t = snap[table] as Table | undefined;
    if (!t || !Array.isArray(t.rows) || !Array.isArray(t.meta)) { problems.push(`${table}: missing or not {rows, meta}`); continue; }
    t.rows.forEach((r, i) => {
      const keys = Object.keys(r);
      const missing = cols.filter((c) => !keys.includes(c));
      const extra = keys.filter((k) => !cols.includes(k));
      if (missing.length) problems.push(`${table}[${i}]: missing ${missing.join(", ")}`);
      if (extra.length) problems.push(`${table}[${i}]: unknown ${extra.join(", ")}`);
      for (const [col, allowed] of Object.entries(ALLOWED[table] ?? {})) {
        if (!allowed.includes(String(r[col]))) problems.push(`${table}[${i}].${col} = "${r[col]}" (allowed: ${allowed.join(", ")})`);
      }
      for (const v of Object.values(r)) if (typeof v === "string" && /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i.test(v)) problems.push(`${table}[${i}]: holds an email address; the snapshot is readable by every viewer and the repo is public`);
    });
  }
  if (problems.length) throw new Error(`Snapshot does not match the dashboard:\n- ${problems.join("\n- ")}`);
}

export function build(opts: { root: string; github: boolean; now?: string }): { snapshot: Record<string, unknown>; notes: string[] } {
  const now = opts.now ?? new Date().toISOString().replace(/\.\d+Z$/, "Z");
  const curated = JSON.parse(readFileSync(path.join(opts.root, "docs/autonomy/dashboard/curated.json"), "utf8"));
  const matrix = parseWorkflowMatrix(readFileSync(path.join(opts.root, "docs/WORKFLOW_MATRIX.md"), "utf8"));
  const notes: string[] = [];
  let github: Pick<Snapshot, "github_ci" | "prs">;
  if (opts.github) {
    try {
      github = readGithub(now);
    } catch (e) {
      notes.push(`GitHub not read (${(e as Error).message.split("\n")[0]}); kept curated github_ci and prs`);
      github = { github_ci: curated.github_ci, prs: curated.prs };
    }
  } else {
    notes.push("--no-github: kept curated github_ci and prs");
    github = { github_ci: curated.github_ci, prs: curated.prs };
  }
  const snapshot: Record<string, unknown> = { _snapshot_at: now };
  for (const t of Object.keys(TABLE_COLUMNS)) {
    snapshot[t] = (matrix as any)[t] ?? (github as any)[t] ?? curated[t];
  }
  validate(snapshot);
  return { snapshot, notes };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const outIdx = args.indexOf("--out");
  const out = outIdx >= 0 ? args[outIdx + 1] : path.join(tmpdir(), "portol-dashboard-snapshot.json");
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  const { snapshot, notes } = build({ root, github: !args.includes("--no-github") });
  writeFileSync(out, JSON.stringify(snapshot));
  for (const n of notes) console.log(`note: ${n}`);
  const counts = Object.keys(TABLE_COLUMNS).map((t) => `${t}=${(snapshot[t] as Table).rows.length}`).join(" ");
  console.log(`wrote ${out} (${snapshot._snapshot_at}): ${counts}`);
}
