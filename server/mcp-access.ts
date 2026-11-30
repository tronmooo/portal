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
//   CATEGORIES A tool's name says what it is FOR; what it reads and writes on
//              the way is decided here, by the kind of each row: a write to a
//              category the grant does not allow is refused, and rows of a
//              category it may not read are not returned. (2026-11-30, the
//              verifier: a People-only connection changed a loan by naming it
//              loosely; a Tasks-only one checked in a habit through
//              complete_task; an Assets-only one read a loan's balance.)
//   PROFILES   A connection limited to some profiles sees only rows that
//              belong to them (the app's own profile filter,
//              shared/profile-filter.ts) and can change only those rows. What
//              cannot be checked is refused: this half fails closed.
//
// Outside an MCP call (the app's own routes, chat, cron) nothing here runs.
import { AsyncLocalStorage } from "node:async_hooks";
import { isJournaledStorageMethod, targetForStorageMethod } from "@shared/storage-domains";
import { passesProfileFilter, type ProfileFilterContext } from "@shared/profile-filter";
import {
  NESTED_LIST_CATEGORY, categoriesForProfileType, categoryForReadMethod, categoryForTracker, categoryForWriteNoun,
  levelAllows, readsEverything, MCP_CATEGORIES, MCP_CATEGORY_INFO,
  type McpCategory, type McpGrant,
} from "@shared/mcp-permissions";

