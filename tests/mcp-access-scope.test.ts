// The storage-layer half of an MCP connection's permissions (server/mcp-access.ts):
// inside an MCP call the `storage` proxy refuses a write from a read-only call,
// and holds a profile-limited connection to its profiles' rows — whatever code
// path asked. Outside an MCP call nothing changes.
import { describe, it, expect } from "vitest";
import { storage, requestStorageContext } from "../server/storage";
import { runWithMcpAccess, isMcpAccessError, rowVisible, currentMcpAccess } from "../server/mcp-access";
import { sanitizeGrant } from "../shared/mcp-permissions";

const SELF = { id: "self", type: "self", name: "Me", fields: {} };
const ADA = { id: "ada", type: "person", name: "Ada", fields: {} };
const BRAM = { id: "bram", type: "person", name: "Bram", fields: {} };
const ADA_CAR = { id: "car", type: "vehicle", name: "Ada's car", fields: {}, parentProfileId: "ada" };

function fake() {
  const db = {
    profiles: [SELF, ADA, BRAM, ADA_CAR],
    tasks: [
      { id: "t-ada", title: "Ada task", linkedProfiles: ["ada"] },
      { id: "t-bram", title: "Bram task", linkedProfiles: ["bram"] },
      { id: "t-car", title: "Car task", linkedProfiles: ["car"] },
      { id: "t-mine", title: "My task", linkedProfiles: [] },
    ] as any[],
    trackers: [{ id: "tr-bram", name: "Bram weight", linkedProfiles: ["bram"] }, { id: "tr-ada", name: "Ada weight", linkedProfiles: ["ada"] }] as any[],
    entries: [] as any[],
    prefs: {} as Record<string, string>,
    ledger: [] as any[],
  };
  const impl: any = {
    getProfiles: async () => db.profiles,
    getProfile: async (id: string) => db.profiles.find((p) => p.id === id),
    getSelfProfile: async () => SELF,
    getAssetPartyLinks: async () => [],
    getTasks: async () => db.tasks,
    getTask: async (id: string) => db.tasks.find((t) => t.id === id),
    getTracker: async (id: string) => db.trackers.find((t) => t.id === id),
    getTrackers: async () => db.trackers,
    getPreference: async (k: string) => db.prefs[k] ?? null,
    search: async () => [{ _type: "task", ...db.tasks[1] }, { _type: "task", ...db.tasks[0] }, { _type: "profile", ...BRAM }],
    createTask: async (data: any) => { const row = { id: `t${db.tasks.length}`, ...data }; db.tasks.push(row); return row; },
    updateTask: async (id: string, patch: any) => { const t = db.tasks.find((x) => x.id === id); if (t) Object.assign(t, patch); return t; },
    deleteTask: async (id: string) => { db.tasks = db.tasks.filter((t) => t.id !== id); return true; },
    createProfile: async (data: any) => { const row = { id: `p${db.profiles.length}`, fields: {}, ...data }; db.profiles.push(row); return row; },
    logEntry: async (data: any) => { db.entries.push(data); return data; },
    setBudget: async () => ({ ok: true }),
    createAiActionLog: async (row: any) => { db.ledger.push(row); return row; },
    acquireUserLock: async () => true,
  };
  return { db, impl };
}
const inScope = <T,>(impl: any, scope: { readOnly: boolean; profileIds: string[] | null }, fn: () => Promise<T>) =>
  requestStorageContext.run(impl, () => runWithMcpAccess({ connectionId: "c1", ...scope }, fn));

describe("outside an MCP call", () => {
  it("the storage proxy is unchanged: reads are whole and writes go through", async () => {
    const { db, impl } = fake();
    await requestStorageContext.run(impl, async () => {
      expect(currentMcpAccess()).toBeUndefined();
      expect(await storage.getTasks()).toHaveLength(4);
      await storage.createTask({ title: "x" } as any);
    });
    expect(db.tasks).toHaveLength(5);
  });
});

