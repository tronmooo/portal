// Validation of confirmed defect reports (tests/coverage/defect-reports/*.json;
// owner requirement 19). See the README there for the shape.
import fs from "fs";
import path from "path";
import { ROOT } from "../workflow-inventory";
import { isRun } from "./regression-ledger";

export const REPORT_DIR = "tests/coverage/defect-reports";
const REQUIRED = ["id", "title", "status", "found", "foundBy", "commit", "environment", "input", "actions", "expected", "actual", "affectedModules", "customerImpact", "severity", "evidence"] as const;

export function validateDefectReport(r: any, opts: { fileExists?: (p: string) => boolean; runs?: (p: string) => boolean } = {}): string[] {
  const fileExists = opts.fileExists ?? ((p: string) => fs.existsSync(path.join(ROOT, p)));
  const runs = opts.runs ?? isRun;
  const errs: string[] = [];
  for (const k of REQUIRED) {
    const v = r?.[k];
    if (v === undefined || v === null || (typeof v === "string" && !v.trim()) || (Array.isArray(v) && !v.length)) errs.push(`missing ${k}`);
  }
  if (r?.status && !["confirmed", "fixed"].includes(r.status)) errs.push("status must be confirmed or fixed");
  if (r?.severity && !["critical", "high", "medium", "low"].includes(r.severity)) errs.push("severity must be critical, high, medium or low");
  if (r?.environment && !["isolated", "preview", "production-smoke-account"].includes(r.environment)) errs.push("environment must be isolated, preview or production-smoke-account (never a real person's account)");
  if (r?.found && !/^\d{4}-\d{2}-\d{2}$/.test(r.found)) errs.push("found must be YYYY-MM-DD");
  if (Array.isArray(r?.evidence)) {
    if (!r.evidence.some((e: any) => e && typeof e.capturedWith === "string" && /playwright|chromium|webkit|firefox|browser|safari/i.test(e.capturedWith)))
      errs.push("evidence needs at least one item captured by a real browser (capturedWith)");
    for (const e of r.evidence) if (!e?.path) errs.push("every evidence item needs a path");
  }
  if (r?.status === "fixed") {
    if (!r.regressionTest) errs.push("a fixed defect needs its regressionTest");
    else if (!fileExists(r.regressionTest)) errs.push(`regressionTest ${r.regressionTest} does not exist`);
    else if (!runs(r.regressionTest)) errs.push(`regressionTest ${r.regressionTest} is not run by any vitest config`);
  }
  return errs;
}

export function readDefectReports(): Array<{ file: string; report: any }> {
  const dir = path.join(ROOT, REPORT_DIR);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => ({ file: `${REPORT_DIR}/${f}`, report: JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")) }));
}
