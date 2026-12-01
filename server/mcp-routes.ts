// ── /api/mcp: the MCP endpoint, and the routes that manage its connections ──
// Protocol: server/mcp-server.ts. Credentials: server/mcp-connections.ts.
// OAuth: server/mcp-oauth.ts. Permissions at the storage layer:
// server/mcp-access.ts. Activity log: server/mcp-activity.ts.
//
// /api/mcp is opened ONLY by a personal API key or an OAuth access token in
// the Authorization header (server/auth.ts → authenticateMcpRequest) — never
// an app session, never a credential in the address. The management routes
// (/api/connected-apps, /api/oauth/approve) take the person's app session
// only: a connection can never mint, widen or revoke a connection.
import { randomUUID, createHash } from "crypto";
import type { Express, Request, Response } from "express";
import { storage, isSupabaseStorage, type IStorage } from "./storage";
import { writeJournalContext } from "./write-journal";
import { runWithActiveScope } from "./active-scope-context";
import { runWithMcpAccess } from "./mcp-access";
import { answeredAiUnavailable } from "./ai-unavailable";
import {
  McpConnectionError, authenticateMcpToken, createApiKey, listConnections, mcpTokenFromHeaders,
  revokeConnection, updateConnection, type McpAuth,
} from "./mcp-connections";
import { listMcpActivity, recordMcpActivity } from "./mcp-activity";
import { bodyInitializes, buildMcpCatalog, handleMcpBody, type McpTool } from "./mcp-server";
import { registerOAuthRoutes, mcpResourceUrl, protectedResourceMetadataUrl, publicBaseUrl } from "./mcp-oauth";
import { MAX_MCP_CONNECTIONS, parseMcpToken, redactMcpTokens } from "@shared/mcp-connections";
import { describeGrant, grantHasWrites, uniformGrant, type McpGrant } from "@shared/mcp-permissions";
import { operationIdFor } from "@shared/ai-operation-ids";

type RateLimit = (key: string, maxRequests?: number, windowMs?: number) => boolean;

/** Requests one connection may make per minute, per instance. */
export const MCP_CALLS_PER_MINUTE = 120;
/** How long a retried write waits for the first run of the same request to finish. */
const SAME_REQUEST_WAIT_MS = 25_000;
const SAME_REQUEST_LOCK_TTL_MS = 120_000;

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
  // Credential in a header, no cookies: any origin may call (browser-based MCP clients do).
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type, Accept, Mcp-Protocol-Version, Mcp-Session-Id");
  res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id, WWW-Authenticate");
  res.setHeader("Access-Control-Max-Age", "86400");
}

const rpcFailure = (code: number, message: string) => ({ jsonrpc: "2.0", id: null, error: { code, message } });

/** 401, pointing an OAuth-capable client at how to connect (RFC 9728 §5.1). */
export function mcpUnauthorized(req: Request, res: Response, message: string, invalid: boolean): Response {
  cors(res);
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("WWW-Authenticate",
    `Bearer realm="Portol MCP", resource_metadata="${protectedResourceMetadataUrl(req)}"${invalid ? ', error="invalid_token"' : ""}`);
  return res.status(401).json(rpcFailure(-32001, message));
}

const NO_CREDENTIAL = "Connect to Portol to use this server: an MCP app that supports OAuth will open the Connect to Portol screen; otherwise send a personal API key (Portol → Settings → Connected apps) as 'Authorization: Bearer <key>'.";
const BAD_CREDENTIAL = "That credential is not valid: it expired, was revoked, or is not a Portol key. Connect again, or make a new key in Portol → Settings → Connected apps.";

/** Wrong credentials one address may send per minute before lookups stop for it. */
const BAD_CREDENTIAL_LIMIT = 20;
const badCredentials = new Map<string, { count: number; resetAt: number }>();
function badCredentialBlocked(ip: string, record: boolean, now = Date.now()): boolean {
  const e = badCredentials.get(ip);
  if (!e || now > e.resetAt) {
    if (record) {
      if (badCredentials.size > 5000) badCredentials.clear();
      badCredentials.set(ip, { count: 1, resetAt: now + 60_000 });
    }
    return false;
  }
  if (record) e.count++;
  return e.count > BAD_CREDENTIAL_LIMIT;
}
export function resetMcpBadCredentialCounts(): void { badCredentials.clear(); }

