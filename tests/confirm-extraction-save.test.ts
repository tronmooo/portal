// Integration test for POST /api/chat/confirm-extraction — the "save selected
// checklist fields to an asset profile" flow.
//
// Bug report 2026-07-27 (oil-change receipt): the user uploaded a receipt, the
// AI extracted it correctly and showed the review checklist, the user picked
// the vehicle profile and ticked specific fields, pressed save — and the fields
// never appeared on the vehicle. Root causes covered here:
//
//  1. The AI "field-destination-route" classifier silently vetoed the user's
//     explicit selections as "doc_only" — with a caller-supplied profile the
//     classifier must not run at all.
//  2. No key canonicalization on this path: `currentMileage` was written as a
//     brand-new key next to the existing `mileage`, so the profile showed
//     "Mileage 80000" AND "Current Mileage 69063" as two rows.
//  3. The route reported success without verifying the write.
//
// Scenario pinned by this test (per the report): extract a receipt, select
// EXACTLY THREE fields from the checklist, save to a vehicle asset, reload the
// profile, and verify exactly those three fields were saved — with mileage
// REPLACING every prior spelling (mileage / currentMileage / vehicles.mileage)
// instead of duplicating, and the replaced readings kept in _mileageHistory.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import express from "express";
import { createServer, type Server } from "http";
import { AddressInfo } from "net";

import { mergeFieldWrite, fieldIdentity } from "../shared/profile-field-identity";

const { stubState, stubStorage, aiTasks } = vi.hoisted(() => {
  const state = {
    profiles: new Map<string, any>(),
    documents: new Map<string, any>(),
    expenses: [] as any[],
    trackers: [] as any[],
  };
  const tasks: string[] = [];
  // Minimal storage stub: the methods confirm-extraction uses are real;
  // everything else is a permissive async no-op so unrelated route
  // registration code doesn't crash.
  const impl: any = {
    async getProfile(id: string) { return state.profiles.get(id); },
    async getProfiles() { return [...state.profiles.values()]; },
    async getProfilesLite() { return [...state.profiles.values()]; },
    async getAssetPartyLinks() { return []; },
    // Mirrors the real SupabaseStorage.updateProfile merge, including the
    // universal identity-aware write (mergeFieldWrite): incoming null/undefined
    // is a deletion intent, and every other key SUPERSEDES the other spellings
    // of the same field. Kept faithful on purpose — a stub that merges by exact
    // key would pass this suite while production diverged, which is precisely
    // how the "fields did not persist" bug reached a user.
    async updateProfile(id: string, patch: any) {
      const cur = state.profiles.get(id);
      if (!cur) return undefined;
      const incoming: Record<string, any> = {};
      const deletions: string[] = [];
      for (const [k, v] of Object.entries(patch.fields || {})) {
        if (v === null || v === undefined) deletions.push(k);
        else incoming[k] = v;
      }
      const write = mergeFieldWrite(cur.fields || {}, incoming);
      const fields: Record<string, any> = { ...write.fields };
      for (const k of write.superseded) delete fields[k];
      for (const k of deletions) delete fields[k];
      const updated = { ...cur, ...patch, fields };
      state.profiles.set(id, updated);
      return updated;
    },
    async getDocument(id: string) { return state.documents.get(id); },
    // Deleting a document removes its row; the AI-summary cache it clears is a preference write.
    async deleteDocument(id: string) { return state.documents.delete(id); },
    async setPreference(key: string, value: string) { ((state as any).prefs ??= new Map<string, string>()).set(key, value); },
    async updateDocument(id: string, patch: any) {
      const cur = state.documents.get(id);
      if (!cur) return undefined;
      const updated = { ...cur, ...patch };
      state.documents.set(id, updated);
      return updated;
    },
    async getExpenses() { return state.expenses; },
    async createExpense(data: any) {
      const row = { id: `exp-${state.expenses.length + 1}`, ...data };
      state.expenses.push(row);
      return row;
    },
    async linkProfileTo() { return undefined; },
    async propagateDocumentToAncestors() { return []; },
    // Enough tracker storage for the facts-vs-actions tests to be real: a
    // tracker action that silently no-ops would let the partition regression
    // pass for the wrong reason.
    async getTrackers() { return state.trackers; },
    async createTracker(data: any) {
      const row = { id: `trk-${state.trackers.length + 1}`, entries: [], ...data };
      state.trackers.push(row);
      return row;
    },
    async updateTracker(id: string, patch: any) {
      const t = state.trackers.find((x: any) => x.id === id);
      if (t) Object.assign(t, patch);
      return t;
    },
    async logEntry(data: any) {
      const t = state.trackers.find((x: any) => x.id === data.trackerId);
      if (!t) return undefined;
      const entry = { id: `e-${(t.entries || []).length + 1}`, ...data };
      t.entries = [...(t.entries || []), entry];
      return entry;
    },
  };
  const storage = strictDouble(impl, { name: "confirm-extraction-save", empty: ["getEvents", "getLiabilityProfileLinks"], noop: ["getDocumentMeta"] });
  return { stubState: state, stubStorage: storage, aiTasks: tasks };
});

