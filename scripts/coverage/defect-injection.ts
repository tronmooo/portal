// Controlled defect injection (owner requirement 11). Applies each defect in
// tests/coverage/defect-catalog.ts — and, with --sample, random operator
// mutations inside tested calculations — to a SCRATCH COPY of the repository
// (never this checkout), runs the tests that must catch it, and records the
// outcome in tests/coverage/defect-injection-results.json (committed: it is
// the registry's `mutation` evidence) and docs/coverage/DEFECT_INJECTION.md.
//
//   npm run coverage:defects                         # the catalog
//   npm run coverage:defects -- --sample 20 --seed 7 # + 20 sampled mutations
//   npm run coverage:defects -- --only autopay       # catalog ids matching
//
// A survived defect is a finding about the TESTS: the rule it breaks is not
// guarded. It is reported, never hidden, and the run exits 1 when a catalog
// defect survives (sampled survivors are measured, not gated).
import fs from "fs";
import os from "os";
import path from "path";
import { execFileSync, spawnSync } from "child_process";
import { ROOT } from "../workflow-inventory";
import { DEFECT_CATALOG, type ControlledDefect } from "../../tests/coverage/defect-catalog";

const argv = process.argv.slice(2);
const opt = (f: string) => (argv.includes(f) ? argv[argv.indexOf(f) + 1] : undefined);
const SAMPLE = Number(opt("--sample") ?? 0);
const SEED = Number(opt("--seed") ?? Math.floor(Date.now() / 86_400_000));
const ONLY = opt("--only");
const RESULTS = "tests/coverage/defect-injection-results.json";

interface Outcome {
  id: string; kind: "catalog" | "sampled"; rule: string; file: string; targets: string[];
  mutation: string; tests: string[];
  outcome: "caught" | "survived" | "invalid";
  caughtBy: string[]; why?: string; ms: number;
}

// ── The scratch copy ─────────────────────────────────────────────────────────

