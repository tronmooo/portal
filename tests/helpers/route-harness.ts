// tests/helpers/route-harness.ts
//
// Boots the REAL Express app — `registerRoutes` from server/routes.ts, every
// middleware, every handler — against an in-memory storage double, and returns
// an `api()` helper that speaks HTTP to it over a loopback port.
//
// Why this exists: the QA report of 2026-07-29 found bugs in what the ROUTES do
// (an amount that was accepted, an expense filed against the wrong profile, a
// reminder written at the wrong hour, a mirror event that outlived its source).
// Testing the pure helpers those routes call proves the helpers are right, not
// that the routes call them. This harness closes that gap without needing
// Supabase: `server/storage.ts` resolves every call through an AsyncLocalStorage
// context, so a per-request `requestStorageContext.run()` swaps the whole
// backend for a fake that the test can read and assert against.

import express, { type Express } from "express";
import { createServer, type Server } from "http";
import type { AddressInfo } from "net";
import { requestStorageContext } from "../../server/storage";
import { registerRoutes } from "../../server/routes";
import { deleteProfileFields } from "../../shared/profile-field-identity";
import { pushdownSelection } from "../../shared/profile-filter";
import { DETAIL_DEFS_PREF, parseDefinitions, parseRecordDetails, parseRecordDetailsKey, recordDetailsKey } from "../../shared/record-details";

/** Every row the fake keeps, so assertions can read what the route wrote. */
export interface FakeDb {
  profiles: any[];
  liabilityPayments: any[];
  expenses: any[];
  incomes: any[];
  /** Paychecks (received payments of an income source). Optional, like trackers. */
  paychecks?: any[];
  obligations: any[];
  tasks: any[];
  events: any[];
  documents: any[];
  /** Trackers + their entries, for the tracker-entry value gate. Optional:
   *  several suites build a FakeDb literal of their own, and a required field
   *  here would leave `db.trackers` undefined inside the double. */
  trackers?: any[];
  /** Call counter for the binary-materializing read, so a test can prove the
   *  metadata route never touches it. */
  getDocumentCalls: number;
  /** Call counter for the per-user data-version bump, so a test can prove a
   *  read-only chat turn does NOT globally invalidate the dashboard caches. */
  bumpDataVersionCalls: number;
  domainVersions: Record<string, number>;
  /** The version lookup fails (a database under load): getDataVersions throws. */
  failDataVersions?: boolean;
  /** A slow version lookup: the map is read, then the answer waits on this. */
  holdDataVersions?: () => Promise<void>;
  lastBumpedDomains: string[];
  /** The preferences table (key → value), which record details live in. */
  preferences?: Record<string, string>;
  /** The strict preference read fails (a database under load). */
  failPreferenceReads?: boolean;
  /** audit_log rows (the MCP activity log). */
  auditLog?: any[];
  /** ai_action_log rows (the write ledger). */
  aiActions?: any[];
}

let seq = 0;
const id = (p: string) => `${p}-${++seq}`;
let harnessSeq = 0;

/**
 * A storage double covering the methods the routes under test touch.
 *
 * Unimplemented methods resolve to `[]` rather than throwing: `registerRoutes`
 * wires up hundreds of handlers and several middlewares, and a test for the
 * expense route must not fail because some unrelated cache-warm path called a
 * method nobody is asserting on. Anything a test actually depends on is
 * implemented explicitly below.
 */
