// ── Portol's MCP server: the protocol and the tool catalog ──────────────────
// Model Context Protocol over Streamable HTTP, stateless, JSON answers: one
// POST is one JSON-RPC message (or a batch) and one JSON answer. No sessions,
// no streams — a serverless function can answer any request on any instance.
//
// The tools are the app's OWN chat tools (TOOL_DEFINITIONS / runToolDirect in
// server/ai-engine.ts): an outside AI app and Portol's chat reach the same
// records through the same code, so every rule a chat tool keeps is kept here
// and a tool added to chat is reachable from here. Nothing in this file reads
// or writes a record itself.
//
// Kept free of imports from ai-engine so the route can load that (large)
// module lazily and tests can drive the protocol with a small catalog.
import { isDestructiveToolCall } from "@shared/destructive-intent";
import {
  MCP_CATEGORIES, MCP_CATEGORY_INFO, MCP_FILTERED_TOOLS, MCP_PROFILE_SCOPED_TOOLS, SEARCH_TYPE_CATEGORY,
  categoriesForCall, categoryForCalendarItem, categoriesForProfileType, categoryForTracker, grantAllowsTool, grantLimitsProfiles,
  grantListsTool, levelAllows, readableCategories,
  type McpAction, type McpCategory, type McpGrant, type ToolCategories,
} from "@shared/mcp-permissions";
import type { McpActivityKind, McpActivityStatus } from "@shared/mcp-activity";

export const MCP_SERVER_NAME = "portol-mcp-server";
export const MCP_SERVER_VERSION = "2.0.0";
/** Newest first. An initialize asking for another version is answered with the newest. */
export const MCP_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"] as const;
export const MCP_TOOL_PREFIX = "portol_";
/** A tool result longer than this is cut, and says so. */
export const MCP_CHARACTER_LIMIT = 25_000;

export interface ChatToolDef { name: string; description?: string; input_schema: any }

/** Chat tools that drive Portol's own screens or its own chat's memory: no use outside the app. */
export const MCP_EXCLUDED_TOOLS: ReadonlySet<string> = new Set([
  "navigate", "set_dashboard_scope", "open_document", "refresh_dashboard",
  "configure_dashboard_sections", "generate_chart", "refresh_ai_summary",
  "save_memory", "update_memory", "delete_memory",
  "create_notification", "dismiss_notifications", "mark_notifications_read", "set_notification_preferences",
  "upload_document",
]);

/** Reads that chat files under an action type of their own. */
// (preview_bulk_action is NOT one: it stores the plan it previews.)
const MCP_EXTRA_READS: ReadonlySet<string> = new Set(["recall_memory", "recall_actions"]);

/** Destructive whatever their arguments, beyond shared/destructive-intent's list. */
// A full refund removes the expense; un-completing a habit deletes its check-in.
const MCP_EXTRA_DESTRUCTIVE: ReadonlySet<string> = new Set(["merge_profiles", "repair_relations", "repair_profile_types", "refund_expense", "uncomplete_habit"]);
/** A status an update may not set at "write" level: it removes the record from the person's lists. */
const REMOVING_STATUS = /^(trash|trashed|deleted|archived|removed)$/i;

/**
 * The tools listed by default. Many AI apps handle a few dozen tools well and
 * refuse or degrade past a hundred, so the everyday ones are listed and the
 * rest are reached through portol_find_tools / portol_run_tool. `?tools=all`
 * on the server URL lists every tool instead.
 */
export const MCP_CORE_TOOLS: ReadonlySet<string> = new Set([
  // look things up
  "search", "recall_memory", "get_summary", "get_profile_data", "query_tasks", "query_calendar",
  "query_expenses", "spending_analytics", "get_budget_summary", "get_cashflow", "get_accounts",
  "get_liability_summary", "get_loan_schedule", "query_net_worth_history", "get_goal_progress",
  "read_journal", "search_notes", "search_documents", "retrieve_document", "get_related", "get_asset_rollup", "get_asset_financials", "get_record_details",
  // add and change
  "create_task", "update_task", "complete_task", "create_event", "update_event",
  "create_expense", "update_expense", "log_income", "log_tracker_entry", "create_tracker",
  "create_habit", "checkin_habit", "journal_entry", "append_journal_entry", "create_note", "update_note",
  "create_goal", "update_goal", "create_profile", "update_profile", "set_record_detail",
  "create_obligation", "update_obligation", "pay_obligation", "create_liability", "update_liability",
  "add_liability_payment", "create_account", "update_account_balance", "set_budget", "link_entities",
  // bank sync (an AI app with a bank connector hands the rows over)
  "finance_sync_state", "import_accounts", "import_transactions",
  // remove
  "delete_task", "delete_event", "delete_expense", "delete_note", "undo_last_action",
]);