vi.mock("../server/storage", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, storage: stubStorage };
});

// Record every AI decision task so the test can assert the field-destination
// classifier is NOT consulted when the user explicitly picked the profile.
vi.mock("../server/ai-decide", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    aiDecide: vi.fn(async (opts: any) => {
      aiTasks.push(opts.task);
      return { value: opts.fallback(), source: "fallback", durationMs: 0 };
    }),
    aiPickIndex: vi.fn(async (opts: any) => {
      aiTasks.push(opts.task);
      return { value: { index: -1, confidence: 0, reason: "" }, source: "fallback", durationMs: 0 };
    }),
  };
});

import { registerRoutes } from "../server/routes";

const vehicleProfile = () => ({
  id: "profile-crv",
  name: "Robert's Honda CR-V",
  type: "vehicle",
  fields: {
    make: "Honda", model: "CR-V", year: 2021, vin: "7FARW2H70ME032834",
    // The redundancy the bug report shows: three spellings of one odometer.
    mileage: 80000,
    currentMileage: 64442,
    vehicles: { mileage: 80000, licensePlate: "8YPJ480" },
    currentValue: 21400,
    // Legacy JSONB ownership pointer — the only ownership edge this fixture
    // carries (no parentProfileId, no asset_party_links), mirroring profiles
    // that predate the relational link table.
    ownerProfileId: "profile-self",
  },
  tags: [], notes: "",
});

const receiptDoc = () => ({
  id: "doc-receipt",
  name: "Oil Change Service Receipt",
  type: "vehicle_service_receipt",
  mimeType: "image/png",
  extractedData: {},
  linkedProfiles: [],
  tags: [],
});