export function makeFakeStorage(db: FakeDb) {
  const locks = new Map<string, number>();
  const impl: Record<string, any> = {
    _timezone: "America/Los_Angeles",

    // The catch-all proxy answers unknown methods with `[]`, which is TRUTHY —
    // and the response-cache read is `if (cached) return res.json(cached)`. So
    // every cached endpoint served an empty array to the first caller and every
    // caller after it. These two make the double behave like a cold cache.
    // Trackers: only implemented when a test seeds them (the default `[]` from
    // the catch-all proxy is what every other test still sees).
    getTrackers: async () => db.trackers || [],
    // The chat lanes create a tracker and then log into it by id; without a
    // real createTracker the follow-up logEntry found nothing and the turn
    // reported no mutation.
    createTracker: async (data: any) => {
      const row = { id: id("tracker"), entries: [], fields: [], linkedProfiles: [], ...data };
      (db.trackers ||= []).push(row);
      return row;
    },
    getTracker: async (id: string) => (db.trackers || []).find((t) => t.id === id),
    logEntry: async (data: any) => {
      const t = (db.trackers || []).find((x) => x.id === data.trackerId);
      if (!t) return undefined;
      const row = { id: id("entry"), timestamp: data.timestamp || new Date().toISOString(), values: data.values, notes: data.notes };
      t.entries = [...(t.entries || []), row];
      return row;
    },
    updateTrackerEntry: async (trackerId: string, entryId: string, patch: any) => {
      const t = (db.trackers || []).find((x) => x.id === trackerId);
      const e = (t?.entries || []).find((x: any) => x.id === entryId);
      if (!t || !e) return undefined;
      if (patch.values) e.values = { ...e.values, ...patch.values };
      if (patch.timestamp) e.timestamp = patch.timestamp;
      return e;
    },
    getResponseCache: async () => null,
    setResponseCache: async () => undefined,
    // Per-account lock (D261): a real map so two concurrent restores in a test contend like production.
    acquireUserLock: async (name: string, ttlMs: number) => { const held = locks.get(name); if (held !== undefined && held > Date.now() - ttlMs) return false; locks.set(name, Date.now()); return true; },
    releaseUserLock: async (name: string) => { locks.delete(name); },
    getDataVersion: async () => 0,

    // Preferences, and the record-detail methods built on them — the same
    // keys SupabaseStorage uses, so a test can read the stored rows.
    // audit_log: the MCP activity log (server/mcp-activity.ts).
    insertAuditLog: async (row: any) => { (db.auditLog ||= []).push({ ...row, id: id("audit"), createdAt: new Date(Date.now() + (db.auditLog || []).length).toISOString() }); },
    listAuditLog: async (opts: any) => (db.auditLog || [])
      .filter((r: any) => r.source === opts.source && (!opts.before || r.createdAt < opts.before)
        && Object.entries(opts.detailsEq || {}).every(([k, v]) => String(r.details?.[k] ?? "") === v))
      .sort((a: any, b: any) => b.createdAt.localeCompare(a.createdAt)).slice(0, opts.limit),
    // ai_action_log: the ledger a completed write leaves (idempotent replays).
    createAiActionLog: async (entry: any) => {
      const rows = (db.aiActions ||= []);
      if (entry.operationId) { const prior = rows.find((r: any) => r.operationId === entry.operationId); if (prior) return prior; }
      const row = { id: id("action"), createdAt: new Date().toISOString(), undoneAt: null, ...entry };
      rows.push(row);
      return row;
    },
    findAiActionByOperationId: async (operationId: string) => (db.aiActions || []).find((r: any) => r.operationId === operationId),
    getPreference: async (key: string) => (db.preferences ||= {})[key] ?? null,
    getPreferenceStrict: async (key: string) => { if (db.failPreferenceReads) throw new Error("preferences read failed"); return (db.preferences ||= {})[key] ?? null; },
    setPreference: async (key: string, value: string) => { (db.preferences ||= {})[key] = value; },
    deletePreference: async (key: string) => { delete (db.preferences ||= {})[key]; },
    getDetailDefinitions: async () => parseDefinitions((db.preferences ||= {})[DETAIL_DEFS_PREF] ?? null),
    saveDetailDefinitions: async (defs: any[]) => { (db.preferences ||= {})[DETAIL_DEFS_PREF] = JSON.stringify(defs); },
    getRecordDetails: async (t: string, rid: string) => parseRecordDetails((db.preferences ||= {})[recordDetailsKey(t, rid)] ?? null),
    saveRecordDetails: async (t: string, rid: string, rec: any) => {
      const prefs = (db.preferences ||= {});
      const key = recordDetailsKey(t, rid);
      if (Object.keys(rec.values || {}).length === 0) delete prefs[key];
      else prefs[key] = JSON.stringify(rec);
    },
    listRecordDetails: async () => Object.entries(db.preferences || {}).flatMap(([key, value]) => {
      const parsed = parseRecordDetailsKey(key);
      if (!parsed) return [];
      const details = parseRecordDetails(value);
      return Object.keys(details.values).length > 0 ? [{ ...parsed, details }] : [];
    }),

    bumpDataVersion: async () => {
      db.bumpDataVersionCalls++;
      return db.bumpDataVersionCalls;
    },

    // Per-domain versions (migration 20260825). A write bumps only the domains
    // it touched; an empty list means "could not classify", which moves the
    // account-wide epoch and therefore invalidates every cache key.
    getDataVersions: async () => {
      if (db.failDataVersions) throw new Error("version lookup failed");
      const read = { epoch: db.bumpDataVersionCalls, ...db.domainVersions };
      if (db.holdDataVersions) await db.holdDataVersions();
      return read;
    },
    bumpDataVersions: async (domains: string[] = []) => {
      db.bumpDataVersionCalls++;
      db.lastBumpedDomains = [...domains];
      for (const d of domains) db.domainVersions[d] = (db.domainVersions[d] || 0) + 1;
      return { epoch: domains.length === 0 ? db.bumpDataVersionCalls : 0, ...db.domainVersions };
    },

    // Liability payments: the reference case for post-write synchronization —
    // one call that writes a payment AND moves the balance on a profile row.
    liabilityPayments: undefined as any,
    getLiabilityPayments: async (liabilityProfileId: string) =>
      db.liabilityPayments.filter((p: any) => p.liabilityProfileId === liabilityProfileId),
    getRecentLiabilityPayments: async (limit = 10) => db.liabilityPayments.slice(-limit).reverse(),
    createLiabilityPayment: async (data: any) => {
      const row = { id: id("pay"), createdAt: new Date().toISOString(), ...data };
      db.liabilityPayments.push(row);
      return row;
    },

    getProfiles: async () => db.profiles,
    getProfilesLite: async () => db.profiles,
    getProfile: async (pid: string) => db.profiles.find(p => p.id === pid),
    // The profile page's payload, minimally: the row with empty related lists.
    getProfileDetail: async (pid: string) => {
      const p = db.profiles.find((x: any) => x.id === pid);
      return p ? { ...p, fields: p.fields || {}, tags: p.tags || [], relatedDocuments: [], relatedExpenses: [], relatedTrackers: [], relatedTasks: [], relatedEvents: [], relatedJournal: [], relatedObligations: [], relatedHabits: [], childProfiles: [] } : undefined;
    },
    linkProfileTo: async () => true,
    createProfile: async (data: any) => {
      const row = { id: id("prof"), fields: {}, tags: [], documents: [], ...data };
      db.profiles.push(row);
      return row;
    },
    // Deliberately a SHALLOW merge of `fields`, mirroring what the real storage
    // does for a partial field patch — a route that means to add one field must
    // not have the double do the merging work the route is being tested for.
    // Parity with both real storages: the seeded Self, or undefined. (The
    // catch-all proxy used to answer `[]`, a truthy value with no id.)
    getSelfProfile: async () => db.profiles.find(p => p.type === "self"),
    // Parity with SupabaseStorage: the patch is computed from the row as it is.
    mutateProfileFields: async (pid: string, fn: (fresh: any) => any) => {
      const row = db.profiles.find(p => p.id === pid);
      if (!row) return undefined;
      const patch = fn(structuredClone(row));
      return patch ? impl.updateProfile(pid, patch) : row;
    },
    updateProfile: async (pid: string, patch: any) => {
      const row = db.profiles.find(p => p.id === pid);
      if (!row) return undefined;
      // `fieldsToDelete` is a write-only DELETION HINT, not a column — both
      // real storages apply it and neither stores it. The double used to
      // Object.assign it straight onto the row, so a route that correctly
      // asked for a field to be removed looked like it had done nothing (and
      // left a `fieldsToDelete` array sitting on the profile).
      const { fieldsToDelete, fieldPathsToDelete, ...rest } = patch;
      const merged = patch.fields ? { ...(row.fields || {}), ...patch.fields } : row.fields;
      const fields = (fieldsToDelete?.length || fieldPathsToDelete?.length)
        ? deleteProfileFields(merged || {}, fieldsToDelete, fieldPathsToDelete).fields
        : merged;
      Object.assign(row, rest, { fields });
      return row;
    },

    // A real cascade, in miniature. DELETE /api/profiles/:id is now reachable
    // from the Info tab, and its whole promise is that the profile's data goes
    // with it — so the double has to actually remove rows, not answer `true`.
    // Same rule the storages follow: a row this profile SOLELY owns is
    // deleted; a co-owned row keeps its place and just loses this owner.
    deleteProfile: async (pid: string) => {
      const row = db.profiles.find(p => p.id === pid);
      if (!row) return false;
      const owned = (r: any) => Array.isArray(r?.linkedProfiles) && r.linkedProfiles.includes(pid);
      const sweep = (rows: any[]) => rows.flatMap((r: any) => {
        if (!owned(r)) return [r];
        if (r.linkedProfiles.length <= 1) return [];
        return [{ ...r, linkedProfiles: r.linkedProfiles.filter((x: string) => x !== pid) }];
      });
      db.expenses = sweep(db.expenses);
      db.tasks = sweep(db.tasks);
      db.events = sweep(db.events);
      db.documents = sweep(db.documents);
      db.incomes = sweep(db.incomes);
      // Child profiles (a person's vehicle, say) cascade too.
      const children = db.profiles.filter(p => p.parentProfileId === pid).map(p => p.id);
      db.profiles = db.profiles.filter(p => p.id !== pid && !children.includes(p.id));
      return true;
    },

    // An empty dashboard payload with every list present (briefingFacts
    // refuses a missing list), for routes that read it before anything else.
    getDashboardEnhanced: async () => ({ financeSnapshot: { upcomingBills: [] }, todaysEvents: [] }),
    getExpenses: async () => db.expenses,
    // As the real storages: the request's key names the row (the same key is
    // the same expense, answered with the first row); the control keys are
    // never stored.
    createExpense: async (data: any) => {
      const { __requestId, __operationId, __allowDuplicate, ...rest } = data;
      const key = __requestId || __operationId;
      const rid = key ? `exp-key-${key}` : id("exp");
      const first = key ? db.expenses.find(e => e.id === rid) : undefined;
      if (first) return { ...first, __replayed: true };
      const row = { id: rid, createdAt: new Date().toISOString(), ...rest };
      db.expenses.push(row);
      return row;
    },
    updateExpense: async (rid: string, patch: any) => {
      const row = db.expenses.find(e => e.id === rid);
      if (!row) return undefined;
      Object.assign(row, patch);
      return row;
    },
    deleteExpense: async (rid: string) => {
      db.expenses = db.expenses.filter(e => e.id !== rid);
      return true;
    },

    getIncomes: async () => db.incomes,
    createIncome: async (data: any) => {
      const { __requestId, __operationId, __allowDuplicate, ...rest } = data;
      const key = __requestId || __operationId;
      const rid = key ? `inc-key-${key}` : id("inc");
      const first = key ? db.incomes.find(i => i.id === rid) : undefined;
      if (first) return { ...first, __replayed: true };
      const row = { id: rid, ...rest };
      db.incomes.push(row);
      return row;
    },
    updateIncome: async (rid: string, patch: any) => {
      const row = db.incomes.find(i => i.id === rid);
      if (!row) return undefined;
      Object.assign(row, patch);
      return { ...row };
    },

    getPaychecks: async () => (db.paychecks ||= []),
    createPaycheck: async (data: any) => {
      const row = { id: id("pc"), confirmed: false, ...data };
      (db.paychecks ||= []).push(row);
      return row;
    },
    confirmPaycheck: async (rid: string, actual?: number, receivedDate?: string) => {
      const row = (db.paychecks ||= []).find(p => p.id === rid);
      if (!row) return undefined;
      Object.assign(row, { confirmed: true, received_date: receivedDate || new Date().toISOString().slice(0, 10) }, actual != null ? { actual_amount: actual } : {});
      return { ...row };
    },
    deletePaycheck: async (rid: string) => {
      const n = (db.paychecks ||= []).length;
      db.paychecks = db.paychecks.filter(p => p.id !== rid);
      return db.paychecks.length < n;
    },

    getObligations: async () => db.obligations,
    getObligation: async (rid: string) => db.obligations.find(o => o.id === rid),
    createObligation: async (data: any) => {
      const row = { id: id("obl"), ...data };
      db.obligations.push(row);
      return row;
    },
    materializeObligationOccurrences: async () => [],

    getTasks: async () => db.tasks,
    getTask: async (rid: string) => db.tasks.find(t => t.id === rid),
    createTask: async (data: any) => {
      const row = { id: id("task"), status: "todo", ...data };
      db.tasks.push(row);
      return row;
    },
    updateTask: async (rid: string, patch: any) => {
      const row = db.tasks.find(t => t.id === rid);
      if (!row) return undefined;
      Object.assign(row, patch);
      return row;
    },
    deleteTask: async (rid: string) => {
      const before = db.tasks.length;
      db.tasks = db.tasks.filter(t => t.id !== rid);
      return db.tasks.length < before;
    },

    getEvents: async () => db.events,
    getEvent: async (rid: string) => db.events.find(e => e.id === rid),
    createEvent: async (data: any) => {
      const row = { id: id("ev"), tags: [], linkedProfiles: [], ...data };
      db.events.push(row);
      return row;
    },
    updateEvent: async (rid: string, patch: any) => {
      const row = db.events.find(e => e.id === rid);
      if (!row) return undefined;
      Object.assign(row, patch);
      return row;
    },
    deleteEvent: async (rid: string) => {
      const before = db.events.length;
      db.events = db.events.filter(e => e.id !== rid);
      return db.events.length < before;
    },

    // Documents. getDocument() is the expensive read (in production it
    // downloads the object out of Supabase Storage and base64-encodes it), so
    // it counts its calls — /api/documents/:id must never reach for it.
    getDocuments: async () => db.documents.map(d => ({ ...d, fileData: "" })),
    // Mirrors SupabaseStorage.getDocumentsPage: containment on the selection
    // widened by SupabaseStorage.pushdownIds (owner chain + co-ownership; no
    // orphan rule) — see shared/profile-filter.pushdownSelection.
    getDocumentsPage: async function (this: any, opts?: { profileIds?: string[]; limit?: number; offset?: number }) {
      const raw = (opts?.profileIds || []).filter(Boolean);
      const linksRes = raw.length > 0 ? await this?.getAssetPartyLinks?.() : [];
      const ids = raw.length > 0
        ? pushdownSelection({ selectedIds: raw, allProfiles: db.profiles, assetPartyLinks: Array.isArray(linksRes) ? linksRes : [] })
        : raw;
      let all = db.documents.map(d => ({ ...d, fileData: "" }));
      if (ids.length > 0) all = all.filter((d: any) => (d.linkedProfiles || []).some((x: string) => ids.includes(x)));
      const offset = Math.max(opts?.offset ?? 0, 0);
      const rows = opts?.limit != null ? all.slice(offset, offset + Math.max(opts.limit, 1)) : all.slice(offset);
      return { rows, total: all.length };
    },
    getDocument: async (rid: string) => {
      db.getDocumentCalls++;
      return db.documents.find(d => d.id === rid);
    },
    getDocumentMeta: async (rid: string) => {
      const row = db.documents.find(d => d.id === rid);
      if (!row) return undefined;
      const { fileData, ...meta } = row;
      return { ...meta, hasFile: !!fileData && String(fileData).length > 0 };
    },
    getDocumentFile: async (rid: string) => {
      const row = db.documents.find(d => d.id === rid);
      if (!row || !row.fileData) return undefined;
      const buffer = Buffer.from(String(row.fileData), "base64");
      return {
        buffer,
        mimeType: row.mimeType || "application/octet-stream",
        name: row.name || "document",
        version: `${row.updatedAt || row.createdAt || ""}-${buffer.length}`,
        userId: row.userId,
      };
    },
    // Mirrors SupabaseStorage.getDocumentDelivery: a storagePath means the
    // bytes live on the storage CDN and the route should 302 to a signed URL
    // (the phone-sized `.prev.jpg` variant when preview is requested for an
    // image); legacy base64 rows serve through the buffer path.
    getDocumentDelivery: async (rid: string, opts?: { preview?: boolean }) => {
      const row = db.documents.find(d => d.id === rid);
      if (!row) return undefined;
      if (row.storagePath) {
        const preview = !!opts?.preview && /^image\//i.test(row.mimeType || "");
        const objectPath = preview ? `${row.storagePath}.prev.jpg` : row.storagePath;
        return {
          mode: "redirect" as const,
          url: `https://storage.example.test/${objectPath}?signed=1`,
          mimeType: preview ? "image/jpeg" : (row.mimeType || "application/octet-stream"),
          name: row.name || "document",
          version: `${row.updatedAt || row.createdAt || ""}${preview ? "-p" : "-r"}`,
          userId: row.userId,
        };
      }
      const file = await impl.getDocumentFile(rid);
      return file ? { mode: "buffer" as const, ...file } : undefined;
    },
    updateDocument: async (rid: string, patch: any) => {
      const row = db.documents.find(d => d.id === rid);
      if (!row) return undefined;
      Object.assign(row, patch);
      return row;
    },
    createDocument: async (data: any) => {
      const row = { id: id("doc"), extractedData: {}, linkedProfiles: [], tags: [], type: "other", ...data };
      db.documents.push(row);
      return row;
    },
    deleteDocument: async (rid: string) => {
      const before = db.documents.length;
      db.documents = db.documents.filter(d => d.id !== rid);
      return db.documents.length < before;
    },

    // The unified timeline, run through the same shared engine the real
    // storages use. Without it every calendar assertion here would pass
    // against an empty array — the failure mode this whole harness exists to
    // avoid. Kept deliberately thin: events, tasks and the Date Rule pass,
    // which is what the date tests read.
    getCalendarTimeline: async (startDate: string, endDate: string) => {
      const { rulesFromAll, seriesFromDateRules } = await import("../../shared/date-rules");
      const { generateSeriesOccurrences } = await import("../../shared/calendar-occurrences");
      const todayISO = new Date().toLocaleDateString("en-CA");
      const { seriesFromEvents } = await import("../../shared/calendar-adapters");
      const rulesForShadowing = rulesFromAll({ profiles: db.profiles, documents: db.documents });
      // Same suppression both storages apply: a standalone event an older
      // extraction wrote beside a document's own date is a copy of it.
      const shadowEventIds = new Set(
        seriesFromEvents(db.events as any[], {
          ruledDocumentDates: new Set(
            rulesForShadowing.filter(r => r.sourceEntityType === "document")
              .map(r => `${r.sourceEntityId}@${r.date}`),
          ),
        }).filter(x => x.shadow).map(x => x.source.id),
      );
      const items: any[] = [];
      for (const ev of db.events) {
        if (shadowEventIds.has(ev.id)) continue;
        const d = String(ev.date || "").slice(0, 10);
        if (d >= startDate && d <= endDate) {
          items.push({ id: `event-${ev.id}-${d}`, type: "event", title: ev.title, date: d,
            linkedProfiles: ev.linkedProfiles || [], sourceId: ev.id, meta: { tags: ev.tags } });
        }
      }
      for (const ser of seriesFromDateRules(rulesForShadowing)) {
        const { daysBetweenISO } = await import("../../shared/date-rules");
        for (const occ of generateSeriesOccurrences(ser, {
          todayISO,
          horizonDays: Math.max(366 * 12, daysBetweenISO(todayISO, endDate) + 1),
          lookbackDays: Math.max(0, daysBetweenISO(startDate, todayISO) + 1),
          cap: 400,
        })) {
          if (occ.date < startDate || occ.date > endDate) continue;
          items.push({ id: `${ser.id}-${occ.date}`, type: "event", title: ser.title, date: occ.date,
            linkedProfiles: ser.source.ownerIds || [], sourceId: ser.source.id,
            meta: { kind: ser.kind, ruleId: ser.id.replace(/^rule:/, "") } });
        }
      }
      return items.sort((a, b) => a.date.localeCompare(b.date));
    },

  };

  // What this fake does NOT hold, said out loud. Each of these used to be
  // answered by a catch-all ("unknown read → []"), together with every method
  // nobody had thought about: a route calling a new or renamed storage method
  // passed its test on an empty answer, and a write the fake did not model
  // "succeeded" without storing anything (docs/architecture, finding F92).
  const declaredEmpty: Record<string, () => any> = {
    // per-request memo and response-cache housekeeping: nothing to do here
    clearRequestMemo: () => undefined, enableRequestMemo: () => undefined, disableRequestMemo: () => undefined,
    cleanupResponseCache: () => undefined, sweepResponseCache: () => undefined,
    // lists this fake has no rows for
    getLiabilityProfileLinks: () => [], getAssetPartyLinks: () => [], getLiabilityAssetLinks: () => [],
    getLiabilityAssetLinksForAsset: () => [], getHabits: () => [], getMemories: () => [], recallMemory: () => [],
    getJournalEntries: () => [], getGoals: () => [], getDomains: () => [], getArtifacts: () => [],
    getCaptures: () => [], listAssetValuations: () => [], search: () => [],
    getAllBudgets: () => ({}), getBudgets: () => ({}),
    // no recurring task in this fake is behind its schedule
    repairRecurringTasks: () => ({ advanced: 0, ended: 0 }),
    reopenFinishedRoutines: () => 0,
  };
  // Single-row reads answer from the rows this fake really holds (a read-back
  // that "found" [] once passed every write verification).
  if (!("getTrackerEntry" in impl)) impl.getTrackerEntry = async (entryId: string) => {
    for (const t of (db.trackers || []) as any[]) { const e = (t.entries || []).find((x: any) => x.id === entryId); if (e) return e; }
    return undefined;
  };
  if (!("getExpense" in impl)) impl.getExpense = async (expenseId: string) => (db.expenses || []).find((x: any) => x.id === expenseId);
  // Captures: kept, so a route that files one can be read back.
  const captures: any[] = [];
  if (!("createCapture" in impl)) impl.createCapture = async (c: any) => { const row = { id: `cap-${captures.length + 1}`, ...c }; captures.push(row); return row; };
  for (const [k, fn] of Object.entries(declaredEmpty)) if (!(k in impl)) impl[k] = async () => fn();

  return new Proxy(impl, {
    get(target, prop: string) {
      if (prop in target) return target[prop];
      if (typeof prop !== "string" || prop === "then" || prop === "toJSON") return undefined;
      // Anything else is not modelled: calling it FAILS the test. Add the
      // method to the fake (or to declaredEmpty when "none" is the truth).
      return async () => { throw new Error(`route-harness: storage.${prop}() is not modelled by this fake — add it to tests/helpers/route-harness.ts`); };
    },
    set(target, prop: string, value) { target[prop] = value; return true; },
  });
}