/** Added to a tool's own description: what chat enforces from the user's words, an outside model is told. */
/** Said with every document answer (owner, 2026-12-01: "Do not automatically change my saved address based on the driver's license. Document information may be outdated."). */
export const DOCUMENT_CAUTION = "A document shows what was true when it was issued and may be out of date. Never change a saved address, profile field or any other record because a document or its picture differs from it: say what differs, and change something only when the person asks for that change.";

const MCP_DESCRIPTION_NOTES: Record<string, string> = {
  create_profile: "Only call this when the person explicitly asked for a profile to be created. A name mentioned in passing is not a request: a birthday is a yearly event, a call is a task, a gift is an expense.",
  log_tracker_entry: "One food or drink per call: 'a banana and a doughnut' is two calls.",
  retrieve_document: "Use this when the person asks to SEE, open, show or pull up a document or its photo (a driver's license, an insurance card, a receipt, a PDF): the answer carries the stored picture itself as an image — for a PDF, one page (ask for another with documentId and page) — beside the document's name, kind, dates and a link that opens it in Portol. Several documents at once: documentIds, or max with a query. search_documents only lists details. " + DOCUMENT_CAUTION,
};

export interface McpTool {
  /** The name outside the app (`portol_<chat tool>`). */
  name: string;
  /** The chat tool it runs; null for the two catalog tools. */
  chatTool: string | null;
  title: string;
  description: string;
  inputSchema: any;
  readOnly: boolean;
  /** Destructive whatever its arguments (some tools are only for some arguments: see isDestructiveCall). */
  destructive: boolean;
  core: boolean;
}

const titleOf = (name: string) => name.split("_").map((w) => (w ? w[0].toUpperCase() + w.slice(1) : w)).join(" ");

export const FIND_TOOLS = `${MCP_TOOL_PREFIX}find_tools`;
export const RUN_TOOL = `${MCP_TOOL_PREFIX}run_tool`;

/** Every chat tool an outside app may reach, in chat's order. */
export function buildMcpCatalog(defs: ChatToolDef[], readOnlyTools: ReadonlySet<string>): McpTool[] {
  const out: McpTool[] = [];
  for (const d of defs) {
    if (!d || typeof d.name !== "string" || MCP_EXCLUDED_TOOLS.has(d.name)) continue;
    const readOnly = readOnlyTools.has(d.name) || MCP_EXTRA_READS.has(d.name);
    const note = MCP_DESCRIPTION_NOTES[d.name];
    out.push({
      name: `${MCP_TOOL_PREFIX}${d.name}`,
      chatTool: d.name,
      title: titleOf(d.name),
      description: [String(d.description || titleOf(d.name)), note].filter(Boolean).join("\n\n"),
      inputSchema: d.input_schema && d.input_schema.type === "object" ? d.input_schema : { type: "object", properties: {} },
      readOnly,
      destructive: !readOnly && (isDestructiveToolCall(d.name, null) || MCP_EXTRA_DESTRUCTIVE.has(d.name)),
      core: MCP_CORE_TOOLS.has(d.name),
    });
  }
  return out;
}

/** Is THIS call destructive? `manage_document` is only when its action is delete. */
export function isDestructiveCall(tool: McpTool, args: Record<string, any> | null | undefined): boolean {
  if (tool.destructive) return true;
  if (!tool.chatTool || tool.readOnly) return false;
  const status = args?.changes?.status ?? args?.status;
  if (/^update_/.test(tool.chatTool) && typeof status === "string" && REMOVING_STATUS.test(status.trim())) return true;
  return isDestructiveToolCall(tool.chatTool, args ?? null);
}

