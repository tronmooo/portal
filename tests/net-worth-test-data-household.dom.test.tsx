// @vitest-environment jsdom
//
// The Everyone dashboard's "Household net worth" hero and each person's card
// sit under the Executive Money card, whose net worth is the server snapshot
// (test-patterned holdings left out unless "show test data" is on, NW5). They
// run computeNetWorth over the whole profile list, so they must take the SAME
// choice (third review of PR 138) — or the page shows two net worths.
import React from "react";
import { describe, it, expect, beforeEach, vi } from "vitest";
import { render, screen, cleanup, waitFor, fireEvent } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Router } from "wouter";

const { apiRequest, pref } = vi.hoisted(() => ({ apiRequest: vi.fn(), pref: { show: false } }));
vi.mock("../client/src/lib/auth", () => ({ useAuth: () => ({ getAuthHeader: () => ({}), user: { id: "u1" } }) }));
vi.mock("@/lib/queryClient", async () => {
  const { QueryClient } = await import("@tanstack/react-query");
  return { queryClient: new QueryClient(), apiRequest, BROWSER_TIMEZONE: "America/Los_Angeles", getQueryFn: () => async () => null };
});
// The Net Worth drill-down prints what FinanceWidget hands it: its headline
// and each row's figure.
vi.mock("@/components/DrillDownDialog", () => ({
  DrillDownDialog: ({ open, title, total, items }: any) => open && title === "Net Worth Breakdown" ? (
    <div data-testid="nw-drill" data-total={total}>
      {(items || []).map((it: any, i: number) => <span key={i} data-testid="nw-drill-row" data-category={it.category}>{it.label}|{it.value}</span>)}
    </div>
  ) : null,
}));
vi.mock("@/lib/showTestData", () => ({
  useShowTestData: () => pref.show, getShowTestData: () => pref.show,
  setShowTestData: () => {}, toggleShowTestData: () => {},
}));

import { HouseholdHero, ProfileSummaryGrid, FinanceWidget } from "../client/src/pages/dashboard";
import { balanceSheetLines } from "../server/net-worth-history";

const PROFILES = [
  { id: "self-1", type: "self", name: "Me", fields: {}, createdAt: "2025-01-02T18:00:00Z" },
  { id: "car-1", type: "vehicle", name: "Car", fields: { currentValue: 20_000 }, createdAt: "2025-02-01T18:00:00Z" },
  { id: "sh-1", type: "property", name: "SMOKE_House", fields: { currentValue: 300_000 }, createdAt: "2025-02-01T18:00:00Z" },
  { id: "sm-1", type: "liability", type_key: "mortgage", name: "SMOKE_Mortgage", fields: { currentBalance: 125_000 }, createdAt: "2025-02-01T18:00:00Z" },
];

/** What the Money card shows: the server snapshot's net worth for the same choice. */
function moneyCardNetWorth(includeTestData: boolean) {
  const s = balanceSheetLines(PROFILES, [], [], undefined, { includeTestData });
  return s.assets.reduce((a, l) => a + l.value, 0) - s.liabilities.reduce((a, l) => a + l.value, 0);
}

const ok = (b: any) => new Response(JSON.stringify(b), { status: 200, headers: { "content-type": "application/json" } });
const digits = (s: string | null | undefined) => Number(String(s ?? "").replace(/[^0-9.-]/g, ""));

function mount() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <Router hook={(() => ["/", () => {}]) as any}>
        <HouseholdHero allProfiles={PROFILES} />
        <ProfileSummaryGrid allProfiles={PROFILES} />
      </Router>
    </QueryClientProvider>,
  );
}

async function read() {
  const hero = await screen.findByTestId("household-hero");
  const card = await screen.findByTestId("household-profile-self-1");
  await waitFor(() => expect(apiRequest).toHaveBeenCalled());
  return {
    hero: digits(hero.querySelector("p.text-3xl")?.textContent),
    me: digits(card.querySelector("p.tabular-nums")?.textContent),
  };
}

beforeEach(() => {
  cleanup();
  apiRequest.mockReset();
  apiRequest.mockImplementation(async () => ok([]));
});

describe("Everyone dashboard: one net worth for one test-data choice", () => {
  it("hidden (the default): the household hero and Me's card leave SMOKE_ holdings out, like the Money card", async () => {
    pref.show = false;
    mount();
    const v = await read();
    expect(moneyCardNetWorth(false)).toBe(20_000);
    expect(v).toEqual({ hero: 20_000, me: 20_000 });
  });

  it("shown: all of them count the SMOKE_ holdings", async () => {
    pref.show = true;
    mount();
    const v = await read();
    expect(moneyCardNetWorth(true)).toBe(195_000);
    expect(v).toEqual({ hero: 195_000, me: 195_000 });
  });
});

/** The finance snapshot the server sends for the choice (getDashboardEnhanced's totals). */
function snapshot(includeTestData: boolean) {
  const s = balanceSheetLines(PROFILES, [], [], undefined, { includeTestData });
  return {
    totalAssetValue: s.assets.reduce((a, l) => a + l.value, 0),
    totalLiabilities: s.liabilities.reduce((a, l) => a + l.value, 0),
    totalMonthlySpend: 0, monthlyIncome: 0, upcomingBills: [], recentExpenses: [], monthlyExpenseRecords: [],
  };
}

async function readDrill(includeTestData: boolean) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <Router hook={(() => ["/", () => {}]) as any}>
        <FinanceWidget data={snapshot(includeTestData)} stats={{ monthlySpend: 0 } as any} allProfiles={PROFILES} />
      </Router>
    </QueryClientProvider>,
  );
  fireEvent.click(await screen.findByTestId("fw-drill-networth"));
  const drill = await screen.findByTestId("nw-drill");
  const rows = screen.getAllByTestId("nw-drill-row").map((r) => String(r.textContent));
  // A liability row reads "-$125,000": its digits carry the sign.
  const sum = rows.reduce((a, r) => a + digits(r.split("|")[1]), 0);
  return { headline: digits(drill.getAttribute("data-total")), rowsSum: sum, names: rows.map((r) => r.split("|")[0]).sort() };
}

describe("FinanceWidget Net Worth breakdown: the rows add up to the headline", () => {
  it("hidden (the default): no SMOKE_ row, and the rows sum to the server's headline", async () => {
    pref.show = false;
    expect(await readDrill(false)).toEqual({ headline: 20_000, rowsSum: 20_000, names: ["Car"] });
  });

  it("shown: the SMOKE_ rows are listed and still sum to the headline", async () => {
    pref.show = true;
    expect(await readDrill(true)).toEqual({ headline: 195_000, rowsSum: 195_000, names: ["Car", "SMOKE_House", "SMOKE_Mortgage"] });
  });
});
