// ── What a connected app may do: by category, by action, by profile ─────────
// Pure, no I/O. A connection (an app connected through OAuth, or a personal
// API key — shared/mcp-connections.ts) carries a GRANT:
//   - per CATEGORY of data, an action level: none / read / write / full
//     (read: look up · write: also add and change · full: also delete);
//   - which PROFILES it may see: everyone, or a list of people / pets / things.
// The server checks a tool call against the grant BEFORE the tool runs
// (server/mcp-server.ts); a profile limit is also held at the storage layer
// (server/mcp-access.ts). Everything here fails closed: an unknown category,
// level or tool grants nothing.

export const MCP_CATEGORIES = [
  "tasks", "calendar", "finance", "assets", "health", "trackers", "habits", "journal", "documents", "people",
] as const;
export type McpCategory = (typeof MCP_CATEGORIES)[number];

export const MCP_LEVELS = ["none", "read", "write", "full"] as const;
export type McpLevel = (typeof MCP_LEVELS)[number];
const LEVEL_RANK: Record<McpLevel, number> = { none: 0, read: 1, write: 2, full: 3 };

export type McpAction = "read" | "write" | "delete";
const ACTION_NEEDS: Record<McpAction, McpLevel> = { read: "read", write: "write", delete: "full" };

export interface McpGrant {
  categories: Record<McpCategory, McpLevel>;
  /** "all", or the profile ids the connection is limited to. */
  profiles: "all" | string[];
}

export const MCP_CATEGORY_INFO: Record<McpCategory, { label: string; covers: string }> = {
  tasks: { label: "Tasks", covers: "Your to-do list: tasks, due dates, completions." },
  calendar: { label: "Calendar", covers: "Events, birthdays and appointments." },
  finance: { label: "Finance", covers: "Expenses, income, budgets, bills, loans and cards, accounts, net worth and connected bank data." },
  assets: { label: "Assets", covers: "Things you own (home, vehicles, valuables), their value and who owns them." },
  health: { label: "Health", covers: "Medications, doses and refills." },
  trackers: { label: "Trackers", covers: "Everything you log in a tracker — including measurements such as weight, sleep or blood pressure." },
  habits: { label: "Habits & goals", covers: "Habits, check-ins and goals." },
  journal: { label: "Journal", covers: "Your journal entries and moods." },
  documents: { label: "Documents & notes", covers: "Uploaded documents, notes and saved artifacts." },
  people: { label: "People & profiles", covers: "The people, pets and other profiles in your account and their details." },
};

export const MCP_LEVEL_INFO: Record<McpLevel, { label: string; hint: string }> = {
  none: { label: "No access", hint: "Cannot see or change this." },
  read: { label: "Read", hint: "Can look things up. Changes nothing." },
  write: { label: "Read & add", hint: "Can also add and change. Cannot delete." },
  full: { label: "Full", hint: "Can also delete." },
};

export const MAX_GRANT_PROFILES = 50;

export function isMcpCategory(v: unknown): v is McpCategory {
  return typeof v === "string" && (MCP_CATEGORIES as readonly string[]).includes(v);
}
export function isMcpLevel(v: unknown): v is McpLevel {
  return typeof v === "string" && (MCP_LEVELS as readonly string[]).includes(v);
}

/** One level for every category. */
export function uniformGrant(level: McpLevel, profiles: McpGrant["profiles"] = "all"): McpGrant {
  const categories = {} as Record<McpCategory, McpLevel>;
  for (const c of MCP_CATEGORIES) categories[c] = level;
  return { categories, profiles };
}

/** A stored or submitted grant, made safe: anything not understood grants nothing. */
export function sanitizeGrant(raw: unknown): McpGrant {
  const grant = uniformGrant("none");
  if (!raw || typeof raw !== "object") return grant;
  const r = raw as Record<string, unknown>;
  const cats = r.categories && typeof r.categories === "object" ? (r.categories as Record<string, unknown>) : {};
  for (const c of MCP_CATEGORIES) if (isMcpLevel(cats[c])) grant.categories[c] = cats[c] as McpLevel;
  if (Array.isArray(r.profiles)) {
    const ids = Array.from(new Set(r.profiles.filter((p): p is string => typeof p === "string" && p.length > 0 && p.length <= 128)));
    // An empty list is "no profile": it must never read as "everyone".
    grant.profiles = ids.slice(0, MAX_GRANT_PROFILES);
  } else if (r.profiles === "all") {
    grant.profiles = "all";
  } else {
    grant.profiles = [];
  }
  return grant;
}

