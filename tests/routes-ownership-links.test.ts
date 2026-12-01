// Ownership and link routes that no test drove (docs/WORKFLOW_MATRIX.md):
//
//   POST   /api/relationships/move-liability
//   GET    /api/ownership-history
//   DELETE /api/ownership-history/:id
//   GET    /api/assets/:id/liabilities
//   GET    /api/parties/:id/liabilities
//   GET    /api/profiles/:id/edit-history
//
// The real routes over the real in-memory storage. MemStorage has no link
// tables, so those methods are small arrays here; every assertion reads the
// array the route wrote to.
import { describe, it, expect, afterEach } from "vitest";
import { startMemHarness, type MemHarness } from "./helpers/mem-route-harness";
import { makeFakeSupabase, type FakeSupabase } from "./helpers/fake-supabase";

interface Links { liabilityAsset: any[]; assetParty: any[]; liabilityParty: any[]; history: any[]; failHistoryRead?: boolean; failDirectLinks?: boolean }
let h: MemHarness;
let links: Links;
let sb: FakeSupabase;
let ids: { self: string; jane: string; home: string; cabin: string; mortgage: string; card: string };

async function boot() {
  links = { liabilityAsset: [], assetParty: [], liabilityParty: [], history: [] };
  sb = makeFakeSupabase();
  h = await startMemHarness((mem) => {
    mem.supabase = sb;
    mem.getLiabilityAssetLinks = async (liabilityId: string) => links.liabilityAsset.filter((l) => l.liabilityProfileId === liabilityId);
    mem.getLiabilityAssetLinksForAsset = async (assetId: string) => links.liabilityAsset.filter((l) => l.assetProfileId === assetId);
    mem.updateLiabilityAssetLink = async (id: string, patch: any) => {
      const row = links.liabilityAsset.find((l) => l.id === id);
      if (!row) return undefined;
      Object.assign(row, patch);
      return { ...row };
    };
    mem.getAssetPartyLinksForParty = async (partyId: string) => links.assetParty.filter((l) => l.partyProfileId === partyId);
    mem.getLiabilityProfileLinksForParty = async (partyId: string) => {
      if (links.failDirectLinks) throw new Error("link table unreachable");
      return links.liabilityParty.filter((l) => l.partyProfileId === partyId);
    };
    mem.recordOwnershipHistory = async (entry: any) => {
      const row = { id: `hist-${links.history.length + 1}`, changedAt: new Date(Date.UTC(2026, 10, 1, 0, links.history.length)).toISOString(), ...entry };
      links.history.push(row);
      return row;
    };
    mem.getOwnershipHistory = async (opts: any = {}) => {
      if (links.failHistoryRead) throw new Error("history unreachable");
      const touches = (r: any, id?: string) => !id || r.subjectId === id || r.counterpartyId === id;
      const rows = links.history.filter((r) => touches(r, opts.subjectId) && touches(r, opts.counterpartyId))
        .sort((a, b) => (a.changedAt < b.changedAt ? 1 : -1));
      return opts.limit ? rows.slice(0, opts.limit) : rows;
    };
    mem.deleteOwnershipHistoryEntry = async (id: string) => {
      const before = links.history.length;
      links.history = links.history.filter((r) => r.id !== id);
      return links.history.length < before;
    };
  });
  const mk = async (data: any) => (await h.mem.createProfile(data)).id as string;
  ids = {
    self: await mk({ type: "self", name: "Me", fields: {} }),
    jane: await mk({ type: "person", name: "Jane", fields: {} }),
    home: await mk({ type: "property", name: "Home", fields: { currentValue: 500000 } }),
    cabin: await mk({ type: "property", name: "Cabin", fields: { currentValue: 200000 } }),
    mortgage: await mk({ type: "liability", type_key: "mortgage", name: "Mortgage", fields: { balance: 310000, monthlyPayment: 2100 } }),
    card: await mk({ type: "liability", type_key: "credit_card", name: "Visa", fields: { balance: 1200 } }),
  };
  links.liabilityAsset.push({ id: "la-1", liabilityProfileId: ids.mortgage, assetProfileId: ids.home, ownershipPercentage: 100, role: "collateral" });
}
afterEach(async () => { await h?.close(); });

