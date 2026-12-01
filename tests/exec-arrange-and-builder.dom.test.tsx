// @vitest-environment jsdom
//
// Owner, 2026-12-01: "the customization is not working … you should be able
// to say large medium small and you should be able to move it around."
//   - Arrange mode on the Executive tab: move / size / hide each card where it
//     stands, over a draft; Save writes ONE preference row, Cancel writes none.
//   - The AI Builder: "make Money large and move Tasks to the top" changes the
//     layout; a request for several cards proposes several, each with a size.
import React from "react";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor, act, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Router } from "wouter";
import { activeExecPrefs, parseExecDashboards } from "../shared/exec-dashboards";
import { execCardSize, isExecCardVisible, orderedExecCards } from "../shared/exec-card-prefs";

vi.mock("../client/src/lib/auth", () => ({ useAuth: () => ({ getAuthHeader: () => ({}) }) }));

let stored: string | null;
let puts: number;
let suggest: any;
beforeEach(async () => {
  (await import("../client/src/lib/queryClient")).abandonInFlightWrites();
  stored = JSON.stringify({ quiet: false, hidden: [], order: [], sizes: {}, widgets: [] });
  puts = 0;
  suggest = { by: "ai", cards: [], builtins: [] };
  vi.stubGlobal("fetch", vi.fn(async (url: any, opts?: any) => {
    const u = String(url); const method = String(opts?.method || "GET");
    const json = (b: any) => new Response(JSON.stringify(b), { status: 200, headers: { "Content-Type": "application/json" } });
    if (u.includes("/api/preferences/exec_card_prefs")) {
      if (method === "PUT") { stored = JSON.parse(opts.body).value; puts++; return json({ success: true }); }
      return json({ value: stored });
    }
    if (u.includes("/api/exec-widgets/suggest")) return json(suggest);
    return json([]);
  }));
  try { localStorage.clear(); } catch { /* jsdom */ }
});
afterEach(async () => {
  (await import("../client/src/lib/exec-arrange")).stopExecArrange();
  cleanup(); vi.unstubAllGlobals();
});
const saved = () => activeExecPrefs(parseExecDashboards(stored));

async function mountTab() {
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
  await screen.findByTestId("exec-card-attention");
}

