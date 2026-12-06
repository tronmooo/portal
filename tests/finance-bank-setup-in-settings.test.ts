// Bank setup is an option in Settings, never on the Finance tab (owner,
// 2026-12-06: "This should be an option in the settings. It should not show
// up in the finance tab").
import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";

const finance = readFileSync("client/src/pages/finance.tsx", "utf8");
const settings = readFileSync("client/src/pages/settings.tsx", "utf8");

describe("where bank setup lives", () => {
  it("the Finance page draws no bank setup card or menu", () => {
    expect(finance).not.toMatch(/<BankSyncCard\b/);
    expect(finance).not.toMatch(/<FinanceConnectionCard\b/);
    expect(finance).not.toMatch(/BankSetupMenu/);
  });
  it("Settings carries both: connect a bank, and sync from bank", () => {
    expect(settings).toMatch(/<FinanceConnectionCard \/>/);
    expect(settings).toMatch(/<BankSyncCard \/>/);
  });
});