function metaTools(): McpTool[] {
  return [
    {
      name: FIND_TOOLS, chatTool: null, title: "Find Tools", readOnly: true, destructive: false, core: true,
      description:
        "Search Portol's full tool catalog. The tools listed directly are the everyday ones; many more exist (medications, budgets, loans and payments, ownership, documents, artifacts, bulk actions, diagnostics…). " +
        "Returns matching tools with their descriptions and input schemas; run one with portol_run_tool. Call with no query to list every tool name.",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: "Words to look for in tool names and descriptions, e.g. 'medication dose', 'budget', 'merge'." },
          limit: { type: "integer", minimum: 1, maximum: 25, description: "Most tools to return in full (default 8)." },
        },
      },
    },
    {
      name: RUN_TOOL, chatTool: null, title: "Run Tool", readOnly: false, destructive: true, core: true,
      description:
        "Run any Portol tool by name — one found with portol_find_tools that is not listed directly. Pass the tool's name and the arguments its input schema asks for. " +
        "What this connection may do still applies: a read-only connection can only run read tools.",
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string", description: "The tool's name as portol_find_tools returned it, e.g. 'portol_log_medication_dose'." },
          arguments: { type: "object", description: "The arguments for that tool, matching its input schema.", additionalProperties: true },
        },
        required: ["name"],
      },
    },
  ];
}

/** What a call does, for the grant: a read, a write, or a delete. */
export function actionOf(tool: McpTool, args: Record<string, any> | null | undefined): McpAction {
  if (tool.readOnly) return "read";
  return isDestructiveCall(tool, args) ? "delete" : "write";
}

/** May this connection be SHOWN the tool at all (before any arguments)? */
export function toolOffered(tool: McpTool, grant: McpGrant): boolean {
  if (!tool.chatTool) return true;
  if (grantLimitsProfiles(grant) && !MCP_PROFILE_SCOPED_TOOLS.has(tool.chatTool)) return false;
  return grantListsTool(grant, tool.chatTool, tool.readOnly ? "read" : tool.destructive ? "delete" : "write");
}

/** The tools a connection is SHOWN: what its grant allows, core only unless `all`. */
export function listedTools(catalog: McpTool[], grant: McpGrant, all: boolean): McpTool[] {
  const allowed = catalog.filter((t) => toolOffered(t, grant));
  if (all) return allowed;
  const core = allowed.filter((t) => t.core);
  // The two catalog tools are listed only when they reach something not shown.
  return allowed.length > core.length ? [...core, ...metaTools()] : core;
}

const IDEMPOTENCY_ARG = "idempotency_key";
/** 1–120 printable ASCII characters, no spaces. */
export const IDEMPOTENCY_KEY_RE = /^[\x21-\x7e]{1,120}$/;
const IDEMPOTENCY_SCHEMA = {
  type: "string", minLength: 1, maxLength: 120, pattern: "^[!-~]{1,120}$",
  description: "Optional. A value you choose for THIS one change: 1–120 printable characters, no spaces (a UUID is fine). If the request is sent again with the same key — after a timeout, say — Portol answers with the first result and writes nothing twice. Use a new key for every separate change, including two that look identical.",
};

function toolListing(t: McpTool) {
  const schema = t.readOnly || !t.chatTool
    ? t.inputSchema
    : { ...t.inputSchema, properties: { ...(t.inputSchema.properties || {}), [IDEMPOTENCY_ARG]: IDEMPOTENCY_SCHEMA } };
  return {
    name: t.name,
    title: t.title,
    description: t.description,
    inputSchema: schema,
    annotations: {
      title: t.title,
      readOnlyHint: t.readOnly,
      destructiveHint: !t.readOnly && t.destructive,
      idempotentHint: t.readOnly,
      openWorldHint: false,
    },
    // A host that draws MCP Apps shows this tool's picture in the conversation
    // (M11); every other host ignores the key and reads the result as before.
    ...(t.name === DOCUMENT_VIEW_TOOL ? { _meta: documentViewToolMeta() } : {}),
  };
}

