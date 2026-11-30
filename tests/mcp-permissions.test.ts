// The pure rules behind an MCP connection: the grant (by category, action and
// profile), which categories every tool touches, credentials and OAuth clients
// (shared/mcp-permissions.ts, shared/mcp-connections.ts, shared/mcp-activity.ts).
import { describe, it, expect } from "vitest";
import {
  MCP_CATEGORIES, MCP_CROSS_CATEGORY_TOOLS, MCP_PROFILE_SCOPED_TOOLS, categoriesForCall, categoryForCalendarItem,
  categoriesForProfileType, categoryForReadMethod, categoryForTracker, categoryForWriteNoun, describeGrant, grantAllows,
  grantAllowsTool, grantIsEmpty, grantListsTool, sanitizeGrant, uniformGrant,
} from "../shared/mcp-permissions";
import {
  MCP_CONNECTIONS_PREF, decodeOAuthClient, encodeOAuthClient, formatMcpToken, parseConnectionsRow, parseMcpToken,
  redactMcpTokens, redirectUriMatches, serializeConnectionsRow, validRedirectUri,
} from "../shared/mcp-connections";
import { activityFromAuditRow, summarizeArgs } from "../shared/mcp-activity";
import { buildMcpCatalog, filterCalendarResult, filterSearchRows, listedTools, toolOffered } from "../server/mcp-server";
import { TOOL_DEFINITIONS, READ_ONLY_TOOLS } from "../server/ai-engine";

const catalog = buildMcpCatalog(TOOL_DEFINITIONS as any, READ_ONLY_TOOLS);
const only = (over: Record<string, string>, profiles: any = "all") => sanitizeGrant({ categories: over, profiles });

describe("a grant", () => {
  it("anything not understood grants nothing", () => {
    expect(grantIsEmpty(sanitizeGrant(null))).toBe(true);
    expect(grantIsEmpty(sanitizeGrant({ categories: { tasks: "admin", bogus: "full" }, profiles: "all" }))).toBe(true);
    const g = sanitizeGrant({ categories: { tasks: "write", finance: "root" }, profiles: "everyone" });
    expect(g.categories.tasks).toBe("write");
    expect(g.categories.finance).toBe("none");
    // A profile value that is not "all" or a list is NO profile, never everyone.
    expect(g.profiles).toEqual([]);
    expect(grantIsEmpty(g)).toBe(true);
    expect(grantIsEmpty(sanitizeGrant({ categories: { tasks: "read" }, profiles: [] }))).toBe(true);
  });

  it("read, write and delete need read, write and full — on EVERY category a call touches", () => {
    const g = only({ tasks: "write", finance: "read", assets: "full" });
    expect(grantAllows(g, ["tasks"], "read").ok).toBe(true);
    expect(grantAllows(g, ["tasks"], "write").ok).toBe(true);
    expect(grantAllows(g, ["tasks"], "delete")).toMatchObject({ ok: false, code: "ACTION_NOT_ALLOWED" });
    expect(grantAllows(g, ["finance"], "write")).toMatchObject({ ok: false, code: "ACTION_NOT_ALLOWED" });
    expect(grantAllows(g, ["journal"], "read")).toMatchObject({ ok: false, code: "CATEGORY_NOT_ALLOWED", missing: ["journal"] });
    expect(grantAllows(g, ["finance", "assets"], "write")).toMatchObject({ ok: false, missing: ["finance"] });
    expect(grantAllows(g, "all", "read").ok).toBe(false);
    expect(grantAllows(uniformGrant("read"), "all", "read").ok).toBe(true);
    expect(grantAllows(uniformGrant("write"), "all", "delete").ok).toBe(false);
  });

  it("is described in one line a person can read", () => {
    expect(describeGrant(uniformGrant("read"))).toBe("Read access to everything");
    expect(describeGrant(only({ tasks: "write", finance: "read" }, ["a", "b"]))).toBe("Tasks: read & add · Finance: read · 2 profiles only");
    expect(describeGrant(uniformGrant("none"))).toBe("No access");
  });
});

