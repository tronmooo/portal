// @vitest-environment jsdom
//
// The Everyone dashboard's "Household net worth" hero and each person's card
// sit under the Executive Money card, whose net worth is the server snapshot
// (test-patterned holdings left out unless "show test data" is on, NW5). They
// run computeNetWorth over the whole profile list, so they must take the SAME
// choice (third review of PR 138) — or the page shows two net worths.
import React from "react";
import { describe, it, expect, beforeEach, vi } from "vitest";
import { render, screen, cleanup, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Router } from "wouter";

const { apiRequest, pref } = vi.hoisted(() => ({ apiRequest: vi.fn(), pref: { show: false } }));
vi.mock("../client/src/lib/auth", () => ({ useAuth: () => ({ getAuthHeader: () => ({}), user: { id: "u1" } }) }));
vi.mock("@/lib/queryClient", async () => {
  const { QueryClient } = await import("@tanstack/react-query");
  return { queryClient: new QueryClient(), apiRequest, BROWSER_TIMEZONE: "America/Los_Angeles", getQueryFn: () => async () => null };
});
vi.mock("@/lib/showTestData", () => ({
  useShowTestData: () => pref.show, getShowTestData: () => pref.show,
  setShowTestData: () => {}, toggleShowTestData: () => {},
}));

import { HouseholdHero, ProfileSummaryGrid } from "../client/src/pages/dashboard";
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