/** Does the grant allow anything at all? */
export function grantIsEmpty(g: McpGrant): boolean {
  if (g.profiles !== "all" && g.profiles.length === 0) return true;
  return MCP_CATEGORIES.every((c) => g.categories[c] === "none");
}
export function grantHasWrites(g: McpGrant): boolean {
  return MCP_CATEGORIES.some((c) => LEVEL_RANK[g.categories[c]] >= LEVEL_RANK.write);
}
export function grantLimitsProfiles(g: McpGrant): boolean { return g.profiles !== "all"; }
export function readableCategories(g: McpGrant): McpCategory[] {
  return MCP_CATEGORIES.filter((c) => LEVEL_RANK[g.categories[c]] >= LEVEL_RANK.read);
}
export function levelAllows(level: McpLevel, action: McpAction): boolean {
  return LEVEL_RANK[level] >= LEVEL_RANK[ACTION_NEEDS[action]];
}

/** "Finance: read · Tasks: full · 3 profiles" — one line for a list. */
export function describeGrant(g: McpGrant): string {
  const levels = new Set(MCP_CATEGORIES.map((c) => g.categories[c]));
  const who = g.profiles === "all" ? "" : ` · ${g.profiles.length} ${g.profiles.length === 1 ? "profile" : "profiles"} only`;
  if (levels.size === 1) {
    const only = [...levels][0];
    return (only === "none" ? "No access" : `${MCP_LEVEL_INFO[only].label} access to everything`) + who;
  }
  const parts = MCP_CATEGORIES.filter((c) => g.categories[c] !== "none")
    .map((c) => `${MCP_CATEGORY_INFO[c].label}: ${MCP_LEVEL_INFO[g.categories[c]].label.toLowerCase()}`);
  return (parts.length ? parts.join(" · ") : "No access") + who;
}

// ── Which categories a tool touches ─────────────────────────────────────────

/** "all": the tool reads or changes across every kind of record. */
export type ToolCategories = McpCategory[] | "all";

/** Tools that reach across every category whatever their arguments. */
export const MCP_CROSS_CATEGORY_TOOLS: ReadonlySet<string> = new Set([
  "recall_memory", "recall_actions", "get_profile_data", "get_related", "generate_table", "generate_report",
  "get_entity_history", "find_orphans", "validate_profile_isolation", "find_duplicates",
  "validate_dashboard_counts", "explain_dashboard_item", "sync_date_rules_for_entity",
  "preview_bulk_action", "execute_bulk_action", "undo_last_action", "repair_relations",
  "repair_profile_types", "merge_profiles", "delete_profile", "link_entities",
  "set_record_detail", "get_record_details", "find_records_by_detail",
  "create_domain", "update_domain", "delete_domain",
]);

/** Read tools whose RESULT is cut down to the categories the grant can read. */
export const MCP_FILTERED_TOOLS: ReadonlySet<string> = new Set(["search", "query_calendar"]);

const TOOL_CATEGORY_RULES: Array<[RegExp, McpCategory[]]> = [
  [/^(convert_expense_to_asset|query_net_worth_history|link_liability_asset|link_asset_to_liability|unlink_asset_from_liability|move_liability_to_asset)$/, ["finance", "assets"]],
  [/^link_liability_owner$/, ["finance", "people"]],
  [/^(link_asset_owner|split_ownership)$/, ["assets", "people"]],
  [/medication|dose/, ["health"]],
  [/task/, ["tasks"]],
  [/_event$|calendar/, ["calendar"]],
  [/expense|income|budget|paycheck|cashflow|liability|loan|obligation|account|financial|spending|payment/, ["finance"]],
  [/asset/, ["assets"]],
  [/tracker/, ["trackers"]],
  [/habit|goal/, ["habits"]],
  [/journal/, ["journal"]],
  [/note|artifact|document/, ["documents"]],
  [/relationship/, ["people"]],
];

const SUMMARY_ENTITY_CATEGORY: Record<string, McpCategory> = {
  profiles: "people", trackers: "trackers", tasks: "tasks", expenses: "finance", events: "calendar",
  habits: "habits", obligations: "finance", journal: "journal", documents: "documents",
};

/** A profile's type → the category it belongs to. Owned things are assets; debts, bills and accounts are finance. */
export function categoryForProfileType(type: unknown): McpCategory {
  const t = String(type ?? "").trim().toLowerCase();
  if (!t || /^(self|person|pet|medical|family|contact|provider|doctor|child|spouse|partner|friend)$/.test(t)) return "people";
  if (/loan|mortgage|debt|liabilit|credit|card|bill|subscription|account|bank|invest|insurance|utility|membership/.test(t)) return "finance";
  return "assets";
}