/**
 * Check the credential on a request to /api/mcp. Answers the request itself
 * (401 / 429 / 503) and returns null when it may not proceed. `storeFor` is
 * the account's storage; a failed lookup is a 503, never "no such key".
 */
export async function authenticateMcpRequest(
  req: Request, res: Response, storeFor?: (userId: string) => IStorage, requireUuid?: boolean,
): Promise<McpAuth | null> {
  // A credential anywhere but the Authorization header is refused, never read.
  const q = req.query || {};
  for (const k of ["key", "token", "access_token", "api_key", "apikey", "authorization"]) {
    if ((q as any)[k] !== undefined) {
      mcpUnauthorized(req, res, "Credentials are accepted only in the Authorization header, never in the address. If a key was put in an address, revoke it in Portol → Settings → Connected apps.", false);
      return null;
    }
  }
  const token = mcpTokenFromHeaders(req.headers);
  if (!token) { mcpUnauthorized(req, res, NO_CREDENTIAL, false); return null; }
  // Counted per address AND per account the credential names: outside AI
  // apps share addresses, so one person's revoked key must not lock out
  // everyone else connecting from the same service (fourth round).
  const ip = `${req.ip || "unknown"}|${parseMcpToken(token)?.userId ?? "malformed"}`;
  try {
    const { recentlyCheckedMcpToken } = await import("./mcp-connections");
    // An address that keeps sending wrong credentials gets no more database
    // lookups for a minute. Outside AI apps share addresses, so a credential
    // this instance already knows to be good is still answered.
    if (badCredentialBlocked(ip, false) && !recentlyCheckedMcpToken(token)) {
      cors(res);
      res.setHeader("Retry-After", "60");
      res.status(429).json(rpcFailure(-32002, "Too many attempts with a wrong credential from this address. Wait a minute."));
      return null;
    }
    const auth = storeFor
      ? await authenticateMcpToken(token, storeFor, Date.now(), requireUuid ?? isSupabaseStorage())
      : await authenticateMcpToken(token);
    if (!auth) {
      badCredentialBlocked(ip, true);
      mcpUnauthorized(req, res, BAD_CREDENTIAL, true);
      return null;
    }
    return auth;
  } catch (e: any) {
    console.error("[mcp] credential lookup failed:", redactMcpTokens(String(e?.message || e)));
    cors(res);
    res.setHeader("Retry-After", "10");
    res.status(503).json(rpcFailure(-32003, "Portol could not check the credential just now. Try again."));
    return null;
  }
}

const short = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 24);

