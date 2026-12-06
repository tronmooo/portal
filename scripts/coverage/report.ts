// The coverage report (owner requirements 12, 18, 20): every registered
// operation, the tests that supply its evidence, their most recent execution,
// the result, the commit tested and where the evidence is — with passed,
// failed, blocked, unsupported, flaky, incomplete and unexecuted counted
// SEPARATELY. Nothing that did not run and pass is ever counted as passed.
//
//   npx vitest run --reporter=json --outputFile=test-results/vitest/run-1.json
//   npm run coverage:report                       # reads test-results/vitest/*.json, test-results/integrity*/results.json
//   npm run coverage:report -- --vitest a.json --vitest b.json --sha <commit> --out <dir>
//
// Several vitest runs of the same commit are compared: a test that passed in one
// and failed in another is FLAKY (and so is every operation it is evidence
// for) — never passed. Writes <out>/report.json and <out>/COVERAGE_REPORT.md
// (default out: test-results/coverage), and appends the summary to
// $GITHUB_STEP_SUMMARY when set.
//
// What a result means, per operation:
//   passed      every evidence kind it owes was supplied by at least one test that
//               RAN in a recorded run and passed (all its assertions; none skipped).
//   failed      a test supplying its evidence failed in the latest run.
//   flaky       a supplying test both passed and failed across the recorded runs.
//   blocked     its supplying tests were all skipped / todo, or the scenario was
//               skipped for a missing precondition (no AI key, no browser).
//   incomplete  some owed kinds passed, but at least one owed kind has no test at
//               all (a gap — see docs/coverage/OPERATION_REGISTRY.md).
//   unexecuted  tests exist but none of them ran in any recorded run (e.g. the
//               deployed/live layers, which this report does not run).
//   unsupported no door offers that verb for that record type.
// An HTTP 200, a rendered component or a confirmation message is not evidence
// here: evidence is a test file whose assertions passed (requirement 18). The
// integrity scenarios enforce the stronger rule themselves (action + db +
// derived + screen), and a scenario short of a kind is INCOMPLETE, never PASS.

import fs from "fs";
import path from "path";
import { execFileSync } from "child_process";
import { ROOT } from "../workflow-inventory";
import { loadRegistry } from "./load";
import { EVIDENCE, KINDS, type Evidence, type Operation } from "./registry";

type FileResult = "passed" | "failed" | "blocked";
export type OpResult = "passed" | "failed" | "flaky" | "blocked" | "incomplete" | "unexecuted" | "unsupported";
export const OP_RESULTS: OpResult[] = ["passed", "failed", "flaky", "blocked", "incomplete", "unexecuted", "unsupported"];

interface Run { file: string; at: string; sha: string | null; kind: "vitest" | "integrity" }
interface Exec { run: Run; result: FileResult; detail?: string }

const argv = process.argv.slice(2);
const many = (flag: string) => argv.flatMap((a, i) => (a === flag ? [argv[i + 1]] : []));
const one = (flag: string, dflt: string) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : dflt);

