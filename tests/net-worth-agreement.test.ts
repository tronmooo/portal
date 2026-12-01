// Cross-feature agreement: net worth is ONE number for one scope, whichever
// screen or door asks (owner mandate 2026-12-01, §6: "net worth must agree
// across the dashboard, Finance page, AI chat, graphs, spreadsheets, and
// household views when using identical scope and calculation settings").
//
// Each surface is driven through the code it actually runs:
//   server snapshot / Finance / dashboard tile → balanceSheetLines (the
//     finance snapshot's breakdown) → netWorthView over that breakdown
//   household hero + per-person cards           → computeNetWorth
//   AI chat's financial snapshot                → financialSnapshot()
//   graph + chat's query_net_worth_history      → GET /api/net-worth/history (today's point)
//   chat home tile + spreadsheet NETWORTH()     → netWorthFromTotals over the snapshot totals
//   chat's per-person figure (one person)       → SupabaseStorage.getProfileAssetValue
//
// and checked over a household with joint ownership, a nested asset, a loan,
// a card, an account, and a TEST-LOOKING NAME (a name never hides a row —
// Rule 27), for every scope, then again after each step of a lifecycle:
// create, edit, ownership transfer, delete.
import express from "express";
import { createServer, type Server } from "http";
import type { AddressInfo } from "net";
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { requestStorageContext } from "../server/storage";
import { registerRoutes } from "../server/routes";
import { makeFakeStorage, type FakeDb } from "./helpers/route-harness";
import { balanceSheetLines } from "../server/net-worth-history";
import { computeNetWorth, netWorthFromTotals } from "../shared/net-worth";
import { financialSnapshot } from "../server/ai-financial-snapshot";
import { netWorthView } from "../client/src/lib/net-worth-view";
import { SupabaseStorage } from "../server/supabase-storage";

const TODAY = "2026-11-20";
let seq = 0;

async function boot(profiles: any[], assetLinks: any[], liabilityLinks: any[]) {
  const db: FakeDb = {
    profiles, liabilityPayments: [], expenses: [], incomes: [], obligations: [],
    tasks: [], events: [], documents: [], getDocumentCalls: 0,
    bumpDataVersionCalls: 0, domainVersions: {}, lastBumpedDomains: [],
  };
  const storage: any = makeFakeStorage(db);
  storage.getAssetPartyLinks = async () => assetLinks;
  storage.getLiabilityProfileLinks = async () => liabilityLinks;
  storage.listAssetValuationHistories = async () => ({});
  storage.getAllLiabilityPayments = async () => [];
  storage.getOwnershipHistory = async () => [];
  storage.getNetWorthHistory = async () => [];
  const app = express();
  app.use(express.json());
  const userId = `nwa-user-${++seq}`;
  app.use((req, _res, next) => { (req as any).userId = userId; requestStorageContext.run(storage, () => next()); });
  const httpServer: Server = createServer(app);
  await registerRoutes(httpServer, app);
  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;
  const get = async (p: string) => {
    const r = await fetch(`${base}${p}`, { headers: { "X-Timezone": "UTC" } });
    return { status: r.status, data: await r.json() };
  };
  return { get, close: () => new Promise<void>((resolve) => httpServer.close(() => resolve())) };
}

let h: Awaited<ReturnType<typeof boot>> | null = null;
beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date(`${TODAY}T20:00:00Z`)); });
afterEach(async () => { vi.useRealTimers(); if (h) await h.close(); h = null; });