describe("POST /api/relationships/move-liability", () => {
  it("moves the link to the other asset, keeps its id, and logs the move when a note is given", async () => {
    await boot();
    const r = await h.api("POST", "/api/relationships/move-liability", { linkId: "la-1", toAssetId: ids.cabin, note: "Refinanced against the cabin" });
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    expect(r.data).toMatchObject({ id: "la-1", liabilityProfileId: ids.mortgage, assetProfileId: ids.cabin });
    // The stored link: one row, same id, new asset.
    expect(links.liabilityAsset).toHaveLength(1);
    expect(links.liabilityAsset[0]).toMatchObject({ id: "la-1", assetProfileId: ids.cabin, liabilityProfileId: ids.mortgage });
    expect(links.history).toHaveLength(1);
    expect(links.history[0]).toMatchObject({
      linkKind: "liability_asset", linkId: "la-1", action: "move", subjectId: ids.mortgage,
      counterpartyId: ids.cabin, newValue: ids.cabin, changedBy: "user", note: "Refinanced against the cabin",
    });
    // The asset pages read the link the same way afterwards.
    expect((await h.api("GET", `/api/assets/${ids.cabin}/liabilities`)).data.map((l: any) => l.id)).toEqual(["la-1"]);
    expect((await h.api("GET", `/api/assets/${ids.home}/liabilities`)).data).toEqual([]);
  });

  it("refuses a request without both ids and writes nothing", async () => {
    await boot();
    for (const body of [{}, { linkId: "la-1" }, { toAssetId: ids.cabin }]) {
      const r = await h.api("POST", "/api/relationships/move-liability", body);
      expect(r.status).toBe(400);
    }
    expect(links.liabilityAsset[0].assetProfileId).toBe(ids.home);
    expect(links.history).toEqual([]);
  });

  it("answers 404 for an asset or a link that is not this account's, and leaves the link where it was", async () => {
    await boot();
    const noAsset = await h.api("POST", "/api/relationships/move-liability", { linkId: "la-1", toAssetId: "someone-elses-asset", note: "x" });
    expect(noAsset.status).toBe(404);
    const noLink = await h.api("POST", "/api/relationships/move-liability", { linkId: "not-a-link", toAssetId: ids.cabin, note: "x" });
    expect(noLink.status).toBe(404);
    expect(noLink.data.error).toBe("Link not found");
    expect(links.liabilityAsset).toEqual([{ id: "la-1", liabilityProfileId: ids.mortgage, assetProfileId: ids.home, ownershipPercentage: 100, role: "collateral" }]);
    expect(links.history).toEqual([]);
  });
});

describe("the ownership history", () => {
  const seedHistory = async () => {
    await boot();
    await h.mem.recordOwnershipHistory({ linkKind: "liability_asset", linkId: "la-1", subjectId: ids.mortgage, counterpartyId: ids.home, action: "create" });
    await h.mem.recordOwnershipHistory({ linkKind: "asset_party", linkId: "ap-1", subjectId: ids.home, counterpartyId: ids.jane, action: "create" });
    await h.mem.recordOwnershipHistory({ linkKind: "asset_party", linkId: "ap-2", subjectId: ids.cabin, counterpartyId: ids.self, action: "create" });
  };

  it("GET lists it newest first, narrowed to a subject, and bounds the limit", async () => {
    await seedHistory();
    const all = await h.api("GET", "/api/ownership-history");
    expect(all.status).toBe(200);
    expect(all.data.map((r: any) => r.id)).toEqual(["hist-3", "hist-2", "hist-1"]);
    const home = await h.api("GET", `/api/ownership-history?subjectId=${ids.home}`);
    expect(home.data.map((r: any) => r.id)).toEqual(["hist-2", "hist-1"]);
    expect((await h.api("GET", "/api/ownership-history?limit=1")).data.map((r: any) => r.id)).toEqual(["hist-3"]);
    // A limit that is not a number, or below one, never widens to "no limit" or zero rows.
    expect((await h.api("GET", "/api/ownership-history?limit=abc")).data).toHaveLength(3);
    expect((await h.api("GET", "/api/ownership-history?limit=-5")).data).toHaveLength(1);
  });

  it("a failed read is an error, not an empty history (Rule 7)", async () => {
    await seedHistory();
    links.failHistoryRead = true;
    const r = await h.api("GET", "/api/ownership-history");
    expect(r.status).toBe(500);
    expect(Array.isArray(r.data)).toBe(false);
  });

  it("DELETE removes that one entry; an unknown id is 404 and removes nothing", async () => {
    await seedHistory();
    const gone = await h.api("DELETE", "/api/ownership-history/hist-2");
    expect(gone.status).toBe(200);
    expect(gone.data).toEqual({ success: true });
    expect(links.history.map((r) => r.id)).toEqual(["hist-1", "hist-3"]);
    const again = await h.api("DELETE", "/api/ownership-history/hist-2");
    expect(again.status).toBe(404);
    expect(links.history.map((r) => r.id)).toEqual(["hist-1", "hist-3"]);
    // The read no longer lists it.
    expect((await h.api("GET", "/api/ownership-history")).data.map((r: any) => r.id)).toEqual(["hist-3", "hist-1"]);
  });
});

