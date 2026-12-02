// The remediation register (docs/architecture) is the structured record of the
// architectural mandate: 100 findings with severity, dependencies, validation
// and status. This holds its shape so a run cannot quietly drop a finding,
// invent a status, or claim "verified" with no evidence named.
import { describe, it, expect } from "vitest";
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { readRegister, renderRegister, REGISTER_MD, STATUS_ORDER, AREAS } from "../scripts/gen-remediation-register";

const reg = readRegister();
const ROOT = path.resolve(__dirname, "..");

describe("remediation register", () => {
  it("holds findings F1..F100, each once", () => {
    expect(reg.findings.map((f) => f.id)).toEqual(Array.from({ length: 100 }, (_, i) => `F${i + 1}`));
  });
  it("every finding has a known area, severity, phase, validation and status, a title and evidence", () => {
    for (const f of reg.findings) {
      expect(Object.keys(AREAS), f.id).toContain(f.area);
      expect(Object.keys(reg.severity), f.id).toContain(f.severity);
      expect(Object.keys(reg.phases), f.id).toContain(f.phase);
      expect(Object.keys(reg.validation), f.id).toContain(f.validation);
      expect(STATUS_ORDER, f.id).toContain(f.status);
      expect(f.title.trim().length, f.id).toBeGreaterThan(10);
      expect(f.evidence.trim().length, f.id).toBeGreaterThan(5);
    }
  });
  it("dependencies name findings that exist, and never the finding itself", () => {
    const ids = new Set(reg.findings.map((f) => f.id));
    for (const f of reg.findings) for (const d of f.depends_on) {
      expect(ids.has(d), `${f.id} depends on ${d}`).toBe(true);
      expect(d).not.toBe(f.id);
    }
  });
  it("code is changed only for a finding validated in source first", () => {
    for (const f of reg.findings) if (f.status !== "open") {
      expect(f.validation, `${f.id} is ${f.status} but was never validated`).toBe("validated");
      expect(f.validated_note.trim().length, `${f.id} has no validation note`).toBeGreaterThan(0);
      expect(f.change.trim().length, `${f.id} is ${f.status} with no change described`).toBeGreaterThan(0);
    }
  });
  it("a verified status names its evidence; a unit test alone is never 'verified'", () => {
    for (const f of reg.findings) if (["verified_isolated", "verified_production", "closed"].includes(f.status)) {
      expect(f.verification, `${f.id} is ${f.status} with no evidence`).toMatch(/tests\/isolated\/|tests\/integrity\/|integrity scenario|live-/);
    }
  });
  it("every test or script a finding names as its evidence exists", () => {
    for (const f of reg.findings) for (const m of `${f.change} ${f.verification}`.matchAll(/\b((?:tests|scripts|server|shared|client)\/[\w./-]+\.(?:tsx?|mjs|sh|sql))\b/g)) {
      expect(existsSync(path.join(ROOT, m[1])), `${f.id} names ${m[1]}`).toBe(true);
    }
  });
  it("the page people read is generated from the data and is current", () => {
    expect(readFileSync(REGISTER_MD, "utf8")).toBe(renderRegister(reg));
  });
});
