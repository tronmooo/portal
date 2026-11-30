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
import { accessAllows, type McpAccess } from "@shared/mcp-keys";

export const MCP_SERVER_NAME = "portol-mcp-server";
export const MCP_SERVER_VERSION = "1.0.0";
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
const MCP_EXTRA_READS: ReadonlySet<string> = new Set(["recall_memory", "recall_actions", "preview_bulk_action"]);

/** Destructive whatever their arguments, beyond shared/destructive-intent's list. */
const MCP_EXTRA_DESTRUCTIVE: ReadonlySet<string> = new Set(["merge_profiles", "repair_relations", "repair_profile_types"]);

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
  "read_journal", "search_notes", "search_documents", "get_related", "get_asset_rollup", "get_record_details",
  // add and change
  "create_task", "update_task", "complete_task", "create_event", "update_event",
  "create_expense", "update_expense", "log_income", "log_tracker_entry", "create_tracker",
  "create_habit", "checkin_habit", "journal_entry", "append_journal_entry", "create_note", "update_note",
  "create_goal", "update_goal", "create_profile", "update_profile", "set_record_detail",
  "create_obligation", "update_obligation", "pay_obligation", "create_liability", "update_liability",
  "add_liability_payment", "create_account", "update_account_balance", "set_budget", "link_entities",
  // remove
  "delete_task", "delete_event", "delete_expense", "delete_note", "undo_last_action",
]);

/** Added to a tool's own description: what chat enforces from the user's words, an outside model is told. */
const MCP_DESCRIPTION_NOTES: Record<string, string> = {
  create_profile: "Only call this when the person explicitly asked for a profile to be created. A name mentioned in passing is not a request: a birthday is a yearly event, a call is a task, a gift is an expense.",
  log_tracker_entry: "One food or drink per call: 'a banana and a doughnut' is two calls.",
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
  return !!tool.chatTool && !tool.readOnly && isDestructiveToolCall(tool.chatTool, args ?? null);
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

/** The tools a connection is SHOWN: what its access allows, core only unless `all`. */
export function listedTools(catalog: McpTool[], access: McpAccess, all: boolean): McpTool[] {
  const allowed = catalog.filter((t) => accessAllows(access, t));
  if (all) return allowed;
  const core = allowed.filter((t) => t.core);
  // The two catalog tools are listed only when they reach something not shown.
  return allowed.length > core.length ? [...core, ...metaTools()] : core;
}

function toolListing(t: McpTool) {
  return {
    name: t.name,
    title: t.title,
    description: t.description,
    inputSchema: t.inputSchema,
    annotations: {
      title: t.title,
      readOnlyHint: t.readOnly,
      destructiveHint: !t.readOnly && t.destructive,
      idempotentHint: t.readOnly,
      openWorldHint: false,
    },
  };
}

export function mcpInstructions(access: McpAccess): string {
  return [
    "Portol is one person's life dashboard: tasks, calendar, money (expenses, income, bills, loans, accounts, assets, net worth), health trackers, habits, goals, journal, notes, documents, and the people, pets and things they belong to.",
    "Look before you write: use portol_search or portol_recall_memory to find an existing record rather than creating a second one.",
    "Report only what a tool result confirms. A result with an error, or with fields listed as not stored, was not (fully) saved: say so.",
    "Dates are calendar days as YYYY-MM-DD in the person's own time zone. Money is in dollars.",
    "A loan or card is one record: its payment amount and due day are fields on it, never a second bill beside it.",
    "Journal entries and notes are saved in the person's own words; do not paraphrase what they asked you to save.",
    access === "read"
      ? "This connection is read-only: it can look things up and changes nothing."
      : access === "write"
        ? "This connection can add and change records but cannot delete, merge or undo."
        : "This connection can also delete, merge and undo. Do that only when the person asked for exactly that.",
    "More tools than are listed exist: portol_find_tools searches them and portol_run_tool runs one.",
  ].join("\n");
}

// ── JSON-RPC ────────────────────────────────────────────────────────────────

export interface McpContext {
  access: McpAccess;
  /** List every tool instead of the core set (`?tools=all`). */
  allTools: boolean;
  catalog: McpTool[];
  /** Runs one chat tool for the authenticated account and returns its result. */
  runTool: (chatTool: string, args: Record<string, any>) => Promise<any>;
}

type JsonRpcId = string | number | null;
const rpcResult = (id: JsonRpcId, result: any) => ({ jsonrpc: "2.0" as const, id, result });
const rpcError = (id: JsonRpcId, code: number, message: string) => ({ jsonrpc: "2.0" as const, id, error: { code, message } });

function textResult(value: any, isError: boolean) {
  let text: string;
  if (typeof value === "string") text = value;
  else { try { text = JSON.stringify(value ?? null, null, 1); } catch { text = String(value); } }
  if (text.length > MCP_CHARACTER_LIMIT) {
    text = `${text.slice(0, MCP_CHARACTER_LIMIT)}\n…[cut at ${MCP_CHARACTER_LIMIT} characters of ${text.length}. Ask for less at once: a narrower query, a date range or a smaller limit.]`;
  }
  return { content: [{ type: "text" as const, text }], isError };
}

/** A chat tool's result failed when it says so. */
function resultFailed(result: any): boolean {
  if (!result || typeof result !== "object" || Array.isArray(result)) return false;
  return !!result.error || result.success === false;
}

function findTools(ctx: McpContext, args: Record<string, any>) {
  const allowed = ctx.catalog.filter((t) => accessAllows(ctx.access, t));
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
      name: t.name, description: t.description, inputSchema: t.inputSchema,
      readOnly: t.readOnly, destructive: t.destructive,
    })),
    ...(scored.length > limit ? { note: `${scored.length - limit} more matched. Narrow the query or raise limit.` } : {}),
    ...(scored.length === 0 ? { note: "Nothing matched. Call with no query to list every tool name." } : {}),
  };
}