function gitSha(): string {
  if (process.env.GITHUB_SHA) return process.env.GITHUB_SHA;
  try { return execFileSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8" }).trim(); } catch { return "unknown"; }
}

const rel = (p: string) => path.relative(ROOT, p).split(path.sep).join("/");

/** Every recorded execution, per evidence id (test file, or `<file>#<scenario>`). */
export function loadExecutions(vitestFiles: string[], integrityFiles: string[]) {
  const byEvidence = new Map<string, Exec[]>();
  const tests = new Map<string, { file: string; statuses: string[] }>();
  const runs: Run[] = [];
  const add = (id: string, e: Exec) => byEvidence.set(id, [...(byEvidence.get(id) ?? []), e]);

  for (const f of vitestFiles) {
    const j = JSON.parse(fs.readFileSync(f, "utf8"));
    const meta = fs.existsSync(f.replace(/\.json$/, ".meta.json")) ? JSON.parse(fs.readFileSync(f.replace(/\.json$/, ".meta.json"), "utf8")) : {};
    const run: Run = { file: rel(f), at: new Date(j.startTime ?? fs.statSync(f).mtimeMs).toISOString(), sha: meta.sha ?? null, kind: "vitest" };
    runs.push(run);
    for (const tr of j.testResults ?? []) {
      const file = rel(tr.name);
      const st = (tr.assertionResults ?? []).map((a: any) => String(a.status));
      for (const a of tr.assertionResults ?? []) {
        const key = `${file} › ${a.fullName}`;
        const t = tests.get(key) ?? { file, statuses: [] };
        t.statuses.push(String(a.status));
        tests.set(key, t);
      }
      // A suite that failed to load has no assertions but status "failed".
      const failed = tr.status === "failed" || st.includes("failed");
      const ran = st.filter((s: string) => s === "passed").length;
      const result: FileResult = failed ? "failed" : ran ? "passed" : "blocked";
      add(file, { run, result, detail: failed ? String(tr.message || "").slice(0, 300) : st.some((s: string) => s !== "passed") ? `${st.filter((s: string) => s !== "passed").length} skipped/todo` : undefined });
    }
  }
  for (const f of integrityFiles) {
    const j = JSON.parse(fs.readFileSync(f, "utf8"));
    const run: Run = { file: rel(f), at: String(j.at ?? new Date(fs.statSync(f).mtimeMs).toISOString()), sha: j.sha || null, kind: "integrity" };
    runs.push(run);
    for (const r of j.results ?? []) {
      // pass → passed; skipped (no AI key / no browser) → blocked; fail / error / incomplete → failed.
      const result: FileResult = r.status === "pass" ? "passed" : r.status === "skipped" ? "blocked" : "failed";
      add(`scenario:${r.id}`, { run, result, detail: r.status === "pass" ? undefined : `${r.status}${r.skippedWhy ? `: ${r.skippedWhy}` : ""}${r.missing?.length ? ` (missing ${r.missing.join(", ")})` : ""}` });
    }
  }
  runs.sort((a, b) => a.at.localeCompare(b.at));
  return { byEvidence, tests, runs };
}

/** The executions of one evidence id. A scenario is `<file>#<id>`; its result is filed by id. */
function execsOf(id: string, byEvidence: Map<string, Exec[]>): Exec[] {
  const hash = id.indexOf("#");
  if (id.startsWith("tests/integrity/scenarios/") && hash > 0) {
    const sid = id.slice(hash + 1);
    if (sid.includes("${")) {
      const re = new RegExp(`^scenario:${sid.replace(/[.*+?^()|[\]\\]/g, "\\$&").replace(/\$\{[^}]*\}/g, ".+")}$`);
      return [...byEvidence.entries()].filter(([k]) => re.test(k)).flatMap(([, v]) => v);
    }
    return byEvidence.get(`scenario:${sid}`) ?? [];
  }
  return byEvidence.get(id) ?? [];
}

export interface OpReport {
  id: string; kind: string; name: string; source: string; result: OpResult;
  requires: Evidence[];
  kinds: Partial<Record<Evidence, { tests: string[]; result: OpResult; lastRun: string | null; sha: string | null; evidence: string[] }>>;
}

function judgeKind(ids: string[], byEvidence: Map<string, Exec[]>): { result: OpResult; lastRun: string | null; sha: string | null; evidence: string[] } {
  if (!ids.length) return { result: "incomplete", lastRun: null, sha: null, evidence: [] };
  const execs = ids.flatMap((id) => execsOf(id, byEvidence).map((e) => ({ id, e })));
  if (!execs.length) return { result: "unexecuted", lastRun: null, sha: null, evidence: [] };
  const latest = execs.reduce((a, b) => (a.e.run.at >= b.e.run.at ? a : b));
  const byId = new Map<string, Exec[]>();
  for (const { id, e } of execs) byId.set(id, [...(byId.get(id) ?? []), e]);
  const lastOf = (list: Exec[]) => list.reduce((a, b) => (a.run.at >= b.run.at ? a : b));
  const flaky = [...byId.values()].some((list) => list.some((e) => e.result === "passed") && list.some((e) => e.result === "failed"));
  const anyFailedNow = [...byId.values()].some((list) => lastOf(list).result === "failed");
  const anyPassedNow = [...byId.values()].some((list) => lastOf(list).result === "passed");
  const evidence = [...byId.entries()].map(([id, list]) => `${id}: ${lastOf(list).result}${lastOf(list).detail ? ` (${lastOf(list).detail})` : ""} @ ${lastOf(list).run.file}`);
  const result: OpResult = flaky ? "flaky" : anyFailedNow ? "failed" : anyPassedNow ? "passed" : "blocked";
  return { result, lastRun: latest.e.run.at, sha: latest.e.run.sha, evidence };
}

export function judge(op: Operation, byEvidence: Map<string, Exec[]>, sha: string): OpReport {
  const rep: OpReport = { id: op.id, kind: op.kind, name: op.name, source: `${op.file}:${op.line}`, result: "unexecuted", requires: op.requires, kinds: {} };
  if (op.status === "unsupported") { rep.result = "unsupported"; return rep; }
  const results: OpResult[] = [];
  for (const k of op.requires) {
    const tests = op.evidence[k] ?? [];
    const j = judgeKind(tests, byEvidence);
    rep.kinds[k] = { tests, ...j, sha: j.sha ?? (j.lastRun ? sha : null) };
    results.push(j.result);
  }
  // Worst first: a failure or flake anywhere decides; then a gap; then what never ran.
  for (const r of ["failed", "flaky", "blocked"] as OpResult[]) if (results.includes(r)) { rep.result = r; return rep; }
  // A kind with no test at all is a gap: beside a kind that passed, the operation
  // is INCOMPLETE; with nothing that ran, it is UNEXECUTED.
  if (results.includes("incomplete")) { rep.result = results.includes("passed") ? "incomplete" : "unexecuted"; return rep; }
  if (results.includes("unexecuted")) { rep.result = "unexecuted"; return rep; }
  rep.result = "passed";
  return rep;
}

// ── main ─────────────────────────────────────────────────────────────────────

if (process.argv[1] && /report\.ts$/.test(process.argv[1])) {
  const out = path.resolve(ROOT, one("--out", "test-results/coverage"));
  const sha = one("--sha", gitSha());
  const dir = (d: string) => (fs.existsSync(path.join(ROOT, d)) ? fs.readdirSync(path.join(ROOT, d)) : []);
  const named = many("--vitest").map((f) => path.resolve(ROOT, f));
  for (const f of named) if (!fs.existsSync(f)) console.warn(`[coverage:report] ${rel(f)} does not exist (the suite did not run); its tests count as unexecuted.`);
  const vitestFiles = named.length ? named.filter((f) => fs.existsSync(f))
    : dir("test-results/vitest").filter((f) => f.endsWith(".json") && !f.endsWith(".meta.json")).map((f) => path.join(ROOT, "test-results/vitest", f));
  const integrityFiles = many("--integrity").length ? many("--integrity").map((f) => path.resolve(ROOT, f))
    : dir("test-results").filter((d) => d.startsWith("integrity")).map((d) => path.join(ROOT, "test-results", d, "results.json")).filter((f) => fs.existsSync(f));

  const reg = loadRegistry();
  const { byEvidence, tests, runs } = loadExecutions(vitestFiles, integrityFiles);
  const reports = reg.operations.map((op) => judge(op, byEvidence, sha));

  // Test-level counts, kept apart from operation counts.
  const tcount = { passed: 0, failed: 0, flaky: 0, blocked: 0, unexecuted: 0 };
  for (const t of tests.values()) {
    const s = t.statuses;
    if (s.includes("passed") && s.includes("failed")) tcount.flaky++;
    else if (s[s.length - 1] === "failed") tcount.failed++;
    else if (s[s.length - 1] === "passed") tcount.passed++;
    else if (s[s.length - 1] === "todo") tcount.unexecuted++;
    else tcount.blocked++;
  }

  const L: string[] = [];
  const w = (s = "") => L.push(s);
  const cnt = (list: OpReport[], r: OpResult) => list.filter((x) => x.result === r).length;
  w("# Coverage report");
  w();
  w(`Registry read at commit \`${sha}\`; each run below names the commit it tested (an integrity run against a local app names none) · generated ${new Date().toISOString()} by \`npm run coverage:report\`.`);
  w();
  w("Recorded runs read:");
  for (const r of runs) w(`- ${r.kind} \`${r.file}\` at ${r.at}${r.sha ? ` (commit ${r.sha})` : ""}`);
  if (!runs.length) w("- **none** — every operation is `unexecuted` or `incomplete`. Run the suites first (see the header of scripts/coverage/report.ts).");
  w();
  w("Passed, failed, flaky, blocked, incomplete, unexecuted and unsupported are counted SEPARATELY. Only `passed` means every evidence kind the operation owes ran and passed; blocked, skipped, flaky and incomplete never add to it.");
  w();
  w("## Operations");
  w();
  w(`| Kind | Total | ${OP_RESULTS.join(" | ")} |`);
  w(`|---|---:|${OP_RESULTS.map(() => "---:").join("|")}|`);
  for (const k of KINDS) {
    const list = reports.filter((r) => r.kind === k);
    w(`| ${k} | ${list.length} | ${OP_RESULTS.map((r) => cnt(list, r)).join(" | ")} |`);
  }
  w(`| **all** | **${reports.length}** | ${OP_RESULTS.map((r) => `**${cnt(reports, r)}**`).join(" | ")} |`);
  w();
  w("## Individual tests (from the recorded vitest runs)");
  w();
  w("| Passed | Failed | Flaky (passed and failed across runs) | Blocked (skipped) | Unexecuted (todo) |");
  w("|---:|---:|---:|---:|---:|");
  w(`| ${tcount.passed} | ${tcount.failed} | ${tcount.flaky} | ${tcount.blocked} | ${tcount.unexecuted} |`);
  w();
  for (const r of ["failed", "flaky", "blocked"] as OpResult[]) {
    const list = reports.filter((x) => x.result === r);
    if (!list.length) continue;
    w(`## ${r[0].toUpperCase()}${r.slice(1)} operations (${list.length})`);
    w();
    for (const x of list) {
      w(`- \`${x.id}\` (${x.source})`);
      for (const [k, v] of Object.entries(x.kinds)) if (v && v.result === r) for (const e of v.evidence.slice(0, 5)) w(`  - [${k}] ${e}`);
    }
    w();
  }
  w("## Evidence still owed (incomplete or unexecuted), by evidence kind");
  w();
  w("| Evidence kind | Operations with no test for it | …with tests that did not run here |");
  w("|---|---:|---:|");
  for (const e of EVIDENCE) {
    const owed = reports.filter((r) => r.kinds[e]);
    if (!owed.length) continue;
    w(`| ${e} | ${owed.filter((r) => r.kinds[e]!.result === "incomplete").length} | ${owed.filter((r) => r.kinds[e]!.result === "unexecuted").length} |`);
  }
  w();
  w("The full per-operation record (each evidence kind's tests, last execution, result, commit and evidence lines) is in `report.json` beside this file.");

  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, "report.json"), JSON.stringify({ sha, generatedAt: new Date().toISOString(), runs, tests: tcount, operations: reports }, null, 1));
  fs.writeFileSync(path.join(out, "COVERAGE_REPORT.md"), L.join("\n") + "\n");
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, L.slice(0, L.indexOf("## Individual tests (from the recorded vitest runs)") + 5).join("\n") + "\n");
  console.log(L.slice(0, L.indexOf("## Individual tests (from the recorded vitest runs)") + 5).join("\n"));
  console.log(`\nwrote ${rel(path.join(out, "COVERAGE_REPORT.md"))} and report.json`);
}