export function mcpInstructions(grant: McpGrant): string {
  const readable = readableCategories(grant);
  const canWrite = MCP_CATEGORIES.filter((c) => levelAllows(grant.categories[c], "write"));
  const canDelete = MCP_CATEGORIES.filter((c) => levelAllows(grant.categories[c], "delete"));
  const names = (cs: McpCategory[]) => cs.map((c) => MCP_CATEGORY_INFO[c].label).join(", ");
  const everything = readable.length === MCP_CATEGORIES.length;
  return [
    "Portol is one person's life dashboard: tasks, calendar, money (expenses, income, bills, loans, accounts, assets, net worth), health trackers, habits, goals, journal, notes, documents, and the people, pets and things they belong to.",
    "Look before you write: find an existing record (portol_search, or the query tool for that kind of record) rather than creating a second one.",
    "Report only what a tool result confirms. A result with an error, or with fields listed as not stored, was not (fully) saved: say so.",
    "Dates are calendar days as YYYY-MM-DD in the person's own time zone. Money is in dollars.",
    "A loan or card is one record: its payment amount and due day are fields on it, never a second bill beside it.",
    "Journal entries and notes are saved in the person's own words; do not paraphrase what they asked you to save.",
    DOCUMENT_CAUTION,
    "If a write request may be sent twice (a retry after a timeout), pass the same idempotency_key both times; use a new one for every separate change.",
    everything
      ? "This connection can read every kind of record."
      : `This connection can read only: ${names(readable) || "nothing"}. Anything else is refused; the person changes what an app may reach in Portol → Settings → Connected apps.`,
    canWrite.length === 0
      ? "It is read-only: it changes nothing."
      : `It can add and change: ${names(canWrite)}.${canDelete.length ? ` It can delete: ${names(canDelete)} — only when the person asked for exactly that.` : " It cannot delete."}`,
    ...(grantLimitsProfiles(grant) ? ["It is limited to some of the account's profiles: records of other people are not visible to it, and account-wide figures (budgets, net worth, bank data) are not offered."] : []),
    "More tools than are listed exist: portol_find_tools searches them and portol_run_tool runs one.",
  ].join("\n");
}

// ── JSON-RPC ────────────────────────────────────────────────────────────────

export interface McpActivityNote {
  kind: McpActivityKind;
  status: McpActivityStatus;
  tool: string;
  categories: string[];
  recordId?: string | null;
  recordName?: string | null;
  args?: unknown;
  reason?: string | null;
  ms?: number;
}

export interface McpContext {
  grant: McpGrant;
  /** List every tool instead of the core set (`?tools=all`). */
  allTools: boolean;
  catalog: McpTool[];
  /** The session the client was given at initialize (it names a retry of the same request). */
  sessionId?: string | null;
  /** This deployment's public address, for links back into the app. */
  baseUrl?: string;
  /** The type of the profile a profile tool names, to place the call in a category. */
  profileTypeByName?: (name: string) => Promise<string | null>;
  /**
   * Runs one chat tool for the authenticated account under the call's access
   * scope. `requestKey` names the request: the same key answers with the first
   * result instead of writing again.
   */
  runTool: (chatTool: string, args: Record<string, any>, opts: { readOnly: boolean; requestKey: string | null }) => Promise<{ result: any; replayed?: boolean }>;
  /** Appends one entry to the activity log. */
  log?: (note: McpActivityNote) => Promise<void>;
}

type JsonRpcId = string | number | null;
const rpcResult = (id: JsonRpcId, result: any) => ({ jsonrpc: "2.0" as const, id, result });
const rpcError = (id: JsonRpcId, code: number, message: string) => ({ jsonrpc: "2.0" as const, id, error: { code, message } });

import { DOCUMENT_VIEW_TOOL, documentViewToolMeta, listedMcpResources, readMcpResource } from "./mcp-document-view";

type McpContent = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };
type McpToolResult = { content: McpContent[]; isError: boolean; structuredContent?: Record<string, unknown> };

function textResult(value: any, isError: boolean): McpToolResult {
  let text: string;
  if (typeof value === "string") text = value;
  else { try { text = JSON.stringify(value ?? null, null, 1); } catch { text = String(value); } }
  if (text.length > MCP_CHARACTER_LIMIT) {
    text = `${text.slice(0, MCP_CHARACTER_LIMIT)}\n…[cut at ${MCP_CHARACTER_LIMIT} characters of ${text.length}. Ask for less at once: a narrower query, a date range or a smaller limit.]`;
  }
  return { content: [{ type: "text", text }], isError };
}

/**
 * A document answer for an app with no Portol screen: the details as text, each
 * document's picture (a photo, or one page of a PDF) as an MCP image block in
 * the same order, where to open the original, and `structuredContent` for the
 * inline view. A picture never rides in the text (it would be cut at the
 * character limit), and no address of a file is ever given: the only link
 * opens the document's page in Portol, which asks the person to sign in.
 */
