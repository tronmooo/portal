// @vitest-environment jsdom
//
// The Finance tab's "Sync from bank" card (BankSyncCard): the button opens a
// Claude chat with the prompt, opening the page writes nothing (Rule 3), a
// failed status is an error with a retry (Rule 7), the option is one write,
// and Undo takes two taps (Rule 8).
import React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";

vi.mock("../client/src/lib/auth", () => ({ useAuth: () => ({ getAuthHeader: () => ({}), user: { id: "u1" } }) }));

import { BankSyncCard } from "../client/src/components/finance/BankSyncCard";
import { queryClient } from "../client/src/lib/queryClient";
import { BANK_SYNC_PROMPT, claudeChatUrl } from "../shared/bank-sync";

const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });
const SYNCED = {
  connected: true, lastSyncedAt: new Date(Date.now() - 5 * 60_000).toISOString(), importedFrom: "2026-09-06", importedTo: "2026-12-04",
  transactionCount: 1234, accountCount: 2, accountsNotLinked: 1, settings: { ledger: true },
  lastRun: { id: "run-1", status: "success", startedAt: "2026-12-05T10:00:00Z", completedAt: "2026-12-05T10:01:00Z", inserted: 6, updated: 0, undone: false },
};
let writes: Array<{ method: string; path: string; body: unknown }> = [];
let status: unknown = SYNCED;
let statusCode = 200;
let opened: string[] = [];

beforeEach(() => {
  queryClient.clear();
  writes = []; status = SYNCED; statusCode = 200; opened = [];
  vi.stubGlobal("fetch", vi.fn(async (input: any, init?: any) => {
    const path = String(input).replace(/^https?:\/\/[^/]+/, "").split("?")[0];
    const method = String(init?.method || "GET").toUpperCase();
    if (method !== "GET") {
      writes.push({ method, path, body: init?.body ? JSON.parse(init.body) : null });
      if (path.endsWith("/settings")) return json({ settings: { ledger: false } });
      return json({ undone: true, runId: "run-1", bankRowsRemoved: 6, ledgerRowsRemoved: 3 });
    }
    if (path === "/api/finance/bank-sync") return json(statusCode === 200 ? status : { message: "boom" }, statusCode);
    return json([]);
  }));
  vi.stubGlobal("open", vi.fn((url: string) => { opened.push(url); return null; }));
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: vi.fn(async () => {}) } });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const draw = () => render(<QueryClientProvider client={queryClient}><BankSyncCard /></QueryClientProvider>);

describe("Sync from bank", () => {
  it("shows when it last synced, and opening the page writes nothing", async () => {
    draw();
    const line = await screen.findByTestId("bank-sync-status");
    await waitFor(() => expect(line.textContent).toMatch(/Last synced 5m ago · 1,234 transactions · Sep 6, 2026 – Dec 4, 2026 · 2 accounts/));
    expect(writes).toEqual([]);
    expect(opened).toEqual([]);
  });

  it("the button opens a Claude chat carrying the prompt, and copies it as the fallback", async () => {
    draw();
    fireEvent.click(await screen.findByTestId("btn-bank-sync"));
    await waitFor(() => expect(opened).toEqual([claudeChatUrl(BANK_SYNC_PROMPT)]));
    expect((navigator.clipboard.writeText as any).mock.calls[0][0]).toBe(BANK_SYNC_PROMPT);
    expect(writes).toEqual([]);
  });

  it("a status that failed to load says so with a retry, never 'not synced yet'", async () => {
    statusCode = 500;
    draw();
    const line = await screen.findByTestId("bank-sync-status");
    await waitFor(() => expect(line.textContent).toMatch(/Couldn't load/), { timeout: 8000 });
    expect(line.textContent).not.toMatch(/Not synced yet/);
    expect(screen.getByTestId("bank-sync-retry")).toBeTruthy();
    expect(screen.queryByTestId("btn-bank-sync-undo")).toBeNull();
  }, 12000);

  it("before any sync it says so and offers no undo", async () => {
    status = { connected: false, lastSyncedAt: null, importedFrom: null, importedTo: null, transactionCount: 0, accountCount: 0, accountsNotLinked: 0, settings: { ledger: true }, lastRun: null };
    draw();
    const line = await screen.findByTestId("bank-sync-status");
    await waitFor(() => expect(line.textContent).toMatch(/Not synced yet/));
    expect(screen.queryByTestId("btn-bank-sync-undo")).toBeNull();
  });

  it("the option is one write of the switch", async () => {
    draw();
    const sw = await screen.findByTestId("switch-bank-sync-ledger");
    await waitFor(() => expect(sw.getAttribute("aria-checked")).toBe("true"));
    fireEvent.click(sw);
    await waitFor(() => expect(writes).toEqual([{ method: "PUT", path: "/api/finance/bank-sync/settings", body: { ledger: false } }]));
    await waitFor(() => expect(sw.getAttribute("aria-checked")).toBe("false"));
  });

  it("Undo last sync takes two taps", async () => {
    draw();
    const btn = await screen.findByRole("button", { name: /undo last sync/i });
    fireEvent.click(btn);
    await new Promise((r) => setTimeout(r, 100));
    expect(writes).toEqual([]);
    expect(btn.textContent).toMatch(/tap again/i);
    fireEvent.click(btn);
    await waitFor(() => expect(writes).toEqual([{ method: "POST", path: "/api/finance/bank-sync/undo", body: {} }]));
  });
});
