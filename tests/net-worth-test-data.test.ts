// One "show test data" choice for every net-worth figure (2026-12-01).
//
// On production the smoke account's rows ("Smoke House", "Smoke Mortgage")
// match shared/test-data's patterns. The hub tile read the server's totals,
// which COUNTED them ($175,000); the Net Worth popup hid them client-side and
// re-summed ($0) over a graph the server had drawn WITH them (~$175k). The
// rule now: the server leaves a test-patterned holding out of the totals, the
// breakdown, the history series and every change unless the request says
// `includeTestData=1` — and then it is in all of them.
import express from "express";
import { createServer, type Server } from "http";
import type { AddressInfo } from "net";
import fs from "fs";
import path from "path";
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { requestStorageContext } from "../server/storage";
import { registerRoutes } from "../server/routes";
import { makeFakeStorage, type FakeDb } from "./helpers/route-harness";
import { balanceSheetLines, netWorthChangeForSnapshot } from "../server/net-worth-history";

const TODAY = "2026-11-20";
let seq = 0;

const self = { id: "self-1", type: "self", name: "Me", fields: {}, createdAt: "2026-01-02T18:00:00Z" };
// A real holding: in every figure whatever the switch says.
const car = { id: "car-1", type: "vehicle", name: "Car", fields: { currentValue: 20_000 }, createdAt: "2026-02-01T18:00:00Z" };
// The smoke account's rows. The house was BOUGHT this month, so with test
// data shown it is a real change ("new assets"); hidden, it is nothing.
const smokeHouse = { id: "sh-1", type: "property", name: "SMOKE_House", fields: { currentValue: 300_000, purchaseDate: "2026-11-10", purchasePrice: 300_000 }, createdAt: "2026-11-10T18:00:00Z" };
const smokeMortgage = { id: "sm-1", type: "liability", type_key: "mortgage", name: "SMOKE_Mortgage", fields: { currentBalance: 125_000, originationDate: "2026-11-10" }, createdAt: "2026-11-10T18:00:00Z" };
const PROFILES = [self, car, smokeHouse, smokeMortgage];

async function boot(profiles: any[]) {
  const db: FakeDb = {
    profiles, liabilityPayments: [], expenses: [], incomes: [], obligations: [],
    tasks: [], events: [], documents: [], getDocumentCalls: 0,
    bumpDataVersionCalls: 0, domainVersions: {}, lastBumpedDomains: [],
  };
  const storage: any = makeFakeStorage(db);
  storage.getAssetPartyLinks = async () => [];
  storage.getLiabilityProfileLinks = async () => [];
  storage.listAssetValuationHistories = async () => ({});
  storage.getAllLiabilityPayments = async () => [];
  storage.getOwnershipHistory = async () => [];
  const app = express();
  app.use(express.json());
  const userId = `nwtd-user-${++seq}`;
  app.use((req, _res, next) => { (req as any).userId = userId; requestStorageContext.run(storage, () => next()); });
  const httpServer: Server = createServer(app);
  await registerRoutes(httpServer, app);
  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;
  const get = async (p: string) => {
    const r = await fetch(`${base}${p}`, { headers: { "X-Timezone": "America/Los_Angeles" } });
    return { status: r.status, data: await r.json() };
  };
  return { get, storage, close: () => new Promise<void>((resolve) => httpServer.close(() => resolve())) };
}

let h: Awaited<ReturnType<typeof boot>> | null = null;
beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date(`${TODAY}T20:00:00Z`)); });
afterEach(async () => { vi.useRealTimers(); if (h) await h.close(); h = null; });

/** The snapshot's figures, built the way getDashboardEnhanced builds them. */
function snapshotTotals(includeTestData: boolean) {
  const sheet = balanceSheetLines(PROFILES, [], [], undefined, { includeTestData });
  const assets = sheet.assets.filter((l) => l.share > 0);
  const liabilities = sheet.liabilities.filter((l) => l.share > 0);
  const totalAssetValue = assets.reduce((s, l) => s + l.value, 0);
  const totalLiabilities = liabilities.reduce((s, l) => s + l.value, 0);
  return { names: [...assets, ...liabilities].map((l) => l.name), totalAssetValue, totalLiabilities, netWorth: totalAssetValue - totalLiabilities };
}

const sources = { _timezone: "America/Los_Angeles", listAssetValuationHistories: async () => ({}), getAllLiabilityPayments: async () => [], getOwnershipHistory: async () => [] };

