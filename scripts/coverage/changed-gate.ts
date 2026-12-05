// CI gate for CHANGED functionality (owner requirement 13): an operation whose
// source lines a pull request changes must have evidence. A NEW operation is
// caught by tests/coverage-registry.test.ts (the baseline); this catches an
// EXISTING one that is edited while nothing tests it.
//
//   npx tsx scripts/coverage/changed-gate.ts --base origin/main
//
// Each operation owns the lines from where it starts to where the next
// operation in the same file starts (a route's handler, a calculation's body,
// a table's definition). A changed operation that is `uncovered` fails the
// gate unless tests/coverage/acknowledged-gaps.json names it with a reason; a
// changed operation that is `partial` is listed with what it still owes, as a
// warning. Writes a Markdown summary to $GITHUB_STEP_SUMMARY when set.
import fs from "fs";
import { execFileSync } from "child_process";
import { loadRegistry } from "./load";
import { metOf, type Operation } from "./registry";
import { readAck } from "./baseline";

const argv = process.argv.slice(2);
const base = argv.includes("--base") ? argv[argv.indexOf("--base") + 1] : "origin/main";

/** file → changed line numbers on the NEW side of the diff. */
export function changedLines(baseRef: string): Map<string, Set<number>> {
  const diff = execFileSync("git", ["diff", "--unified=0", "--no-color", `${baseRef}...HEAD`], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  const out = new Map<string, Set<number>>();
  let file: string | null = null;
  for (const line of diff.split("\n")) {
    const f = /^\+\+\+ b\/(.+)$/.exec(line);
    if (f) { file = f[1]; continue; }
    if (/^\+\+\+ \/dev\/null/.test(line)) { file = null; continue; }
    const h = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (h && file) {
      const start = Number(h[1]);
      const n = h[2] === undefined ? 1 : Number(h[2]);
      const set = out.get(file) ?? new Set<number>();
      // A pure deletion (n = 0) changes the operation it was inside.
      for (let i = 0; i < Math.max(n, 1); i++) set.add(start + i);
      out.set(file, set);
    }
  }
  return out;
}

/** The operations whose line span contains a changed line. */
export function changedOperations(ops: Operation[], lines: Map<string, Set<number>>): Operation[] {
  const byFile = new Map<string, Operation[]>();
  // Record-type × verb rows are derived from other operations, not source lines.
  for (const o of ops.filter((x) => x.kind !== "record-operation" && x.kind !== "dependency")) {
    byFile.set(o.file, [...(byFile.get(o.file) ?? []), o]);
  }
  const hit: Operation[] = [];
  // Settings and integrations are a key or a host named on ONE line inside some
  // other operation; a background job is the cron route it runs.
  const POINT = new Set(["setting", "integration"]);
  for (const [file, changed] of lines) {
    const list = (byFile.get(file) ?? []).sort((a, b) => a.line - b.line);
    if (!list.length) continue;
    for (const k of new Set(list.map((o) => o.kind))) {
      if (k === "background-job") continue;
      const ofKind = list.filter((o) => o.kind === k);
      ofKind.forEach((o, i) => {
        const end = POINT.has(k) ? o.line : i + 1 < ofKind.length ? ofKind[i + 1].line - 1 : Number.MAX_SAFE_INTEGER;
        for (const n of changed) if (n >= o.line && n <= end) { hit.push(o); break; }
      });
    }
    for (const job of list.filter((o) => o.kind === "background-job")) {
      if (hit.some((h) => h.kind === "api-route" && h.file === job.file && h.line === job.line) || (job.file.startsWith(".github/") && changed.size)) hit.push(job);
    }
  }
  return [...new Set(hit)];
}

if (process.argv[1] && /changed-gate\.ts$/.test(process.argv[1])) {
  const reg = loadRegistry();
  const lines = changedLines(base);
  const changed = changedOperations(reg.operations, lines);
  const ack = readAck();
  const failing = changed.filter((o) => o.status === "uncovered" && !ack.gaps[o.id]);
  const partial = changed.filter((o) => o.status === "partial");
  const L: string[] = [];
  L.push(`## Changed operations and their evidence (vs \`${base}\`)`, "");
  L.push(`${changed.length} operation(s) changed: ${changed.filter((o) => o.status === "covered").length} covered, ${partial.length} partial, ${failing.length} with no evidence.`, "");
  if (failing.length) {
    L.push("### No evidence at all — the gate fails", "");
    for (const o of failing) L.push(`- \`${o.id}\` (${o.file}:${o.line}) owes ${o.requires.join(", ")}`);
    L.push("", "Add a test that supplies what it owes, or name it in `tests/coverage/acknowledged-gaps.json` with a reason.", "");
  }
  if (partial.length) {
    L.push("### Changed with incomplete evidence (warning)", "");
    for (const o of partial) L.push(`- \`${o.id}\` has ${metOf(o).join(", ")}; still owes ${o.requires.filter((r) => !(o.evidence[r]?.length)).join(", ")}`);
    L.push("");
  }
  const text = L.join("\n");
  console.log(text);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, text + "\n");
  process.exit(failing.length ? 1 : 0);
}