async function callTool(ctx: McpContext, rawName: unknown, rawArgs: unknown): Promise<ReturnType<typeof textResult>> {
  let name = String(rawName ?? "");
  let args: Record<string, any> = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? (rawArgs as Record<string, any>) : {};

  if (name === FIND_TOOLS) return textResult(findTools(ctx, args), false);
  if (name === RUN_TOOL) {
    name = String(args.name ?? "");
    if (name && !name.startsWith(MCP_TOOL_PREFIX)) name = `${MCP_TOOL_PREFIX}${name}`;
    const inner = args.arguments;
    args = inner && typeof inner === "object" && !Array.isArray(inner) ? inner : {};
    if (name === RUN_TOOL || name === FIND_TOOLS) return textResult({ error: "Call that tool directly." }, true);
  }

  const tool = ctx.catalog.find((t) => t.name === name);
  if (!tool || !tool.chatTool) {
    return textResult({ error: `No tool named "${name}". Use ${FIND_TOOLS} to search the tools this server has.` }, true);
  }
  const destructive = isDestructiveCall(tool, args);
  if (!accessAllows(ctx.access, { readOnly: tool.readOnly, destructive })) {
    return textResult({
      error: ctx.access === "read"
        ? `This connection is read-only, so ${name} was not run and nothing was changed. The person can make a connection key with more access in Portol → Settings → Connect an AI app.`
        : `This connection cannot delete, merge or undo, so ${name} was not run and nothing was changed. The person can make a Full access key in Portol → Settings → Connect an AI app.`,
      code: "ACCESS_NOT_ALLOWED",
    }, true);
  }
  try {
    const result = await ctx.runTool(tool.chatTool, args);
    return textResult(result, resultFailed(result));
  } catch (e: any) {
    // The message of an internal failure can name tables or hosts: not sent.
    console.error(`[mcp] ${name} failed:`, e?.message || e);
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
  const id: JsonRpcId = msg.id;
  const params = msg.params && typeof msg.params === "object" ? msg.params : {};

  switch (msg.method) {
    case "initialize": {
      const asked = String(params.protocolVersion ?? "");
      const version = (MCP_PROTOCOL_VERSIONS as readonly string[]).includes(asked) ? asked : MCP_PROTOCOL_VERSIONS[0];
      return rpcResult(id, {
        protocolVersion: version,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: MCP_SERVER_NAME, title: "Portol", version: MCP_SERVER_VERSION },
        instructions: mcpInstructions(ctx.access),
      });
    }
    case "ping":
      return rpcResult(id, {});
    case "tools/list":
      return rpcResult(id, { tools: listedTools(ctx.catalog, ctx.access, ctx.allTools).map(toolListing) });
    case "tools/call":
      return rpcResult(id, await callTool(ctx, params.name, params.arguments));
    // Not offered, but asked for by some clients whatever the capabilities say.
    case "resources/list": return rpcResult(id, { resources: [] });
    case "resources/templates/list": return rpcResult(id, { resourceTemplates: [] });
    case "prompts/list": return rpcResult(id, { prompts: [] });
    default:
      return rpcError(id, -32601, `Method not found: ${msg.method}`);
  }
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
