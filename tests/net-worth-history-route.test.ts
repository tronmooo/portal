// GET /api/net-worth/history through the REAL routes (server/routes.ts over
// the in-memory storage double): the series is rebuilt from the records, its
// "today" is the live net worth for the same scope (the balance sheet the
// finance snapshot draws AND the client's computeNetWorth), every range's
// change starts on a drawn point, a failed read is an error (Rule 7), and
// chat's query_net_worth_history answers from the same series.
import express from "express";
import { createServer, type Server } from "http";
import type { AddressInfo } from "net";
import fs from "fs";
import path from "path";
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { requestStorageContext } from "../server/storage";
import { registerRoutes } from "../server/routes";
import { makeFakeStorage, type FakeDb } from "./helpers/route-harness";
import { balanceSheetLines, netWorthChangeForSnapshot, netWorthItemsFrom } from "../server/net-worth-history";
import { buildNetWorthHistory } from "../shared/net-worth-history";
import { computeNetWorth } from "../shared/net-worth";

const TODAY = "2026-11-20";
let seq = 0;

interface Sources {
  assetLinks?: any[]; liabilityLinks?: any[]; histories?: Record<string, any[]>; payments?: any[]; ownership?: any[];
  failPayments?: boolean;
}

async function boot(profiles: any[], src: Sources = {}) {
  const db: FakeDb = {
    profiles, liabilityPayments: [], expenses: [], incomes: [], obligations: [],
    tasks: [], events: [], documents: [], getDocumentCalls: 0,
    bumpDataVersionCalls: 0, domainVersions: {}, lastBumpedDomains: [],
  };
  const storage: any = makeFakeStorage(db);
  storage.getAssetPartyLinks = async () => src.assetLinks ?? [];
  storage.getLiabilityProfileLinks = async () => src.liabilityLinks ?? [];
  storage.listAssetValuationHistories = async () => src.histories ?? {};
  storage.getAllLiabilityPayments = async () => { if (src.failPayments) throw new Error("db down"); return src.payments ?? []; };
  storage.getOwnershipHistory = async () => src.ownership ?? [];
  storage.getNetWorthHistory = async () => [{ snapshotDate: "2026-10-31", assetsTotal: 700_000, liabilitiesTotal: 0, netWorth: 700_000 }];
  const app = express();
  app.use(express.json());
  const userId = `nwh-user-${++seq}`;
  app.use((req, _res, next) => { (req as any).userId = userId; requestStorageContext.run(storage, () => next()); });
  const httpServer: Server = createServer(app);
  await registerRoutes(httpServer, app);
  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;
  const get = async (p: string) => {
    const r = await fetch(`${base}${p}`, { headers: { "X-Timezone": "America/Los_Angeles" } });
    const text = await r.text();
    let data: any = null; try { data = JSON.parse(text); } catch { data = text; }
    return { status: r.status, data };
  };
  return { get, storage, close: () => new Promise<void>((resolve) => httpServer.close(() => resolve())) };
}

let h: Awaited<ReturnType<typeof boot>> | null = null;
beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date(`${TODAY}T20:00:00Z`)); });
afterEach(async () => { vi.useRealTimers(); if (h) await h.close(); h = null; });

const self = { id: "self-1", type: "self", name: "Me", fields: {}, createdAt: "2026-01-02T18:00:00Z" };
const linda = { id: "linda-1", type: "person", name: "Linda", fields: {}, createdAt: "2026-01-02T18:00:00Z" };
const checking = { id: "chk-1", type: "account", name: "Checking", fields: { balance: 200_000, accountType: "checking" }, createdAt: "2026-01-05T18:00:00Z" };
// Owned since 2015, entered TODAY (the bookkeeping the owner named).
const house = { id: "house-1", type: "property", name: "House", fields: { currentValue: 150_000, purchaseDate: "2015-06-01", purchasePrice: 90_000 }, createdAt: `${TODAY}T17:00:00Z` };
const car = { id: "car-1", type: "vehicle", name: "Car", fields: { currentValue: 18_000 }, createdAt: "2026-02-01T18:00:00Z" };
const loan = { id: "loan-1", type: "liability", type_key: "auto_loan", name: "Car loan", fields: { currentBalance: 9_000 }, createdAt: "2026-02-01T18:00:00Z" };

