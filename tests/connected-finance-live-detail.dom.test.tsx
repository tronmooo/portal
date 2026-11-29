// @vitest-environment jsdom
//
// Connected bank data (Finance → connected accounts): the account dialog and the
// transaction panel show the LIVE row, not the snapshot from the tap. Both used
// to keep the row as it was when opened, so a change that WAS saved read back as
// not taken: "Include in net worth" switched off stayed on, "Mark as transfer"
// switched on stayed off, and the next tap sent the same value again — the
// setting could not be turned back from the open dialog (integrity run
// ui-gaps-b, 2026-11-28; CLAUDE.md Rule 6/7: a detail renders the live row).
import React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";

vi.mock("../client/src/lib/auth", () => ({ useAuth: () => ({ getAuthHeader: () => ({}), user: { id: "u1" } }) }));

import { ConnectedFinance } from "../client/src/components/finance/ConnectedFinance";
import { queryClient } from "../client/src/lib/queryClient";

class ResizeObserverStub { observe() {} unobserve() {} disconnect() {} }
(globalThis as any).ResizeObserver = (globalThis as any).ResizeObserver || ResizeObserverStub;

const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });
let account: any;
let txn: any;
let patches: Array<{ path: string; body: any }> = [];

beforeEach(() => {
  queryClient.clear();
  patches = [];
  account = { id: "acc-1", financialConnectionId: "c-1", institutionName: "Test Bank", accountName: "Checking", accountDisplayName: null,
    accountCategory: "cash", accountSubcategory: "checking", accountType: "checking", lastFour: "4321", currency: "usd",
    currentBalance: 250000, availableBalance: 240000, balanceAsOf: "2026-11-28T10:00:00Z", status: "active",
    isHidden: false, includeInNetWorth: true, matchedProfileId: null };
  txn = { id: "txn-1", financialAccountId: "acc-1", accountName: "Checking", institutionName: "Test Bank", transactionDate: "2026-11-10",
    postedAt: null, description: "COFFEE", merchantName: "Coffee Shop", amount: -1250, currency: "usd", transactionType: "debit",
    status: "posted", category: "food", subcategory: null, isIncome: false, isExpense: true, isTransfer: false, isRefund: false,
    isDuplicate: false, excludedFromTotals: false, source: "stripe_financial_connections", override: null };
  vi.stubGlobal("fetch", vi.fn(async (input: any, init?: any) => {
    const path = String(input).replace(/^https?:\/\/[^/]+/, "").split("?")[0];
    const method = String(init?.method || "GET").toUpperCase();
    if (method === "PATCH") {
      const body = JSON.parse(String(init?.body || "{}"));
      patches.push({ path, body });
      if (path === "/api/finance/accounts/acc-1") { account = { ...account, ...body }; return json({ account }); }
      if (path === "/api/finance/transactions/txn-1") { txn = { ...txn, ...body }; return json({ ok: true, override: body }); }
    }
    if (path === "/api/finance/connections") return json({ configured: true, connections: [{ id: "c-1", connectionStatus: "active", institutionName: "Test Bank" }], accounts: [account], lastSync: null, status: "connected" });
    if (path === "/api/finance/summary") return json({ netWorth: { netWorth: { usd: 250000 } }, comparison: {} });
    if (path === "/api/finance/transactions") return json({ transactions: [txn], total: 1 });
    if (path === "/api/profiles") return json([]);
    return json({});
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const mount = () => render(<QueryClientProvider client={queryClient}><ConnectedFinance /></QueryClientProvider>);

describe("connected finance: an open detail shows what is stored", () => {
  it("the account dialog's net-worth switch follows the saved change, and the next tap turns it back", async () => {
    mount();
    fireEvent.click(await screen.findByTestId("account-row-acc-1"));
    const sw = await screen.findByTestId("switch-detail-networth");
    expect(sw.getAttribute("data-state")).toBe("checked");
    fireEvent.click(sw);
    await waitFor(() => expect(screen.getByTestId("switch-detail-networth").getAttribute("data-state")).toBe("unchecked"));
    fireEvent.click(screen.getByTestId("switch-detail-networth"));
    await waitFor(() => expect(patches.map((p) => p.body)).toEqual([{ includeInNetWorth: false }, { includeInNetWorth: true }]));
  });

  it("the transaction panel's transfer switch follows the saved change", async () => {
    mount();
    const tab = await screen.findByTestId("tab-connected-transactions");
    fireEvent.mouseDown(tab, { button: 0 });
    fireEvent.click(tab);
    fireEvent.click(await screen.findByTestId("txn-row-txn-1"));
    const sw = await screen.findByTestId("toggle-transfer");
    expect(sw.getAttribute("data-state")).toBe("unchecked");
    fireEvent.click(sw);
    await waitFor(() => expect(screen.getByTestId("toggle-transfer").getAttribute("data-state")).toBe("checked"));
    fireEvent.click(screen.getByTestId("toggle-transfer"));
    await waitFor(() => expect(patches.map((p) => p.body)).toEqual([{ isTransfer: true }, { isTransfer: false }]));
  });
});