export function documentResult(result: any, baseUrl: string): McpToolResult {
  const { __files, __view, __file: _old, documentPreview: _preview, ...rest } = result as Record<string, any>;
  const files: any[] = Array.isArray(__files) ? __files : [];
  const views: any[] = Array.isArray(__view) ? __view : [];
  const base = baseUrl.replace(/\/+$/, "");
  const linkFor = (id: unknown) => (typeof id === "string" && /^[A-Za-z0-9_-]{1,80}$/.test(id) ? `${base}/#/documents/${id}` : null);
  const images: McpContent[] = [];
  const shown = views.map((v) => {
    const f = files.find((x) => x && x.id === v.id);
    const sent = !!f && f.ok === true && typeof f.data === "string" && f.data.length > 0;
    if (sent) images.push({ type: "image", data: f.data as string, mimeType: String(f.mimeType) });
    return {
      ...v,
      openInPortol: linkFor(v.id),
      picture: sent
        ? { attached: true, image: images.length, kind: f.kind, mimeType: f.mimeType, bytes: f.bytes, ...(f.pageCount ? { page: f.page, pageCount: f.pageCount } : {}),
            ...(f.incomplete === true ? { incomplete: true, incompleteNote: "Part of this page is not shown (an image in it is too large to draw). Open the document in Portol to see all of it." } : {}) }
        : { attached: false, kind: f?.kind || "other", reason: String(f?.reason || "no picture was read"), ...(f?.pageCount ? { pageCount: f.pageCount } : {}) },
    };
  });
  const first = shown[0];
  const several = shown.length > 1;
  const pdf = shown.some((d) => d.picture.attached && d.picture.kind === "pdf" && d.picture.pageCount > 1);
  const note = [
    images.length
      ? `${images.length === 1 ? "The picture follows" : `${images.length} pictures follow, in the order of "shown"`} as ${images.length === 1 ? "an image" : "images"}. An app that draws Portol's document view shows ${several ? "them" : "it"} to the person; otherwise give the link, which opens the document in Portol (they must be signed in).`
      : "No picture is attached. Give the person the link: it opens the document in Portol (they must be signed in).",
    pdf ? "A PDF is shown one page at a time: call again with documentId and page for another page." : "",
  ].filter(Boolean).join(" ");
  const text = textResult({
    ...rest,
    ...(first?.openInPortol ? { openInPortol: first.openInPortol } : {}),
    ...(first ? { picture: first.picture } : {}),
    shown: shown.map(({ id, name, typeLabel, dates, openInPortol, picture }) => ({ id, name, typeLabel, dates, openInPortol, picture })),
    note,
    caution: DOCUMENT_CAUTION,
  }, false);
  return {
    content: [...text.content, ...images],
    structuredContent: { documents: shown, totalMatches: Number(rest.totalMatches) || shown.length, ...(Array.isArray(rest.notFoundIds) ? { notFoundIds: rest.notFoundIds } : {}) },
    isError: false,
  };
}

/** A chat tool's result failed when it says so. */
function resultFailed(result: any): boolean {
  if (!result || typeof result !== "object" || Array.isArray(result)) return false;
  return !!result.error || result.success === false;
}

/** The record a write's result names, for the activity log. */
function resultTarget(result: any): { id?: string; name?: string } {
  if (!result || typeof result !== "object" || Array.isArray(result)) return {};
  const e = result.entity || result.task || result.expense || result.event || result.habit || result.obligation
    || result.income || result.artifact || result.profile || result.goal || result.tracker || result.note || result;
  const id = e?.id ?? result.id;
  const name = e?.name ?? e?.title ?? e?.description ?? result.name ?? result.title;
  return { ...(typeof id === "string" ? { id } : {}), ...(typeof name === "string" && name ? { name } : {}) };
}

function writeKind(chatTool: string, action: McpAction): McpActivityKind {
  if (action === "read") return "read";
  if (action === "delete") return "delete";
  return /^(create_|log_|add_|duplicate_|journal_entry$|append_journal_entry$|set_budget$)/.test(chatTool) ? "create" : "modify";
}