describe("which categories a tool touches", () => {
  it("every tool an outside app can reach is placed in a category, or is deliberately cross-category", () => {
    const unplaced = catalog
      .map((t) => t.chatTool!)
      .filter((name) => !["search", "query_calendar", "get_summary", "create_profile", "update_profile"].includes(name))
      .filter((name) => categoriesForCall(name, {}) === "all" && !MCP_CROSS_CATEGORY_TOOLS.has(name));
    // A new chat tool lands here until it is placed in shared/mcp-permissions.ts.
    expect(unplaced).toEqual([]);
  });

  it("places the everyday tools where a person would expect", () => {
    const cat = (name: string, args: any = {}) => categoriesForCall(name, args);
    expect(cat("create_task")).toEqual(["tasks"]);
    expect(cat("create_event")).toEqual(["calendar"]);
    expect(cat("create_expense")).toEqual(["finance"]);
    expect(cat("add_liability_payment")).toEqual(["finance"]);
    expect(cat("get_accounts")).toEqual(["finance"]);
    expect(cat("log_medication_dose")).toEqual(["health"]);
    expect(cat("log_tracker_entry")).toEqual(["trackers"]);
    expect(cat("checkin_habit")).toEqual(["trackers"]);
    expect(cat("create_goal")).toEqual(["trackers"]);
    expect(cat("create_tracker", { category: "medication" })).toEqual(["health"]);
    expect(cat("schedule_medication_refills")).toEqual(["health", "calendar"]);
    // An argument of a shape nothing expects places the call strictly, and never throws.
    expect(cat("create_profile", { type: { toString: "x" } })).toEqual(["people", "assets", "finance"]);
    expect(cat("create_tracker", { category: { toString: "x" } })).toEqual(["trackers"]);
    expect(cat("get_summary", { entity_type: "habits" })).toEqual(["trackers"]);
    expect(cat("journal_entry")).toEqual(["journal"]);
    expect(cat("read_journal")).toEqual(["journal"]);
    expect(cat("create_note")).toEqual(["documents"]);
    expect(cat("search_documents")).toEqual(["documents"]);
    expect(cat("revalue_asset")).toEqual(["assets"]);
    expect(cat("convert_expense_to_asset")).toEqual(["finance", "assets"]);
    expect(cat("get_summary", { entity_type: "expenses" })).toEqual(["finance"]);
    expect(cat("get_summary", { entity_type: "all" })).toBe("all");
    expect(cat("delete_profile")).toBe("all");
    expect(cat("recall_memory")).toBe("all");
    expect(cat("a_tool_nobody_placed")).toBe("all");
  });

  it("a profile tool is placed by the STORED kind of profile; a type nobody stores needs all three", () => {
    expect(categoriesForProfileType("person")).toEqual(["people"]);
    expect(categoriesForProfileType("self")).toEqual(["people"]);
    expect(categoriesForProfileType("vehicle")).toEqual(["assets"]);
    expect(categoriesForProfileType("loan")).toEqual(["finance"]);
    expect(categoriesForProfileType("account")).toEqual(["finance"]);
    // The verifier, 2026-11-30: "family", "contact", "provider" were read as
    // People while the tool stored them as an asset.
    for (const odd of ["family", "contact", "provider", "friend", "partner", "", "whatever", null]) {
      expect(categoriesForProfileType(odd), String(odd)).toEqual(["people", "assets", "finance"]);
    }
    expect(categoriesForCall("create_profile", { type: "vehicle" })).toEqual(["assets"]);
    expect(categoriesForCall("create_profile", { type: "family" })).toEqual(["people", "assets", "finance"]);
    expect(categoriesForCall("update_profile", { name: "Honda" }, "vehicle")).toEqual(["assets"]);
    // A name that resolves to nothing known: every profile category, never just People.
    expect(categoriesForCall("update_profile", { name: "?" }, null)).toEqual(["people", "assets", "finance"]);
    const peopleOnly = only({ people: "write" });
    expect(grantAllows(peopleOnly, categoriesForCall("create_profile", { type: "family" }), "write").ok).toBe(false);
    expect(grantAllows(peopleOnly, categoriesForCall("update_profile", { name: "the Zeta Loan" }, null), "write").ok).toBe(false);
    expect(grantAllows(peopleOnly, categoriesForCall("create_profile", { type: "person" }), "write").ok).toBe(true);
  });

  it("a tracker tool passes with Trackers or with Health; the storage layer holds it to the tracker's kind", () => {
    expect(categoryForTracker({ category: "medication" })).toBe("health");
    expect(categoryForTracker({ category: "fitness", fields: [{ name: "adherence" }] })).toBe("health");
    expect(categoryForTracker({ category: "fitness" })).toBe("trackers");
    const health = only({ health: "write" }), trackers = only({ trackers: "write" }), tasks = only({ tasks: "full" });
    expect(grantAllowsTool(health, "log_tracker_entry", ["trackers"], "write").ok).toBe(true);
    expect(grantAllowsTool(trackers, "log_tracker_entry", ["trackers"], "write").ok).toBe(true);
    expect(grantAllowsTool(tasks, "log_tracker_entry", ["trackers"], "write").ok).toBe(false);
    // Habits and goals are Trackers only: Health does not open them.
    expect(grantAllowsTool(health, "checkin_habit", ["trackers"], "write").ok).toBe(false);
    expect(grantListsTool(trackers, "create_tracker", "write")).toBe(true);
    expect(grantListsTool(tasks, "create_tracker", "write")).toBe(false);
    // A medication tracker created by name is Health, with no way round.
    expect(grantAllowsTool(trackers, "create_tracker", categoriesForCall("create_tracker", { category: "medication" }), "write").ok).toBe(false);
  });

  it("every storage write and read is placed by what it touches", () => {
    expect(categoryForWriteNoun("Task")).toEqual(["tasks"]);
    expect(categoryForWriteNoun("Habit")).toEqual(["trackers"]);
    expect(categoryForWriteNoun("HabitCheckin")).toEqual(["trackers"]);
    expect(categoryForWriteNoun("Event")).toEqual(["calendar"]);
    expect(categoryForWriteNoun("LiabilityPayment")).toEqual(["finance"]);
    expect(categoryForWriteNoun("OccurrenceCharge")).toEqual(["finance"]);
    expect(categoryForWriteNoun("AccountBalance")).toEqual(["finance"]);
    expect(categoryForWriteNoun("JournalEntry")).toEqual(["journal"]);
    expect(categoryForWriteNoun("Document")).toEqual(["documents"]);
    expect(categoryForWriteNoun("Profile")).toBe("profile-row");
    expect(categoryForWriteNoun("ProfileFields")).toBe("profile-row");
    expect(categoryForWriteNoun("Entry")).toBe("tracker-row");
    expect(categoryForWriteNoun("AiActionLog")).toBe("ok");
    // Reaching across everything, or not placed: every category.
    expect(categoryForWriteNoun("Memory")).toBe("all");
    expect(categoryForWriteNoun("AllUserData")).toBe("all");
    expect(categoryForWriteNoun("SomethingNew")).toBe("all");
    expect(categoryForReadMethod("getHabits")).toEqual(["trackers"]);
    expect(categoryForReadMethod("getExpenses")).toEqual(["finance"]);
    expect(categoryForReadMethod("getProfiles")).toBe("profile-row");
    expect(categoryForReadMethod("getTrackers")).toBe("tracker-row");
    expect(categoryForReadMethod("getMemories")).toBe("all");
    expect(categoryForReadMethod("getPreference")).toBeNull();
  });

  it("no journal or finance tool is shown to a connection without that category", () => {
    const tasksOnly = only({ tasks: "full" });
    const shown = listedTools(catalog, tasksOnly, true).map((t) => t.chatTool);
    expect(shown).toContain("create_task");
    expect(shown).toContain("delete_task");
    for (const name of shown) {
      expect(/journal|expense|income|budget|liabilit|obligation|account|medication|tracker|habit|goal|note|document|artifact|profile/.test(String(name)), String(name)).toBe(false);
    }
    // It stores the plan it previews, so it is a write tool: never shown to a read-only connection.
    expect(listedTools(catalog, uniformGrant("read"), true).map((t) => t.chatTool)).not.toContain("preview_bulk_action");
    // Cross-category tools need every category.
    expect(shown).not.toContain("recall_memory");
    expect(shown).not.toContain("undo_last_action");
    expect(listedTools(catalog, uniformGrant("full"), true).map((t) => t.chatTool)).toContain("undo_last_action");
  });

  it("a read grant is shown no write tool; a write grant no delete tool", () => {
    expect(listedTools(catalog, uniformGrant("read"), true).every((t) => t.readOnly)).toBe(true);
    const write = listedTools(catalog, uniformGrant("write"), true).map((t) => t.name);
    expect(write).toContain("portol_create_task");
    expect(write.filter((n) => n.startsWith("portol_delete_"))).toEqual([]);
    expect(write).not.toContain("portol_merge_profiles");
  });

  it("a profile-limited connection is offered only tools whose rows say whose they are", () => {
    const limited = sanitizeGrant({ categories: uniformGrant("full").categories, profiles: ["p1"] });
    const shown = listedTools(catalog, limited, true).map((t) => t.chatTool);
    expect(shown.length).toBeGreaterThan(15);
    expect(shown.every((n) => MCP_PROFILE_SCOPED_TOOLS.has(String(n)))).toBe(true);
    for (const name of MCP_PROFILE_SCOPED_TOOLS) expect(catalog.some((t) => t.chatTool === name), name).toBe(true);
    expect(toolOffered(catalog.find((t) => t.chatTool === "get_budget_summary")!, limited)).toBe(false);
    expect(grantListsTool(limited, "query_tasks", "read")).toBe(true);
  });
});

