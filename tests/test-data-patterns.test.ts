// What counts as "test data" decides what is left out of a person's net worth
// and every other total by default (shared/test-data, CLAUDE.md NW5). A pattern
// that catches ordinary words silently drops real money, so the patterns are
// the exact shapes our fixtures, scripts and past QA runs WRITE (2026-12-01:
// `/^SMOKE[_ ]/i` would have hidden a real "Smoke detector").
import fs from "fs";
import path from "path";
import { describe, it, expect } from "vitest";
import { isTestDataRow, isTestEntity } from "../shared/test-data";

describe("real people's words are never test data", () => {
  it.each([
    "Smoke detector", "Smoke alarm", "Smoke Alarm (hallway)", "Smokehouse BBQ", "Smoke House BBQ",
    "Smoker grill", "Smoke grill", "smoke house", "Smoke shop", "Smoke Car Wash",
    "QA engineer salary", "QA Manager salary", "Quality (QA) bonus", "QA test kit", "QA Testing course",
    "QA test equipment", "Qa test", "Test drive deposit", "Test drive the new car", "Testing kit",
    "Test prep QA", "test laptop qa", "Room QA1 inspection", "Model QA1234 printer", "QA2024 audit fees",
    "W2_2024", "W2_2024.pdf", "W2 2024", "Audit test results", "Audit the garage", "Audited 2023 return",
    "AUDIT 2024 notes", "Quarterly taxes", "Groceries", "Mike's House", "Ford F150 2025",
    "Internet bill_qa", "my_qa_notes", "Test QA process", "Coffee",
    // The smoke seed's OLD names: ordinary words a real person uses ("Smoke
    // House" BBQ, "Smoke Coffee" roasters) — the seed is SMOKE_… now.
    "Smoke House", "Smoke Coffee", "Smoke Gas", "Smoke Car", "Smoke Weight", "Smoke Mortgage", "Smoke Self",
    "Smoke Task: file tax docs",
    // Shapes close to a past QA row, but a person's.
    "Canon PIXMA QA123", "AUDIT2024_taxes", "AUDIT202410_Bob_exp", "Router_QA", "Test Kitchen QA",
    "Printer paper QA778", "QA Testing lab fee",
  ])("%s", (name) => {
    expect(isTestDataRow(name)).toBe(false);
    expect(isTestEntity({ name })).toBe(false);
    expect(isTestEntity({ description: name })).toBe(false);
  });
});

/** Every name/title/description the smoke seed writes, read from the file itself. */
function smokeSeedNames(): string[] {
  const src = fs.readFileSync(path.join(__dirname, "smoke/fixture/seed.ts"), "utf8");
  const block = src.slice(src.indexOf("export const FIXTURE"), src.indexOf("// ─── Wipe"));
  const out = new Set<string>();
  for (const m of block.matchAll(/(?:name|title|description|selfName):\s*"([^"]+)"/g)) out.add(m[1]);
  for (const m of (block.match(/people:\s*\[([^\]]*)\]/)?.[1] || "").matchAll(/"([^"]+)"/g)) out.add(m[1]);
  return [...out];
}

describe("every fixture name the repo writes is test data", () => {
  it("the smoke seed, read from tests/smoke/fixture/seed.ts", () => {
    const names = smokeSeedNames();
    // The seed's own list: every name is SMOKE_… (shared/test-data `/^SMOKE_/`).
    expect(names.sort()).toEqual([
      "SMOKE_Car", "SMOKE_Child", "SMOKE_Coffee", "SMOKE_Event: dentist", "SMOKE_Gas", "SMOKE_Groceries",
      "SMOKE_House", "SMOKE_Internet Bill", "SMOKE_Mortgage", "SMOKE_Self", "SMOKE_Spouse",
      "SMOKE_Task: file tax docs", "SMOKE_Weight",
    ]);
    for (const n of names) expect(isTestDataRow(n), n).toBe(true);
  });

  it.each([
    // QA / audit runs (tests, scripts, and rows seen leaking into a real account)
    "AUDIT4C9B25_Bob_exp", "AUDIT24F7D7_Self_obl", "AUDIT TEST TASK — please delete", "AUDIT TEST EXPENSE — please delete",
    "QAMULTI389053_asset_bob_kayak", "QAMULTI389053_habit_self_read", "QASCALE_expense_1",
    "W2_1780532176_Hsub", "SMOKE_Spouse",
    "QA_TEST_Coffee", "QA Test Expense EDITED", "QA Test Daily Habit", "QA Test Subscription", "QA Test Task",
    "QA Test Task with high priority", "QA Test Event - Recurring", "QA Test Report", "QA Test Person",
    "QA Test Loan", "QA Test Coffee", "QA Test Car",
    "EMPTYPROBE_QA", "__qa_e2e__ shared expense", "__qa_cascade_test__ sole expense", "__aichat_audit_cfd4d673__ weekly groceries",
    "Test Expense QA", "Internet bill_QA", "Buy printer paper QA778", "Test QA Task", "Test Habit QA", "Test Laptop QA", "Test Child QA",
  ])("%s", (name) => {
    expect(isTestDataRow(name)).toBe(true);
  });
});