describe("Arrange mode on the tab", () => {
  it("opening writes nothing; move, size and hide change the draft; Save writes it once", async () => {
    await mountTab();
    const { startExecArrange } = await import("../client/src/lib/exec-arrange");
    act(() => startExecArrange());
    await screen.findByTestId("exec-arrange-bar");
    expect(puts).toBe(0);
    // Every card on screen has the controls.
    expect(screen.getByTestId("exec-arrange-attention")).toBeTruthy();
    // The first card cannot move earlier.
    expect((screen.getByTestId("exec-arrange-up-attention") as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(screen.getByTestId("exec-arrange-down-attention"));
    fireEvent.click(screen.getByTestId("exec-arrange-size-attention-small"));
    expect(screen.getByTestId("exec-card-attention").className).toContain("exec-small");
    expect(screen.getByTestId("exec-arrange-size-attention-small").getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(screen.getByTestId("exec-arrange-hide-attention"));
    await waitFor(() => expect(screen.queryByTestId("exec-card-attention")).toBeNull());
    expect(puts).toBe(0);

    const before = (fetch as any).mock.calls.length;
    fireEvent.click(screen.getByTestId("exec-arrange-save"));
    await waitFor(() => expect(screen.queryByTestId("exec-arrange-bar")).toBeNull());
    expect((fetch as any).mock.calls.slice(before).filter((c: any[]) => c[1]?.method === "PUT")).toHaveLength(1);
    expect(puts).toBe(1);
    const p = saved();
    expect(execCardSize(p, "attention")).toBe("small");
    expect(isExecCardVisible(p, "attention")).toBe(false);
    // "Later" steps past the cards that are not on screen (folded empty ones)
    // to the next card that is: Money, here.
    const order = orderedExecCards(p);
    expect(order.indexOf("attention")).toBe(order.indexOf("money") + 1);
  });

  it("Cancel drops the draft and writes nothing", async () => {
    await mountTab();
    const { startExecArrange } = await import("../client/src/lib/exec-arrange");
    act(() => startExecArrange());
    await screen.findByTestId("exec-arrange-bar");
    fireEvent.click(screen.getByTestId("exec-arrange-size-money-small"));
    expect(screen.getByTestId("exec-card-money").className).toContain("exec-small");
    fireEvent.click(screen.getByTestId("exec-arrange-cancel"));
    await waitFor(() => expect(screen.queryByTestId("exec-arrange-bar")).toBeNull());
    expect(puts).toBe(0);
    expect(screen.getByTestId("exec-card-money").className).not.toContain("exec-small");
  });
});

async function openDialogAi() {
  const { ExecCustomizeDialog } = await import("../client/src/components/dashboard/ExecCustomize");
  const { queryClient } = await import("../client/src/lib/queryClient");
  queryClient.clear();
  render(
    <QueryClientProvider client={queryClient}>
      <Router hook={() => ["/dashboard", () => {}] as any}>
        <ExecCustomizeDialog open onClose={() => {}} />
      </Router>
    </QueryClientProvider>,
  );
  await screen.findByTestId("exec-customize-list");
  // The box for describing a card in your own words is the first panel: always open, no tab.
  await screen.findByTestId("exec-customize-panel-ai");
}

describe("the AI Builder takes layout in words and builds several cards", () => {
  it("'make Money large and move Tasks to the top' changes the draft, asks no model, and Save keeps it", async () => {
    await openDialogAi();
    fireEvent.change(screen.getByTestId("exec-customize-ai-input"), { target: { value: "Make Money large and move Tasks to the top" } });
    fireEvent.click(screen.getByTestId("exec-customize-ai-build"));
    const done = await screen.findByTestId("exec-customize-ai-done");
    expect(done.textContent).toContain("Money is now large");
    expect(done.textContent).toContain("Tasks moved to the top");
    const calls = (fetch as any).mock.calls.map((c: any[]) => String(c[0]));
    expect(calls.some((u: string) => u.includes("/exec-widgets/suggest"))).toBe(false);
    expect(puts).toBe(0);
    fireEvent.click(screen.getByTestId("exec-customize-save"));
    await waitFor(() => expect(puts).toBe(1));
    expect(execCardSize(saved(), "money")).toBe("large");
    expect(orderedExecCards(saved())[0]).toBe("tasks");
  });

  it("several cards come back; each has a size; Add all adds them at those sizes", async () => {
    suggest = {
      by: "ai", builtins: [],
      cards: [
        { widget: { id: "widget", title: "Due This Week", icon: "check", source: "agenda", days: 7, limit: 6 }, size: "large" },
        { widget: { id: "widget-2", title: "Groceries", icon: "wallet", source: "expenses", match: "groceries", limit: 3 }, size: "small" },
      ],
    };
    await openDialogAi();
    fireEvent.change(screen.getByTestId("exec-customize-ai-input"), { target: { value: "everything due this week, and a small card of grocery spending" } });
    fireEvent.click(screen.getByTestId("exec-customize-ai-build"));
    await screen.findByTestId("exec-customize-ai-proposal-1");
    expect(screen.getByTestId("exec-customize-ai-size-0-large").getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByTestId("exec-customize-ai-size-1-small").getAttribute("aria-pressed")).toBe("true");
    // The person can change a size before adding.
    fireEvent.click(screen.getByTestId("exec-customize-ai-size-1-medium"));
    fireEvent.click(screen.getByTestId("exec-customize-ai-add-all"));
    fireEvent.click(await screen.findByTestId("exec-customize-save"));
    await waitFor(() => expect(puts).toBe(1));
    const p = saved();
    expect(p.widgets.map((w) => w.title)).toEqual(["Due This Week", "Groceries"]);
    expect(execCardSize(p, `w:${p.widgets[0].id}`)).toBe("large");
    expect(execCardSize(p, `w:${p.widgets[1].id}`)).toBe("medium");
  });

  it("a request the Money card answers shows the Money card", async () => {
    stored = JSON.stringify({ quiet: false, hidden: ["money"], order: [], sizes: {}, widgets: [] });
    suggest = { by: "ai", cards: [], builtins: ["money"] };
    await openDialogAi();
    fireEvent.change(screen.getByTestId("exec-customize-ai-input"), { target: { value: "my net worth over time" } });
    fireEvent.click(screen.getByTestId("exec-customize-ai-build"));
    expect((await screen.findByTestId("exec-customize-ai-done")).textContent).toContain("Money already shows this");
    fireEvent.click(screen.getByTestId("exec-customize-save"));
    await waitFor(() => expect(puts).toBe(1));
    expect(isExecCardVisible(saved(), "money")).toBe(true);
  });
});
