// ── The storage-layer half of an MCP connection's permissions ───────────────
// The MCP server decides, per tool call, whether a connection's grant allows
// it (server/mcp-server.ts, shared/mcp-permissions.ts). This module makes two
// of those decisions hold where every read and write already passes: the
// `storage` proxy (server/storage.ts), the same choke point Rule 1's
// mutation scope uses.
//
//   READ-ONLY  A call that may only read (a read tool, or a connection with no
//              write access) cannot write through ANY path — a helper three
//              calls deep is refused exactly like the tool itself.
//   PROFILES   A connection limited to some profiles sees only rows that
//              belong to them (the app's own profile filter,
//              shared/profile-filter.ts) and can change only those rows. What
//              cannot be checked is refused: this half fails closed.
//
// Outside an MCP call (the app's own routes, chat, cron) nothing here runs.
import { AsyncLocalStorage } from "node:async_hooks";
import { isJournaledStorageMethod, targetForStorageMethod } from "@shared/storage-domains";
import { passesProfileFilter, type ProfileFilterContext } from "@shared/profile-filter";

export interface McpAccessScope {
  connectionId: string;
  /** This call may not write. */
  readOnly: boolean;
  /** The profiles the connection is limited to; null = everyone. */
  profileIds: string[] | null;
  /** Storage writes refused during the call, for the activity log. */
  refused: string[];
  _ctx?: Promise<ProfileFilterContext>;
}

export const mcpAccessContext = new AsyncLocalStorage<McpAccessScope>();

export function runWithMcpAccess<T>(scope: Omit<McpAccessScope, "refused" | "_ctx">, fn: () => T): T {
  return mcpAccessContext.run({ ...scope, refused: [] }, fn);
}
export function currentMcpAccess(): McpAccessScope | undefined { return mcpAccessContext.getStore(); }

export class McpAccessError extends Error {
  readonly code: "MCP_READ_ONLY" | "MCP_PROFILE_NOT_ALLOWED";
  readonly method: string;
  constructor(code: McpAccessError["code"], method: string, message: string) {
    super(message);
    this.name = "McpAccessError";
    this.code = code;
    this.method = method;
  }
}
export function isMcpAccessError(e: unknown): e is McpAccessError {
  return !!e && typeof e === "object" && ((e as any).code === "MCP_READ_ONLY" || (e as any).code === "MCP_PROFILE_NOT_ALLOWED");
}

/** Bookkeeping the server keeps about a call; never the person's records. */
const BOOKKEEPING_NOUNS: ReadonlySet<string> = new Set(["AiActionLog", "AiChatRun", "AuditLog"]);

/** noun → the read that fetches ONE row by id, to check who it belongs to. */
const NOUN_GETTER: Record<string, string> = {
  Task: "getTask", Expense: "getExpense", Event: "getEvent", Habit: "getHabit", Tracker: "getTracker",
  Obligation: "getObligation", Goal: "getGoal", Document: "getDocumentMeta", Artifact: "getArtifact",
  Note: "getArtifact", Profile: "getProfile",
};

const isRow = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v);
const looksLikeProfile = (row: Record<string, any>) =>
  typeof row.type === "string" && typeof row.name === "string" && ("fields" in row || "parentProfileId" in row) && !Array.isArray(row.linkedProfiles);

async function filterContext(scope: McpAccessScope, instance: any): Promise<ProfileFilterContext> {
  if (!scope._ctx) {
    scope._ctx = (async () => {
      // The UNFILTERED lists, read from the storage instance itself: the
      // filter needs every profile to know who owns what.
      const [profiles, links] = await Promise.all([
        instance.getProfiles(),
        typeof instance.getAssetPartyLinks === "function" ? instance.getAssetPartyLinks().catch(() => []) : [],
      ]);
      return { selectedIds: scope.profileIds || [], allProfiles: profiles || [], assetPartyLinks: links || [] };
    })();
    // A failed lookup must not be remembered as the answer.
    scope._ctx.catch(() => { scope._ctx = undefined; });
  }
  return scope._ctx;
}

/**
 * Is this row one the limited connection may see?
 * `strict`: a row that names no profile at all is NOT shown (used where rows
 * of every kind arrive together, e.g. search).
 */
export function rowVisible(row: unknown, ctx: ProfileFilterContext, strict = false): boolean {
  if (!isRow(row)) return true;
  if (Array.isArray(row.linkedProfiles)) return passesProfileFilter(row.linkedProfiles, ctx);
  if (looksLikeProfile(row) || row._type === "profile") return typeof row.id === "string" && passesProfileFilter([row.id], ctx);
  if (typeof row.profileId === "string" && row.profileId) return passesProfileFilter([row.profileId], ctx);
  return !strict;
}