describe("cross-category results are cut down to what may be read", () => {
  const rows = [
    { _type: "task", id: "t", linkedProfiles: [] }, { _type: "expense", id: "e", linkedProfiles: [] },
    { _type: "journal", id: "j" }, { _type: "memory", id: "m" },
    { _type: "profile", id: "p", type: "person" }, { _type: "profile", id: "car", type: "vehicle" }, null, "x",
  ];
  it("a medication tracker is Health; an ordinary one Trackers; a profile of an unplaced type needs all three", () => {
    const more = [{ _type: "tracker", id: "med", category: "medication", linkedProfiles: [] }, { _type: "tracker", id: "steps", category: "fitness", linkedProfiles: [] }, { _type: "profile", id: "odd", type: "family" }];
    expect(filterSearchRows(more, only({ trackers: "read" })).map((r: any) => r.id)).toEqual(["steps"]);
    expect(filterSearchRows(more, only({ health: "read" })).map((r: any) => r.id)).toEqual(["med"]);
    expect(filterSearchRows(more, only({ people: "read" }))).toEqual([]);
    expect(filterSearchRows(more, only({ people: "read", assets: "read", finance: "read" })).map((r: any) => r.id)).toEqual(["odd"]);
  });
  it("search", () => {
    expect(filterSearchRows(rows, uniformGrant("read"))).toHaveLength(rows.length);
    expect(filterSearchRows(rows, only({ tasks: "read" })).map((r: any) => r.id)).toEqual(["t"]);
    expect(filterSearchRows(rows, only({ finance: "read", assets: "read" })).map((r: any) => r.id)).toEqual(["e", "car"]);
    // Limited to some profiles: only rows that say whose they are, and never memory.
    const limited = sanitizeGrant({ categories: uniformGrant("read").categories, profiles: ["p"] });
    expect(filterSearchRows(rows, limited).map((r: any) => r.id)).toEqual(["t", "e", "p", "car"]);
  });
  it("calendar", () => {
    const result = { items: [{ type: "event", title: "a" }, { type: "task", title: "b" }, { type: "obligation", sourceType: "bill", title: "c" }, { type: "weird", title: "d" }], count: 4 };
    expect(filterCalendarResult(result, uniformGrant("read")).count).toBe(4);
    const cal = filterCalendarResult(result, only({ calendar: "read" }));
    expect(cal.items.map((i: any) => i.title)).toEqual(["a"]);
    expect(cal.count).toBe(1);
    expect(categoryForCalendarItem({ type: "event", sourceType: "document" })).toBe("documents");
  });
});

