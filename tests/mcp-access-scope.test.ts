// The storage-layer half of an MCP connection's permissions (server/mcp-access.ts):
// inside an MCP call the `storage` proxy refuses a write from a read-only call,
// and holds a profile-limited connection to its profiles' rows — whatever code
// path asked. Outside an MCP call nothing changes.
import { describe, it, expect } from "vitest";
import { storage, requestStorageContext } from "../server/storage";
import { runWithMcpAccess, isMcpAccessError, rowVisible, currentMcpAccess } from "../server/mcp-access";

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
