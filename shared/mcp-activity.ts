// ── The MCP activity log: what connected apps read, created, changed, deleted ─
// Pure types and wording. One entry per tool call an outside app makes through
// /api/mcp, plus the moments a connection is made, changed or revoked. Stored
// append-only in `audit_log` (source "mcp") by server/mcp-activity.ts; clients
// cannot update or delete those rows.

export const MCP_ACTIVITY_SOURCE = "mcp";

/** What the call did to the person's data. */
export const MCP_ACTIVITY_KINDS = ["read", "create", "modify", "delete", "connection"] as const;
export type McpActivityKind = (typeof MCP_ACTIVITY_KINDS)[number];

/** ok: done · replayed: a retry answered from the first run, nothing written twice · denied: refused by permissions · error: the tool failed. */
export type McpActivityStatus = "ok" | "replayed" | "denied" | "error";

export interface McpActivityEntry {
  id: string;
  at: string;
  kind: McpActivityKind;
  status: McpActivityStatus;
  connectionId: string;
  connectionName: string;
  /** The tool as the app called it (`portol_create_task`), or a connection event. */
  tool: string;
  /** The categories the call touched. */
  categories: string[];
  /** One line a person can read: "Created task “Call the dentist”". */
  summary: string;
  /** The record it touched, when the result named one. */
  recordId?: string;
  recordName?: string;
  /** The arguments, shortened: enough to see what was asked, never a whole journal entry. */
  args?: Record<string, string>;
  /** Why it was refused or failed. */
  reason?: string;
  ms?: number;
}

export interface AuditLogInsert {
  action: string;
  entityType: string;
  entityId?: string | null;
  entityName?: string | null;
  details?: Record<string, unknown>;
  source: string;
}
export interface AuditLogRow extends AuditLogInsert { id: string; createdAt: string }

export const mcpActivityAction = (kind: McpActivityKind) => `mcp.${kind}`;

const KIND_VERB: Record<McpActivityKind, string> = { read: "Read", create: "Created", modify: "Changed", delete: "Deleted", connection: "Connection" };
const ARG_VALUE_MAX = 120;
const ARG_KEYS_MAX = 12;
/** Argument names whose values are a person's own long text: only their length is kept. */
const LONG_TEXT_KEY = /^(content|text|body|entry|notes?|description|html|markdown|summary)$/i;

/** Arguments shortened for the log. */
export function summarizeArgs(args: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!args || typeof args !== "object" || Array.isArray(args)) return out;
  for (const [k, v] of Object.entries(args as Record<string, unknown>)) {
    if (k.startsWith("__") || k === "idempotency_key" || v === undefined || v === null) continue;
    if (Object.keys(out).length >= ARG_KEYS_MAX) break;
    let text: string;
    if (typeof v === "string") text = LONG_TEXT_KEY.test(k) && v.length > 60 ? `${v.slice(0, 40)}… (${v.length} characters)` : v;
    else if (typeof v === "number" || typeof v === "boolean") text = String(v);
    else { try { text = JSON.stringify(v); } catch { text = "[…]"; } }
    out[k.slice(0, 40)] = text.length > ARG_VALUE_MAX ? `${text.slice(0, ARG_VALUE_MAX)}…` : text;
  }
  return out;
}

const pretty = (tool: string) => tool.replace(/^portol_/, "").replace(/_/g, " ");

/** The one line shown for an entry. */
export function activitySummary(e: { kind: McpActivityKind; status: McpActivityStatus; tool: string; recordName?: string; reason?: string }): string {
  if (e.kind === "connection") return e.recordName || pretty(e.tool);
  const what = e.recordName ? `“${e.recordName}”` : pretty(e.tool);
  if (e.status === "denied") return `Refused: ${pretty(e.tool)}${e.reason ? ` — ${e.reason}` : ""}`;
  if (e.status === "error") return `Failed: ${pretty(e.tool)}${e.reason ? ` — ${e.reason}` : ""}`;
  if (e.status === "replayed") return `Repeat of an earlier request, nothing written again: ${pretty(e.tool)}`;
  if (e.kind === "read" && e.reason) return `${what} ${e.reason} (${pretty(e.tool)})`;
  if (e.kind === "read") return `Read: ${pretty(e.tool)}`;
  return `${KIND_VERB[e.kind]} ${what}${e.recordName ? ` (${pretty(e.tool)})` : ""}`;
}

/** An audit_log row → an activity entry; null for a row that is not one. */
export function activityFromAuditRow(row: AuditLogRow): McpActivityEntry | null {
  if (row.source !== MCP_ACTIVITY_SOURCE || !row.action.startsWith("mcp.")) return null;
  const kind = row.action.slice(4) as McpActivityKind;
  if (!(MCP_ACTIVITY_KINDS as readonly string[]).includes(kind)) return null;
  const d = (row.details && typeof row.details === "object" ? row.details : {}) as Record<string, any>;
  const status: McpActivityStatus = ["ok", "replayed", "denied", "error"].includes(d.status) ? d.status : "ok";
  const entry: McpActivityEntry = {
    id: row.id, at: row.createdAt, kind, status,
    connectionId: String(d.connectionId ?? ""), connectionName: String(d.connectionName ?? "Unknown app"),
    tool: String(d.tool ?? ""), categories: Array.isArray(d.categories) ? d.categories.map(String).slice(0, 12) : [],
    summary: "",
    ...(row.entityId ? { recordId: String(row.entityId) } : {}),
    ...(row.entityName ? { recordName: String(row.entityName) } : {}),
    ...(d.args && typeof d.args === "object" ? { args: d.args } : {}),
    ...(d.reason ? { reason: String(d.reason) } : {}),
    ...(typeof d.ms === "number" ? { ms: d.ms } : {}),
  };
  entry.summary = activitySummary(entry);
  return entry;
}