function filterResult(value: unknown, ctx: ProfileFilterContext): unknown {
  if (Array.isArray(value)) return value.filter((row) => rowVisible(row, ctx));
  if (!isRow(value)) return value;
  if (!rowVisible(value, ctx)) return undefined;
  // One level down: a profile's page carries lists of its records.
  let out: Record<string, any> | null = null;
  for (const [k, v] of Object.entries(value)) {
    if (Array.isArray(v) && v.some(isRow)) {
      const kept = v.filter((row) => rowVisible(row, ctx));
      if (kept.length !== v.length) { out = out || { ...value }; out[k] = kept; }
    }
  }
  return out || value;
}

const READ_METHOD = /^(get|list|search|find|query)[A-Z]|^search$/;
/** Reads that return no rows of the person's records (settings, versions, locks). */
const UNFILTERED_READS: ReadonlySet<string> = new Set([
  "getPreference", "getDataVersions", "getDataVersion", "getResponseCache", "getProfileTypeDefinitions",
]);

async function assertWriteAllowed(method: string, args: unknown[], scope: McpAccessScope, instance: any): Promise<void> {
  const target = targetForStorageMethod(method);
  if (!target || BOOKKEEPING_NOUNS.has(target.noun)) return;
  const ctx = await filterContext(scope, instance);
  const refuse = (why: string): never => {
    scope.refused.push(method);
    throw new McpAccessError("MCP_PROFILE_NOT_ALLOWED", method, `This connection is limited to certain profiles, so this change was not made (${why}).`);
  };
  const visibleProfile = (id: unknown) => typeof id === "string" && !!id && passesProfileFilter([id], ctx);
  const first = args[0];

  if (target.op === "create") {
    const data = isRow(first) ? first : null;
    if (target.noun === "Profile") {
      // A new thing may be added UNDER a profile the connection can see; a new
      // top-level person is the account holder's to add.
      if (!data || !visibleProfile(data.parentProfileId)) refuse("a new profile must belong to one of them");
      return;
    }
    if (data && Array.isArray(data.linkedProfiles) && data.linkedProfiles.length > 0) {
      if (!data.linkedProfiles.every(visibleProfile)) refuse("the record names another profile");
      return;
    }
    // A row hung on another row: that row decides.
    for (const [key, getter] of [["trackerId", "getTracker"], ["habitId", "getHabit"], ["taskId", "getTask"]] as const) {
      const id = data ? data[key] : undefined;
      if (typeof id === "string" && id && typeof instance[getter] === "function") {
        const parent = await instance[getter](id);
        if (parent && !rowVisible(parent, ctx)) refuse("it belongs to another profile");
        return;
      }
    }
    if (data && typeof data.profileId === "string" && data.profileId && !visibleProfile(data.profileId)) refuse("the record names another profile");
    // No owner named: the storage layer files it under the connection's
    // profiles (the active scope the MCP route sets).
    return;
  }

  // update / delete: the stored row decides.
  const getter = NOUN_GETTER[target.noun];
  const id = typeof first === "string" ? first : isRow(first) && typeof first.id === "string" ? first.id : null;
  if (!getter || typeof instance[getter] !== "function" || !id) refuse("that kind of record is not available to a limited connection");
  const row = await instance[getter!](id);
  if (row && !rowVisible(row, ctx)) refuse("it belongs to another profile");
}

/**
 * Called by the storage proxy for every method it hands out. Returns the
 * method unchanged outside an MCP call.
 */
export function guardStorageMethod(method: string, bound: (...args: any[]) => any, instance: any): (...args: any[]) => any {
  const scope = mcpAccessContext.getStore();
  if (!scope) return bound;
  const isWrite = isJournaledStorageMethod(method);
  if (isWrite) {
    const target = targetForStorageMethod(method);
    if (target && BOOKKEEPING_NOUNS.has(target.noun)) return bound;
    if (scope.readOnly) {
      return () => {
        scope.refused.push(method);
        throw new McpAccessError("MCP_READ_ONLY", method, "This connection may only read here, so nothing was changed.");
      };
    }
    if (!scope.profileIds) return bound;
    return async (...args: any[]) => {
      await assertWriteAllowed(method, args, scope, instance);
      return bound(...args);
    };
  }
  if (!scope.profileIds || !READ_METHOD.test(method) || UNFILTERED_READS.has(method)) return bound;
  return (...args: any[]) => {
    const out = bound(...args);
    if (!out || typeof out.then !== "function") return out;
    return out.then(async (value: unknown) => filterResult(value, await filterContext(scope, instance)));
  };
}