export interface McpAccessScope {
  connectionId: string;
  /** This call may not write. */
  readOnly: boolean;
  /** The profiles the connection is limited to; null = everyone. */
  profileIds: string[] | null;
  /** The connection's grant: categories are held here by the kind of each row. Absent = no category limit. */
  grant?: McpGrant;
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
  readonly code: "MCP_READ_ONLY" | "MCP_PROFILE_NOT_ALLOWED" | "MCP_CATEGORY_NOT_ALLOWED";
  readonly method: string;
  constructor(code: McpAccessError["code"], method: string, message: string) {
    super(message);
    this.name = "McpAccessError";
    this.code = code;
    this.method = method;
  }
}
export function isMcpAccessError(e: unknown): e is McpAccessError {
  return !!e && typeof e === "object" && /^MCP_(READ_ONLY|PROFILE_NOT_ALLOWED|CATEGORY_NOT_ALLOWED)$/.test(String((e as any).code));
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

// ── Categories, by the kind of each row ─────────────────────────────────────

const isSelf = (row: Record<string, any>) => String(row.type ?? "").toLowerCase() === "self";
const looksLikeTracker = (row: Record<string, any>) => typeof row.name === "string" && Array.isArray(row.fields) && ("entries" in row || "category" in row) && typeof row.type !== "string";
const canRead = (grant: McpGrant, cats: McpCategory[]) => cats.every((c) => levelAllows(grant.categories[c], "read"));
const canWrite = (grant: McpGrant, cats: McpCategory[]) => cats.every((c) => levelAllows(grant.categories[c], "write"));

/**
 * May a row that carries its own category be read? `as` is the kind the
 * METHOD returns (its rows are that kind whatever fields they happen to have);
 * without it the row's shape decides.
 */
function rowReadable(row: unknown, grant: McpGrant, as?: "profile" | "tracker"): boolean {
  if (!isRow(row)) return true;
  const profile = as === "profile" || (!as && (looksLikeProfile(row) || row._type === "profile"));
  if (profile) {
    // The account holder's own profile is how records find their owner; a
    // tool that would SHOW a profile's details is held to People by its name.
    return isSelf(row) || canRead(grant, categoriesForProfileType(row.type));
  }
  if (as === "tracker" || looksLikeTracker(row) || row._type === "tracker") return canRead(grant, [categoryForTracker(row)]);
  return true;
}

function filterByCategory(method: string, value: unknown, grant: McpGrant): unknown {
  const kind = categoryForReadMethod(method);
  if (kind === null || kind === "ok") return value;
  const empty = Array.isArray(value) ? [] : value !== null && typeof value === "object" ? undefined : value;
  if (kind === "all") return readsEverything(grant) ? value : empty;
  if (kind !== "profile-row" && kind !== "tracker-row") return canRead(grant, kind) ? value : empty;
  const as = kind === "profile-row" ? "profile" as const : "tracker" as const;
  if (Array.isArray(value)) return value.filter((row) => rowReadable(row, grant, as));
  if (!isRow(value)) return value;
  // A single object from a profile/tracker method that IS such a row (it has a
  // name); a figure object (a rollup, a value) is not a row.
  const isTheRow = typeof value.name === "string" && typeof value.id === "string";
  if (isTheRow && !rowReadable(value, grant, as)) return undefined;
  // A profile's page carries lists of its records: each list by its own category.
  let out: Record<string, any> | null = null;
  for (const [k, v] of Object.entries(value)) {
    if (!Array.isArray(v) || !v.some(isRow)) continue;
    const listCat = NESTED_LIST_CATEGORY[k];
    const kept = listCat ? (canRead(grant, [listCat]) ? v
      : [])
      : k === "trackers" ? v.filter((row) => rowReadable(row, grant, "tracker"))
      // A list nobody placed: only rows that carry their own category survive.
      : v.filter((row) => isRow(row) && (looksLikeProfile(row) || looksLikeTracker(row)) && rowReadable(row, grant));
    if (kept.length !== v.length) { out = out || { ...value }; out[k] = kept; }
  }
  return out || value;
}

function returnedRowAllowed(method: string, row: Record<string, any>, grant: McpGrant): boolean {
  const kind = categoryForWriteNoun(targetForStorageMethod(method)?.noun ?? "");
  if (kind === "profile-row") return isSelf(row) || typeof row.type !== "string" || canRead(grant, categoriesForProfileType(row.type));
  if (kind === "tracker-row") return canRead(grant, [categoryForTracker(row)]);
  return true;
}

/** Fields that point at records of another kind, and the category those records are in. */
const REFERENCE_FIELDS: Array<[string, McpCategory]> = [
  ["linkedDocuments", "documents"], ["documentIds", "documents"], ["linkedArtifacts", "documents"],
  ["linkedTasks", "tasks"], ["linkedEvents", "calendar"], ["linkedExpenses", "finance"],
  ["linkedTrackers", "trackers"], ["linkedTrackerId", "trackers"], ["linkedHabitId", "trackers"],
];

/** Field names that make a profile count as money owed (shared/profile-field-canon.ts and its aliases). */
const DEBT_FIELD = /^(balance|currentBalance|remainingBalance|originalBalance|interestRate|annualInterestRate|apr|monthlyPayment|minimumPayment|creditLimit|loanAmount|principal)$/i;

const names = (cats: McpCategory[]) => cats.map((c) => MCP_CATEGORY_INFO[c].label).join(", ");

async function assertCategoryWrite(method: string, args: unknown[], scope: McpAccessScope, instance: any): Promise<void> {
  const grant = scope.grant!;
  const target = targetForStorageMethod(method);
  if (!target) return;
  const refuse = (cats: McpCategory[]): never => {
    scope.refused.push(method);
    throw new McpAccessError("MCP_CATEGORY_NOT_ALLOWED", method, `This connection may not add or change ${names(cats)}, so that part was not done.`);
  };
  const need = (cats: McpCategory[]) => { if (!canWrite(grant, cats)) refuse(cats.filter((c) => !levelAllows(grant.categories[c], "write"))); };
  const kind = categoryForWriteNoun(target.noun);
  if (kind === "ok") return;
  if (kind === "all") return need([...MCP_CATEGORIES]);
  const first = args[0];
  // A reference to another kind of record needs that kind to be readable:
  // an event may carry documents only for a connection that can read Documents
  // (fourth round: a Calendar-only connection attached document ids to an event).
  for (const body of [first, args[1]]) {
    if (!isRow(body)) continue;
    for (const [field, cat] of REFERENCE_FIELDS) {
      const v = body[field];
      // ANY value that is not plainly empty counts, whatever its shape: an
      // object standing in for a list once carried an id past an array-only check.
      const empty = v === undefined || v === null || v === "" || (Array.isArray(v) && v.length === 0);
      if (!empty && !canRead(grant, [cat])) {
        scope.refused.push(method);
        throw new McpAccessError("MCP_CATEGORY_NOT_ALLOWED", method, `This connection may not reach ${names([cat])}, so that link was not made.`);
      }
    }
  }
  // A record may be filed only under profiles the grant can read: a raw id of
  // a loan or a person from another category is refused, wherever it is sent.
  for (const body of [first, args[1]]) {
    const linked = isRow(body) && Array.isArray(body.linkedProfiles) ? body.linkedProfiles : [];
    for (const id of linked) {
      if (typeof id !== "string" || !id || typeof instance.getProfile !== "function") continue;
      const owner = await instance.getProfile(id);
      if (owner && !isSelf(owner) && !canRead(grant, categoriesForProfileType(owner.type))) {
        scope.refused.push(method);
        throw new McpAccessError("MCP_CATEGORY_NOT_ALLOWED", method, `This connection may not reach ${names(categoriesForProfileType(owner.type))}, so the record was not filed under that profile.`);
      }
    }
  }
  const idOf = (v: unknown) => (typeof v === "string" ? v : isRow(v) && typeof v.id === "string" ? v.id : null);
  // A write is held to BOTH what the row is and what the write would leave:
  // changing a person into a loan, or a workout tracker into a medication
  // tracker, needs both categories (the verifier, second round: a People-only
  // connection made loans by re-typing a person it had created).
  const patch = isRow(args[1]) ? args[1] : null;
  if (kind === "profile-row") {
    // A new profile: the type about to be STORED. An existing one: the stored row's.
    if (target.op === "create" && isRow(first)) {
      const cats = new Set<McpCategory>(categoriesForProfileType(first.type));
      if ([first, first.fields].filter(isRow).some((o) => Object.keys(o).some((k) => DEBT_FIELD.test(k)))) cats.add("finance");
      return need([...cats]);
    }
    const id = idOf(first);
    const row = id && typeof instance.getProfile === "function" ? await instance.getProfile(id) : null;
    // A row that cannot be read back is held to every profile category.
    const cats = new Set<McpCategory>(row ? categoriesForProfileType(row.type) : ["people", "assets", "finance"]);
    if (patch && patch.type !== undefined) for (const c of categoriesForProfileType(patch.type)) cats.add(c);
    // A debt's figures on any profile count in the account's debt and net
    // worth: writing one is a Finance write, whatever kind of profile holds it.
    const written = [first, patch, patch?.fields, isRow(first) ? first.fields : null].filter(isRow);
    if (written.some((o) => Object.keys(o).some((k) => DEBT_FIELD.test(k)))) cats.add("finance");
    return need([...cats]);
  }
  if (kind === "tracker-row") {
    if (target.noun === "Tracker" && target.op === "create" && isRow(first)) return need([categoryForTracker(first)]);
    const entry = target.noun === "Entry" && isRow(first) ? first : null;
    const id = entry ? entry.trackerId : idOf(first);
    const row = typeof id === "string" && id && typeof instance.getTracker === "function" ? await instance.getTracker(id) : null;
    if (!row) return need(["trackers"]);
    const cats = new Set<McpCategory>([categoryForTracker(row)]);
    // What the tracker would be afterwards: its patched category and fields, or an entry that marks it a medication.
    if (target.noun === "Tracker" && patch) cats.add(categoryForTracker({ ...row, ...patch }));
    const values = entry?.values ?? (target.noun === "TrackerEntry" && isRow(args[2]) ? (args[2] as any).values : null);
    if (values && typeof values === "object") cats.add(categoryForTracker({ ...row, entries: [...(Array.isArray(row.entries) ? row.entries : []), { values }] }));
    return need([...cats]);
  }
  return need(kind);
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
    const limited = !!scope.profileIds;
    const partial = !!scope.grant && !MCP_CATEGORIES.every((c) => levelAllows(scope.grant!.categories[c], "write"));
    if (!limited && !partial) return bound;
    return async (...args: any[]) => {
      if (partial) await assertCategoryWrite(method, args, scope, instance);
      if (limited) await assertWriteAllowed(method, args, scope, instance);
      const out = await bound(...args);
      // A create can answer with a row that was ALREADY there (the storage
      // layer reuses a tracker or profile of the same name). Such a row is
      // returned only when the grant could have read it (third verification
      // round: a hidden tracker's whole row came back from create_tracker).
      if (partial && isRow(out) && !returnedRowAllowed(method, out, scope.grant!)) {
        scope.refused.push(method);
        throw new McpAccessError("MCP_CATEGORY_NOT_ALLOWED", method, "A record of that name already exists in a part of the account this connection may not reach, so nothing was returned.");
      }
      return out;
    };
  }
  if (!READ_METHOD.test(method) || UNFILTERED_READS.has(method)) return bound;
  const byCategory = !!scope.grant && !readsEverything(scope.grant);
  if (!scope.profileIds && !byCategory) return bound;
  return (...args: any[]) => {
    const out = bound(...args);
    if (!out || typeof out.then !== "function") return out;
    return out.then(async (value: unknown) => {
      let v = byCategory ? filterByCategory(method, value, scope.grant!) : value;
      if (scope.profileIds) v = filterResult(v, await filterContext(scope, instance));
      return v;
    });
  };
}