export interface Harness {
  db: FakeDb;
  /** HTTP call against the booted app. `headers` go on the wire verbatim.
   *  `opts.redirect: "manual"` lets a test observe a 302 instead of following it. */
  api: (method: string, path: string, body?: any, headers?: Record<string, string>, opts?: { redirect?: RequestRedirect }) =>
    Promise<{ status: number; ok: boolean; data: any; headers: Record<string, string> }>;
  /** The loopback address the app listens on, for a client that speaks HTTP itself. */
  base: string;
  close: () => Promise<void>;
}

export async function startHarness(seed: Partial<FakeDb> = {}): Promise<Harness> {
  const db: FakeDb = {
    profiles: [], liabilityPayments: [], expenses: [], incomes: [], obligations: [],
    tasks: [], events: [], documents: [], trackers: [], getDocumentCalls: 0,
    bumpDataVersionCalls: 0, domainVersions: {}, lastBumpedDomains: [], ...seed,
  };
  const storage = makeFakeStorage(db);

  const app: Express = express();
  app.use(express.json());
  // As in server/vercel-entry.ts: OAuth's token endpoint is posted as a form.
  app.use(express.urlencoded({ extended: false }));
  // Stand in for server/index.ts's authMiddleware: give every request a user
  // and bind the fake storage for the duration of the request, exactly the way
  // the real per-request scoped storage is bound in production.
  // A DISTINCT user per harness. server/routes.ts keeps its response cache in a
  // module-level Map keyed by user + data version, and that module is loaded
  // once for the whole test file — so a shared "test-user" let one test's
  // cached calendar be served to the next one, which is how a profile with no
  // date of birth came back with a birthday on it.
  const userId = `test-user-${++harnessSeq}`;
  app.use((req, _res, next) => {
    (req as any).userId = userId;
    requestStorageContext.run(storage as any, () => next());
  });

  const httpServer: Server = createServer(app);
  await registerRoutes(httpServer, app);
  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const port = (httpServer.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;

  const api: Harness["api"] = async (method, path, body, headers = {}, opts = {}) => {
    const r = await fetch(`${base}${path}`, {
      method,
      headers: { "Content-Type": "application/json", "X-Timezone": "America/Los_Angeles", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
      ...(opts.redirect ? { redirect: opts.redirect } : {}),
    });
    const text = await r.text();
    let data: any = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    const responseHeaders: Record<string, string> = {};
    r.headers.forEach((v, k) => { responseHeaders[k] = v; });
    return { status: r.status, ok: r.ok, data, headers: responseHeaders };
  };

  return {
    db,
    api,
    base,
    close: () => new Promise<void>((resolve) => httpServer.close(() => resolve())),
  };
}
