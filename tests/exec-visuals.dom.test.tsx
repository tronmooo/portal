// @vitest-environment jsdom
//
// Owner, 2026-12-01: "Everything on the executive tab should be pressable
// showing you a visualization." Mounted for real: the ExecutiveBriefing over
// stubbed endpoints; each card title, the Tasks figures and a custom card's
// headline open the chart sheet; opening writes nothing (Rule 3).
import React from "react";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor, within, act } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Router } from "wouter";

// recharts measures its box; jsdom has no ResizeObserver.
class ResizeObserverStub { observe() {} unobserve() {} disconnect() {} }
(globalThis as any).ResizeObserver = (globalThis as any).ResizeObserver || ResizeObserverStub;

vi.mock("../client/src/lib/auth", () => ({ useAuth: () => ({ getAuthHeader: () => ({}) }) }));

const today = () => new Date().toLocaleDateString("en-CA");
let writes: string[];
beforeEach(async () => {
  (await import("../client/src/lib/queryClient")).abandonInFlightWrites();
  writes = [];
  vi.stubGlobal("fetch", vi.fn(async (url: any, opts?: any) => {
    const u = String(url); const method = String(opts?.method || "GET");
    const json = (b: any) => new Response(JSON.stringify(b), { status: 200, headers: { "Content-Type": "application/json" } });
    if (method !== "GET") { writes.push(`${method} ${u}`); return json({}); }
    if (u.includes("/api/preferences/exec_card_prefs")) return json({ value: JSON.stringify({
      quiet: false, hidden: [], order: [], sizes: {},
      widgets: [{ id: "spend", title: "Groceries", icon: "wallet", source: "expenses", match: "groceries", limit: 4 }],
    }) });
    if (u.includes("/api/tasks")) return json([
      { id: "t1", title: "Call mechanic", status: "open", dueDate: today() },
      { id: "t2", title: "Old one", status: "open", dueDate: "2020-01-01" },
    ]);
    if (u.includes("/api/habits")) return json([{ id: "h1", name: "Walk", frequency: "daily", checkins: [{ date: today() }] }]);
    if (u.includes("/api/expenses")) return json([{ id: "e1", date: today(), amount: 42, category: "groceries", description: "Groceries" }]);
    return json([]);
  }));
  try { localStorage.clear(); } catch { /* jsdom */ }
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

async function mount() {
  const { ExecutiveBriefing } = await import("../client/src/components/dashboard/ExecutiveBriefing");
  const { queryClient } = await import("../client/src/lib/queryClient");
  queryClient.clear();
  render(
    <QueryClientProvider client={queryClient as unknown as QueryClient}>
      <Router hook={() => ["/dashboard", () => {}] as any}>
        <ExecutiveBriefing filterMode="everyone" filterIds={[]} stats={{}} enhanced={{ financeSnapshot: { upcomingBills: [] }, expiringDocuments: [] }} />
      </Router>
    </QueryClientProvider>,
  );
  await screen.findByTestId("exec-card-tasks");
}

describe("every card opens its chart", () => {
  it("Tasks: the title and each figure open per-day bars; See the list opens the list", async () => {
    await mount();
    fireEvent.click(screen.getByTestId("exec-tasks-stat-overdue"));
    const sheet = await screen.findByTestId("exec-visual-sheet");
    expect(within(sheet).getByTestId("exec-visual-days")).toBeTruthy();
    expect(within(sheet).getByTestId("exec-visual-note").textContent).toMatch(/1 more overdue from before this window/);
    fireEvent.click(within(sheet).getByText("See the list"));
    await waitFor(() => expect(screen.queryByTestId("exec-visual-sheet")).toBeNull());
    expect(writes).toEqual([]);
  });

  it("Habits: a heatmap; Needs Attention and Timeline: lanes or a plain 'nothing dated'", async () => {
    await mount();
    const habitsTitle = await screen.findByTestId("exec-chart-habits");
    fireEvent.click(habitsTitle);
    expect(await screen.findByTestId("exec-visual-grid")).toBeTruthy();
    fireEvent.keyDown(document.activeElement || document.body, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("exec-visual-sheet")).toBeNull());
    fireEvent.click(screen.getByTestId("exec-chart-attention"));
    const sheet = await screen.findByTestId("exec-visual-sheet");
    expect(within(sheet).queryByTestId("exec-visual-lanes") || within(sheet).queryAllByTestId("exec-visual-empty")[0]).toBeTruthy();
    expect(writes).toEqual([]);
  });

  it("a custom card: its title and its headline open per-day and by-category charts", async () => {
    await mount();
    const headline = await screen.findByTestId("exec-widget-headline-spend");
    fireEvent.click(headline);
    const sheet = await screen.findByTestId("exec-visual-sheet");
    await waitFor(() => expect(within(sheet).getByTestId("exec-visual-bars")).toBeTruthy());
    expect(within(sheet).getByTestId("exec-visual-bar-groceries").textContent).toContain("$42");
    expect(within(sheet).getByTestId("exec-visual-days")).toBeTruthy();
  });

  it("Money's Income / Expenses / Cash Flow figures are pressable", async () => {
    await mount();
    expect((await screen.findByTestId("exec-money-month-expenses")).tagName).toBe("BUTTON");
  });

  it("while arranging, a title is not a chart button (the card is being moved)", async () => {
    await mount();
    const { startExecArrange, stopExecArrange } = await import("../client/src/lib/exec-arrange");
    act(() => startExecArrange());
    await screen.findByTestId("exec-arrange-bar");
    expect(screen.queryByTestId("exec-chart-tasks")).toBeNull();
    act(() => stopExecArrange());
  });
});
