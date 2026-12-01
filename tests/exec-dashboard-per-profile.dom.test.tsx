// @vitest-environment jsdom
//
// Owner, 2026-12-01: "When I switch the profile filter to someone else, the
// dashboard should automatically load their saved presets, including widgets,
// layout, card order, visibility, and display preferences … Switching back to
// my profile should restore my exact dashboard configuration. New profiles
// should start with a default layout, and customizing one profile must never
// overwrite another profile's settings." The real tab and the real dialog over
// a stubbed preferences store, one row per key.
import React from "react";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Router } from "wouter";
import { activeExecPrefs, parseExecDashboards } from "../shared/exec-dashboards";
import { execCardSize } from "../shared/exec-card-prefs";

class ResizeObserverStub { observe() {} unobserve() {} disconnect() {} }
(globalThis as any).ResizeObserver = (globalThis as any).ResizeObserver || ResizeObserverStub;
vi.mock("../client/src/lib/auth", () => ({ useAuth: () => ({ getAuthHeader: () => ({}) }) }));

const widget = (id: string, title: string) => ({ id, title, icon: "star", source: "journal", limit: 3 });
let rows: Record<string, string>;
let puts: string[];
beforeEach(async () => {
  (await import("../client/src/lib/queryClient")).abandonInFlightWrites();
  puts = [];
  rows = {
    // Mine: quiet off, a custom card, Money small, Money first.
    exec_card_prefs: JSON.stringify({ quiet: false, hidden: [], order: ["money"], sizes: { money: "small" }, widgets: [widget("mine", "My Reading")] }),
    // Jane's own: quiet mode, her own card.
    "exec_card_prefs:profile:jane": JSON.stringify({ quiet: true, hidden: [], order: [], sizes: {}, widgets: [widget("janes", "Jane's Garden")] }),
  };
  vi.stubGlobal("fetch", vi.fn(async (url: any, opts?: any) => {
    const u = decodeURIComponent(String(url)); const method = String(opts?.method || "GET");
    const json = (b: any) => new Response(JSON.stringify(b), { status: 200, headers: { "Content-Type": "application/json" } });
    const m = u.match(/\/api\/preferences\/([^?]+)/);
    if (m) {
      if (method === "PUT") { rows[m[1]] = JSON.parse(opts.body).value; puts.push(m[1]); return json({ success: true }); }
      return json({ value: rows[m[1]] ?? null });
    }
    if (u.includes("/api/profiles/lite")) return json([
      { id: "me", name: "Pat", type: "self" }, { id: "jane", name: "Jane", type: "person" }, { id: "newbie", name: "Newbie", type: "person" },
    ]);
    return json([]);
  }));
  try { localStorage.clear(); } catch { /* jsdom */ }
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

async function tab(mode: string, ids: string[]) {
  const { ExecutiveBriefing } = await import("../client/src/components/dashboard/ExecutiveBriefing");
  return <ExecutiveBriefing filterMode={mode} filterIds={ids} stats={{}} enhanced={{ financeSnapshot: { upcomingBills: [] }, expiringDocuments: [] }} />;
}
async function mount(mode: string, ids: string[]) {
  const { queryClient } = await import("../client/src/lib/queryClient");
  queryClient.clear();
  const wrap = (el: React.ReactNode) => (
    <QueryClientProvider client={queryClient as unknown as QueryClient}>
      <Router hook={() => ["/dashboard", () => {}] as any}>{el}</Router>
    </QueryClientProvider>
  );
  const r = render(wrap(await tab(mode, ids)));
  return { rerender: async (m: string, i: string[]) => r.rerender(wrap(await tab(m, i))) };
}

describe("each profile has its own Executive dashboard", () => {
  it("switching to Jane loads HER cards; switching back restores mine exactly", async () => {
    const view = await mount("everyone", []);
    await screen.findByTestId("exec-card-w-mine");
    expect(screen.getByTestId("exec-card-money").className).toContain("exec-small");

    await view.rerender("selected", ["jane"]);
    await screen.findByTestId("exec-card-w-janes");
    expect(screen.queryByTestId("exec-card-w-mine")).toBeNull();
    expect(screen.getByTestId("exec-card-money").className).not.toContain("exec-small");

    await view.rerender("everyone", []);
    await screen.findByTestId("exec-card-w-mine");
    expect(screen.queryByTestId("exec-card-w-janes")).toBeNull();
    expect(screen.getByTestId("exec-card-money").className).toContain("exec-small");
    expect(puts).toEqual([]); // switching writes nothing (Rule 3)
  });

  it("selecting my own Self is my dashboard, not a second copy", async () => {
    await mount("selected", ["me"]);
    await screen.findByTestId("exec-card-w-mine");
  });

  it("a profile with no saved layout starts from the default — never from mine", async () => {
    await mount("selected", ["newbie"]);
    await screen.findByTestId("exec-card-attention");
    expect(screen.queryByTestId("exec-card-w-mine")).toBeNull();
    expect(screen.queryByTestId("exec-card-w-janes")).toBeNull();
  });
});

describe("Customize changes only the profile it was opened for", () => {
  it("Jane's Customize writes Jane's row and leaves mine untouched", async () => {
    const before = rows.exec_card_prefs;
    const { ExecCustomizeDialog } = await import("../client/src/components/dashboard/ExecCustomize");
    const { queryClient } = await import("../client/src/lib/queryClient");
    queryClient.clear();
    render(
      <QueryClientProvider client={queryClient}>
        <Router hook={() => ["/dashboard", () => {}] as any}>
          <ExecCustomizeDialog open onClose={() => {}} mode="selected" ids={["jane"]} />
        </Router>
      </QueryClientProvider>,
    );
    const dlg = await screen.findByTestId("exec-customize");
    await waitFor(() => expect(dlg.textContent).toContain("Changes apply to Jane's dashboard only"));
    // Make a change: Money large on Jane's dashboard.
    fireEvent.click(await screen.findByTestId("exec-customize-more-money"));
    const size = await screen.findByTestId("exec-customize-size-money");
    fireEvent.change(size, { target: { value: "large" } });
    fireEvent.click(screen.getByTestId("exec-customize-save"));
    await waitFor(() => expect(puts).toEqual(["exec_card_prefs:profile:jane"]));
    expect(execCardSize(activeExecPrefs(parseExecDashboards(rows["exec_card_prefs:profile:jane"])), "money")).toBe("large");
    expect(rows.exec_card_prefs).toBe(before);
  });
});

describe("the Wellness tab too: each person's own layout", () => {
  it("Jane's Wellness Customize reads and writes only Jane's row", async () => {
    const { parseWellnessBoards, hiddenWellnessCards, serializeWellnessBoards, defaultWellnessBoards } = await import("../shared/wellness-dashboards");
    const { TODAY, TZ, fixtureMetrics, fixtureTrackers } = await import("./helpers/wellness-fixture");
    // Mine hides Labs; Jane has no row yet (a new profile: the default).
    const mine = parseWellnessBoards(serializeWellnessBoards(defaultWellnessBoards()));
    rows.wellness_card_prefs = serializeWellnessBoards(mine);
    const before = rows.wellness_card_prefs;
    const trackers = fixtureTrackers();
    const { WellnessCustomizeDialog } = await import("../client/src/components/wellness/WellnessCustomize");
    const { queryClient } = await import("../client/src/lib/queryClient");
    queryClient.clear();
    render(
      <QueryClientProvider client={queryClient}>
        <Router hook={() => ["/wellness", () => {}] as any}>
          <WellnessCustomizeDialog open onClose={() => {}} todayISO={TODAY} range="30d"
            data={{ metrics: fixtureMetrics(trackers), trackers, journal: [], expenses: [], timezone: TZ }}
            lists={{ journal: { loading: false, error: false }, expenses: { loading: false, error: false } }}
            prefsKey="wellness_card_prefs:profile:jane" ownerLabel="Jane's dashboard" />
        </Router>
      </QueryClientProvider>,
    );
    await screen.findByTestId("wellness-customize-visible");
    expect(screen.getByTestId("wellness-customize").textContent).toContain("Changes apply to Jane's dashboard only");
    fireEvent.click(screen.getByTestId("wellness-customize-show-labs"));
    fireEvent.click(screen.getByTestId("wellness-customize-save"));
    await waitFor(() => expect(puts).toEqual(["wellness_card_prefs:profile:jane"]));
    expect(hiddenWellnessCards(parseWellnessBoards(rows["wellness_card_prefs:profile:jane"]))).toContain("labs");
    expect(rows.wellness_card_prefs).toBe(before);
  });
});
