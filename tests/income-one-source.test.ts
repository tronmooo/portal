// Guard (owner, 2026-12-01: "Every income-related calculation across the
// Finance tab, Executive dashboard, Calendar, AI Chat, and financial analysis
// must use the same centralized financial logic"): a month's income is the
// payments ledger (shared/income-ledger). The older month-income helpers in
// shared/obligation-windows stay for its own tests and internals only; no
// screen, server path or chat tool may total a month's income with them.
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

const ROOTS = ["client/src", "server", "shared"];
const BANNED = /\b(sumMonthIncomeToDate|sumMonthIncomeToDateNow|sumMonthIncome|sumMonthIncomeNow|sumMonthlyIncomeForMonth)\s*\(/;
const ALLOWED = new Set(["shared/obligation-windows.ts"]);

function files(dir: string): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== "node_modules") out.push(...files(p)); }
    else if (/\.(ts|tsx)$/.test(e.name)) out.push(p);
  }
  return out;
}

describe("a month's income has one source", () => {
  it("no code outside obligation-windows totals a month's income without the ledger", () => {
    const offenders: string[] = [];
    for (const root of ROOTS) {
      for (const f of files(root)) {
        const rel = f.split(path.sep).join("/");
        if (ALLOWED.has(rel)) continue;
        const lines = fs.readFileSync(f, "utf8").split("\n");
        lines.forEach((line, i) => {
          if (/^\s*(\/\/|\*)/.test(line)) return;
          if (BANNED.test(line)) offenders.push(`${rel}:${i + 1}`);
        });
      }
    }
    expect(offenders).toEqual([]);
  });
});