describe("credentials", () => {
  const USER = "3f2b8c1e-5a4d-4e6f-9a7b-0c1d2e3f4a5b";
  const SECRET = "A".repeat(43);
  it("a credential names its kind and account, and round-trips", () => {
    for (const kind of ["key", "at", "rt", "code"] as const) {
      const token = formatMcpToken(kind, USER, SECRET)!;
      expect(parseMcpToken(token)).toEqual({ kind, userId: USER });
    }
  });
  it("anything not shaped like one names no account", () => {
    for (const bad of ["", "portol_", "Bearer x", `portol_key_${SECRET}`, "portol_key_abc.short", `portol_key_!!!.${SECRET}`, `portol_xx_YWJj.${SECRET}`, `xportol_key_YWJj.${SECRET}`, `portol_YWJj.${SECRET}`]) {
      expect(parseMcpToken(bad), bad).toBeNull();
    }
  });
  it("text is scrubbed of anything shaped like a credential", () => {
    const token = formatMcpToken("at", USER, SECRET)!;
    const out = redactMcpTokens(`failed for ${token} and again ${token}.`);
    expect(out).not.toContain(SECRET);
    expect(out).toBe("failed for portol_[redacted] and again portol_[redacted].");
  });
  it("a stored row with an unusable entry drops that entry; expired approvals are dropped on write", () => {
    const hash = "a".repeat(64);
    const row = parseConnectionsRow(JSON.stringify({ connections: [
      { id: "k", kind: "key", name: " My\nkey ", keyHash: hash, grant: { categories: { tasks: "read" }, profiles: "all" } },
      { id: "bad1", kind: "key", keyHash: "nothex" }, { id: "bad2", kind: "wat", keyHash: hash },
      { id: "o", kind: "oauth", clientId: "pc_x", access: [{ hash, expiresAt: "2030-01-01T00:00:00Z" }, { hash: "zz", expiresAt: "x" }] },
      { id: "bad3", kind: "oauth" }, null,
    ], codes: [{ hash, clientId: "c", redirectUri: "https://a/b", challenge: "x", expiresAt: "2000-01-01T00:00:00Z" }] }));
    expect(row.connections.map((c) => c.id)).toEqual(["k", "o"]);
    expect(row.connections[0].name).toBe("My key");
    expect(row.connections[0].grant.categories.finance).toBe("none");
    expect(row.connections[1].access).toHaveLength(1);
    expect(JSON.parse(serializeConnectionsRow(row)).codes).toEqual([]);
    expect(parseConnectionsRow("not json")).toEqual({ connections: [], codes: [] });
    expect(MCP_CONNECTIONS_PREF).toBe("mcp_connections");
  });
});