describe("POST /api/chat/confirm-extraction", () => {
  let server: Server;
  let base: string;

  beforeEach(async () => {
    stubState.profiles.clear();
    stubState.documents.clear();
    stubState.expenses.length = 0;
    stubState.trackers.length = 0;
    aiTasks.length = 0;
    stubState.profiles.set("profile-crv", vehicleProfile());
    stubState.profiles.set("profile-self", { id: "profile-self", name: "Robert", type: "self", fields: {}, tags: [] });
    stubState.documents.set("doc-receipt", receiptDoc());

    const app = express();
    app.use(express.json());
    server = createServer(app);
    await registerRoutes(server, app);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    vi.unstubAllEnvs();
  });

  it("saves exactly the three selected checklist fields to the chosen vehicle, replacing mileage instead of duplicating it", async () => {
    const before = vehicleProfile().fields;

    const res = await fetch(`${base}/api/chat/confirm-extraction`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        extractionId: "doc-receipt",
        targetProfileId: "profile-crv",
        // Three fields ticked in the checklist — one wrapped {value,confidence}
        // to exercise unwrapping, one alias spelling to exercise canon.
        confirmedFields: [
          { key: "currentMileage", value: { value: 69063, confidence: 0.98 } },
          { key: "serviceDate", value: "2026-07-22" },
          { key: "oilType", value: "Kendall 0W20 GT-1 MAX Full Synthetic" },
        ],
        createCalendarEvents: [],
        trackerEntries: [],
      }),
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.success).toBe(true);
    expect(data.failures).toEqual([]);
    expect(data.saved.join("; ")).toContain("3 fields to Robert's Honda CR-V");

    // Reload the profile — the deliverable the user actually sees.
    const after = stubState.profiles.get("profile-crv").fields;

    // 1. Mileage REPLACED under the one canonical key…
    expect(after.mileage).toBe(69063);
    // …with every other spelling of the same field gone (no duplicate rows).
    expect(after).not.toHaveProperty("currentMileage");
    expect(after).not.toHaveProperty("odometer");
    expect(after.vehicles).not.toHaveProperty("mileage");
    // Untouched nested keys survive the group rewrite.
    expect(after.vehicles.licensePlate).toBe("8YPJ480");

    // 2. The other two selected fields are on the profile verbatim.
    expect(after.serviceDate).toBe("2026-07-22");
    expect(after.oilType).toBe("Kendall 0W20 GT-1 MAX Full Synthetic");

    // 3. EXACTLY those three fields changed — nothing else was added.
    const addedOrChanged = Object.keys(after).filter(
      (k) => !k.startsWith("_") && JSON.stringify(after[k]) !== JSON.stringify((before as any)[k])
    );
    expect(addedOrChanged.sort()).toEqual(["mileage", "oilType", "serviceDate", "vehicles"].sort());

    // 4. Replaced odometer readings are kept as history, not lost.
    const historyValues = (after._mileageHistory || []).map((h: any) => h.value);
    expect(historyValues).toContain(80000);
    expect(historyValues).toContain(64442);

    // 5. The document keeps all confirmed fields as source of truth.
    const doc = stubState.documents.get("doc-receipt");
    expect(doc.extractedData.currentMileage).toBe(69063);
    expect(doc.extractedData.serviceDate).toBe("2026-07-22");

    // 6. The user's explicit selection is authoritative: the AI field-
    //    destination classifier must never run (it used to silently veto
    //    receipt fields as "doc_only" and drop them from the save).
    expect(aiTasks).not.toContain("field-destination-route");

    // 7. Provenance: the profile records which document saved which fields,
    //    so deleting the document can remove exactly its contribution.
    const provenance = after._docFields?.["doc-receipt"];
    expect(provenance).toBeTruthy();
    expect(provenance.mileage).toBe(69063);
    expect(provenance.serviceDate).toBe("2026-07-22");
  });

  it("deleting the document removes the fields it saved — but keeps values the user edited since", async () => {
    // Save three fields from the receipt.
    await fetch(`${base}/api/chat/confirm-extraction`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        extractionId: "doc-receipt",
        targetProfileId: "profile-crv",
        confirmedFields: [
          { key: "currentMileage", value: 69063 },
          { key: "serviceDate", value: "2026-07-22" },
          { key: "oilType", value: "Kendall 0W20" },
        ],
        createCalendarEvents: [],
        trackerEntries: [],
      }),
    });
    // The user then hand-edits one of them.
    const crv = stubState.profiles.get("profile-crv");
    crv.fields.oilType = "Mobil 1 5W30 (user corrected)";

    const res = await fetch(`${base}/api/documents/doc-receipt`, { method: "DELETE" });
    expect(res.status).toBe(200);

    const after = stubState.profiles.get("profile-crv").fields;
    // Document-sourced values are gone…
    expect(after).not.toHaveProperty("mileage");
    expect(after).not.toHaveProperty("serviceDate");
    // …the user's own edit survives…
    expect(after.oilType).toBe("Mobil 1 5W30 (user corrected)");
    // …unrelated fields are untouched, and the provenance entry is cleared.
    expect(after.make).toBe("Honda");
    expect(after._docFields ?? {}).not.toHaveProperty("doc-receipt");
  });

  it("links a confirm-created expense to the ASSET only — the owner sees it by derivation, counted once", async () => {
    const res = await fetch(`${base}/api/chat/confirm-extraction`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        extractionId: "doc-receipt",
        targetProfileId: "profile-crv",
        confirmedFields: [{ key: "serviceDate", value: "2026-07-22" }],
        createCalendarEvents: [],
        trackerEntries: [],
        createExpense: {
          description: "Oil Change Service Receipt",
          amount: 118.14,
          category: "vehicle",
          date: "2026-07-22",
        },
      }),
    });
    expect(res.status).toBe(200);
    expect((await res.json()).success).toBe(true);
    expect(stubState.expenses).toHaveLength(1);
    // ONE row, ONE link (shared/cost-of-ownership.ts model): the expense
    // belongs to the Honda. Linking it to the owner as well is how costs get
    // double-attributed.
    expect(stubState.expenses[0].linkedProfiles).toEqual(["profile-crv"]);

    // The OWNER still sees it: /api/expenses?profileIds=<self> widens the
    // scope with the assets that person owns. The Honda's ownership here is
    // recorded only via the legacy fields.ownerProfileId pointer — the edge
    // real profiles carry when they predate the relational link table.
    const feed = await fetch(`${base}/api/expenses?profileIds=profile-self`).then((r) => r.json());
    const ids = (Array.isArray(feed) ? feed : []).map((e: any) => e.id);
    expect(ids).toContain(stubState.expenses[0].id);
    // Counted once — the widened feed returns the single row exactly once.
    expect(ids.filter((id: string) => id === stubState.expenses[0].id)).toHaveLength(1);
  });

  it("saves every ticked field even when no profile was explicitly chosen (auto-resolves, never AI-vetoes)", async () => {
    const res = await fetch(`${base}/api/chat/confirm-extraction`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        extractionId: "doc-receipt",
        // No targetProfileId — the server falls back to the self profile.
        confirmedFields: [
          { key: "insurer", value: "Progressive" },
          { key: "coverageType", value: "Full Coverage" },
        ],
        createCalendarEvents: [],
        trackerEntries: [],
      }),
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.success).toBe(true);
    const self = stubState.profiles.get("profile-self").fields;
    expect(self.insurer).toBe("Progressive");
    expect(self.coverageType).toBe("Full Coverage");
    // The field-destination AI classifier is gone from this path entirely —
    // ticked fields are saved deterministically on EVERY path.
    expect(aiTasks).not.toContain("field-destination-route");
  });

  it("folds alias spellings into the canonical key for any field, replacing instead of duplicating", async () => {
    const res = await fetch(`${base}/api/chat/confirm-extraction`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        extractionId: "doc-receipt",
        targetProfileId: "profile-crv",
        confirmedFields: [
          { key: "vehicleMake", value: "HONDA" },
          { key: "licensePlateNumber", value: "8YPJ480" },
        ],
        createCalendarEvents: [],
        trackerEntries: [],
      }),
    });
    expect(res.status).toBe(200);
    expect((await res.json()).success).toBe(true);

    const after = stubState.profiles.get("profile-crv").fields;
    // vehicleMake folded into the existing canonical `make` — one make field.
    expect(after.make).toBe("HONDA");
    expect(after).not.toHaveProperty("vehicleMake");
    // licensePlateNumber folded into `licensePlate`; the nested-group copy
    // (vehicles.licensePlate) was swept so exactly ONE plate remains.
    expect(after.licensePlate).toBe("8YPJ480");
    expect(after.vehicles).not.toHaveProperty("licensePlate");
  });

  it("reports a failure when fields were ticked but no profile could be resolved", async () => {
    stubState.profiles.delete("profile-self"); // no fallback available
    const res = await fetch(`${base}/api/chat/confirm-extraction`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        extractionId: "doc-receipt",
        confirmedFields: [{ key: "serviceDate", value: "2026-07-22" }],
        createCalendarEvents: [],
        trackerEntries: [],
      }),
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    // Not silent success: the response says the fields reached the document only.
    expect(data.success).toBe(false);
    expect(data.failures.join("; ")).toContain("document only");
  });

  it("names the specific fields that failed instead of claiming the whole save succeeded", async () => {
    // Wedge the verification: updates to THIS profile silently drop oilType,
    // simulating a backend that acknowledged the write but didn't persist it.
    const realUpdate = (stubStorage as any).updateProfile;
    (stubStorage as any).updateProfile = async (id: string, patch: any) => {
      if (patch?.fields) delete patch.fields.oilType;
      return realUpdate.call(stubStorage, id, patch);
    };
    try {
      const res = await fetch(`${base}/api/chat/confirm-extraction`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          extractionId: "doc-receipt",
          targetProfileId: "profile-crv",
          confirmedFields: [
            { key: "serviceDate", value: "2026-07-22" },
            { key: "oilType", value: "Kendall 0W20" },
          ],
          createCalendarEvents: [],
          trackerEntries: [],
        }),
      });
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.success).toBe(false);
      expect(data.failures.join("; ")).toContain("oilType");
      expect(data.failures.join("; ")).not.toContain("serviceDate");
      // The field that DID persist is still reported saved.
      expect(stubState.profiles.get("profile-crv").fields.serviceDate).toBe("2026-07-22");
    } finally {
      (stubStorage as any).updateProfile = realUpdate;
    }
  });

  it("does not create a duplicate expense when one with the same date and amount already exists", async () => {
    stubState.expenses.push({
      id: "exp-existing",
      description: "Oil Change Service Receipt - Oil Changers / Lube N Go",
      amount: 118.14,
      date: "2026-07-26",
      category: "vehicle",
    });
    const res = await fetch(`${base}/api/chat/confirm-extraction`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        extractionId: "doc-receipt",
        targetProfileId: "profile-crv",
        confirmedFields: [{ key: "serviceDate", value: "2026-07-22" }],
        createCalendarEvents: [],
        trackerEntries: [],
        createExpense: {
          description: "Oil change service receipt - transportation",
          amount: 118.14,
          category: "transportation",
          date: "2026-07-26",
        },
      }),
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.success).toBe(true);
    // Still exactly one expense — the confirm did not mint a twin.
    expect(stubState.expenses).toHaveLength(1);
    expect(data.saved.join("; ")).toContain("skipped duplicate");
  });

  // ═══ FACTS GET SAVED; ACTIONS GET PERFORMED (2026-08-26) ═══
  //
  // Selecting "Append 43,120 mi → Odometer tracker" used to DELETE the reading
  // from the vehicle: the row was withheld from the data path because an action
  // claimed it, and the tracker executor writes no profile fields. The fact and
  // the action are independent now — the row is only withheld when the claiming
  // action performs that exact field write.
  it("a selected tracker action logs the entry AND leaves the fact on the profile", async () => {
    const res = await fetch(`${base}/api/chat/confirm-extraction`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        extractionId: "doc-receipt",
        targetProfileId: "profile-crv",
        confirmedFields: [],
        createCalendarEvents: [],
        trackerEntries: [],
        items: [
          { id: "i-odo", key: "odometer", label: "Odometer", value: "43120",
            destination: "entity_field", destinationOptions: ["entity_field", "ignore"],
            selected: true, source: "field" },
        ],
        actions: [
          { id: "act-track-i-odo", operation: "APPEND", destination: "tracker",
            destinationOptions: ["tracker"],
            target: { kind: "tracker", id: null, name: "Odometer" },
            roles: [], title: "Add to Odometer — 43120 mi", factIds: [], itemIds: ["i-odo"],
            payload: { trackerName: "Odometer", values: { value: 43120 }, unit: "mi",
                       category: "custom", date: "2026-08-01", profileId: "profile-crv" },
            origin: "implied", selected: true, confidence: 0.9, warnings: [],
            stage: 2, dedupeKey: "k1", savable: true },
        ],
      }),
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.success).toBe(true);

    // The FACT is on the vehicle — under the canonical spelling, since this
    // profile already carries `mileage` and the two are one field.
    expect(stubState.profiles.get("profile-crv").fields.mileage).toBe(43120);
    // …and the ACTION ran too: a real tracker with a real entry.
    const odo = stubState.trackers.find((t: any) => /odometer/i.test(t.name));
    expect(odo).toBeTruthy();
    expect(odo.entries).toHaveLength(1);
    expect(odo.entries[0].values.value).toBe(43120);
    // The tracker is filed under the value's own category, not "health".
    expect(odo.category).toBe("custom");
  });

  it("deselecting the tracker action still saves the fact", async () => {
    const res = await fetch(`${base}/api/chat/confirm-extraction`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        extractionId: "doc-receipt",
        targetProfileId: "profile-crv",
        confirmedFields: [],
        createCalendarEvents: [],
        trackerEntries: [],
        items: [
          { id: "i-odo", key: "odometer", label: "Odometer", value: "43120",
            destination: "entity_field", destinationOptions: ["entity_field", "ignore"],
            selected: true, source: "field" },
        ],
        actions: [
          { id: "act-track-i-odo", operation: "APPEND", destination: "tracker",
            destinationOptions: ["tracker"],
            target: { kind: "tracker", id: null, name: "Odometer" },
            roles: [], title: "Add to Odometer", factIds: [], itemIds: ["i-odo"],
            payload: { trackerName: "Odometer", values: { value: 43120 }, unit: "mi" },
            origin: "implied", selected: false, confidence: 0.9, warnings: [],
            stage: 2, dedupeKey: "k1", savable: true },
        ],
      }),
    });
    expect(res.status).toBe(200);
    expect((await res.json()).success).toBe(true);
    expect(stubState.profiles.get("profile-crv").fields.mileage).toBe(43120);
    // Nothing was tracked — the user said no to that, and only to that.
    expect(stubState.trackers).toHaveLength(0);
  });

  // ═══ THE ASSET-DOCUMENT BUG (2026-08-26): "I press save and none of the
  // data was saved in the asset profile" ═══
  //
  // For a document filed under an asset, suggestDestination routes nearly
  // every field to `entity_field` / `entity_record` — the designed home for
  // entity data. The items switch had no case for either, so whenever those
  // rows travelled as loose items (the reasoner degraded, or the plan's
  // context action was unticked by a blocking conflict), the route reported
  // success while writing NOTHING to the asset the user picked.
  it("saves entity_field / entity_record items to the chosen asset profile", async () => {
    const res = await fetch(`${base}/api/chat/confirm-extraction`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        extractionId: "doc-receipt",
        targetProfileId: "profile-crv",
        confirmedFields: [],
        createCalendarEvents: [],
        trackerEntries: [],
        // Exactly what the review page sends for an asset document whose
        // reasoning degraded: loose items, entity destinations, all ticked.
        items: [
          { id: "i1", key: "serviceProvider", label: "Service Provider", value: "Oil Changers / Lube N Go", destination: "entity_field", destinationOptions: ["entity_field", "note", "ignore"], selected: true, source: "field" },
          { id: "i2", key: "oilType", label: "Oil Type", value: "Kendall 0W20 Full Synthetic", destination: "entity_field", destinationOptions: ["entity_field", "note", "ignore"], selected: true, source: "field" },
          { id: "i3", key: "policyNumber", label: "Policy Number", value: "SPI-24-87654321", destination: "entity_record", destinationOptions: ["entity_record", "note", "ignore"], selected: true, source: "field", group: "insurance" },
          // An unticked row and an ignore row must still stay off the profile.
          { id: "i4", key: "naicCode", label: "NAIC Code", value: "12345", destination: "entity_field", destinationOptions: ["entity_field", "ignore"], selected: false, source: "field" },
          { id: "i5", key: "barcodeValue", label: "Barcode", value: "X999", destination: "ignore", destinationOptions: ["ignore"], selected: true, source: "field" },
        ],
      }),
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.success).toBe(true);
    expect(data.failures).toEqual([]);

    const after = stubState.profiles.get("profile-crv").fields;
    expect(after.serviceProvider).toBe("Oil Changers / Lube N Go");
    expect(after.oilType).toBe("Kendall 0W20 Full Synthetic");
    expect(after.policyNumber).toBe("SPI-24-87654321");
    expect(after).not.toHaveProperty("naicCode");
    expect(after).not.toHaveProperty("barcodeValue");
    // The document keeps the data too — it is the source of truth.
    const doc = stubState.documents.get("doc-receipt").extractedData;
    expect(doc.serviceProvider).toBe("Oil Changers / Lube N Go");
  });
});