/**
 * The categories one call touches. `profileType` is the type of the profile a
 * profile tool names (the server looks it up); without it a profile edit is
 * held to People.
 */
export function categoriesForCall(chatTool: string, args: Record<string, any> | null | undefined, profileType?: string | null): ToolCategories {
  if (MCP_CROSS_CATEGORY_TOOLS.has(chatTool)) return "all";
  if (chatTool === "get_summary") {
    const c = SUMMARY_ENTITY_CATEGORY[String(args?.entity_type ?? "")];
    return c ? [c] : "all";
  }
  if (chatTool === "create_profile") return [categoryForProfileType(args?.type ?? "person")];
  if (chatTool === "update_profile") return [categoryForProfileType(profileType ?? "person")];
  for (const [re, cats] of TOOL_CATEGORY_RULES) if (re.test(chatTool)) return cats;
  // A tool nobody placed reaches nothing unless everything is granted.
  return "all";
}

/** The categories a tool is LISTED under (no arguments yet): "all" when it depends on them. */
export function categoriesForListing(chatTool: string): ToolCategories | "any" {
  if (MCP_FILTERED_TOOLS.has(chatTool) || chatTool === "get_summary" || chatTool === "create_profile" || chatTool === "update_profile") return "any";
  return categoriesForCall(chatTool, null);
}

export type GrantDecision = { ok: true } | { ok: false; code: "CATEGORY_NOT_ALLOWED" | "ACTION_NOT_ALLOWED"; missing: McpCategory[]; needs: McpLevel };

/** May this grant do `action` on these categories? Every category must allow it. */
export function grantAllows(grant: McpGrant, categories: ToolCategories, action: McpAction): GrantDecision {
  const needs = ACTION_NEEDS[action];
  const list = categories === "all" ? [...MCP_CATEGORIES] : categories;
  const missing = list.filter((c) => !levelAllows(grant.categories[c], action));
  if (missing.length === 0) return { ok: true };
  const noneAtAll = missing.every((c) => grant.categories[c] === "none");
  return { ok: false, code: noneAtAll ? "CATEGORY_NOT_ALLOWED" : "ACTION_NOT_ALLOWED", missing, needs };
}

/** May a tool be shown to a connection at all (before any arguments)? */
export function grantListsTool(grant: McpGrant, chatTool: string, action: McpAction): boolean {
  const cats = categoriesForListing(chatTool);
  if (cats === "any") return MCP_CATEGORIES.some((c) => levelAllows(grant.categories[c], action));
  return grantAllows(grant, cats, action).ok;
}

// ── Cutting a cross-category result down to what may be read ────────────────

/** A search row's `_type` → category. A type nobody placed is dropped. */
export const SEARCH_TYPE_CATEGORY: Record<string, McpCategory> = {
  task: "tasks", event: "calendar", expense: "finance", income: "finance", obligation: "finance", paycheck: "finance",
  tracker: "trackers", habit: "habits", goal: "habits", journal: "journal",
  document: "documents", artifact: "documents",
};

/** A calendar item's source → category. */
export function categoryForCalendarItem(item: { type?: string; sourceType?: string } | null | undefined): McpCategory | null {
  const s = String(item?.sourceType ?? item?.type ?? "").toLowerCase();
  if (/task|reminder/.test(s)) return "tasks";
  if (/bill|obligation|income|paycheck|payment|loan|liabilit/.test(s)) return "finance";
  if (/document|expir/.test(s)) return "documents";
  if (/habit/.test(s)) return "habits";
  if (/lifecycle|asset/.test(s)) return "assets";
  if (/event|birthday|anniversary|appointment|holiday/.test(s)) return "calendar";
  return null;
}

// ── Tools a profile-limited connection may use ──────────────────────────────
// Their rows carry the profile they belong to, so the storage layer can hold
// the limit (server/mcp-access.ts). Account-wide figures (budgets, net worth,
// cash flow, bank data, memory, diagnostics) are not offered to a connection
// limited to some profiles.
export const MCP_PROFILE_SCOPED_TOOLS: ReadonlySet<string> = new Set([
  "search", "get_profile_data",
  "create_task", "update_task", "complete_task", "delete_task", "restore_task", "query_tasks",
  "create_event", "update_event", "delete_event", "complete_event", "query_calendar",
  "create_expense", "update_expense", "delete_expense", "query_expenses",
  "log_tracker_entry", "create_tracker", "update_tracker", "delete_tracker",
  "create_habit", "checkin_habit", "update_habit", "delete_habit",
  "create_note", "search_notes", "search_documents",
]);
