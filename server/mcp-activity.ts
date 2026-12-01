// ── Writing and reading the MCP activity log ────────────────────────────────
// One audit_log row per tool call an outside app makes, and per change to a
// connection (shared/mcp-activity.ts). Append-only: the table's policies let
// no client update or delete a row.
import type { IStorage } from "./storage";
import { writeJournalContext } from "./write-journal";
import {
  MCP_ACTIVITY_SOURCE, activityFromAuditRow, mcpActivityAction, summarizeArgs,
  type McpActivityEntry, type McpActivityKind, type McpActivityStatus,
} from "@shared/mcp-activity";
import { redactMcpTokens } from "@shared/mcp-connections";
import { loggableText } from "@shared/mcp-activity";

export interface ActivityInput {
  kind: McpActivityKind;
  status: McpActivityStatus;
  connectionId: string;
  connectionName: string;
  tool: string;
  categories?: string[];
  recordId?: string | null;
  recordName?: string | null;
  args?: unknown;
  reason?: string | null;
  ms?: number;
}

/** How long a request waits for its log row before answering anyway. */
const LOG_WAIT_MS = 1500;
const clip = (v: unknown, n: number) => { const s = redactMcpTokens(String(v ?? "")); return s.length > n ? `${loggableText(s.slice(0, n))}…` : loggableText(s); };

/**
 * Append one entry. Never throws and never makes the call it describes fail;
 * a row that could not be written is reported in the server log (no
 * credentials, no record contents).
 */
export async function recordMcpActivity(store: IStorage, e: ActivityInput): Promise<void> {
  try {
    const args = summarizeArgs(e.args);
    for (const k of Object.keys(args)) args[k] = redactMcpTokens(args[k]);
    // Outside the write journal: a log row is not a change to the person's records.
    const write = writeJournalContext.exit(() => store.insertAuditLog({
      action: mcpActivityAction(e.kind),
      entityType: (e.categories && e.categories[0]) || "mcp",
      entityId: e.recordId ? clip(e.recordId, 200) : null,
      entityName: e.recordName ? clip(e.recordName, 300) : null,
      source: MCP_ACTIVITY_SOURCE,
      details: {
        connectionId: e.connectionId, connectionName: clip(e.connectionName, 80), tool: clip(e.tool, 80),
        status: e.status, categories: (e.categories || []).slice(0, 12),
        ...(Object.keys(args).length ? { args } : {}),
        ...(e.reason ? { reason: clip(e.reason, 240) } : {}),
        ...(typeof e.ms === "number" ? { ms: Math.round(e.ms) } : {}),
      },
    }));
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      write,
      new Promise<void>((resolve) => { timer = setTimeout(resolve, LOG_WAIT_MS); (timer as any).unref?.(); }),
    ]).finally(() => { if (timer) clearTimeout(timer); });
  } catch (err: any) {
    console.error(`[mcp-activity] could not record ${e.kind} ${e.tool}:`, redactMcpTokens(String(err?.message || err)));
    // What the app did is still part of the log (M5): the bare fact is written
    // even when something about its details could not be stored.
    try {
      await writeJournalContext.exit(() => store.insertAuditLog({
        action: mcpActivityAction(e.kind),
        entityType: "mcp", entityId: null, entityName: null,
        source: MCP_ACTIVITY_SOURCE,
        details: {
          connectionId: e.connectionId, connectionName: clip(e.connectionName, 80).replace(/[^\x20-\x7E]/g, "?"),
          tool: clip(e.tool, 80).replace(/[^\x20-\x7E]/g, "?"), status: e.status, categories: [],
          reason: "the details of this request could not be recorded",
        },
      }));
    } catch (again: any) {
      console.error(`[mcp-activity] could not record ${e.kind} ${e.tool} (bare):`, redactMcpTokens(String(again?.message || again)));
    }
  }
}

/** Newest first. A failed read throws: it is never "no activity" (Rule 7). */
export async function listMcpActivity(
  store: IStorage, opts: { connectionId?: string | null; limit?: number; before?: string | null },
): Promise<{ entries: McpActivityEntry[]; nextBefore: string | null }> {
  const limit = Math.min(Math.max(Math.floor(opts.limit || 50), 1), 100);
  const rows = await store.listAuditLog({
    source: MCP_ACTIVITY_SOURCE, limit: limit + 1, before: opts.before || null,
    ...(opts.connectionId ? { detailsEq: { connectionId: opts.connectionId } } : {}),
  });
  const page = rows.slice(0, limit);
  const entries = page.map(activityFromAuditRow).filter((e): e is McpActivityEntry => !!e);
  return { entries, nextBefore: rows.length > limit && page.length ? page[page.length - 1].createdAt : null };
}