function findTools(ctx: McpContext, args: Record<string, any>) {
  const allowed = ctx.catalog.filter((t) => toolOffered(t, ctx.grant));
  const words = String(args.query ?? "").toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1);
  if (words.length === 0) {
    return { total: allowed.length, tools: allowed.map((t) => t.name), note: "Call again with a query to get descriptions and input schemas." };
  }
  const limit = Math.min(25, Math.max(1, Number.isFinite(Number(args.limit)) ? Math.floor(Number(args.limit)) : 8));
  const scored = allowed
    .map((t) => {
      const name = t.name.toLowerCase(), desc = t.description.toLowerCase();
      let score = 0;
      for (const w of words) score += (name.includes(w) ? 3 : 0) + (desc.includes(w) ? 1 : 0);
      return { t, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score);
  return {
    total: scored.length,
    tools: scored.slice(0, limit).map(({ t }) => ({
      name: t.name, description: t.description, inputSchema: toolListing(t).inputSchema,
      readOnly: t.readOnly, destructive: t.destructive,
    })),
    ...(scored.length > limit ? { note: `${scored.length - limit} more matched. Narrow the query or raise limit.` } : {}),
    ...(scored.length === 0 ? { note: "Nothing matched. Call with no query to list every tool name." } : {}),
  };
}

/** Search rows cut down to the categories (and, for a limited connection, the kinds of row) the grant may read. */
export function filterSearchRows(result: any, grant: McpGrant): any {
  if (!Array.isArray(result)) return result;
  const readable = new Set(readableCategories(grant));
  const everything = readable.size === MCP_CATEGORIES.length;
  const limited = grantLimitsProfiles(grant);
  if (everything && !limited) return result;
  return result.filter((row) => {
    if (!row || typeof row !== "object") return false;
    const type = String(row._type ?? "");
    const cats = type === "profile" ? categoriesForProfileType(row.type)
      : type === "tracker" ? [categoryForTracker(row)]
      : SEARCH_TYPE_CATEGORY[type] ? [SEARCH_TYPE_CATEGORY[type]] : null;
    // A kind of row nobody placed in a category is shown only to a connection that reads everything.
    if (!cats) return everything && !limited;
    if (!cats.every((c) => readable.has(c))) return false;
    // A limited connection sees only rows that say whose they are.
    return !limited || type === "profile" || Array.isArray(row.linkedProfiles);
  });
}

/** Calendar items cut down the same way. */
export function filterCalendarResult(result: any, grant: McpGrant): any {
  if (!result || typeof result !== "object" || !Array.isArray(result.items)) return result;
  const readable = new Set(readableCategories(grant));
  if (readable.size === MCP_CATEGORIES.length) return result;
  const items = result.items.filter((item: any) => {
    const cat = categoryForCalendarItem(item);
    return !!cat && readable.has(cat);
  });
  return { ...result, items, count: items.length };
}

const labelsOf = (cats: McpCategory[]) => cats.map((c) => MCP_CATEGORY_INFO[c].label).join(", ");
const SETTINGS_HINT = "The person can change what this app may reach in Portol → Settings → Connected apps.";

async function callTool(ctx: McpContext, rawName: unknown, rawArgs: unknown, rpcId: JsonRpcId): Promise<McpToolResult> {
  try {
    return await callToolChecked(ctx, rawName, rawArgs, rpcId);
  } catch (e: any) {
    // Arguments of a shape nothing expected: a tool error the model can read, never a protocol failure.
    console.error("[mcp] tool call failed before it ran:", e?.message || e);
    return textResult({ error: "That call could not be understood, so nothing was run. Check the tool's input schema." }, true);
  }
}

async function callToolChecked(ctx: McpContext, rawName: unknown, rawArgs: unknown, rpcId: JsonRpcId): Promise<McpToolResult> {
  let name = String(rawName ?? "");
  let args: Record<string, any> = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? { ...(rawArgs as Record<string, any>) } : {};

  if (name === FIND_TOOLS) {
    await ctx.log?.({ kind: "read", status: "ok", tool: FIND_TOOLS, categories: [], args });
    return textResult(findTools(ctx, args), false);
  }
  if (name === RUN_TOOL) {
    name = String(args.name ?? "");
    if (name && !name.startsWith(MCP_TOOL_PREFIX)) name = `${MCP_TOOL_PREFIX}${name}`;
    const inner = args.arguments;
    const outerKey = args[IDEMPOTENCY_ARG];
    args = inner && typeof inner === "object" && !Array.isArray(inner) ? { ...inner } : {};
    if (outerKey !== undefined && args[IDEMPOTENCY_ARG] === undefined) args[IDEMPOTENCY_ARG] = outerKey;
    if (name === RUN_TOOL || name === FIND_TOOLS) return textResult({ error: "Call that tool directly." }, true);
  }

  const tool = ctx.catalog.find((t) => t.name === name);
  if (!tool || !tool.chatTool) {
    // Asked for, and not a tool: still part of what the app did.
    await ctx.log?.({ kind: "read", status: "denied", tool: String(name).slice(0, 80) || "(no name)", categories: [], reason: "no such tool" });
    return textResult({ error: `No tool named "${String(name).slice(0, 80)}". Use ${FIND_TOOLS} to search the tools this server has.` }, true);
  }
  const chatTool = tool.chatTool;
  const sentKey = args[IDEMPOTENCY_ARG];
  delete args[IDEMPOTENCY_ARG];
  const explicitKey = typeof sentKey === "string" && IDEMPOTENCY_KEY_RE.test(sentKey) ? sentKey : null;
  const action = actionOf(tool, args);
  const started = Date.now();
  const note = (status: McpActivityStatus, categories: ToolCategories, extra: Partial<McpActivityNote> = {}) =>
    ctx.log?.({
      kind: writeKind(chatTool, action), status, tool: name,
      categories: categories === "all" ? ["everything"] : categories,
      args, ms: Date.now() - started, ...extra,
    });
  const deny = async (code: string, error: string, categories: ToolCategories) => {
    await note("denied", categories, { reason: error });
    return textResult({ error, code }, true);
  };

  // A key that cannot be used is an error, never silently dropped: the caller
  // believes a retry is safe, and without the key it would write twice.
  if (sentKey !== undefined && sentKey !== null && !explicitKey && action !== "read") {
    return deny("INVALID_IDEMPOTENCY_KEY", `idempotency_key must be 1 to 120 printable ASCII characters with no spaces (a UUID works). ${name} was not run and nothing was changed.`, "all");
  }

  // 1. A connection limited to some profiles uses only tools whose rows say whose they are.
  if (grantLimitsProfiles(ctx.grant) && !MCP_PROFILE_SCOPED_TOOLS.has(chatTool)) {
    return deny("PROFILE_LIMITED", `This connection is limited to some of the account's profiles, and ${name} works across the whole account, so it was not run and nothing was changed. ${SETTINGS_HINT}`, "all");
  }

  // 2. The categories the call touches, and whether the grant allows the action on each.
  let categories: ToolCategories;
  const filtered = MCP_FILTERED_TOOLS.has(chatTool);
  if (filtered) {
    categories = readableCategories(ctx.grant);
    if (categories.length === 0) return deny("CATEGORY_NOT_ALLOWED", `This connection may not read anything, so ${name} was not run. ${SETTINGS_HINT}`, "all");
  } else {
    let profileType: string | null = null;
    if (chatTool === "update_profile" && ctx.profileTypeByName && typeof args.name === "string") {
      try { profileType = await ctx.profileTypeByName(args.name); } catch { profileType = null; }
    }
    categories = categoriesForCall(chatTool, args, profileType);
    const decision = grantAllowsTool(ctx.grant, chatTool, categories, action);
    if (!decision.ok) {
      const what = categories === "all" ? "every kind of record" : labelsOf(decision.missing);
      const verb = action === "read" ? "read" : action === "write" ? "add or change" : "delete";
      return deny(decision.code,
        `This connection may not ${verb} ${what}, so ${name} was not run and nothing was changed. ${SETTINGS_HINT}`, categories);
    }
  }

  // 3. Run it. The same request (the same idempotency key, or a retry of the
  //    same JSON-RPC request in the same session) is answered from the first run.
  const requestKey = action === "read" ? null
    : explicitKey ? `k:${explicitKey}`
    : ctx.sessionId && rpcId !== null && rpcId !== undefined ? `s:${ctx.sessionId}:${typeof rpcId}:${rpcId}` : null;
  try {
    const { result: raw, replayed } = await ctx.runTool(chatTool, args, { readOnly: action === "read", requestKey });
    const result = chatTool === "search" ? filterSearchRows(raw, ctx.grant)
      : chatTool === "query_calendar" ? filterCalendarResult(raw, ctx.grant)
      : raw;
    const failed = resultFailed(result);
    const target = action === "read" ? {} : resultTarget(result);
    // A create that found the record already there wrote nothing: the log says so.
    const existed = !failed && action !== "read" && result && typeof result === "object" && (result as any).deduped === true;
    await note(failed ? "error" : replayed ? "replayed" : "ok", categories, {
      ...(existed ? { kind: "read" as const } : {}),
      recordId: target.id ?? null, recordName: target.name ?? null,
      ...(failed ? { reason: String(result?.error || "the change was not stored") } : existed ? { reason: "already existed; nothing new was created" } : {}),
    });
    if (chatTool === "retrieve_document" && !failed && result && typeof result === "object" && (result as any).found === true) {
      return documentResult(result, ctx.baseUrl || "https://portol.me");
    }
    // A private key never leaves in a text result, whatever tool set it.
    if (result && typeof result === "object" && !Array.isArray(result)) {
      for (const k of ["__file", "__files", "__view"]) if (k in (result as any)) delete (result as any)[k];
    }
    return textResult(result, failed);
  } catch (e: any) {
    const access = e && typeof e === "object" && /^MCP_(READ_ONLY|PROFILE_NOT_ALLOWED|CATEGORY_NOT_ALLOWED)$/.test(String(e.code));
    if (access) return deny(e.code, `${e.message} ${name} did not complete.`, categories);
    // The message of an internal failure can name tables or hosts: not sent.
    console.error(`[mcp] ${name} failed:`, e?.message || e);
    await note("error", categories, { reason: "internal error" });
    return textResult({ error: `${name} failed inside Portol and nothing is confirmed saved. Read the record back before trying again.` }, true);
  }
}

async function handleOne(msg: any, ctx: McpContext): Promise<object | null> {
  if (!msg || typeof msg !== "object" || Array.isArray(msg) || msg.jsonrpc !== "2.0") {
    return rpcError(null, -32600, "Invalid Request: expected a JSON-RPC 2.0 message.");
  }
  // A response or a notification from the client needs no answer.
  if (typeof msg.method !== "string") return null;
  const isNotification = msg.id === undefined || msg.id === null;
  if (isNotification) return null;
  if (typeof msg.id !== "string" && typeof msg.id !== "number") return rpcError(null, -32600, "Invalid Request: id must be a string or a number.");
  const id: JsonRpcId = msg.id;
  const params = msg.params && typeof msg.params === "object" && !Array.isArray(msg.params) ? msg.params : {};

  switch (msg.method) {
    case "initialize": {
      const asked = String(params.protocolVersion ?? "");
      const version = (MCP_PROTOCOL_VERSIONS as readonly string[]).includes(asked) ? asked : MCP_PROTOCOL_VERSIONS[0];
      return rpcResult(id, {
        protocolVersion: version,
        capabilities: { tools: { listChanged: false }, resources: { listChanged: false, subscribe: false } },
        serverInfo: { name: MCP_SERVER_NAME, title: "Portol", version: MCP_SERVER_VERSION },
        instructions: mcpInstructions(ctx.grant),
      });
    }
    case "ping":
      return rpcResult(id, {});
    case "tools/list":
      return rpcResult(id, { tools: listedTools(ctx.catalog, ctx.grant, ctx.allTools).map(toolListing) });
    case "tools/call":
      return rpcResult(id, await callTool(ctx, params.name, params.arguments, id));
    // Not offered, but asked for by some clients whatever the capabilities say.
    // The one resource is a fixed page with no data in it (the picture view).
    case "resources/list": return rpcResult(id, { resources: listedMcpResources() });
    case "resources/read": {
      const found = readMcpResource(params.uri, ctx.baseUrl);
      return found ? rpcResult(id, found) : rpcError(id, -32002, "Resource not found.");
    }
    case "resources/templates/list": return rpcResult(id, { resourceTemplates: [] });
    case "prompts/list": return rpcResult(id, { prompts: [] });
    default:
      return rpcError(id, -32601, `Method not found: ${String(msg.method).slice(0, 80)}`);
  }
}

/** Does a POST body start a session (an initialize request)? */
export function bodyInitializes(body: unknown): boolean {
  return (Array.isArray(body) ? body : [body]).some((m: any) => m && typeof m === "object" && m.method === "initialize" && m.id !== undefined && m.id !== null);
}

/**
 * Answer one POST body. `status` 202 with no body when nothing in it asked
 * for an answer (notifications, client responses).
 */
export async function handleMcpBody(body: unknown, ctx: McpContext): Promise<{ status: number; body?: object | object[] }> {
  if (Array.isArray(body)) {
    if (body.length === 0) return { status: 400, body: rpcError(null, -32600, "Invalid Request: empty batch.") };
    if (body.length > 20) return { status: 400, body: rpcError(null, -32600, "Invalid Request: a batch holds at most 20 messages.") };
    const answers: object[] = [];
    // One at a time: two writes in one batch take turns, as two chat tools do.
    for (const m of body) { const a = await handleOne(m, ctx); if (a) answers.push(a); }
    return answers.length ? { status: 200, body: answers } : { status: 202 };
  }
  if (!body || typeof body !== "object") return { status: 400, body: rpcError(null, -32700, "Parse error: the body must be a JSON-RPC message.") };
  const answer = await handleOne(body, ctx);
  return answer ? { status: 200, body: answer } : { status: 202 };
}
