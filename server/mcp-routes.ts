// ── /api/mcp: the MCP endpoint, and the routes that manage its keys ─────────
// The protocol is server/mcp-server.ts; keys are server/mcp-keys.ts. A request
// to /api/mcp is authenticated by a connection key in server/auth.ts (never by
// an app session), which sets `req.mcpAuth`. The key routes are the app's own
// (/api/mcp-keys, an app session): a key can never mint or revoke a key.
import type { Express, Request, Response } from "express";
import { storage, isSupabaseStorage, type IStorage } from "./storage";
import { writeJournalContext } from "./write-journal";
import { answeredAiUnavailable } from "./ai-unavailable";
import { createMcpKey, listMcpKeys, revokeMcpKey, McpKeyError, type McpAuth } from "./mcp-keys";
import { buildMcpCatalog, handleMcpBody, type McpTool } from "./mcp-server";
import { MAX_MCP_KEYS, type McpAccess } from "@shared/mcp-keys";

type RateLimit = (key: string, maxRequests?: number, windowMs?: number) => boolean;

/** Tool calls one account may make through MCP per minute, per instance. */
export const MCP_CALLS_PER_MINUTE = 120;

let catalogReady: Promise<McpTool[]> | null = null;
/** Built once per instance from chat's own tool list (a lazy import: ai-engine is large). */
function mcpCatalog(): Promise<McpTool[]> {
  if (!catalogReady) {
    catalogReady = import("./ai-engine")
      .then((m) => buildMcpCatalog(m.TOOL_DEFINITIONS as any, m.READ_ONLY_TOOLS))
      .catch((e) => { catalogReady = null; throw e; });
  }
  return catalogReady;
}

function cors(res: Response): void {
  // Key-authenticated, no cookies: any origin may call (browser-based MCP clients do).
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type, Accept, Mcp-Protocol-Version, Mcp-Session-Id");
  res.setHeader("Access-Control-Max-Age", "86400");
}

const callsATool = (body: unknown): boolean =>
  (Array.isArray(body) ? body : [body]).some((m: any) => m && typeof m === "object" && m.method === "tools/call");

export function registerMcpRoutes(
  app: Express,
  rateLimit: RateLimit,
  /** The zone the person's own app last reported (server/routes.ts). */
  userTimezoneFor: (store: IStorage) => Promise<string>,
): void {
  app.options("/api/mcp", (_req, res) => { cors(res); res.status(204).end(); });

  // No server-to-client stream and no sessions: the spec's answer is 405.
  const notOffered = (_req: Request, res: Response) => {
    cors(res);
    res.setHeader("Allow", "POST, OPTIONS");
    res.status(405).json({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "Method not allowed: this MCP server answers POST only." } });
  };
  app.get("/api/mcp", notOffered);
  app.delete("/api/mcp", notOffered);

  app.post("/api/mcp", async (req, res) => {
    cors(res);
    res.setHeader("Cache-Control", "no-store");
    const auth = (req as any).mcpAuth as McpAuth | undefined;
    // Production always arrives with a checked key (server/auth.ts). Local
    // development and the route tests have no accounts: full access there.
    if (!auth && isSupabaseStorage()) {
      return res.status(401).json({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "A Portol connection key is required." } });
    }
    const access: McpAccess = auth?.access ?? "full";
    const userId = String((req as any).userId || "");
    if (rateLimit(`mcp:${userId || req.ip}`, MCP_CALLS_PER_MINUTE)) {
      res.setHeader("Retry-After", "20");
      return res.status(429).json({ jsonrpc: "2.0", id: null, error: { code: -32002, message: "Too many requests to Portol. Wait a moment and try again." } });
    }
    try {
      // An outside app sends no X-Timezone: "today" is the person's own day,
      // from the zone their app last reported, not the server's default.
      if (callsATool(req.body) && !req.headers["x-timezone"]) {
        try { (storage as any)._timezone = await userTimezoneFor(storage); } catch { /* the default stands */ }
      }
      const catalog = await mcpCatalog();
      const { runToolDirect } = await import("./ai-engine");
      const answer = await handleMcpBody(req.body, {
        access,
        allTools: String(req.query.tools || "") === "all",
        catalog,
        runTool: (chatTool, args) => runToolDirect(chatTool, args, userId || undefined, "mcp"),
      });
      // What this request wrote, for the conditional write barrier
      // (server/routes.ts isConditionalWritePath): a request that only read
      // moves no cache and no version; one that wrote gets the full barrier,
      // so the app's open screens learn of it (Rule 2, I9).
      const journal = writeJournalContext.getStore();
      if (journal?.dirty) (res as any).locals.conditionalWrote = ["everything"];
      if (answer.body === undefined) return res.status(answer.status).end();
      return res.status(answer.status).json(answer.body);
    } catch (e: any) {
      if (answeredAiUnavailable(e, res)) return;
      console.error("[mcp] request failed:", e?.message || e);
      return res.status(500).json({ jsonrpc: "2.0", id: null, error: { code: -32603, message: "Portol could not answer. Try again." } });
    }
  });

  // ── Connection keys (the app's Settings; an app session, never a key) ─────
  const keyError = (res: Response, e: any) => {
    if (e instanceof McpKeyError) return res.status(e.status).json({ error: e.message });
    console.error("[mcp-keys]", e?.message || e);
    return res.status(500).json({ error: "Couldn't load your connection keys." });
  };

  app.get("/api/mcp-keys", async (_req, res) => {
    try {
      res.setHeader("Cache-Control", "no-store");
      res.json({ keys: await listMcpKeys(), max: MAX_MCP_KEYS });
    } catch (e) { keyError(res, e); }
  });

  app.post("/api/mcp-keys", async (req, res) => {
    try {
      const userId = String((req as any).userId || "");
      const made = await createMcpKey(userId, { name: req.body?.name, access: req.body?.access });
      res.setHeader("Cache-Control", "no-store");
      res.status(201).json({ ...made, max: MAX_MCP_KEYS });
    } catch (e) { keyError(res, e); }
  });

  app.delete("/api/mcp-keys/:id", async (req, res) => {
    try {
      const userId = String((req as any).userId || "");
      res.json({ keys: await revokeMcpKey(userId, String(req.params.id || "")), max: MAX_MCP_KEYS });
    } catch (e) { keyError(res, e); }
  });
}
