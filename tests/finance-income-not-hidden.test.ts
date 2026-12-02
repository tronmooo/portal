// Guard (owner, 2026-12-01: "Allow me to add income manually"): the Income
// sources section, the Add / Edit Income forms and the delete confirmation
// are mounted on the Finance tab itself, never inside the collapsed "More"
// block. They sat inside it: Add Income could not be found, and the Income
// popup's edit and delete buttons opened nothing while More was closed (the
// live phone check tapped Add Income on production and no form appeared).
import { describe, it, expect } from "vitest";
import fs from "node:fs";

const src = fs.readFileSync("client/src/pages/finance.tsx", "utf8");
const more = src.indexOf("{showMore && (<>");

describe("income on the Finance tab is never behind More", () => {
  it("the section and every income dialog come before the More block", () => {
    expect(more).toBeGreaterThan(0);
    for (const marker of [
      "{/* ── Income Section ── */}",
      'data-testid="button-add-income"',
      "onAddIncome={() => setAddIncomeOpen(true)}",
      "{/* Add Income Dialog */}",
      "{/* Edit Income Dialog */}",
      "<AlertDialog open={incomeToDelete !== null}",
    ]) {
      const at = src.indexOf(marker);
      expect(at, marker).toBeGreaterThan(0);
      expect(at < more, `${marker} is inside the More block`).toBe(true);
    }
  });
});
