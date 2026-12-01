// @vitest-environment jsdom
//
// The Finance tab's Net Worth headline and its sparkline are one balance
// sheet for one "show test data" choice (CLAUDE.md NW5). Review of PR 138:
// the snapshot sent includeTestData=1 while the history did not, so with the
// preference on the headline counted SMOKE_House and the sparkline did not.
// The real Finance page; the network answers with the REAL server functions.
import React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { Router } from "wouter";

vi.mock("../client/src/lib/auth", () => ({ useAuth: () => ({ getAuthHeader: () => ({}), user: { id: "u1" } }) }));
// The card prints what the page hands it: the headline and the sparkline's last point.
vi.mock("@/components/finance/MoneyOverview", () => ({
  MoneyOverview: ({ netWorth, nwSeries }: any) => (
    <div data-testid="money-overview-probe" data-networth={String(netWorth)} data-series-last={String(nwSeries?.[nwSeries.length - 1])} data-series-len={String(nwSeries?.length ?? 0)} />
  ),
}));

import FinancePage from "../client/src/pages/finance";
import { queryClient } from "../client/src/lib/queryClient";
import { setFilterEveryone } from "../client/src/lib/profileFilter";
import { setShowTestData } from "../client/src/lib/showTestData";
import { balanceSheetLines, netWorthItemsFrom } from "../server/net-worth-history";
import { buildNetWorthHistory, rangeChanges } from "../shared/net-worth-history";
import { getUserToday } from "../shared/timezone";

const TZ = "America/Los_Angeles";
const base = { tags: [], notes: "", documents: [], linkedProfiles: [], parentProfileId: null, updatedAt: "2025-02-01T18:00:00Z" };
const PROFILES = [
  { ...base, id: "self-1", type: "self", name: "Me", fields: {}, createdAt: "2025-01-02T18:00:00Z" },
  { ...base, id: "car-1", type: "vehicle", name: "Car", fields: { currentValue: 20_000 }, createdAt: "2025-02-01T18:00:00Z" },
  { ...base, id: "sh-1", type: "property", name: "SMOKE_House", fields: { currentValue: 300_000 }, createdAt: "2025-02-01T18:00:00Z" },
  { ...base, id: "sm-1", type: "liability", type_key: "mortgage", name: "SMOKE_Mortgage", fields: { currentBalance: 125_000 }, createdAt: "2025-02-01T18:00:00Z" },
];
const SRC = { profiles: PROFILES, assetLinks: [], liabilityLinks: [], valuationHistories: {}, payments: [], ownershipHistory: [], timezone: TZ };
const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { "Content-Type": "application/json" } });

let asked: string[] = [];
beforeEach(() => {
  (globalThis as any).ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
  queryClient.clear();
  setFilterEveryone();
  asked = [];
  vi.stubGlobal("fetch", vi.fn(async (input: any) => {
    const url = String(input).replace(/^https?:\/\/[^/]+/, "");
    const p = url.split("?")[0];
    const includeTestData = /[?&]includeTestData=1\b/.test(url);
    const today = getUserToday(TZ);
    if (p === "/api/dashboard-enhanced" || p === "/api/net-worth/history") asked.push(url);
    if (p === "/api/dashboard-enhanced") {
      const sheet = balanceSheetLines(PROFILES, [], [], undefined, { includeTestData });
      const row = (l: any) => ({ id: l.id, name: l.name, type: l.type, grossValue: l.grossValue, share: l.share, value: l.value });
      const assetBreakdown = sheet.assets.filter((l) => l.share > 0).map(row);
      const liabilityBreakdown = sheet.liabilities.filter((l) => l.share > 0).map(row);
      return json({ financeSnapshot: {
        assetBreakdown, liabilityBreakdown,
        totalAssetValue: assetBreakdown.reduce((s, r) => s + r.value, 0),
        totalLiabilities: liabilityBreakdown.reduce((s, r) => s + r.value, 0),
        netWorthChange: rangeChanges(netWorthItemsFrom(SRC, undefined, { includeTestData }), today).month,
        totalMonthlySpend: 0, monthlyIncome: 0, upcomingBills: [],
      } });
    }
    if (p === "/api/net-worth/history") return json(buildNetWorthHistory(netWorthItemsFrom(SRC, undefined, { includeTestData }), today, 120));
    if (p === "/api/profiles" || p === "/api/profiles/lite") return json(PROFILES);
    if (p === "/api/stats") return json({});
    if (p === "/api/assets/lifecycle") return json({ rows: [], computedAt: new Date().toISOString() });
    return json([]);
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); setFilterEveryone(); setShowTestData(false); });

async function readFinance() {
  render(
    <QueryClientProvider client={queryClient}>
      <Router hook={(() => ["/finance", () => {}]) as any}><FinancePage /></Router>
    </QueryClientProvider>,
  );
  const probe = await screen.findByTestId("money-overview-probe");
  await waitFor(() => {
    expect(Number(probe.getAttribute("data-series-len"))).toBeGreaterThan(0);
    expect(Number(probe.getAttribute("data-networth"))).toBeGreaterThan(0);
  });
  return { headline: Number(probe.getAttribute("data-networth")), sparklineLast: Number(probe.getAttribute("data-series-last")) };
}

describe("Finance Net Worth: headline and sparkline agree for each test-data choice", () => {
  it("hidden (the default): both leave SMOKE_ rows out, and nothing asks for test data", async () => {
    setShowTestData(false);
    expect(await readFinance()).toEqual({ headline: 20_000, sparklineLast: 20_000 });
    for (const u of asked) expect(u).not.toMatch(/includeTestData/);
  });

  it("shown: both count them, and BOTH requests ask", async () => {
    setShowTestData(true);
    expect(await readFinance()).toEqual({ headline: 195_000, sparklineLast: 195_000 });
    expect(asked.some((u) => u.startsWith("/api/net-worth/history"))).toBe(true);
    for (const u of asked) expect(u).toMatch(/includeTestData=1/);
  });
});