describe("a read-only call", () => {
  it("cannot write through any storage method, and says so in a way the caller can tell apart", async () => {
    const { db, impl } = fake();
    await inScope(impl, { readOnly: true, profileIds: null }, async () => {
      expect(await storage.getTasks()).toHaveLength(4);
      for (const write of [
        () => storage.createTask({ title: "no" } as any),
        () => (storage as any).updateTask("t-ada", { title: "no" }),
        () => (storage as any).deleteTask("t-ada"),
        () => (storage as any).setBudget({ amount: 1 }),
        () => (storage as any).logEntry({ trackerId: "tr-ada", values: {} }),
      ]) {
        let thrown: unknown;
        try { await write(); } catch (e) { thrown = e; }
        expect(isMcpAccessError(thrown)).toBe(true);
        expect((thrown as any).code).toBe("MCP_READ_ONLY");
      }
      expect(currentMcpAccess()!.refused).toEqual(["createTask", "updateTask", "deleteTask", "setBudget", "logEntry"]);
      // The server's own bookkeeping about the call is not the person's data.
      await (storage as any).createAiActionLog({ tool: "x" });
    });
    expect(db.tasks.map((t) => t.title)).toEqual(["Ada task", "Bram task", "Car task", "My task"]);
    expect(db.entries).toEqual([]);
    expect(db.ledger).toHaveLength(1);
  });
});

describe("a connection limited to some profiles", () => {
  const limited = { readOnly: false, profileIds: ["ada"] };

  it("reads only their rows — and what they own — from lists, single rows and search", async () => {
    const { impl } = fake();
    await inScope(impl, limited, async () => {
      expect((await storage.getTasks()).map((t: any) => t.id)).toEqual(["t-ada", "t-car"]);
      expect((await storage.getProfiles()).map((p: any) => p.id)).toEqual(["ada", "car"]);
      expect(await (storage as any).getTask("t-bram")).toBeUndefined();
      expect((await (storage as any).getTask("t-ada")).id).toBe("t-ada");
      expect(await (storage as any).getProfile("bram")).toBeUndefined();
      expect((await storage.search("x")).map((r: any) => r.id)).toEqual(["t-ada"]);
      // A setting is not a row of anyone's records.
      expect(await storage.getPreference("anything")).toBeNull();
    });
  });

  it("the account holder's own (ownerless) rows are theirs, not the limited person's", async () => {
    const { impl } = fake();
    await inScope(impl, limited, async () => {
      expect((await storage.getTasks()).some((t: any) => t.id === "t-mine")).toBe(false);
    });
    await inScope(impl, { readOnly: false, profileIds: ["self"] }, async () => {
      expect((await storage.getTasks()).map((t: any) => t.id)).toEqual(["t-mine"]);
    });
  });

  it("cannot change or delete another profile's row, even by its id", async () => {
    const { db, impl } = fake();
    await inScope(impl, limited, async () => {
      for (const write of [() => (storage as any).updateTask("t-bram", { title: "hijacked" }), () => (storage as any).deleteTask("t-bram"), () => (storage as any).updateTask("t-mine", { title: "hijacked" })]) {
        let thrown: unknown;
        try { await write(); } catch (e) { thrown = e; }
        expect((thrown as any)?.code).toBe("MCP_PROFILE_NOT_ALLOWED");
      }
      await (storage as any).updateTask("t-ada", { title: "Ada task (edited)" });
    });
    expect(db.tasks.find((t) => t.id === "t-bram").title).toBe("Bram task");
    expect(db.tasks.find((t) => t.id === "t-mine").title).toBe("My task");
    expect(db.tasks.find((t) => t.id === "t-ada").title).toBe("Ada task (edited)");
  });

  it("cannot file a new row under another profile, hang one on another profile's row, or add a top-level person", async () => {
    const { db, impl } = fake();
    await inScope(impl, limited, async () => {
      const refused = async (fn: () => Promise<unknown>) => { try { await fn(); return null; } catch (e: any) { return e?.code; } };
      expect(await refused(() => storage.createTask({ title: "for bram", linkedProfiles: ["bram"] } as any))).toBe("MCP_PROFILE_NOT_ALLOWED");
      expect(await refused(() => storage.createTask({ title: "mixed", linkedProfiles: ["ada", "bram"] } as any))).toBe("MCP_PROFILE_NOT_ALLOWED");
      expect(await refused(() => (storage as any).logEntry({ trackerId: "tr-bram", values: { v: 1 } }))).toBe("MCP_PROFILE_NOT_ALLOWED");
      expect(await refused(() => (storage as any).createProfile({ type: "person", name: "Eve" }))).toBe("MCP_PROFILE_NOT_ALLOWED");
      expect(await refused(() => (storage as any).createProfile({ type: "vehicle", name: "Bram's bike", parentProfileId: "bram" }))).toBe("MCP_PROFILE_NOT_ALLOWED");
      // Account-wide records are not a limited connection's to change.
      expect(await refused(() => (storage as any).setBudget({ amount: 1 }))).toBe("MCP_PROFILE_NOT_ALLOWED");
      // Its own profiles: allowed.
      await storage.createTask({ title: "for ada", linkedProfiles: ["ada"] } as any);
      await storage.createTask({ title: "no owner named" } as any);
      await (storage as any).logEntry({ trackerId: "tr-ada", values: { v: 1 } });
      await (storage as any).createProfile({ type: "vehicle", name: "Ada's bike", parentProfileId: "ada" });
    });
    expect(db.tasks.map((t) => t.title)).not.toContain("for bram");
    expect(db.tasks.map((t) => t.title)).not.toContain("mixed");
    expect(db.entries).toEqual([{ trackerId: "tr-ada", values: { v: 1 } }]);
    expect(db.profiles.map((p) => p.name)).toEqual(["Me", "Ada", "Bram", "Ada's car", "Ada's bike"]);
  });

  it("a failed profile lookup refuses rather than showing everything", async () => {
    const { impl } = fake();
    impl.getProfiles = async () => { throw new Error("db down"); };
    await inScope(impl, limited, async () => {
      await expect(storage.getTasks()).rejects.toThrow();
    });
  });
});