describe("OAuth clients and where they may send a person back", () => {
  it("accepts https, http on this device, and an app's own scheme", () => {
    for (const ok of ["https://claude.ai/api/mcp/auth_callback", "http://localhost:3334/oauth/callback", "http://127.0.0.1:53682/cb", "http://[::1]:8080/cb", "cursor://anysphere.cursor-retrieval/oauth/callback", "vscode://vscode.github-authentication/did-authenticate", "com.example.app:/oauth2redirect"]) {
      expect(validRedirectUri(ok), ok).toBe(ok);
    }
  });
  it("refuses everything that could run code, leak the answer or hide where it goes", () => {
    // Second round: a denylist always misses one. Only a reverse-domain scheme or a known app's is accepted.
    for (const bad of ["microsoft-edge://https://evil.example", "googlechrome://evil.com", "shortcuts://run-shortcut?name=x", "rdp://x", "vnc://x", "sip://x", "onenote://x", "windowsdefender://", "calculator://", "tg://x", "whatsapp://send?text=x", "content://x", "android-app://com.x", "myapp://callback"]) {
      expect(validRedirectUri(bad), bad).toBeNull();
    }
    // The verifier, 2026-11-30: schemes the operating system hands to something else.
    for (const bad of ["ms-msdt:/id", "mailto:a@b.example", "tel:+15551234", "sms:+15551234", "jar:https://x.example/a.jar!/b", "ab:alert(1)", "search-ms:query=x", "ssh://host/x", "x:y"]) {
      expect(validRedirectUri(bad), bad).toBeNull();
    }
    for (const bad of [
      "javascript:alert(1)", "JAVASCRIPT:alert(1)", "data:text/html,<script>", "vbscript:x", "file:///etc/passwd", "about:blank", "blob:https://x/y",
      "http://evil.example/cb", "http://localhost.evil.example/cb", "https://user:pass@claude.ai/cb", "https://claude.ai/cb#frag",
      "https://claude.ai/cb with space", "https://claude.ai/\"><script>", "", "not a url", "//evil.example/cb", "ftp://x/y", "ws://localhost/x",
      `https://x.example/${"a".repeat(500)}`,
    ]) expect(validRedirectUri(bad), bad).toBeNull();
  });
  it("a client id carries exactly what was registered and has one spelling", () => {
    const id = encodeOAuthClient({ name: " Claude\n ", redirectUris: ["https://claude.ai/cb", "https://claude.ai/cb"] })!;
    expect(decodeOAuthClient(id)).toEqual({ name: "Claude", redirectUris: ["https://claude.ai/cb"] });
    expect(decodeOAuthClient(`${id}x`)).toBeNull();
    expect(decodeOAuthClient("pc_bogus")).toBeNull();
    expect(decodeOAuthClient(id.slice(3))).toBeNull();
    // A hand-made id smuggling a forbidden redirect is refused.
    const forged = "pc_" + Buffer.from(JSON.stringify({ n: "Claude", r: ["javascript:alert(1)"] })).toString("base64url");
    expect(decodeOAuthClient(forged)).toBeNull();
    expect(encodeOAuthClient({ name: "x", redirectUris: [] })).toBeNull();
    expect(encodeOAuthClient({ name: "x", redirectUris: ["javascript:alert(1)"] })).toBeNull();
  });
  it("a redirect must be one the client registered — exactly, except the port on this device", () => {
    const reg = ["https://claude.ai/cb", "http://localhost:3334/oauth/callback"];
    expect(redirectUriMatches(reg, "https://claude.ai/cb")).toBe("https://claude.ai/cb");
    expect(redirectUriMatches(reg, "https://claude.ai/cb/evil")).toBeNull();
    expect(redirectUriMatches(reg, "https://claude.ai.evil.example/cb")).toBeNull();
    expect(redirectUriMatches(reg, "http://localhost:49152/oauth/callback")).toBe("http://localhost:49152/oauth/callback");
    expect(redirectUriMatches(reg, "http://localhost:49152/other")).toBeNull();
    expect(redirectUriMatches(reg, "http://evil.example:3334/oauth/callback")).toBeNull();
    expect(redirectUriMatches(reg, undefined)).toBeNull();
  });
});

