// @vitest-environment jsdom
// Bank setup is three dots in the corner of the Finance page, not cards on it
// (owner, 2026-12-06: "It's too big … three little dots in the corner and you
// press that menu you can set it up"). Nothing is mounted or asked until opened.
import { describe, it, expect, beforeEach, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { readFileSync } from "fs";

const mounted = vi.hoisted(() => ({ connect: 0, sync: 0 }));
vi.mock("@/components/finance/FinanceConnectionCard", () => ({
  FinanceConnectionCard: () => { mounted.connect++; return <div data-testid="stub-connect-card" />; },
}));
vi.mock("@/components/finance/BankSyncCard", () => ({
  BankSyncCard: () => { mounted.sync++; return <div data-testid="stub-sync-card" />; },
}));

import { BankSetupMenu } from "../client/src/components/finance/BankSetupMenu";

beforeEach(() => { mounted.connect = 0; mounted.sync = 0; });

describe("the Finance page's bank menu", () => {
  it("is one small button; the bank cards are not mounted until it is pressed", () => {
    render(<BankSetupMenu />);
    expect(screen.getByTestId("btn-finance-bank-menu")).toBeTruthy();
    expect(screen.queryByTestId("stub-connect-card")).toBeNull();
    expect(screen.queryByTestId("stub-sync-card")).toBeNull();
    expect(mounted).toEqual({ connect: 0, sync: 0 });
  });

  it("pressing it opens the setup: connect a bank, and sync from bank", () => {
    render(<BankSetupMenu />);
    fireEvent.click(screen.getByTestId("btn-finance-bank-menu"));
    expect(screen.getByTestId("finance-bank-setup")).toBeTruthy();
    expect(screen.getByTestId("stub-connect-card")).toBeTruthy();
    expect(screen.getByTestId("stub-sync-card")).toBeTruthy();
    expect(screen.getByTestId("finance-connect-bank-note").textContent).toMatch(/each time you open Portol/);
  });

  it("the Finance page draws the menu and no bank card of its own", () => {
    const src = readFileSync("client/src/pages/finance.tsx", "utf8");
    expect(src).toContain("<BankSetupMenu />");
    expect(src).not.toMatch(/<BankSyncCard\b/);
    expect(src).not.toMatch(/<FinanceConnectionCard\b/);
  });
});