const at = "2026-01-02T18:00:00Z";
const self = { id: "self", type: "self", name: "Me", fields: {}, createdAt: at };
const sam = { id: "sam", type: "person", name: "Sam", fields: {}, createdAt: at };
const checking = { id: "chk", type: "account", name: "Checking", fields: { balance: 12_500, accountType: "checking" }, linkedProfiles: ["self"], createdAt: at };
const house = { id: "house", type: "property", name: "House", fields: { currentValue: 400_000 }, createdAt: at };
const camera = { id: "cam", type: "asset", name: "Camera", fields: { currentValue: 1_200 }, linkedProfiles: ["self"], createdAt: at };
const lens = { id: "lens", type: "asset", name: "50mm Lens", fields: { currentValue: 300 }, parentProfileId: "cam", linkedProfiles: ["self"], createdAt: at };
// A real row whose NAME looks like a fixture: it counts everywhere (Rule 27).
const bike = { id: "bike", type: "asset", name: "QA0918 Commuter Bicycle", fields: { currentValue: 650 }, linkedProfiles: ["sam"], createdAt: at };
const mortgage = { id: "mort", type: "liability", type_key: "mortgage", name: "Mortgage", fields: { balance: 250_000 }, createdAt: at };
const card = { id: "card", type: "liability", type_key: "credit_card", name: "Visa", fields: { balance: 2_100 }, linkedProfiles: ["sam"], createdAt: at };

interface World { profiles: any[]; assetLinks: any[]; liabilityLinks: any[] }

function initialWorld(): World {
  return {
    profiles: [self, sam, checking, house, camera, lens, bike, mortgage, card].map((p) => ({ ...p, fields: { ...p.fields } })),
    assetLinks: [
      { id: "h-s", assetProfileId: "house", partyProfileId: "self", ownershipPercentage: 50 },
      { id: "h-m", assetProfileId: "house", partyProfileId: "sam", ownershipPercentage: 50 },
      { id: "c-s", assetProfileId: "cam", partyProfileId: "self", ownershipPercentage: 100 },
      { id: "b-m", assetProfileId: "bike", partyProfileId: "sam", ownershipPercentage: 100 },
    ],
    liabilityLinks: [
      { id: "m-s", liabilityProfileId: "mort", partyProfileId: "self", ownershipPercentage: 50 },
      { id: "m-m", liabilityProfileId: "mort", partyProfileId: "sam", ownershipPercentage: 50 },
      { id: "v-m", liabilityProfileId: "card", partyProfileId: "sam", ownershipPercentage: 100 },
    ],
  };
}

const SCOPES: Array<{ label: string; ids: string[] }> = [
  { label: "Everyone", ids: [] },
  { label: "Me", ids: ["self"] },
  { label: "Sam", ids: ["sam"] },
  { label: "Me + Sam", ids: ["self", "sam"] },
];

/** Every surface's figure for one scope. */
async function surfaces(w: World, ids: string[]) {
  const fp = ids.length ? ids : undefined;
  // Server finance snapshot: its breakdown is balanceSheetLines' share>0 lines.
  const sheet = balanceSheetLines(w.profiles, w.assetLinks, w.liabilityLinks, fp);
  const snapshot = {
    assetBreakdown: sheet.assets.filter((l) => l.share > 0).map((l) => ({ id: l.id, name: l.name, value: l.value })),
    liabilityBreakdown: sheet.liabilities.filter((l) => l.share > 0).map((l) => ({ id: l.id, name: l.name, value: l.value })),
  };
  const dashboardTile = netWorthView(snapshot);
  const selfId = w.profiles.find((p) => p.type === "self")?.id ?? null;
  const ownership = { assetLinks: w.assetLinks, liabilityLinks: w.liabilityLinks, selfProfileId: selfId };
  const household = computeNetWorth(w.profiles, ids.length ? { mode: "selected", selectedIds: ids, ownership } : { mode: "everyone", selectedIds: [], ownership });
  const aiChat = financialSnapshot({ allProfiles: w.profiles, selectedIds: ids, ownership, obligations: [], expenses: [], timezone: "UTC" });
  if (h) await h.close();
  h = await boot(w.profiles, w.assetLinks, w.liabilityLinks);
  const r = await h.get(`/api/net-worth/history?lookbackDays=35${ids.length ? `&profileIds=${ids.join(",")}` : ""}`);
  expect(r.status).toBe(200);
  const out: Record<string, number> = {
    "dashboard tile / Finance (snapshot)": dashboardTile.netWorth,
    "household view (computeNetWorth)": household.netWorth,
    "AI chat financial snapshot": aiChat.netWorth,
    "graph + chat history (today's point)": r.data.rows[0].netWorth,
    "chat home tile / spreadsheet": netWorthFromTotals(dashboardTile.totalAssets, dashboardTile.totalLiabilities),
  };
  // Chat's read tools report one person's share through the storage's own
  // method — the real code, over the same world.
  if (ids.length === 1) {
    const st: any = Object.create(SupabaseStorage.prototype);
    st.getProfiles = async () => w.profiles;
    st.getAssetPartyLinks = async () => w.assetLinks;
    st.getLiabilityProfileLinks = async () => w.liabilityLinks;
    out["chat per-person figure (getProfileAssetValue)"] = (await st.getProfileAssetValue(ids[0])).netValue;
  }
  return out;
}

