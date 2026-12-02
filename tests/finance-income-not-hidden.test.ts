// Guard (owner, 2026-12-01: "Allow me to add income manually"; 2026-12-02:
// the $2,000 in the income figure was an expected paycheck that only the
// collapsed "More" block listed): the Finance tab has no collapsed block. The
// income section, its forms, the paychecks, the loan schedules and the cash
// flow section are all on the page, and Add income opens from the top.
import { describe, it, expect } from "vitest";
import fs from "node:fs";

const src = fs.readFileSync("client/src/pages/finance.tsx", "utf8");

describe("nothing on the Finance tab is behind a collapsed block", () => {
  it("there is no More toggle and no showMore gate", () => {
    expect(src.includes("finance-toggle-more")).toBe(false);
    expect(/\{showMore && /.test(src)).toBe(false);
  });

  it("income, its dialogs and the paychecks are mounted on the page", () => {
    for (const marker of [
      "{/* ── Income Section ── */}",
      'data-testid="button-add-income"',
      "{/* Add Income Dialog */}",
      "{/* Edit Income Dialog */}",
      "<AlertDialog open={incomeToDelete !== null}",
      'data-testid="finance-paychecks"',
      "onAddIncome={() => setAddIncomeOpen(true)}",
    ]) {
      expect(src.indexOf(marker), marker).toBeGreaterThan(0);
    }
  });
});