function liveNetWorth(profiles: any[], fpIds: string[] | undefined, assetLinks: any[] = [], liabilityLinks: any[] = []) {
  const sheet = balanceSheetLines(profiles, assetLinks, liabilityLinks, fpIds);
  const fromSheet = sheet.assets.reduce((s, l) => s + l.value, 0) - sheet.liabilities.reduce((s, l) => s + l.value, 0);
  const selfId = profiles.find((p) => p.type === "self")?.id ?? null;
  const client = computeNetWorth(profiles, fpIds && fpIds.length > 0
    ? { mode: "selected", selectedIds: fpIds, ownership: { assetLinks, liabilityLinks, selfProfileId: selfId } }
    : { mode: "everyone", selectedIds: [] }).netWorth;
  return { fromSheet, client };
}

describe("GET /api/net-worth/history", () => {
  it("rebuilds the series: today is the live net worth, and every range starts on a drawn point", async () => {
    const profiles = [self, checking, house, car, loan];
    h = await boot(profiles, {
      histories: { "car-1": [{ valuedAt: "2026-06-01T12:00:00Z", value: 21_000 }, { valuedAt: "2026-11-15T12:00:00Z", value: 18_000 }] },
      payments: [{ liabilityProfileId: "loan-1", paymentDate: "2026-11-05", principalPortion: 1_000, paymentType: "standard" }],
    });
    const r = await h.get("/api/net-worth/history?lookbackDays=400");
    expect(r.status).toBe(200);
    expect(r.data.source).toBe("reconstructed");
    expect(r.data.today).toBe(TODAY);
    const live = liveNetWorth(profiles, undefined);
    expect(live.fromSheet).toBe(live.client);
    expect(r.data.rows[0]).toMatchObject({ snapshotDate: TODAY, netWorth: live.fromSheet });
    for (const k of ["month", "1m", "3m", "1y", "all"]) {
      const c = r.data.changes[k];
      expect(c.endNetWorth).toBe(live.fromSheet);
      const row = r.data.rows.find((x: any) => x.snapshotDate === c.start);
      expect(row, k).toBeDefined();
      expect(row.netWorth).toBe(c.startNetWorth);
    }
    // This month: the car fell $3,000, the loan was paid down $1,000; the
    // house entered today (owned since 2015) moved nothing.
    const m = r.data.changes.month;
    expect(m.start).toBe("2026-10-31");
    expect(m.status).toBe("ok");
    expect(m.delta).toBe(-2_000);
    expect(m.breakdown).toEqual({ valuation: -3_000, accounts: 0, debtPaydown: 1_000, newAssets: 0, newDebt: 0, ownership: 0 });
    expect(m.startNetWorth).toBe(200_000 + 150_000 + 21_000 - 10_000);
  });

  it("a selection's series is its share, and an ownership change is an ownership change", async () => {
    const profiles = [self, linda, checking, car, loan];
    const assetLinks = [
      { id: "lk-s", assetProfileId: "car-1", partyProfileId: "self-1", ownershipPercentage: 50 },
      { id: "lk-l", assetProfileId: "car-1", partyProfileId: "linda-1", ownershipPercentage: 50 },
    ];
    const ownership = [
      // Set up with the car (Feb 1): bookkeeping, not a change.
      { linkKind: "asset_party", linkId: "lk-s", subjectId: "car-1", counterpartyId: "self-1", action: "create", changedAt: "2026-02-01T18:05:00Z" },
      // Nov 10: Self 100% → 50% and Linda added.
      { linkKind: "asset_party", linkId: "lk-s", subjectId: "car-1", counterpartyId: "self-1", action: "update", fieldChanged: "ownership_percentage", oldValue: "100", newValue: "50", changedAt: "2026-11-10T18:00:00Z" },
      { linkKind: "asset_party", linkId: "lk-l", subjectId: "car-1", counterpartyId: "linda-1", action: "create", changedAt: "2026-11-10T18:00:01Z" },
    ];
    h = await boot(profiles, { assetLinks, ownership });
    const r = await h.get("/api/net-worth/history?profileIds=self-1&lookbackDays=35");
    expect(r.status).toBe(200);
    const live = liveNetWorth(profiles, ["self-1"], assetLinks);
    expect(live.fromSheet).toBe(live.client);
    expect(r.data.rows[0].netWorth).toBe(live.fromSheet);
    const m = r.data.changes.month;
    expect(m.breakdown.ownership).toBe(-9_000);
    expect(m.delta).toBe(-9_000);
    // Linda's half arrived on Nov 10.
    const l = await h.get("/api/net-worth/history?profileIds=linda-1&lookbackDays=35");
    expect(l.data.changes.month.startNetWorth).toBe(0);
    expect(l.data.rows[0].netWorth).toBe(liveNetWorth(profiles, ["linda-1"], assetLinks).fromSheet);
  });

  it("everything entered this month reads Insufficient history (no %, no $)", async () => {
    const fresh = (p: any) => ({ ...p, createdAt: "2026-11-16T18:00:00Z" });
    h = await boot([self, fresh(checking), fresh(car), fresh(loan)]);
    const r = await h.get("/api/net-worth/history?lookbackDays=35");
    expect(r.data.changes.month).toMatchObject({ status: "insufficient-history", label: "Insufficient history", pct: null, delta: null });
  });

  it("a failed ledger read is an error, never a history with no payments (Rule 7)", async () => {
    h = await boot([self, checking, loan], { failPayments: true });
    const r = await h.get("/api/net-worth/history?lookbackDays=35");
    expect(r.status).toBeGreaterThanOrEqual(500);
  });

  it("?source=recorded answers the stored snapshot rows (the audit log)", async () => {
    h = await boot([self, checking]);
    const r = await h.get("/api/net-worth/history?source=recorded&lookbackDays=35");
    expect(r.status).toBe(200);
    expect(r.data).toEqual([{ snapshotDate: "2026-10-31", assetsTotal: 700_000, liabilitiesTotal: 0, netWorth: 700_000 }]);
  });
});