// ─── The 2026-08-20 report, driven through the real route ────────────────────
//
// "Saved with warnings — Some pieces didn't save: fields did not persist to
//  Jane Doe: address, issuing State", on a save that had in fact worked.
// A license card names one field under two spellings; writing the second
// nulled the first, and the exact-key verification called that a failure.
// This drives the actual HTTP endpoint, not the merge helpers.

describe("POST /api/chat/confirm-extraction — driver license (2026-08-20)", () => {
  let server: Server;
  let base: string;

  const personProfile = () => ({
    id: "profile-jane",
    name: "Jane Doe",
    type: "person",
    fields: { name: "Jane Doe" },
    tags: [], notes: "",
  });

  const licenseDoc = () => ({
    id: "doc-license",
    name: "Sample Driver License (Testing)",
    type: "drivers_license",
    mimeType: "image/png",
    extractedData: {},
    linkedProfiles: [],
    tags: [],
  });

  // Exactly the checklist from the screenshot: every row ticked, including
  // BOTH spellings the extractor produced for address and for state.
  const CONFIRMED = [
    { key: "city", value: "Readwood Harbor" },
    { key: "dateOfBirth", value: "1992-04-11" },
    { key: "expirationDate", value: "2030-03-21" },
    { key: "issueDate", value: "2024-03-21" },
    { key: "issuingState", value: "EX" },
    { key: "lastName", value: "Doe" },
    { key: "licenseClass", value: "C" },
    { key: "licenseNumber", value: "TEST-DL-4829-XJ1" },
    { key: "state", value: "EX" },
    { key: "streetAddress", value: "742 Pixel Loop, Unit 9" },
    { key: "address", value: "742 Pixel Loop, Unit 9" },
    { key: "zipCode", value: "90012" },
  ];

  beforeEach(async () => {
    stubState.profiles.clear();
    stubState.documents.clear();
    stubState.expenses.length = 0;
    aiTasks.length = 0;
    stubState.profiles.set("profile-jane", personProfile());
    stubState.documents.set("doc-license", licenseDoc());

    const app = express();
    app.use(express.json());
    server = createServer(app);
    await registerRoutes(server, app);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    vi.unstubAllEnvs();
  });

  const confirm = async () =>
    fetch(`${base}/api/chat/confirm-extraction`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        extractionId: "doc-license",
        targetProfileId: "profile-jane",
        confirmedFields: CONFIRMED,
        createCalendarEvents: [],
        trackerEntries: [],
      }),
    });

  it("confirms clean — no warning toast, no named failures", async () => {
    const res = await confirm();
    expect(res.status).toBe(200);
    const data = await res.json();
    // success:false + failures[] is exactly what rendered "Saved with warnings".
    expect(data.failures).toEqual([]);
    expect(data.success).toBe(true);
  });

  it("the address and the state are on the profile, stored once each", async () => {
    await confirm();
    const after = stubState.profiles.get("profile-jane").fields;

    const live = Object.entries(after).filter(([k, v]) => !k.startsWith("_") && v !== null);
    const byIdentity = (id: string) => live.filter(([k]) => fieldIdentity(k) === id);

    expect(byIdentity("address")).toHaveLength(1);
    expect(byIdentity("address")[0][1]).toBe("742 Pixel Loop, Unit 9");
    expect(byIdentity("licenseState")).toHaveLength(1);
    expect(byIdentity("licenseState")[0][1]).toBe("EX");
    expect(byIdentity("birthday")).toHaveLength(1);
    expect(byIdentity("license")[0][1]).toBe("TEST-DL-4829-XJ1");
  });

  it("confirming the same card twice changes nothing and still reports clean", async () => {
    await confirm();
    const first = JSON.stringify(stubState.profiles.get("profile-jane").fields);
    const res = await confirm();
    const data = await res.json();
    expect(data.failures).toEqual([]);
    expect(JSON.stringify(stubState.profiles.get("profile-jane").fields)).toBe(first);
  });

  it("deleting the document takes the license data back off the profile", async () => {
    await confirm();
    const del = await fetch(`${base}/api/documents/doc-license`, { method: "DELETE" });
    expect(del.status).toBe(200);

    const after = stubState.profiles.get("profile-jane").fields;
    const live = Object.entries(after).filter(([k, v]) => !k.startsWith("_") && v !== null);
    // The person survives; everything the license contributed is gone —
    // including the spellings the write superseded on the way in.
    expect(live).toEqual([["name", "Jane Doe"]]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// A person is not a filing cabinet (2026-09-17).
//
// A parking ticket belonging to "Sarah" was confirmed and its dueDate ended up
// as `fields.dueDate` on the user's OWN profile, rendering "DUE DATE
// 2026-09-25" on the Info page. Two defects: every ticked scalar was written
// onto whichever profile was resolved, and when the AI pick failed the route
// defaulted to the self profile even though the ticket named someone else.
describe("POST /api/chat/confirm-extraction — a parking ticket in someone else's name", () => {
  let server: Server;
  let base: string;

  const ticketDoc = () => ({
    id: "doc-ticket",
    name: "Parking Violation Notice",
    type: "parking_ticket",
    mimeType: "image/jpeg",
    extractedData: {},
    linkedProfiles: [],
    tags: [],
  });

  const TICKET_FIELDS = [
    { key: "violator", value: "Sarah Miller" },
    { key: "dueDate", value: "09/25/2026" },
    { key: "fineAmount", value: "$45.00" },
    { key: "citationNumber", value: "RV62045871" },
  ];

  const liveFields = (id: string) =>
    Object.entries(stubState.profiles.get(id).fields || {}).filter(([k, v]) => !k.startsWith("_") && v !== null);

  beforeEach(async () => {
    stubState.profiles.clear();
    stubState.documents.clear();
    stubState.expenses.length = 0;
    stubState.trackers.length = 0;
    aiTasks.length = 0;
    stubState.profiles.set("profile-alex", { id: "profile-alex", name: "Alex", type: "self", fields: {}, tags: [], notes: "" });
    stubState.documents.set("doc-ticket", ticketDoc());

    const app = express();
    app.use(express.json());
    server = createServer(app);
    await registerRoutes(server, app);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    vi.unstubAllEnvs();
  });

  const confirm = (body: Record<string, any> = {}) =>
    fetch(`${base}/api/chat/confirm-extraction`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        extractionId: "doc-ticket",
        confirmedFields: TICKET_FIELDS,
        createCalendarEvents: [],
        trackerEntries: [],
        ...body,
      }),
    });

  it("writes nothing onto Alex, keeps the due date on the document, and files the ticket under Sarah", async () => {
    stubState.profiles.set("profile-sarah", { id: "profile-sarah", name: "Sarah Miller", type: "person", fields: {}, tags: [], notes: "" });

    const res = await confirm();
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.failures).toEqual([]);
    expect(data.success).toBe(true);

    // Nothing about the ticket is a fact about Alex.
    expect(liveFields("profile-alex")).toEqual([]);
    // Nor about Sarah — the due date, the fine and the citation number
    // describe the ticket. The link is what makes it hers.
    expect(liveFields("profile-sarah")).toEqual([]);
    expect(data.saved.join("; ")).toContain("Kept on the document (not Sarah Miller)");

    // The document keeps everything, with the date in the one parseable form
    // the date-rule engine derives the calendar entry from.
    const doc = stubState.documents.get("doc-ticket");
    expect(doc.extractedData.dueDate).toBe("2026-09-25");
    expect(doc.extractedData.fineAmount).toBe("$45.00");
    expect(doc.extractedData.citationNumber).toBe("RV62045871");
    expect(doc.extractedData.violator).toBe("Sarah Miller");
  });

  it("the same ticket confirmed FOR Sarah by the caller still keeps its fields off her profile", async () => {
    stubState.profiles.set("profile-sarah", { id: "profile-sarah", name: "Sarah Miller", type: "person", fields: { phone: "555-0100" }, tags: [], notes: "" });

    const res = await confirm({ targetProfileId: "profile-sarah" });
    const data = await res.json();
    expect(data.failures).toEqual([]);
    expect(liveFields("profile-sarah")).toEqual([["phone", "555-0100"]]);
    expect(liveFields("profile-alex")).toEqual([]);
    expect(stubState.documents.get("doc-ticket").extractedData.dueDate).toBe("2026-09-25");
  });

  it("when no profile matches Sarah, nothing lands on self and the response says why", async () => {
    const res = await confirm();
    expect(res.status).toBe(200);
    const data = await res.json();

    expect(liveFields("profile-alex")).toEqual([]);
    const doc = stubState.documents.get("doc-ticket");
    expect(doc.extractedData.dueDate).toBe("2026-09-25");
    // Not silent: the fields are on the document only, and the reason is named.
    expect(data.success).toBe(false);
    expect(data.failures.join("; ")).toMatch(/no profile matches "Sarah Miller"/);
  });

  it("a document that names nobody still defaults to self, as it always did", async () => {
    const res = await confirm({
      confirmedFields: [
        { key: "insurer", value: "Progressive" },
        { key: "coverageType", value: "Full Coverage" },
      ],
    });
    const data = await res.json();
    expect(data.failures).toEqual([]);
    expect(stubState.profiles.get("profile-alex").fields.insurer).toBe("Progressive");
    expect(stubState.profiles.get("profile-alex").fields.coverageType).toBe("Full Coverage");
  });

  it("a person's own attributes on the same document still reach the person", async () => {
    stubState.profiles.set("profile-sarah", { id: "profile-sarah", name: "Sarah Miller", type: "person", fields: {}, tags: [], notes: "" });
    const res = await confirm({
      confirmedFields: [
        ...TICKET_FIELDS,
        { key: "dateOfBirth", value: "1988-03-14" },
        { key: "address", value: "742 Pixel Loop" },
      ],
    });
    const data = await res.json();
    expect(data.failures).toEqual([]);
    const sarah = stubState.profiles.get("profile-sarah").fields;
    expect(sarah.dateOfBirth).toBe("1988-03-14");
    expect(sarah.address).toBe("742 Pixel Loop");
    expect(sarah).not.toHaveProperty("dueDate");
    expect(sarah).not.toHaveProperty("fineAmount");
    expect(sarah).not.toHaveProperty("citationNumber");
    expect(liveFields("profile-alex")).toEqual([]);
  });
});
