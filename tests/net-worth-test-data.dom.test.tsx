// @vitest-environment jsdom
//
// The hub tile, the Net Worth popup's headline and the graph's last point
// are ONE number for each "show test data" choice (2026-12-01: tile $175,000,
// popup $0 over a ~$175k graph on the smoke account, whose rows match
// shared/test-data). The answers below are built by the REAL server functions
// (server/net-worth-history) from the query string each screen sends, so a
// screen that forgets the preference, or a server that ignores it, disagrees.
import React from "react";
import { describe, it, expect, beforeEach, vi } from "vitest";
import { render, screen, cleanup, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const { apiRequest, pref } = vi.hoisted(() => ({ apiRequest: vi.fn(), pref: { show: false } }));
vi.mock("@/lib/queryClient", async () => {
  const { QueryClient } = await import("@tanstack/react-query");
  return { queryClient: new QueryClient(), apiRequest, BROWSER_TIMEZONE: "America/Los_Angeles" };
});
vi.mock("@/lib/showTestData", () => ({
  useShowTestData: () => pref.show,
  getShowTestData: () => pref.show,
  setShowTestData: () => {}, toggleShowTestData: () => {},
}));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("wouter", () => ({ Link: ({ children }: any) => <>{children}</>, useLocation: () => ["/", vi.fn()] }));
vi.mock("@/lib/hashNavigate", () => ({ hashNavigate: vi.fn(), hashReplace: vi.fn() }));
vi.mock("@/hooks/useProfileScope", () => ({
  useProfileScope: () => ({ mode: "everyone", selectedIds: [], selectedNames: [], isFiltered: false }),
  profileScopeParam: () => "",
}));
vi.mock("@/hooks/useOverflowX", () => ({ useOverflowX: () => [{ current: null }, false] }));
// The graph draws its points; this stand-in prints the last one.
vi.mock("@/components/tracker-detail", async (importOriginal) => {
  const orig: any = await importOriginal();
  return { ...orig, TrendChart: ({ points }: any) => <div data-testid="nw-graph-last">{String(points[points.length - 1]?.value)}</div> };
});

class ResizeObserverStub { observe() {} unobserve() {} disconnect() {} }
(globalThis as any).ResizeObserver = (globalThis as any).ResizeObserver || ResizeObserverStub;

import { HubKpiStrip } from "../client/src/components/hub/HubKpiStrip";
import { NetWorthPopup } from "../client/src/components/dashboard/HeroKPIPopups";
import { balanceSheetLines, netWorthItemsFrom } from "../server/net-worth-history";
import { buildNetWorthHistory, rangeChanges } from "../shared/net-worth-history";
import { getUserToday } from "../shared/timezone";

const TZ = "America/Los_Angeles";
const self = { id: "self-1", type: "self", name: "Me", fields: {}, createdAt: "2025-01-02T18:00:00Z" };
const car = { id: "car-1", type: "vehicle", name: "Car", fields: { currentValue: 20_000 }, createdAt: "2025-02-01T18:00:00Z" };
// The smoke account's rows (shared/test-data /^SMOKE[_ ]/i).
const smokeHouse = { id: "sh-1", type: "property", name: "Smoke House", fields: { currentValue: 300_000 }, createdAt: "2025-02-01T18:00:00Z" };
const smokeMortgage = { id: "sm-1", type: "liability", type_key: "mortgage", name: "Smoke Mortgage", fields: { currentBalance: 125_000 }, createdAt: "2025-02-01T18:00:00Z" };
const PROFILES = [self, car, smokeHouse, smokeMortgage];
const SRC = { profiles: PROFILES, assetLinks: [], liabilityLinks: [], valuationHistories: {}, payments: [], ownershipHistory: [], timezone: TZ };

const ok = (body: any) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

/** /api/dashboard-enhanced and /api/net-worth/history as the server answers them. */
function serve(url: string) {
  const includeTestData = /[?&]includeTestData=1\b/.test(url);
  const today = getUserToday(TZ);
  if (url.startsWith("/api/dashboard-enhanced")) {
    const sheet = balanceSheetLines(PROFILES, [], [], undefined, { includeTestData });
    const row = (l: any) => ({ id: l.id, name: l.name, type: l.type, grossValue: l.grossValue, share: l.share, value: l.value });
    const assetBreakdown = sheet.assets.filter((l) => l.share > 0).map(row);
    const liabilityBreakdown = sheet.liabilities.filter((l) => l.share > 0).map(row);
    return ok({
      expiringDocuments: [], overdueTasks: [],
      financeSnapshot: {
        assetBreakdown, liabilityBreakdown,
        totalAssetValue: assetBreakdown.reduce((s, r) => s + r.value, 0),
        totalLiabilities: liabilityBreakdown.reduce((s, r) => s + r.value, 0),
        netWorthChange: rangeChanges(netWorthItemsFrom(SRC, undefined, { includeTestData }), today).month,
        totalMonthlySpend: 0, monthlyIncome: 0, upcomingBills: [],
      },
    });
  }
  if (url.startsWith("/api/net-worth/history")) {
    return ok(buildNetWorthHistory(netWorthItemsFrom(SRC, undefined, { includeTestData }), today, 400));
  }
  if (url.startsWith("/api/profiles")) return ok(PROFILES);
  if (url.startsWith("/api/stats")) return ok({ activeTasks: 0, streaks: [] });
  return ok([]);
}

const digits = (s: string | null | undefined) => Number(String(s ?? "").replace(/[^0-9.-]/g, ""));

function mount() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <HubKpiStrip />
      <NetWorthPopup open onOpenChange={() => {}} filterMode="everyone" filterIds={[]} />
    </QueryClientProvider>,
  );
}

async function readAll() {
  const tile = screen.getByTestId("hub-kpi-networth");
  await waitFor(() => expect(tile.textContent).toMatch(/\$\d/));
  const trend = await screen.findByTestId("nw-trend");
  const headlineEl = trend.querySelector(".metric-value");
  await waitFor(() => expect(screen.getByTestId("nw-graph-last").textContent).not.toBe("undefined"));
  return {
    tile: digits(within(tile).getByText(/\$/).textContent),
    headline: digits(headlineEl?.textContent),
    graphLast: digits(screen.getByTestId("nw-graph-last").textContent),
  };
}

beforeEach(() => {
  cleanup();
  apiRequest.mockReset();
  apiRequest.mockImplementation(async (_m: string, url: string) => serve(url));
});

describe("one net worth for one test-data choice", () => {
  it("hidden (the default): tile, popup headline and the graph's today all leave the smoke rows out", async () => {
    pref.show = false;
    mount();
    const v = await readAll();
    expect(v).toEqual({ tile: 20_000, headline: 20_000, graphLast: 20_000 });
    // The requests did not ask for test data.
    for (const [, url] of apiRequest.mock.calls) expect(String(url)).not.toMatch(/includeTestData/);
  });

  it("shown: all three count them", async () => {
    pref.show = true;
    mount();
    const v = await readAll();
    expect(v).toEqual({ tile: 195_000, headline: 195_000, graphLast: 195_000 });
    const asked = apiRequest.mock.calls.map(([, url]) => String(url)).filter((u) => /dashboard-enhanced|net-worth\/history/.test(u));
    expect(asked.length).toBeGreaterThan(0);
    for (const u of asked) expect(u).toMatch(/includeTestData=1/);
  });
});
