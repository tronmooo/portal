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
import { readFileSync, writeFileSync, statSync, readdirSync } from "node:fs";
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
  architecture: ["concept", "canonical", "guard", "violations", "status", "source", "work", "next_step"],
};

/** Allowed values where the page colors, counts or filters by value (its <select> lists). */
const STATUS = ["verified", "tested", "partial", "broken", "untested", "implemented"];
export const ALLOWED: Record<string, Record<string, string[]>> = {
  features: { status: STATUS, area: ["Money", "Assets", "People", "Records", "Content", "AI", "Dashboards", "Sync", "Platform", "Account"] },
  sync: { status: STATUS },
  queue: { priority: ["P0", "P1", "P2", "P3"], kind: ["SQL", "Regression", "Bug", "Reliability", "Incomplete", "Security", "Performance", "Coverage", "Cleanup"] },
  memory_log: { kind: ["Deployment", "Bug found", "Decision", "Fix", "Failed attempt", "Incident", "Regression test", "Test run", "Open question"] },
  scenarios: { result: ["pass", "fail", "incomplete", "skipped"] },
  architecture: { status: ["enforced", "ratcheting", "unguarded"], source: ["ci baseline", "audit"] },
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

/** Rows for the workflow runs of the commit production serves: the latest run
 *  per WORKFLOW name, labelled "main" (what the page's release gates read),
 *  minus any (sha, workflow) main's rows already hold. Pure, for the test. */
export function productionRunRows(mainRows: ReadonlyArray<Row>, prodRuns: ReadonlyArray<any>): Row[] {
  const latest = new Map<string, any>();
  for (const r of prodRuns) if (r?.name && !latest.has(r.name)) latest.set(r.name, r);
  const have = new Set(mainRows.map((r) => `${r.sha}|${r.check}`));
  const out: Row[] = [];
  for (const r of latest.values()) {
    const row: Row = {
      branch: "main",
      sha: String(r.head_sha).slice(0, 7),
      check: r.name,
      result: r.status === "completed" ? r.conclusion ?? "unknown" : r.status,
      at: r.updated_at,
      link: r.html_url,
    };
    if (!have.has(`${row.sha}|${row.check}`)) out.push(row);
  }
  return out;
}

/** The commit production serves (portol.me/api/version), or null when it cannot be read. */
export function readProductionSha(): string | null {
  try {
    const out = execFileSync("curl", ["-s", "--max-time", "15", "https://portol.me/api/version"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 20_000 });
    const sha = JSON.parse(out)?.sha;
    return typeof sha === "string" && /^[0-9a-f]{7,40}$/.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

export function readGithub(now: string, prodSha: string | null = null): Pick<Snapshot, "github_ci" | "prs"> {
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
  // The commit PRODUCTION serves: its own workflow runs, by WORKFLOW name and
  // labelled "main" at production's sha — exactly what the page's release
  // gates look up (branch "main", sha = production's, res('CI'), res('Live E2E
  // (deployed app)')…). Rows main already holds (same sha and workflow) are not
  // repeated: the table's key is branch + sha + check. (Plan phase 1,
  // 2026-12-01; review of PR 132: check-run JOB names and a "production" label
  // never reached the gates.)
  if (prodSha && !prodSha.startsWith(sha.slice(0, 7)) && !sha.startsWith(prodSha.slice(0, 7))) {
    try {
      const prodRuns = gh(`repos/${REPO}/actions/runs?head_sha=${prodSha}&per_page=100`).workflow_runs as any[];
      ci.unshift(...productionRunRows(ci, prodRuns));
    } catch {
      /* production's runs not readable: main's rows stand */
    }
  }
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

/** A verification the runs recorded in the dashboard store (data/team/verifications). */
export type Verification = { feature?: string; area?: string; status?: string; evidence?: string; verified_sha?: string; verified_at?: string };
const LEDGER_STATUS: Record<string, string> = { verified: "verified", failed: "broken", partial: "partial" };

/** Features and sync areas take their status from the newest verification of
 *  them when there is one ("assumed" changes nothing): the ledger is evidence a
 *  run gathered, newer than the hand-kept row. Returns what it changed. */
export function applyVerifications(snapshot: Record<string, unknown>, ledger: Verification[]): string[] {
  const changed: string[] = [];
  const newest = new Map<string, Verification>();
  const key = (s: string | undefined) => String(s ?? "").trim().toLowerCase();
  for (const v of ledger) {
    if (!LEDGER_STATUS[String(v.status)] || !v.verified_at) continue;
    for (const k of [key(v.feature), `area:${key(v.area)}`]) {
      if (!k || k === "area:") continue;
      const prev = newest.get(k);
      if (!prev || String(prev.verified_at) < String(v.verified_at)) newest.set(k, v);
    }
  }
  const note = (v: Verification) => `${v.evidence ? `${v.evidence} ` : ""}(verified ${String(v.verified_at).slice(0, 10)}${v.verified_sha ? ` on ${String(v.verified_sha).slice(0, 7)}` : ""})`;
  const features = snapshot.features as Table | undefined;
  for (const r of features?.rows ?? []) {
    const v = newest.get(key(String(r.feature)));
    if (!v) continue;
    const status = LEDGER_STATUS[String(v.status)];
    if (r.status !== status) changed.push(`features "${r.feature}": ${r.status} -> ${status}`);
    r.status = status;
    r.evidence = note(v);
  }
  // A sync area takes the WORST of its features' newest verifications that are
  // newer than the row: one feature's later pass never hides another's failure
  // (review of PR 132).
  const RANK: Record<string, number> = { broken: 0, partial: 1, verified: 2 };
  const perAreaFeature = new Map<string, Map<string, Verification>>();
  for (const v of ledger) {
    if (!LEDGER_STATUS[String(v.status)] || !v.verified_at) continue;
    const a = key(v.area); if (!a) continue;
    const f = key(v.feature) || "(area)";
    const m = perAreaFeature.get(a) ?? new Map<string, Verification>();
    const prev = m.get(f);
    if (!prev || String(prev.verified_at) < String(v.verified_at)) m.set(f, v);
    perAreaFeature.set(a, m);
  }
  const sync = snapshot.sync as Table | undefined;
  for (const r of sync?.rows ?? []) {
    const m = perAreaFeature.get(key(String(r.domain)));
    if (!m) continue;
    const fresh = [...m.values()].filter((v) => String(v.verified_at).slice(0, 10) > String(r.last_verified));
    if (!fresh.length) continue;
    const worst = fresh.reduce((w, v) => (RANK[LEDGER_STATUS[String(v.status)]] < RANK[LEDGER_STATUS[String(w.status)]] ? v : w));
    const newestDay = fresh.map((v) => String(v.verified_at).slice(0, 10)).sort().pop() as string;
    const status = LEDGER_STATUS[String(worst.status)];
    if (r.status !== status) changed.push(`sync "${r.domain}": ${r.status} -> ${status}`);
    r.status = status;
    r.evidence = fresh.length > 1 ? `${fresh.length} checks; worst: ${note(worst)}` : note(worst);
    r.last_verified = newestDay;
  }
  return changed;
}

type BaselineEntry = { canonical?: string; guard?: string; violations?: { file: string; match?: string }[] };

/**
 * The architecture table: one row per concept that must have ONE
 * implementation (docs/INTEGRITY_REGISTER.md). Where the CI ratchet's baseline
 * (tests/fixtures/single-implementation-baseline.json) knows a concept, its
 * violation count and guard come from that file and the status is derived:
 * no violations left = "enforced", some = "ratcheting" (CI fails on any new
 * one). Concepts only the audit knows are "unguarded" with the audit's count.
 * Curated rows contribute only what no file can: the work in flight and the
 * next step.
 */
export function buildArchitecture(curatedRows: Row[], baseline: Record<string, BaselineEntry> | null): Table {
  // Only the baseline file can say a concept is guarded: a curated row's own
  // status/source/violations are never trusted (review of PR 142).
  const byConcept = new Map<string, Row>();
  for (const r of curatedRows) {
    const n = Number(r.violations ?? 0);
    if (!Number.isFinite(n) || n < 0) throw new Error(`architecture: curated row "${r.concept}" has a violations value that is not a count`);
    byConcept.set(String(r.concept), {
      concept: r.concept ?? "", canonical: r.canonical ?? "", guard: "", violations: n,
      status: "unguarded", source: "audit", work: r.work ?? "", next_step: r.next_step ?? "",
    });
  }
  for (const [concept, b] of Object.entries(baseline ?? {})) {
    const prev = byConcept.get(concept);
    const n = b.violations!.length;
    byConcept.set(concept, {
      concept,
      canonical: b.canonical ?? prev?.canonical ?? "",
      guard: b.guard ?? "",
      violations: n,
      status: n === 0 ? "enforced" : "ratcheting",
      source: "ci baseline",
      work: prev?.work ?? "",
      next_step: prev?.next_step ?? "",
    });
  }
  const rows = [...byConcept.values()].sort((a, b) => (b.violations as number) - (a.violations as number));
  const total = rows.reduce((n, r) => n + (r.violations as number), 0);
  return {
    rows,
    meta: [
      { label: "Open violations", value: String(total) },
      { label: "Concepts guarded by CI", value: `${rows.filter((r) => r.source === "ci baseline").length} of ${rows.length}` },
      { label: "Baseline file", value: baseline ? "tests/fixtures/single-implementation-baseline.json" : "not merged yet (audit counts)" },
    ],
  };
}

/** Throws on anything but the documented shape: a bad baseline must fail the build, never read as "enforced". */
export function parseBaseline(text: string): Record<string, BaselineEntry> {
  const j = JSON.parse(text);
  if (!j || typeof j !== "object" || Array.isArray(j)) throw new Error("baseline: top level must be an object keyed by concept");
  for (const [concept, b] of Object.entries(j)) {
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(concept)) throw new Error(`baseline: concept id "${concept}" is not kebab-case`);
    if (!b || typeof b !== "object" || !Array.isArray((b as any).violations)) throw new Error(`baseline: "${concept}" has no violations array`);
  }
  return j;
}

function readBaseline(root: string): Record<string, BaselineEntry> | null {
  let text: string;
  try {
    text = readFileSync(path.join(root, "tests/fixtures/single-implementation-baseline.json"), "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
  return parseBaseline(text);
}

export function build(opts: { root: string; github: boolean; now?: string; verifications?: Verification[] }): { snapshot: Record<string, unknown>; notes: string[] } {
  const now = opts.now ?? new Date().toISOString().replace(/\.\d+Z$/, "Z");
  const curated = JSON.parse(readFileSync(path.join(opts.root, "docs/autonomy/dashboard/curated.json"), "utf8"));
  const matrix = parseWorkflowMatrix(readFileSync(path.join(opts.root, "docs/WORKFLOW_MATRIX.md"), "utf8"));
  const notes: string[] = [];
  let github: Pick<Snapshot, "github_ci" | "prs">;
  if (opts.github) {
    try {
      const prodSha = readProductionSha();
      if (!prodSha) notes.push("production sha not read (portol.me/api/version); github_ci has main only");
      github = readGithub(now, prodSha);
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
    if (t === "architecture") continue;
    snapshot[t] = (matrix as any)[t] ?? (github as any)[t] ?? structuredClone(curated[t]);
  }
  snapshot.architecture = buildArchitecture(curated.architecture?.rows ?? [], readBaseline(opts.root));
  if (opts.verifications?.length) {
    for (const c of applyVerifications(snapshot, opts.verifications)) notes.push(`ledger: ${c}`);
  }
  validate(snapshot);
  return { snapshot, notes };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const outIdx = args.indexOf("--out");
  const out = outIdx >= 0 ? args[outIdx + 1] : path.join(tmpdir(), "portol-dashboard-snapshot.json");
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  // --verifications <file>: the store's data/team/verifications exported as JSON
  // (ArtifactData list with out_dir writes one file per row; pass a directory,
  // or a file holding an array of rows or of {data} documents).
  const vIdx = args.indexOf("--verifications");
  let verifications: Verification[] | undefined;
  if (vIdx >= 0) {
    const src = args[vIdx + 1];
    const read = (f: string) => { const j = JSON.parse(readFileSync(f, "utf8")); return Array.isArray(j) ? j : [j]; };
    if (!src) throw new Error("--verifications needs a file or directory");
    let isDir = false;
    try { isDir = statSync(src).isDirectory(); } catch { throw new Error(`--verifications: cannot read ${src}`); }
    const files = isDir ? readdirSync(src).filter((f) => f.endsWith(".json")).map((f) => path.join(src, f)) : [src];
    verifications = files.flatMap(read).map((d: any) => (d && typeof d === "object" && "data" in d ? d.data : d));
  }
  const { snapshot, notes } = build({ root, github: !args.includes("--no-github"), verifications });
  writeFileSync(out, JSON.stringify(snapshot));
  for (const n of notes) console.log(`note: ${n}`);
  const counts = Object.keys(TABLE_COLUMNS).map((t) => `${t}=${(snapshot[t] as Table).rows.length}`).join(" ");
  console.log(`wrote ${out} (${snapshot._snapshot_at}): ${counts}`);
}