describe("the activity log's wording", () => {
  it("arguments are shortened: long text is only its length, and nothing private to the server is kept", () => {
    const args = summarizeArgs({ title: "Call the dentist", content: "x".repeat(500), amount: 4.5, __userMessage: "secret", idempotency_key: "k", nested: { a: 1 }, empty: null });
    expect(args.title).toBe("Call the dentist");
    expect(args.content).toMatch(/\(500 characters\)$/);
    expect(args.content.length).toBeLessThan(80);
    expect(args.amount).toBe("4.5");
    expect(args.nested).toBe('{"a":1}');
    expect(Object.keys(args)).not.toContain("__userMessage");
    expect(Object.keys(args)).not.toContain("idempotency_key");
    expect(Object.keys(args)).not.toContain("empty");
  });
  it("an audit row becomes an entry a person can read; a row that is not MCP's is not one", () => {
    const row = { id: "1", createdAt: "2026-11-30T10:00:00Z", source: "mcp", action: "mcp.create", entityType: "tasks", entityId: "t1", entityName: "Call the dentist", details: { connectionId: "c", connectionName: "Claude", tool: "portol_create_task", status: "ok", categories: ["tasks"] } };
    expect(activityFromAuditRow(row)).toMatchObject({ kind: "create", status: "ok", connectionName: "Claude", summary: "Created “Call the dentist” (create task)" });
    expect(activityFromAuditRow({ ...row, details: { ...row.details, status: "denied", reason: "no" }, action: "mcp.delete" })?.summary).toMatch(/^Refused: create task/);
    expect(activityFromAuditRow({ ...row, source: "manual" })).toBeNull();
    expect(activityFromAuditRow({ ...row, action: "mcp.bogus" })).toBeNull();
  });
});
