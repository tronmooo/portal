// Renders docs/architecture/REMEDIATION_REGISTER.md from
// docs/architecture/remediation-register.json (the source of truth).
//
//   npx tsx scripts/gen-remediation-register.ts          # write the file
//   npx tsx scripts/gen-remediation-register.ts --check  # exit 1 when it is out of date
//
// tests/remediation-register.test.ts runs the same render and fails CI when
// the committed markdown differs, so the page a person reads is never behind
// the data a run edits.
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface Finding {
  id: string; area: string; severity: string; phase: string; title: string; evidence: string;
  depends_on: string[]; validation: string; validated_note: string; status: string; change: string; verification: string;
}
export interface Register {
  severity: Record<string, string>; validation: Record<string, string>; status: Record<string, string>;
  phases: Record<string, string>; findings: Finding[];
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const REGISTER_JSON = path.join(ROOT, "docs/architecture/remediation-register.json");
export const REGISTER_MD = path.join(ROOT, "docs/architecture/REMEDIATION_REGISTER.md");
export const AREAS: Record<string, string> = {
  data: "A. Data model and storage", calc: "B. Calculations", ai: "C. AI layer and server structure",
  client: "D. Client state and caching", tests: "E. Tests and process",
};
export const STATUS_ORDER = ["open", "in_progress", "fixed", "verified_isolated", "verified_production", "closed"];

export function readRegister(): Register { return JSON.parse(readFileSync(REGISTER_JSON, "utf8")); }

const cell = (s: string) => String(s || "").replace(/\|/g, "\\|").replace(/\n/g, " ");

export function renderRegister(reg: Register): string {
  const f = reg.findings;
  const count = (pred: (x: Finding) => boolean) => f.filter(pred).length;
  const out: string[] = [];
  out.push("# Remediation register", "");
  out.push("Generated from `docs/architecture/remediation-register.json` by `npx tsx scripts/gen-remediation-register.ts`. **Edit the JSON, not this file.**");
  out.push("The diagnosis these findings come from is `docs/architecture/DIAGNOSIS.md`; the rules for working them are `docs/architecture/MANDATE.md`.", "");
  out.push("## Progress", "");
  out.push("| Status | Findings | Meaning |", "|---|---|---|");
  for (const s of STATUS_ORDER) out.push(`| ${s} | ${count((x) => x.status === s)} | ${cell(reg.status[s])} |`);
  out.push("", `Validated in source: ${count((x) => x.validation === "validated")} of ${f.length}. Not a defect: ${count((x) => x.validation === "not_a_defect")}.`, "");
  out.push("| Phase | What | Open | In progress | Fixed | Verified (isolated) | Verified (production) | Closed |", "|---|---|---|---|---|---|---|---|");
  for (const [p, label] of Object.entries(reg.phases)) {
    const inPhase = f.filter((x) => x.phase === p);
    out.push(`| ${p} | ${cell(label)} | ${STATUS_ORDER.map((s) => inPhase.filter((x) => x.status === s).length).join(" | ")} |`);
  }
  out.push("", "## Severity", "");
  for (const [k, v] of Object.entries(reg.severity)) out.push(`- **${k}** — ${v} (${count((x) => x.severity === k)})`);
  out.push("");
  for (const [area, heading] of Object.entries(AREAS)) {
    out.push(`## ${heading}`, "");
    out.push("| ID | Sev | Phase | Finding | Evidence | Depends on | Validation | Status | Change | Verification evidence |", "|---|---|---|---|---|---|---|---|---|---|");
    for (const x of f.filter((y) => y.area === area)) {
      out.push(`| ${x.id} | ${x.severity} | ${x.phase} | ${cell(x.title)} | ${cell(x.evidence)} | ${x.depends_on.join(", ")} | ${cell(x.validation)}${x.validated_note ? ` — ${cell(x.validated_note)}` : ""} | **${x.status}** | ${cell(x.change)} | ${cell(x.verification)} |`);
    }
    out.push("");
  }
  return out.join("\n");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const md = renderRegister(readRegister());
  if (process.argv.includes("--check")) {
    const current = (() => { try { return readFileSync(REGISTER_MD, "utf8"); } catch { return ""; } })();
    if (current !== md) { console.error("docs/architecture/REMEDIATION_REGISTER.md is out of date: run npx tsx scripts/gen-remediation-register.ts"); process.exit(1); }
    console.log("remediation register: up to date");
  } else {
    writeFileSync(REGISTER_MD, md);
    console.log(`wrote ${path.relative(ROOT, REGISTER_MD)}`);
  }
}