describe("chat's query_net_worth_history reads the same series", () => {
  it("answers from change(), and says insufficient history when it is", async () => {
    const { executeTool } = await import("../server/ai-engine");
    const fresh = (p: any) => ({ ...p, createdAt: "2026-11-16T18:00:00Z" });
    h = await boot([self, fresh(checking), fresh(car)]);
    const out: any = await requestStorageContext.run(h.storage, () => executeTool("query_net_worth_history", { lookbackDays: 30 }));
    expect(out.status).toBe("insufficient-history");
    expect(String(out.message)).toMatch(/Insufficient history/);
    expect(out.message).not.toMatch(/%/);
  });

  it("states the change and what moved it", async () => {
    const { executeTool } = await import("../server/ai-engine");
    h = await boot([self, checking, car, loan], {
      payments: [{ liabilityProfileId: "loan-1", paymentDate: "2026-11-05", principalPortion: 1_000, paymentType: "standard" }],
    });
    const out: any = await requestStorageContext.run(h.storage, () => executeTool("query_net_worth_history", { lookbackDays: 30 }));
    expect(out.status).toBe("ok");
    expect(out.change.delta).toBe(1_000);
    expect(String(out.message)).toMatch(/Debt paid \+\$1,000/);
  });
});

describe("the finance snapshot reads the same balance sheet and change", () => {
  it("getDashboardEnhanced builds its breakdown from balanceSheetLines and ships netWorthChange from the history", () => {
    const src = fs.readFileSync(path.join(__dirname, "../server/supabase-storage.ts"), "utf8");
    const block = src.slice(src.indexOf("async getDashboardEnhanced("), src.indexOf("async takeNetWorthSnapshot("));
    expect(block).toMatch(/balanceSheetLines\(allProfiles, allAssetLinks/);
    expect(block).toMatch(/netWorthChangeForSnapshot\(this/);
    expect(block).toMatch(/totalAssetValue: assetBreakdown\.reduce/);
    expect(block).not.toMatch(/monthlyNetWorthBaseline|getNetWorthHistory\(/);
  });

  it("a failed read is {status: 'error'} in place of the change — the snapshot still loads (Rule 7)", async () => {
    const base = { profiles: [self, checking, loan], assetLinks: [], liabilityLinks: [] };
    const failing = {
      _timezone: "America/Los_Angeles",
      listAssetValuationHistories: async () => ({}),
      getAllLiabilityPayments: async () => [],
      getOwnershipHistory: async () => { throw new Error("ownership_history unavailable"); },
    };
    expect(await netWorthChangeForSnapshot(failing, base, undefined, TODAY)).toEqual({ status: "error", message: "Couldn't load the net worth history" });
    const working = { ...failing, getOwnershipHistory: async () => [] };
    const ok: any = await netWorthChangeForSnapshot(working, base, undefined, TODAY);
    expect(ok.status).toBe("ok");
    expect(ok.start).toBe("2026-10-31");
  });
});

describe("accounts, ownership and speed (verifier, 2026-12-01)", () => {
  it("a checking account's balanceHistory offsets the loan it paid: −370, not +830", async () => {
    const chk = {
      ...checking,
      fields: {
        balance: 50_000, accountType: "checking",
        balanceHistory: [
          { id: "a1", date: "2026-11-05", previousBalance: 51_200, newBalance: 50_600, delta: -600, source: "payment", linkedRecordId: "p1" },
          { id: "a2", date: "2026-11-15", previousBalance: 50_600, newBalance: 50_000, delta: -600, source: "payment", linkedRecordId: "p2" },
        ],
      },
    };
    const ln = { ...loan, fields: { currentBalance: 10_000 } };
    h = await boot([self, chk, ln], {
      payments: [
        { liabilityProfileId: "loan-1", paymentDate: "2026-11-05", principalPortion: 410, paymentType: "standard" },
        { liabilityProfileId: "loan-1", paymentDate: "2026-11-15", principalPortion: 420, paymentType: "standard" },
      ],
    });
    const r = await h.get("/api/net-worth/history?lookbackDays=35");
    const m = r.data.changes.month;
    expect(m.delta).toBe(-370);
    expect(m.breakdown).toMatchObject({ accounts: -1_200, debtPaydown: 830 });
    expect(r.data.rows[0].netWorth).toBe(liveNetWorth([self, chk, ln], undefined).fromSheet);
  });

  it("an ownership change the day after an item was entered is a real change (only the same day is setup)", async () => {
    const profiles = [self, linda, checking, car];
    const assetLinks = [
      { id: "lk-s", assetProfileId: "car-1", partyProfileId: "self-1", ownershipPercentage: 50 },
      { id: "lk-l", assetProfileId: "car-1", partyProfileId: "linda-1", ownershipPercentage: 50 },
    ];
    const carNew = { ...car, createdAt: "2026-11-09T18:00:00Z" };
    const ownership = [
      { linkKind: "asset_party", linkId: "lk-s", subjectId: "car-1", counterpartyId: "self-1", action: "update", fieldChanged: "ownership_percentage", oldValue: "100", newValue: "50", changedAt: "2026-11-10T18:00:00Z" },
    ];
    h = await boot([self, linda, checking, carNew], { assetLinks, ownership });
    const r = await h.get("/api/net-worth/history?profileIds=self-1&lookbackDays=35");
    const row = (d: string) => r.data.rows.find((x: any) => x.snapshotDate === d);
    expect(row("2026-11-09").netWorth - row("2026-11-10").netWorth).toBe(9_000);
    expect(profiles.length).toBe(4);
  });

  it("200 assets × 120 valuations + 2,000 payments: the history is built well inside a second", () => {
    const profiles: any[] = [self];
    const histories: Record<string, any[]> = {};
    for (let i = 0; i < 200; i++) {
      const id = `asset-${i}`;
      profiles.push({ id, type: "vehicle", name: `Asset ${i}`, fields: { currentValue: 10_000 + i, purchaseDate: "2020-01-15" }, createdAt: "2025-01-02T18:00:00Z" });
      histories[id] = Array.from({ length: 120 }, (_, k) => ({ valuedAt: new Date(Date.UTC(2023, 0, 1) + k * 9 * 86_400_000).toISOString(), value: 20_000 - k * 50 }));
    }
    const payments: any[] = [];
    for (let i = 0; i < 20; i++) {
      profiles.push({ id: `debt-${i}`, type: "liability", type_key: "auto_loan", name: `Loan ${i}`, fields: { currentBalance: 5_000 }, createdAt: "2025-01-02T18:00:00Z" });
      for (let k = 0; k < 100; k++) payments.push({ liabilityProfileId: `debt-${i}`, paymentDate: new Date(Date.UTC(2024, 0, 5) + k * 10 * 86_400_000).toISOString().slice(0, 10), principalPortion: 100, paymentType: "standard" });
    }
    const src = { profiles, assetLinks: [], liabilityLinks: [], valuationHistories: histories, payments, ownershipHistory: [], timezone: "America/Los_Angeles" };
    const t0 = performance.now();
    const items = netWorthItemsFrom(src, undefined);
    const payload = buildNetWorthHistory(items, TODAY, 400);
    const ms = performance.now() - t0;
    expect(payload.rows.length).toBeGreaterThan(50);
    // Measured ~30 ms cold on the dev container; the bound is generous for CI.
    expect(ms).toBeLessThan(1_000);
    // Built once per set of sources: a second call is the same items.
    expect(netWorthItemsFrom(src, undefined)).toBe(items);
  });
});