async function expectAgreement(w: World, step: string) {
  const results: Record<string, number> = {};
  for (const scope of SCOPES) {
    const s = await surfaces(w, scope.ids);
    const values = Object.values(s);
    const first = values[0];
    for (const [name, v] of Object.entries(s)) {
      expect(Math.round(v * 100) / 100, `${step} · ${scope.label} · ${name} (${JSON.stringify(s)})`).toBe(Math.round(first * 100) / 100);
    }
    results[scope.label] = first;
  }
  return results;
}

describe("net worth agrees on every surface, for every scope", () => {
  it("the household: joint house and mortgage, nested lens, a card, an account and a test-looking name", async () => {
    const w = initialWorld();
    const r = await expectAgreement(w, "initial");
    // Everyone = 12,500 + 400,000 + 1,200 + 300 + 650 − 250,000 − 2,100
    expect(r.Everyone).toBe(162_550);
    // The parts add up: Me + Sam's shares are the household.
    expect(r["Me + Sam"]).toBe(r.Everyone);
    // A name never hides a row: the bicycle counts for Sam.
    expect(r.Sam).toBe(200_000 + 650 - 125_000 - 2_100);
  });

  it("a lifecycle keeps them agreeing: create, edit, transfer ownership, delete", async () => {
    const w = initialWorld();
    const before = await expectAgreement(w, "start");

    // create — a car for Sam
    w.profiles.push({ id: "car", type: "vehicle", name: "Car", fields: { currentValue: 18_000 }, linkedProfiles: ["sam"], createdAt: `${TODAY}T10:00:00Z` });
    w.assetLinks.push({ id: "car-m", assetProfileId: "car", partyProfileId: "sam", ownershipPercentage: 100 });
    const created = await expectAgreement(w, "after create");
    expect(created.Sam - before.Sam).toBe(18_000);
    expect(created.Me).toBe(before.Me);

    // edit — the house is revalued
    w.profiles.find((p) => p.id === "house")!.fields.currentValue = 420_000;
    const edited = await expectAgreement(w, "after edit");
    expect(edited.Everyone - created.Everyone).toBe(20_000);
    expect(edited.Me - created.Me).toBe(10_000);

    // transfer — Sam gives the car to Me
    w.assetLinks = w.assetLinks.map((l) => (l.id === "car-m" ? { ...l, id: "car-s", partyProfileId: "self" } : l));
    w.profiles = w.profiles.map((p) => (p.id === "car" ? { ...p, linkedProfiles: ["self"] } : p));
    const moved = await expectAgreement(w, "after ownership transfer");
    expect(moved.Everyone).toBe(edited.Everyone);
    expect(moved.Me - edited.Me).toBe(18_000);
    expect(edited.Sam - moved.Sam).toBe(18_000);

    // delete — the card is paid off and removed
    w.profiles = w.profiles.filter((p) => p.id !== "card");
    w.liabilityLinks = w.liabilityLinks.filter((l) => l.liabilityProfileId !== "card");
    const deleted = await expectAgreement(w, "after delete");
    expect(deleted.Sam - moved.Sam).toBe(2_100);
  });
});