export function registerMcpRoutes(
  app: Express,
  rateLimit: RateLimit,
  /** The zone the person's own app last reported (server/routes.ts). */
  userTimezoneFor: (store: IStorage) => Promise<string>,
): void {
  registerOAuthRoutes(app, rateLimit);

  app.options("/api/mcp", (_req, res) => { cors(res); res.status(204).end(); });

  // No server-to-client stream and nothing to end: the spec's answer is 405.
  const notOffered = (_req: Request, res: Response) => {
    cors(res);
    res.setHeader("Allow", "POST, OPTIONS");
    res.status(405).json(rpcFailure(-32000, "Method not allowed: this MCP server answers POST only."));
  };
  app.get("/api/mcp", notOffered);
  app.delete("/api/mcp", notOffered);

  app.post("/api/mcp", async (req, res) => {
    cors(res);
    res.setHeader("Cache-Control", "no-store");
    let auth = (req as any).mcpAuth as McpAuth | undefined;
    if (!auth) {
      // Production always arrives with a checked credential (server/auth.ts).
      if (isSupabaseStorage()) return mcpUnauthorized(req, res, NO_CREDENTIAL, false);
      // Local development and the route tests have no accounts. A credential
      // that IS sent is still checked, against the request's own storage; with
      // none, the caller is the developer: everything is allowed.
      if (req.headers.authorization || Object.keys(req.query || {}).some((k) => /key|token|authorization/i.test(k))) {
        const checked = await authenticateMcpRequest(req, res, () => storage, false);
        if (!checked) return;
        auth = checked;
      }
    }
    const userId = String(auth?.userId || (req as any).userId || "");
    const grant: McpGrant = auth?.grant ?? uniformGrant("full");
    const connectionId = auth?.connectionId ?? "local";
    const connectionName = auth?.connectionName ?? "Local development";
    if (rateLimit(`mcp:${connectionId}:${userId || req.ip}`, MCP_CALLS_PER_MINUTE)) {
      res.setHeader("Retry-After", "20");
      return res.status(429).json(rpcFailure(-32002, "Too many requests to Portol. Wait a moment and try again."));
    }
    const sent = req.headers["mcp-session-id"];
    const sessionId = typeof sent === "string" && /^[\x21-\x7e]{1,128}$/.test(sent) ? sent : null;
    const profileIds = grant.profiles === "all" ? null : grant.profiles;
    const callsATool = (Array.isArray(req.body) ? req.body : [req.body]).some((m: any) => m && typeof m === "object" && m.method === "tools/call");

    try {
      // An outside app sends no X-Timezone: "today" is the person's own day,
      // from the zone their app last reported, not the server's default.
      if (callsATool && !req.headers["x-timezone"]) {
        try { (storage as any)._timezone = await userTimezoneFor(storage); } catch { /* the default stands */ }
      }
      const catalog = await mcpCatalog();
      const engine = await import("./ai-engine");

      const execute = (chatTool: string, args: Record<string, any>, readOnly: boolean, ids?: { requestId: string; operationId: string }) =>
        // The grant holds at the storage layer too: a read cannot write; a
        // profile-limited connection sees and changes only its profiles' rows,
        // and a record it adds without naming an owner is filed under them.
        runWithActiveScope(profileIds, () =>
          runWithMcpAccess({ connectionId, readOnly: readOnly || !grantHasWrites(grant), profileIds, grant }, () =>
            engine.runToolDirect(chatTool, args, userId || undefined, "mcp", ids, readOnly,
              // An outside app has no Portol screen to show a document on: the
              // document tool hands it the picture itself.
              { includeDocumentFile: true })));

      const answer = await handleMcpBody(req.body, {
        grant,
        allTools: String(req.query.tools || "") === "all",
        catalog,
        sessionId,
        baseUrl: publicBaseUrl(req),
        // The SAME matcher update_profile resolves a name with, so the
        // category the call is held to is the category of the profile it
        // will change. (An "includes" test here once missed "the <name>".)
        profileTypeByName: async (name) => {
          const profiles = (await storage.getProfiles()) as Array<{ name: string; type?: string }>;
          const wanted = name.trim().toLowerCase();
          const exact = profiles.find((p) => String(p.name || "").toLowerCase() === wanted);
          if (exact) return String(exact.type || "");
          const res = engine.resolveProfileByName(profiles as any, name) as any;
          return res?.kind === "found" ? String(res.profile?.type || "") : null;
        },
        runTool: async (chatTool, args, { readOnly, requestKey }) => {
          if (readOnly || !requestKey) return { result: await execute(chatTool, args, readOnly) };
          // The same request, sent again, is answered from the ledger row the
          // first run left (Rule 2). The lock makes two copies arriving
          // together take turns, so the second finds that row.
          const requestId = `mcp:${connectionId}:${short(requestKey)}`;
          const operationId = operationIdFor({ requestId, tool: chatTool, input: args, ordinal: 0 });
          const lock = `mcp-op:${operationId}`;
          const deadline = Date.now() + SAME_REQUEST_WAIT_MS;
          let held = false;
          while (!(held = await storage.acquireUserLock(lock, SAME_REQUEST_LOCK_TTL_MS))) {
            if (Date.now() > deadline) return { result: { error: "The same request is still being processed. Wait a moment, then read the record back before sending it again.", code: "REQUEST_IN_PROGRESS" } };
            await new Promise((r) => setTimeout(r, 250));
          }
          try {
            const prior: any = await storage.findAiActionByOperationId(operationId);
            if (prior && typeof prior === "object" && !Array.isArray(prior) && prior.operationId === operationId && !prior.undoneAt) {
              return {
                replayed: true,
                result: {
                  ...(prior.after && typeof prior.after === "object" ? { entity: prior.after } : {}),
                  ...(prior.entityId ? { id: prior.entityId } : {}),
                  ...(prior.entityName ? { name: prior.entityName } : {}),
                  success: true, replayed: true,
                  note: "This request was already completed. Nothing was written again; this is the record the first request made.",
                },
              };
            }
            return { result: await execute(chatTool, args, false, { requestId, operationId }) };
          } finally {
            try { await storage.releaseUserLock(lock); } catch { /* it expires on its own */ }
          }
        },
        log: (note) => recordMcpActivity(storage, { ...note, connectionId, connectionName }),
      });
      // What this request wrote, for the conditional write barrier
      // (server/routes.ts isConditionalWritePath): a request that only read
      // moves no cache and no version; one that wrote gets the full barrier,
      // so the app's open screens learn of it (Rule 2, I9).
      const journal = writeJournalContext.getStore();
      if (journal?.dirty) (res as any).locals.conditionalWrote = ["everything"];
      // A session id names the client's requests, so a retry of one is
      // recognised. Nothing is kept for it: any instance answers any request.
      if (bodyInitializes(req.body) && answer.status === 200) res.setHeader("Mcp-Session-Id", randomUUID());
      if (answer.body === undefined) return res.status(answer.status).end();
      return res.status(answer.status).json(answer.body);
    } catch (e: any) {
      if (answeredAiUnavailable(e, res)) return;
      console.error("[mcp] request failed:", redactMcpTokens(String(e?.message || e)));
      return res.status(500).json(rpcFailure(-32603, "Portol could not answer. Try again."));
    }
  });

  // ── Connected apps (Settings; the person's app session, never a connection) ─
  const failed = (res: Response, e: any, fallback: string) => {
    if (e instanceof McpConnectionError) return res.status(e.status).json({ error: e.message });
    console.error("[connected-apps]", redactMcpTokens(String(e?.message || e)));
    return res.status(500).json({ error: fallback });
  };

  app.get("/api/connected-apps", async (req, res) => {
    try {
      res.setHeader("Cache-Control", "no-store");
      res.json({ connections: await listConnections(), max: MAX_MCP_CONNECTIONS, serverUrl: mcpResourceUrl(req) });
    } catch (e) { failed(res, e, "Couldn't load your connected apps."); }
  });

  app.post("/api/connected-apps/keys", async (req, res) => {
    try {
      const userId = String((req as any).userId || "");
      const made = await createApiKey(userId, { name: req.body?.name, grant: req.body?.grant });
      await recordMcpActivity(storage, { kind: "connection", status: "ok", connectionId: made.connection.id, connectionName: made.connection.name, tool: "key_created", recordName: `API key “${made.connection.name}” was created (${describeGrant(made.connection.grant)})` });
      res.setHeader("Cache-Control", "no-store");
      res.status(201).json({ ...made, max: MAX_MCP_CONNECTIONS });
    } catch (e) { failed(res, e, "Couldn't make the key."); }
  });

  app.patch("/api/connected-apps/:id", async (req, res) => {
    try {
      const userId = String((req as any).userId || "");
      const out = await updateConnection(userId, String(req.params.id || ""), { name: req.body?.name, grant: req.body?.grant });
      await recordMcpActivity(storage, { kind: "connection", status: "ok", connectionId: out.connection.id, connectionName: out.connection.name, tool: "permissions_changed", recordName: `Permissions for ${out.connection.name} were changed (${describeGrant(out.connection.grant)})` });
      res.json({ ...out, max: MAX_MCP_CONNECTIONS });
    } catch (e) { failed(res, e, "Couldn't change the connection."); }
  });

  app.delete("/api/connected-apps/:id", async (req, res) => {
    try {
      const userId = String((req as any).userId || "");
      const out = await revokeConnection(userId, String(req.params.id || ""));
      await recordMcpActivity(storage, { kind: "connection", status: "ok", connectionId: out.revoked.id, connectionName: out.revoked.name, tool: "revoked", recordName: `${out.revoked.name} was revoked` });
      res.json({ connections: out.connections, max: MAX_MCP_CONNECTIONS });
    } catch (e) { failed(res, e, "Couldn't revoke the connection."); }
  });

  app.get("/api/connected-apps/activity", async (req, res) => {
    try {
      res.setHeader("Cache-Control", "no-store");
      const connectionId = typeof req.query.connection === "string" && req.query.connection ? req.query.connection.slice(0, 80) : null;
      const before = typeof req.query.before === "string" && Number.isFinite(Date.parse(req.query.before)) ? req.query.before : null;
      res.json(await listMcpActivity(storage, { connectionId, before, limit: Number(req.query.limit) || 50 }));
    } catch (e) { failed(res, e, "Couldn't load the activity log."); }
  });
}
