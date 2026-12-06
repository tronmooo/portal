// Confirmed defects stay guarded forever (owner requirements 14 and 19).
// The ledger is read from the source by scripts/coverage/regression-ledger.ts
// and is append-only; confirmed defect reports are checked for every field
// the owner asked for.
import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";
import { discover, isRun, readLedger } from "../scripts/coverage/regression-ledger";
import { readDefectReports, validateDefectReport } from "../scripts/coverage/defect-report";

const ROOT = process.cwd();

describe("permanent regression ledger", () => {
  const ledger = readLedger();

  it("exists and holds every confirmed-defect guard the source names", () => {
    expect(ledger, "run `npx tsx scripts/coverage/regression-ledger.ts --update`").not.toBeNull();
    const have = new Set(ledger!.entries.map((e) => `${e.kind}:${e.id}`));
    const missing = discover().filter((e) => !have.has(`${e.kind}:${e.id}`)).map((e) => `${e.kind}:${e.id}`);
    expect(missing, "new regression tests: `npx tsx scripts/coverage/regression-ledger.ts --update`").toEqual([]);
  });

  it("no entry has disappeared: every bug id is still in a test, every guard file still exists", () => {
    const now = new Map(discover().map((e) => [`${e.kind}:${e.id}`, e]));
    const gone = ledger!.entries.filter((e) => {
      if (e.kind === "bug-id") return !now.has(`bug-id:${e.id}`);
      return !fs.existsSync(path.join(ROOT, e.file));
    });
    expect(gone.map((e) => `${e.kind}:${e.id} (${e.file})`), "a permanent regression test was removed; restore it").toEqual([]);
  });

  it("every regression test is RUN by a vitest config — one that does not run protects nothing", () => {
    const files = [...new Set(ledger!.entries.map((e) => e.file))];
    expect(files.filter((f) => !isRun(f))).toEqual([]);
  });
});

describe("confirmed defect reports", () => {
  it("every report carries input, actions, expected, actual, modules, impact, severity and browser evidence", () => {
    const bad = readDefectReports().flatMap(({ file, report }) => validateDefectReport(report).map((e) => `${file}: ${e}`));
    expect(bad).toEqual([]);
  });

  it("the validator refuses a report that is short of what the owner asked for", () => {
    const ok = {
      id: "x", title: "t", status: "fixed", found: "2026-12-05", foundBy: "integrity run", commit: "abc", environment: "isolated",
      input: "Log Yoga", actions: ["open Jane's dashboard", "type Log Yoga"], expected: "saved for me (Rule 14)", actual: "saved for Jane",
      affectedModules: ["shared/profile-attribution.ts"], customerImpact: "wrong owner", severity: "high",
      evidence: [{ kind: "screenshot", path: "a.png", capturedWith: "playwright chromium (touch)" }],
      regressionTest: "tests/profile-attribution.test.ts", regressionTestName: "…",
    };
    expect(validateDefectReport(ok)).toEqual([]);
    expect(validateDefectReport({ ...ok, evidence: [{ kind: "screenshot", path: "a.png", capturedWith: "described from memory" }] }))
      .toContain("evidence needs at least one item captured by a real browser (capturedWith)");
    expect(validateDefectReport({ ...ok, actual: "" })).toContain("missing actual");
    expect(validateDefectReport({ ...ok, environment: "my account" })[0]).toMatch(/never a real person's account/);
    expect(validateDefectReport({ ...ok, regressionTest: "tests/nope.test.ts" }, { fileExists: () => false })[0]).toMatch(/does not exist/);
  });
});