describe("without includeTestData a test-patterned holding is in no figure", () => {
  it("totals and breakdown leave it out", () => {
    const t = snapshotTotals(false);
    expect(t.names).toEqual(["Car"]);
    expect(t).toMatchObject({ totalAssetValue: 20_000, totalLiabilities: 0, netWorth: 20_000 });
  });

  it("the series' today is that total, and no range moves for it", async () => {
    h = await boot(PROFILES);
    const r = await h.get("/api/net-worth/history?lookbackDays=400");
    expect(r.status).toBe(200);
    expect(r.data.rows[0]).toMatchObject({ snapshotDate: TODAY, netWorth: snapshotTotals(false).netWorth });
    // Nothing test-patterned is in any point of the series.
    for (const row of r.data.rows) expect(row.netWorth).toBe(20_000);
    expect(r.data.changes.month.endNetWorth).toBe(20_000);
    expect(r.data.changes.month.breakdown.newAssets).toBe(0);
    expect(r.data.changes.month.breakdown.newDebt).toBe(0);
  });

  it("the snapshot's month change leaves it out too", async () => {
    const m: any = await netWorthChangeForSnapshot(sources, { profiles: PROFILES, assetLinks: [], liabilityLinks: [] }, undefined, TODAY);
    expect(m.endNetWorth).toBe(20_000);
    expect(m.breakdown).toMatchObject({ newAssets: 0, newDebt: 0 });
  });
});

describe("with includeTestData it is in every figure", () => {
  it("totals and breakdown count it", () => {
    const t = snapshotTotals(true);
    expect(t.names.sort()).toEqual(["Car", "SMOKE_House", "SMOKE_Mortgage"]);
    expect(t).toMatchObject({ totalAssetValue: 320_000, totalLiabilities: 125_000, netWorth: 195_000 });
  });

  it("the series' today is that total, and the month shows the purchase", async () => {
    h = await boot(PROFILES);
    const r = await h.get("/api/net-worth/history?lookbackDays=400&includeTestData=1");
    expect(r.status).toBe(200);
    expect(r.data.rows[0]).toMatchObject({ snapshotDate: TODAY, netWorth: snapshotTotals(true).netWorth });
    const m = r.data.changes.month;
    expect(m.endNetWorth).toBe(195_000);
    expect(m.breakdown).toMatchObject({ newAssets: 300_000, newDebt: -125_000 });
    // Before the purchase the series is the car alone.
    expect(m.startNetWorth).toBe(20_000);
  });

  it("the snapshot's month change counts it too", async () => {
    const m: any = await netWorthChangeForSnapshot(sources, { profiles: PROFILES, assetLinks: [], liabilityLinks: [] }, undefined, TODAY, { includeTestData: true });
    expect(m.endNetWorth).toBe(195_000);
    expect(m.breakdown).toMatchObject({ newAssets: 300_000, newDebt: -125_000 });
  });
});

describe("the finance snapshot takes the same switch for its totals and its change", () => {
  it("getDashboardEnhanced hands opts.includeTestData to balanceSheetLines AND netWorthChangeForSnapshot", () => {
    const src = fs.readFileSync(path.join(__dirname, "../server/supabase-storage.ts"), "utf8");
    const block = src.slice(src.indexOf("async getDashboardEnhanced("), src.indexOf("async takeNetWorthSnapshot("));
    expect(block).toMatch(/const sheetOpts = \{ includeTestData: !!opts\?\.includeTestData \}/);
    expect(block).toMatch(/balanceSheetLines\(allProfiles, allAssetLinks as any\[\], allLiabLinks as any\[\], fpIds, sheetOpts\)/);
    expect(block).toMatch(/\}, fpIds, today, sheetOpts\);/);
  });

  it("GET /api/net-worth/history reads ?includeTestData=1 the way /api/dashboard-enhanced does", () => {
    const src = fs.readFileSync(path.join(__dirname, "../server/routes.ts"), "utf8");
    const route = src.slice(src.indexOf('app.get("/api/net-worth/history"'), src.indexOf("// ---- Dashboard Bootstrap"));
    expect(route).toMatch(/String\(req\.query\.includeTestData \|\| ""\) === "1"/);
    expect(route).toMatch(/netWorthHistoryFor\(storage, [^)]*\{ includeTestData \}\)/);
  });
});

describe("chat's net-worth line takes the same rule (Rule 1)", () => {
  it("financialSnapshot leaves a test-patterned holding out unless includeTestData", async () => {
    const { financialSnapshot } = await import("../server/ai-financial-snapshot");
    const input = { allProfiles: PROFILES, obligations: [], expenses: [], timezone: "America/Los_Angeles" };
    expect(financialSnapshot(input)).toMatchObject({ assets: 20_000, liabilities: 0, netWorth: snapshotTotals(false).netWorth });
    expect(financialSnapshot({ ...input, includeTestData: true })).toMatchObject({ assets: 320_000, liabilities: 125_000, netWorth: snapshotTotals(true).netWorth });
  });
});