describe("categories are held by the kind of each row (the verifier's findings, 2026-11-30)", () => {
  const LOAN = { id: "loan", type: "loan", name: "Zeta Loan", fields: { balance: 12000 } };
  const CAR = { id: "zcar", type: "vehicle", name: "Zeta Car", fields: {} };
  const world = () => {
    const f = fake();
    f.db.profiles.push(LOAN as any, CAR as any);
    const extra = {
      habits: [{ id: "h1", name: "Stretch", linkedProfiles: [] }] as any[],
      checkins: [] as string[],
      expenses: [{ id: "e1", description: "Rent", amount: 900, linkedProfiles: [] }] as any[],
    };
    f.db.trackers.push({ id: "tr-med", name: "Secretmed", category: "medication", fields: [], entries: [], linkedProfiles: [] }, { id: "tr-steps", name: "Steps", category: "fitness", fields: [], entries: [], linkedProfiles: [] });
    Object.assign(f.impl, {
      getHabits: async () => extra.habits,
      getExpenses: async () => extra.expenses,
      getMemories: async () => [{ id: "m1", content: "locker 42" }],
      checkinHabit: async (id: string) => { extra.checkins.push(id); return { id }; },
      updateProfile: async (id: string, patch: any) => { const p: any = f.db.profiles.find((x) => x.id === id); if (p) Object.assign(p, patch); return p; },
      mutateProfileFields: async (id: string, fields: any) => { const p: any = f.db.profiles.find((x) => x.id === id); if (p) p.fields = { ...p.fields, ...fields }; return p; },
      createExpense: async (data: any) => { extra.expenses.push(data); return data; },
      createTracker: async (data: any) => { const row = { id: `tr${f.db.trackers.length}`, fields: [], entries: [], ...data }; f.db.trackers.push(row); return row; },
      saveMemory: async () => ({ id: "m2" }),
      setPreference: async (k: string, v: string) => { f.db.prefs[k] = v; },
    });
    return { ...f, extra };
  };
  const as = <T,>(impl: any, cats: Record<string, string>, fn: () => Promise<T>) =>
    requestStorageContext.run(impl, () => runWithMcpAccess({ connectionId: "c1", readOnly: false, profileIds: null, grant: sanitizeGrant({ categories: cats, profiles: "all" }) }, fn));
  const code = async (fn: () => Promise<unknown>) => { try { await fn(); return null; } catch (e: any) { return e?.code ?? String(e); } };

  it("People-only cannot change a loan or a car by its row, whatever the tool called itself", async () => {
    const w = world();
    await as(w.impl, { people: "write" }, async () => {
      expect(await code(() => (storage as any).updateProfile("loan", { notes: "hijacked" }))).toBe("MCP_CATEGORY_NOT_ALLOWED");
      expect(await code(() => (storage as any).mutateProfileFields("loan", { balance: 777 }))).toBe("MCP_CATEGORY_NOT_ALLOWED");
      expect(await code(() => (storage as any).updateProfile("zcar", { notes: "hijacked" }))).toBe("MCP_CATEGORY_NOT_ALLOWED");
      // A profile about to be stored as an asset, whatever type the caller asked for.
      expect(await code(() => (storage as any).createProfile({ type: "asset", name: "Sneak" }))).toBe("MCP_CATEGORY_NOT_ALLOWED");
      // A row that cannot be read back is held to every profile category.
      expect(await code(() => (storage as any).updateProfile("no-such-id", { notes: "x" }))).toBe("MCP_CATEGORY_NOT_ALLOWED");
      await (storage as any).updateProfile("ada", { notes: "fine" });
      await (storage as any).createProfile({ type: "person", name: "Eve" });
    });
    expect((w.db.profiles.find((p) => p.id === "loan") as any).fields.balance).toBe(12000);
    expect((w.db.profiles.find((p) => p.id === "loan") as any).notes).toBeUndefined();
    expect(w.db.profiles.some((p) => p.name === "Sneak")).toBe(false);
    expect(w.db.profiles.some((p) => p.name === "Eve")).toBe(true);
  });

  it("a row cannot be CHANGED INTO another category: the write is held to what it is and what it would become (second round)", async () => {
    const w = world();
    Object.assign(w.impl, {
      updateTracker: async (id: string, patch: any) => { const t: any = w.db.trackers.find((x) => x.id === id); if (t) Object.assign(t, patch); return t; },
      updateTrackerEntry: async () => ({}),
    });
    await as(w.impl, { people: "full" }, async () => {
      for (const type of ["liability", "loan", "account", "subscription", "investment", "vehicle", "asset", "property", "weird"]) {
        expect(await code(() => (storage as any).updateProfile("ada", { type })), type).toBe("MCP_CATEGORY_NOT_ALLOWED");
      }
      await (storage as any).updateProfile("ada", { type: "pet" });
    });
    expect((w.db.profiles.find((p) => p.id === "ada") as any).type).toBe("pet");
    await as(w.impl, { assets: "full" }, async () => {
      expect(await code(() => (storage as any).updateProfile("zcar", { type: "person" }))).toBe("MCP_CATEGORY_NOT_ALLOWED");
    });
    // Trackers of every kind are one category now, so re-categorising one crosses nothing —
    // and a connection without that category cannot touch any tracker.
    await as(w.impl, { trackers: "full" }, async () => {
      await (storage as any).updateTracker("tr-steps", { category: "medication" });
      await (storage as any).logEntry({ trackerId: "tr-med", values: { dose: 1 } });
    });
    await as(w.impl, { tasks: "full", people: "full", finance: "full" }, async () => {
      expect(await code(() => (storage as any).updateTracker("tr-steps", { unit: "x" }))).toBe("MCP_CATEGORY_NOT_ALLOWED");
      expect(await code(() => (storage as any).logEntry({ trackerId: "tr-med", values: { dose: 2 } }))).toBe("MCP_CATEGORY_NOT_ALLOWED");
      expect(await storage.getTrackers()).toEqual([]);
    });
    expect(w.db.entries).toEqual([{ trackerId: "tr-med", values: { dose: 1 } }]);
  });

  it("who owns what is Assets; links between records of any kind need everything", async () => {
    const w = world();
    Object.assign(w.impl, { getAssetPartyLinks: async () => [{ id: "l1", assetId: "zcar", partyId: "ada" }], getEntityLinks: async () => [{ id: "x" }] });
    await as(w.impl, { people: "read" }, async () => {
      expect(await (storage as any).getAssetPartyLinks()).toEqual([]);
      expect(await (storage as any).getEntityLinks("task", "t")).toEqual([]);
    });
    await as(w.impl, { assets: "read" }, async () => {
      expect(await (storage as any).getAssetPartyLinks()).toHaveLength(1);
    });
  });

  it("Tasks-only cannot check in a habit, write an expense or a memory — and cannot even see them", async () => {
    const w = world();
    await as(w.impl, { tasks: "full" }, async () => {
      expect(await code(() => (storage as any).checkinHabit("h1"))).toBe("MCP_CATEGORY_NOT_ALLOWED");
      expect(await code(() => (storage as any).createExpense({ description: "x", amount: 1 }))).toBe("MCP_CATEGORY_NOT_ALLOWED");
      expect(await code(() => (storage as any).saveMemory({ content: "x" }))).toBe("MCP_CATEGORY_NOT_ALLOWED");
      expect(await (storage as any).getHabits()).toEqual([]);
      expect(await (storage as any).getExpenses()).toEqual([]);
      expect(await (storage as any).getMemories()).toEqual([]);
      expect(await storage.getTrackers()).toEqual([]);
      // Only the account holder's own profile stays, so a record can find its owner.
      expect((await storage.getProfiles()).map((p: any) => p.id)).toEqual(["self"]);
      expect(await (storage as any).getProfile("loan")).toBeUndefined();
      // Its own category is whole, and a setting is nobody's record.
      expect(await storage.getTasks()).toHaveLength(4);
      await storage.createTask({ title: "ok" } as any);
      await storage.setPreference("k", "v");
    });
    expect(w.extra.checkins).toEqual([]);
    expect(w.extra.expenses).toHaveLength(1);
  });

  it("Assets read-only sees owned things, never a debt; People read-only sees people, never things or debts", async () => {
    const w = world();
    await as(w.impl, { assets: "read" }, async () => {
      expect((await storage.getProfiles()).map((p: any) => p.id)).toEqual(["self", "car", "zcar"]);
      expect(await (storage as any).getProfile("loan")).toBeUndefined();
    });
    await as(w.impl, { people: "read" }, async () => {
      expect((await storage.getProfiles()).map((p: any) => p.id)).toEqual(["self", "ada", "bram"]);
    });
  });

  it("a create that answers with a row ALREADY there returns it only if the grant could read it (third round)", async () => {
    const w = world();
    // The storage layer reuses a profile or tracker of the same name: the fake does the same.
    w.impl.createProfile = async (data: any) => w.db.profiles.find((p) => p.name === data.name) ?? { id: "new", fields: {}, ...data };
    await as(w.impl, { people: "full" }, async () => {
      // Sent as a person; the row that comes back is the loan of that name.
      expect(await code(() => (storage as any).createProfile({ type: "person", name: "Zeta Loan" }))).toBe("MCP_CATEGORY_NOT_ALLOWED");
      expect((await (storage as any).createProfile({ type: "person", name: "Nobody Yet" })).name).toBe("Nobody Yet");
    });
  });

  it("a link to another kind of record needs that kind to be readable (fourth round: documents attached to an event)", async () => {
    const w = world();
    Object.assign(w.impl, { updateEvent: async (_id: string, patch: any) => patch, createEvent: async (data: any) => data });
    await as(w.impl, { calendar: "full" }, async () => {
      expect(await code(() => (storage as any).updateEvent("ev1", { linkedDocuments: ["d1"] }))).toBe("MCP_CATEGORY_NOT_ALLOWED");
      expect(await code(() => (storage as any).createEvent({ title: "x", linkedDocuments: ["d1"] }))).toBe("MCP_CATEGORY_NOT_ALLOWED");
      // Whatever shape the value takes.
      for (const v of [{ 0: "d1", length: 1 }, { 0: "d1" }, {}, "d1", [["d1"]], [{ id: "d1" }], 7, true]) {
        expect(await code(() => (storage as any).updateEvent("ev1", { linkedDocuments: v })), JSON.stringify(v)).toBe("MCP_CATEGORY_NOT_ALLOWED");
      }
      await (storage as any).updateEvent("ev1", { title: "fine", linkedDocuments: [] });
      await (storage as any).updateEvent("ev1", { title: "fine", linkedDocuments: null });
    });
    await as(w.impl, { calendar: "full", documents: "read" }, async () => {
      expect((await (storage as any).updateEvent("ev1", { linkedDocuments: ["d1"] })).linkedDocuments).toEqual(["d1"]);
    });
  });

  it("a debt's figures on a thing are a Finance write: an Assets-only connection cannot move the account's debt total (third round)", async () => {
    const w = world();
    await as(w.impl, { assets: "full" }, async () => {
      expect(await code(() => (storage as any).updateProfile("zcar", { fields: { balance: 15000 } }))).toBe("MCP_CATEGORY_NOT_ALLOWED");
      expect(await code(() => (storage as any).mutateProfileFields("zcar", { interestRate: 9 }))).toBe("MCP_CATEGORY_NOT_ALLOWED");
      expect(await code(() => (storage as any).createProfile({ type: "asset", name: "visa card", fields: { balance: 5000 } }))).toBe("MCP_CATEGORY_NOT_ALLOWED");
      await (storage as any).updateProfile("zcar", { fields: { currentValue: 9000, color: "red" } });
    });
    expect((w.db.profiles.find((p) => p.id === "zcar") as any).fields.balance).toBeUndefined();
  });

  it("a record is filed only under profiles the grant can read, wherever the id is sent (third round)", async () => {
    const w = world();
    await as(w.impl, { tasks: "full" }, async () => {
      expect(await code(() => storage.createTask({ title: "x", linkedProfiles: ["loan"] } as any))).toBe("MCP_CATEGORY_NOT_ALLOWED");
      expect(await code(() => (storage as any).updateTask("t-mine", { linkedProfiles: ["ada"] }))).toBe("MCP_CATEGORY_NOT_ALLOWED");
      // The account holder's own profile, or no owner named, is fine.
      await storage.createTask({ title: "mine", linkedProfiles: ["self"] } as any);
      await storage.createTask({ title: "nobody named" } as any);
    });
    await as(w.impl, { tasks: "full", people: "read" }, async () => {
      await (storage as any).updateTask("t-mine", { linkedProfiles: ["ada"] });
      expect(await code(() => (storage as any).updateTask("t-mine", { linkedProfiles: ["loan"] }))).toBe("MCP_CATEGORY_NOT_ALLOWED");
    });
    expect(w.db.tasks.find((t) => t.id === "t-mine").linkedProfiles).toEqual(["ada"]);
  });

  it("a grant for everything is not filtered or checked at all", async () => {
    const w = world();
    const all = Object.fromEntries(["tasks", "calendar", "finance", "assets", "trackers", "journal", "documents", "people"].map((c) => [c, "full"]));
    await as(w.impl, all, async () => {
      expect(await storage.getProfiles()).toHaveLength(6);
      expect(await (storage as any).getMemories()).toHaveLength(1);
      await (storage as any).checkinHabit("h1");
      await (storage as any).saveMemory({ content: "x" });
    });
    expect(w.extra.checkins).toEqual(["h1"]);
  });
});

describe("rowVisible", () => {
  const ctx = { selectedIds: ["ada"], allProfiles: [SELF, ADA, BRAM, ADA_CAR] as any, assetPartyLinks: [] };
  it("a row that names no profile passes only where rows are known to be of one kind", () => {
    expect(rowVisible({ id: "m", content: "a memory" }, ctx)).toBe(true);
    expect(rowVisible({ id: "m", content: "a memory" }, ctx, true)).toBe(false);
    expect(rowVisible({ id: "j", profileId: "bram" }, ctx)).toBe(false);
    expect(rowVisible({ id: "j", profileId: "ada" }, ctx)).toBe(true);
    expect(rowVisible("text", ctx)).toBe(true);
  });
});