describe("GET /api/parties/:id/liabilities", () => {
  it("lists the debts a person is named on and the ones reached through an asset they own, with their share", async () => {
    await boot();
    links.liabilityParty.push({ id: "lp-1", liabilityProfileId: ids.card, partyProfileId: ids.jane, ownershipPercentage: 100, role: "borrower" });
    links.assetParty.push({ id: "ap-1", assetProfileId: ids.home, partyProfileId: ids.jane, ownershipPercentage: 50, role: "owner" });
    const r = await h.api("GET", `/api/parties/${ids.jane}/liabilities`);
    expect(r.status).toBe(200);
    expect(r.data).toHaveLength(2);
    const direct = r.data.find((x: any) => x.source === "direct");
    const via = r.data.find((x: any) => x.source === "via-asset");
    expect(direct).toMatchObject({ id: "lp-1", liabilityProfileId: ids.card, liability: { id: ids.card, name: "Visa", currentBalance: 1200 } });
    // Jane owns half the home; the mortgage is wholly secured by it.
    expect(via).toMatchObject({
      liabilityProfileId: ids.mortgage, partyProfileId: ids.jane, role: "propagated", viaAssetId: ids.home,
      viaAssetOwnership: 50, assetAllocation: 100, ownershipPercentage: 50,
      liability: { id: ids.mortgage, name: "Mortgage", currentBalance: 310000, monthlyPayment: 2100 },
    });
  });

  it("an asset the person holds no share of propagates nothing, and a link to a deleted debt is not listed", async () => {
    await boot();
    links.assetParty.push({ id: "ap-1", assetProfileId: ids.home, partyProfileId: ids.jane, ownershipPercentage: 0, role: "resident" });
    links.liabilityParty.push({ id: "lp-gone", liabilityProfileId: "deleted-debt", partyProfileId: ids.jane, ownershipPercentage: 100, role: "borrower" });
    const r = await h.api("GET", `/api/parties/${ids.jane}/liabilities`);
    expect(r.status).toBe(200);
    expect(r.data).toEqual([]);
  });

  it("a failed read of the person's own links is an error, not 'no debts' (Rule 7)", async () => {
    await boot();
    links.failDirectLinks = true;
    const r = await h.api("GET", `/api/parties/${ids.jane}/liabilities`);
    expect(r.status).toBe(500);
    expect(Array.isArray(r.data)).toBe(false);
  });
});

describe("GET /api/profiles/:id/edit-history", () => {
  const row = (id: number, profileId: string, at: string, source: string, changes: any[], extra: any = {}) =>
    ({ id, user_id: h.userId, action: "update", entity_type: "profile", entity_id: profileId, details: { changes }, source, created_at: at, ...extra });
  const change = { field: "fields.balance", label: "Balance", from: "310000", to: "305000" };

  it("lists this profile's recorded edits, newest first, and says who made each", async () => {
    await boot();
    sb.tables.audit_log = [
      row(1, ids.mortgage, "2026-11-01T10:00:00Z", "manual", [change]),
      row(2, ids.mortgage, "2026-11-03T10:00:00Z", "chat", [{ ...change, from: "305000", to: "300000" }]),
      row(3, ids.card, "2026-11-04T10:00:00Z", "manual", [change]),                                 // another profile
      row(4, ids.mortgage, "2026-11-05T10:00:00Z", "manual", [change], { user_id: "someone-else" }), // another account
      row(5, ids.mortgage, "2026-11-06T10:00:00Z", "manual", [change], { action: "create" }),        // not an edit
      row(6, ids.mortgage, "2026-11-07T10:00:00Z", "manual", [{ field: "x" }]),                      // a malformed diff
    ];
    const r = await h.api("GET", `/api/profiles/${ids.mortgage}/edit-history`);
    expect(r.status).toBe(200);
    expect(r.data).toEqual([
      { id: "edit-2", kind: "edit", action: "update", changedBy: "ai", changedAt: "2026-11-03T10:00:00Z", changes: [{ ...change, from: "305000", to: "300000" }] },
      { id: "edit-1", kind: "edit", action: "update", changedBy: "user", changedAt: "2026-11-01T10:00:00Z", changes: [change] },
    ]);
  });

  it("a profile that is not this account's is 404, before anything is read", async () => {
    await boot();
    const r = await h.api("GET", "/api/profiles/not-mine/edit-history");
    expect(r.status).toBe(404);
    expect(sb.log).toEqual([]);
  });

  it("a failed read is an error, not an empty history (Rule 7)", async () => {
    await boot();
    sb.fail.audit_log = { message: "connection reset" };
    const r = await h.api("GET", `/api/profiles/${ids.mortgage}/edit-history`);
    expect(r.status).toBe(500);
    expect(Array.isArray(r.data)).toBe(false);
  });
});