function scratchCopy(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "portol-defects-"));
  const files = execFileSync("git", ["ls-files", "-co", "--exclude-standard"], { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
    .split("\n").filter(Boolean);
  for (const f of files) {
    const src = path.join(ROOT, f);
    if (!fs.existsSync(src) || fs.statSync(src).isDirectory()) continue;
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.copyFileSync(src, path.join(dir, f));
  }
  fs.symlinkSync(path.join(ROOT, "node_modules"), path.join(dir, "node_modules"), "dir");
  return dir;
}

/** Run vitest on some files in the copy: which files failed on an assertion, and whether any failed to load. */
function runTests(dir: string, tests: string[]): { failed: string[]; loadErrors: string[]; ran: number } {
  const out = path.join(dir, ".defect-run.json");
  if (fs.existsSync(out)) fs.unlinkSync(out);
  spawnSync("npx", ["vitest", "run", ...tests, "--reporter=json", `--outputFile=${out}`], { cwd: dir, encoding: "utf8", timeout: 15 * 60_000, env: { ...process.env, CI: "1" } });
  if (!fs.existsSync(out)) return { failed: [], loadErrors: tests, ran: 0 };
  const j = JSON.parse(fs.readFileSync(out, "utf8"));
  const failed: string[] = [];
  const loadErrors: string[] = [];
  let ran = 0;
  for (const tr of j.testResults ?? []) {
    const file = path.relative(dir, tr.name).split(path.sep).join("/");
    const as = tr.assertionResults ?? [];
    ran += as.length;
    if (as.some((a: any) => a.status === "failed")) failed.push(file);
    else if (tr.status === "failed") loadErrors.push(file);
  }
  return { failed, loadErrors, ran };
}

// ── Sampled operator mutations ───────────────────────────────────────────────

function rng(seed: number) {
  let s = seed >>> 0 || 1;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

const SWAPS: Array<[RegExp, string, string]> = [
  [/ <= /g, " <= ", " < "], [/ >= /g, " >= ", " > "], [/ < /g, " < ", " <= "], [/ > /g, " > ", " >= "],
  [/ === /g, " === ", " !== "], [/ !== /g, " !== ", " === "], [/ && /g, " && ", " || "], [/ \|\| /g, " || ", " && "],
  [/ \+ /g, " + ", " - "], [/ - /g, " - ", " + "], [/\btrue\b/g, "true", "false"], [/\bfalse\b/g, "false", "true"],
];

function sampledDefects(n: number, seed: number): ControlledDefect[] {
  if (!n) return [];
  const regFile = path.join(ROOT, "test-results/coverage/registry.json");
  if (!fs.existsSync(regFile)) throw new Error("run `npm run coverage:registry` first: the sampler picks from its calculations");
  const ops = JSON.parse(fs.readFileSync(regFile, "utf8")).operations.filter((o: any) => o.kind === "calculation" && o.evidence.unit?.length);
  const r = rng(seed);
  const out: ControlledDefect[] = [];
  const tried = new Set<string>();
  for (let guard = 0; out.length < n && guard < n * 50; guard++) {
    const op = ops[Math.floor(r() * ops.length)];
    const src = fs.readFileSync(path.join(ROOT, op.file), "utf8");
    const lines = src.split("\n");
    // The function's body: its line to the next top-level export.
    let end = lines.length;
    for (let i = op.line; i < lines.length; i++) if (/^export\s/.test(lines[i])) { end = i; break; }
    const body = lines.slice(op.line - 1, end).join("\n");
    const sites: Array<{ at: number; from: string; to: string }> = [];
    for (const [re, from, to] of SWAPS) for (const m of body.matchAll(re)) sites.push({ at: m.index!, from, to });
    // Skip comments and strings crudely: a site on a line that starts with // or *.
    const live = sites.filter((s) => { const ls = body.lastIndexOf("\n", s.at) + 1; return !/^\s*(\/\/|\*)/.test(body.slice(ls, s.at)); });
    if (!live.length) continue;
    const site = live[Math.floor(r() * live.length)];
    // The find text must be unique in the FILE: widen around the site until it is.
    let a = site.at, b = site.at + site.from.length;
    let find = body.slice(a, b);
    while (src.split(find).length !== 2 && (a > 0 || b < body.length)) { a = Math.max(0, a - 8); b = Math.min(body.length, b + 8); find = body.slice(a, b); }
    if (src.split(find).length !== 2) continue;
    const off = site.at - a;
    const replace = find.slice(0, off) + site.to + find.slice(off + site.from.length);
    const key = `${op.file}:${find}`;
    if (tried.has(key)) continue;
    tried.add(key);
    const fn = op.id.split("#")[1];
    out.push({
      id: `sampled.${path.basename(op.file, ".ts")}.${fn}.${out.length + 1}`, rule: `operator swap \`${site.from.trim()}\` → \`${site.to.trim()}\` in ${fn}`,
      file: op.file, find, replace, targets: [`${op.file}#${fn}`], mustFail: op.evidence.unit.slice(0, 6),
    });
  }
  return out;
}

// ── main ─────────────────────────────────────────────────────────────────────

const catalog = DEFECT_CATALOG.filter((d) => !ONLY || d.id.includes(ONLY));
const sampled = sampledDefects(SAMPLE, SEED);
const dir = scratchCopy();
console.log(`scratch copy: ${dir} (seed ${SEED})`);
const results: Outcome[] = [];
const baselineCache = new Map<string, { failed: string[]; loadErrors: string[] }>();

try {
  for (const [kind, d] of [...catalog.map((d) => ["catalog", d] as const), ...sampled.map((d) => ["sampled", d] as const)]) {
    const t0 = Date.now();
    const file = path.join(dir, d.file);
    const base: Omit<Outcome, "outcome" | "caughtBy" | "ms"> = {
      id: d.id, kind, rule: d.rule, file: d.file, targets: d.targets, mutation: `${JSON.stringify(d.find)} → ${JSON.stringify(d.replace)}`, tests: d.mustFail,
    };
    const tests = d.mustFail.filter((t) => fs.existsSync(path.join(dir, t)));
    const src = fs.readFileSync(file, "utf8");
    if (src.split(d.find).length !== 2) { results.push({ ...base, outcome: "invalid", caughtBy: [], why: "find text is not in the file exactly once", ms: 0 }); continue; }
    if (!tests.length) { results.push({ ...base, outcome: "invalid", caughtBy: [], why: "none of the named tests exist", ms: 0 }); continue; }
    const key = tests.join(" ");
    if (!baselineCache.has(key)) baselineCache.set(key, runTests(dir, tests));
    const clean = baselineCache.get(key)!;
    if (clean.failed.length || clean.loadErrors.length) {
      results.push({ ...base, outcome: "invalid", caughtBy: [], why: `the clean copy already fails: ${[...clean.failed, ...clean.loadErrors].join(", ")}`, ms: Date.now() - t0 });
      continue;
    }
    fs.writeFileSync(file, src.replace(d.find, d.replace));
    try {
      const run = runTests(dir, tests);
      const outcome: Outcome["outcome"] = run.failed.length ? "caught" : run.loadErrors.length ? "invalid" : "survived";
      results.push({ ...base, outcome, caughtBy: run.failed, why: outcome === "invalid" ? `mutated code did not load in ${run.loadErrors.join(", ")}` : undefined, ms: Date.now() - t0 });
    } finally {
      fs.writeFileSync(file, src);
    }
    const last = results[results.length - 1];
    console.log(`${last.outcome.padEnd(8)} ${last.id}${last.caughtBy.length ? `  (caught by ${last.caughtBy.join(", ")})` : ""}${last.why ? `  — ${last.why}` : ""}`);
  }
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

const sha = (() => { try { return execFileSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8" }).trim(); } catch { return "unknown"; } })();
const by = (o: string, k?: string) => results.filter((r) => r.outcome === o && (!k || r.kind === k)).length;
const doc = {
  note: "Written by `npm run coverage:defects`. The registry reads `caught` outcomes as mutation evidence for their targets.",
  sha, at: new Date().toISOString(), seed: SEED,
  summary: {
    catalog: { caught: by("caught", "catalog"), survived: by("survived", "catalog"), invalid: by("invalid", "catalog") },
    sampled: { caught: by("caught", "sampled"), survived: by("survived", "sampled"), invalid: by("invalid", "sampled") },
  },
  results,
};
// A partial run (--only) merges into the recorded results rather than erasing the rest.
if (ONLY && fs.existsSync(path.join(ROOT, RESULTS))) {
  const prev = JSON.parse(fs.readFileSync(path.join(ROOT, RESULTS), "utf8"));
  const ids = new Set(results.map((r) => r.id));
  doc.results = [...prev.results.filter((r: Outcome) => !ids.has(r.id)), ...results];
}
fs.writeFileSync(path.join(ROOT, RESULTS), JSON.stringify(doc, null, 1) + "\n");

const L: string[] = [];
L.push("# Controlled defect injection", "");
L.push(`Generated by \`npm run coverage:defects\` at commit \`${sha.slice(0, 12)}\` on ${doc.at.slice(0, 10)} (seed ${SEED}). Each defect was applied to a scratch copy of the repository, never to the working tree.`, "");
L.push("A catalog defect that survives means a rule lost its guard. A SAMPLED survivor is a lead, not a verdict: either the tests miss the change, or the mutation is equivalent (it changes nothing observable) — each one needs a look.", "");
L.push("| | Caught | Survived | Invalid |", "|---|---:|---:|---:|");
L.push(`| Catalog (\`tests/coverage/defect-catalog.ts\`) | ${doc.summary.catalog.caught} | ${doc.summary.catalog.survived} | ${doc.summary.catalog.invalid} |`);
L.push(`| Sampled operator mutations | ${doc.summary.sampled.caught} | ${doc.summary.sampled.survived} | ${doc.summary.sampled.invalid} |`, "");
L.push("| Defect | Rule | Outcome | Caught by |", "|---|---|---|---|");
for (const r of doc.results) L.push(`| \`${r.id}\` | ${r.rule.replace(/\|/g, "\\|")} | **${r.outcome}**${r.why ? ` (${r.why.replace(/\|/g, "\\|")})` : ""} | ${r.caughtBy.map((f: string) => `\`${f}\``).join(", ") || "—"} |`);
fs.mkdirSync(path.join(ROOT, "docs/coverage"), { recursive: true });
fs.writeFileSync(path.join(ROOT, "docs/coverage/DEFECT_INJECTION.md"), L.join("\n") + "\n");
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, L.join("\n") + "\n");
console.log(`\ncatalog: ${JSON.stringify(doc.summary.catalog)} · sampled: ${JSON.stringify(doc.summary.sampled)}`);
console.log(`wrote ${RESULTS} and docs/coverage/DEFECT_INJECTION.md`);
process.exit(by("survived", "catalog") || by("invalid", "catalog") ? 1 : 0);
